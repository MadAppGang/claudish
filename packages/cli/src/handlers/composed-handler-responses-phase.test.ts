import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { CodexAPIFormat } from "../adapters/codex-api-format.js";
import { clearReasoningCache } from "../adapters/reasoning-cache.js";
import { credentials } from "../auth/credentials/authority.js";
import { clearSignedArm } from "../auth/credentials/billing-probe.js";
import {
  type DiskCacheV3,
  _clearAllModelsCacheMemo,
  writeAllModelsCache,
} from "../providers/all-models-cache.js";
import { _resetCatalogClient } from "../providers/catalog-client.js";
import { resolveConnection } from "../providers/connection-resolver.js";
import * as keychain from "../providers/keychain.js";
import * as museCore from "../providers/meta-muse/muse-credentials.js";
import * as museKeychain from "../providers/meta-muse/muse-keychain.js";
import "../providers/model-discovery-builtins.js";
import * as discovery from "../providers/model-discovery.js";
import { getProviderByName, toRemoteProvider } from "../providers/provider-definitions.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { buildKnownWireHandler } from "../providers/wire-handler.js";
import museCatalog from "../test-fixtures/catalog-v3/muse-code-g-20261021063612126-17350b71.json";
import {
  type ClaudeBlock,
  type ResponsesJson,
  modelItems,
  nextClaudeMessages,
  readCapture,
  sseBody,
} from "../test-helpers/responses-replay.js";
import { ComposedHandler } from "./composed-handler.js";
import { FallbackHandler } from "./fallback-handler.js";
import { collectSseMessage } from "./shared/collect-sse-message.js";
import type { ModelHandler } from "./types.js";

const MODEL = "muse-wonder-full-1.0";
const OTHER_MODEL = "muse-spark-1.3";
const MUSE_URL = "https://api.meta.ai/v1/responses";
const realFetch = globalThis.fetch;
const realCredential = credentials.get("meta-muse-code");
const realFetcher = discovery.getModelDiscoveryFetcher("muse-code-models");
const muse = () =>
  new Response(sseBody(readCapture("muse-wonder-full-1.0-commentary-then-call.sse")), {
    headers: { "content-type": "text/event-stream" },
  });
/** The same response from another host: its own call id and its own encrypted reasoning. */
const other = () =>
  new Response(
    sseBody(readCapture("muse-wonder-full-1.0-commentary-then-call.sse"))
      .replaceAll("ENCRYPTED_REASONING_PLACEHOLDER", "OTHER_ENCRYPTED_REASONING")
      .replaceAll("call_01a2c588985477c389670265df23000e", "call_other"),
    { headers: { "content-type": "text/event-stream" } }
  );
const forbidden = (what: string) => () => {
  throw new Error(`${what} is forbidden in this test`);
};

let home: string;
let server: ReturnType<typeof Bun.serve>;
let requests: Array<{ path: string; body: ResponsesJson }>;
/** Answers each request the local server receives, by its position. */
let answers: Array<() => Response>;
const open: ModelHandler[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "responses-phase-"));
  requests = [];
  answers = [];
  clearReasoningCache();
  _resetCatalogClient();
  _clearAllModelsCacheMemo();
  keychain.setKeychainTestDeps({
    platform: () => "darwin",
    run: forbidden("a Keychain process"),
    runAsync: async () => forbidden("a Keychain process")(),
    spawnAsync: forbidden("a Keychain process"),
  });
  museCore.setMuseCoreTestDeps({
    dir: () => home,
    now: () => 1_800_000_000_000,
    readStore: () => null,
    writeBorrowedCopy: forbidden("a borrowed-copy write"),
    mint: async () => forbidden("a mint")(),
    keychainLogin: async () => ({ kind: "not-allowed" }),
  });
  museKeychain.setMuseKeychainTestDeps({
    dir: () => home,
    env: () => ({}),
    now: () => 1_800_000_000_000,
    sleep: async () => forbidden("a Keychain wait")(),
    pid: () => 424242,
    isAlive: () => false,
    presence: async () => ({ kind: "absent" }),
    startRead: forbidden("a Keychain read"),
  });
  credentials.register({
    catalogName: "meta-muse-code",
    isAvailable: async () => true,
    getRequestAuth: async () => ({
      headers: { Authorization: "Bearer TEST_MUSE_TOKEN" },
      arm: "oauth",
    }),
  });
  discovery.invalidateModelDiscovery("meta-muse-code");
  discovery.registerModelDiscoveryFetcher("muse-code-models", async () => ({
    kind: "models",
    models: [{ id: MODEL, contextWindow: 1007997, reported: "chat" }],
  }));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      requests.push({
        path: new URL(request.url).pathname,
        body: (await request.json()) as ResponsesJson,
      });
      const answer = answers[requests.length - 1];
      return answer ? answer() : new Response("no answer scripted", { status: 500 });
    },
  });
  // Muse Code's host is pinned, so its requests are redirected here; nothing else leaves.
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === MUSE_URL) return realFetch(`${local()}/muse`, init);
      if (url.startsWith(`${local()}/`)) return realFetch(input, init);
      throw new Error(`unexpected request to ${new URL(url).origin}`);
    },
    { preconnect: () => {} }
  ) as typeof fetch;
});

afterEach(async () => {
  for (const handler of open.splice(0)) await handler.shutdown();
  globalThis.fetch = realFetch;
  await server.stop(true);
  if (realCredential) credentials.register(realCredential);
  credentials.invalidate("meta-muse-code");
  clearSignedArm();
  if (realFetcher) discovery.registerModelDiscoveryFetcher("muse-code-models", realFetcher);
  discovery.invalidateModelDiscovery("meta-muse-code");
  museCore.setMuseCoreTestDeps(null);
  museCore.resetMuseCredentialState();
  museKeychain.setMuseKeychainTestDeps(null);
  museKeychain.resetMuseKeychainState();
  keychain.setKeychainTestDeps(null);
  keychain.invalidateKeychainCache();
  _resetCatalogClient();
  _clearAllModelsCacheMemo();
  clearReasoningCache();
  rmSync(home, { recursive: true, force: true });
});

function local(): string {
  return `http://127.0.0.1:${server.port}`;
}

/** The handler `muse@` gets: its catalog connection, transport and adapter. */
function museHandler(model = MODEL, modelParams?: Record<string, unknown>): ModelHandler {
  const catalogCachePath = join(home, "catalog.json");
  writeAllModelsCache(structuredClone(museCatalog) as DiskCacheV3, catalogCachePath);
  const resolved = resolveConnection("meta-muse-code", model, catalogCachePath);
  if (!resolved.ok) throw new Error(`no Muse connection: ${resolved.reason}`);
  const { connection } = resolved;
  if (connection.wire.status !== "known") throw new Error("the Muse wire is not known");
  const definition = getProviderByName("meta-muse-code");
  if (!definition) throw new Error("no Muse provider definition");
  const handler = buildKnownWireHandler(
    {
      provider: toRemoteProvider(definition),
      modelName: model,
      targetModel: `muse@${model}`,
      apiKey: "",
      port: 0,
      catalogCachePath,
      sharedOpts: { modelParams },
    },
    "meta-muse-code",
    connection,
    connection.wire
  );
  if (!handler) throw new Error("no Muse handler");
  return handler;
}

/** Another Responses host, which has never sent a phase. */
function otherHandler(): ModelHandler {
  const transport: ProviderTransport = {
    name: "other-responses",
    displayName: "Other Responses",
    streamFormat: "openai-responses-sse",
    getEndpoint: () => `${local()}/other`,
    getHeaders: async () => ({}),
  };
  return new ComposedHandler(transport, "other-model", "other-model", 0, {
    adapter: new CodexAPIFormat("other-model", undefined, { codexExtras: false }),
  });
}

async function send(handler: ModelHandler, messages: unknown[]): Promise<ClaudeBlock[]> {
  const app = new Hono();
  app.post("/", (c) =>
    handler.handle(c, {
      model: `muse@${MODEL}`,
      max_tokens: 1024,
      stream: true,
      messages,
      tools: [
        {
          name: "Read",
          description: "Read a file",
          input_schema: { type: "object", properties: { file_path: { type: "string" } } },
        },
      ],
    })
  );
  const response = await app.request("http://localhost/", { method: "POST" });
  expect(response.status).toBe(200);
  return (await collectSseMessage(response, MODEL)).content;
}

/** The encrypted reasoning a request carries. */
function encryptedIn(input: ResponsesJson[]): unknown[] {
  return input.flatMap((item) => (item.encrypted_content ? [item.encrypted_content] : []));
}

/** Every function_call is directly followed by the output that answers it. */
function expectEveryCallAnswered(input: ResponsesJson[]): void {
  const calls = input.filter((item) => item.type === "function_call");
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(input[input.indexOf(call) + 1]).toMatchObject({
      type: "function_call_output",
      call_id: call.call_id,
    });
  }
}

const firstMessages = [{ role: "user", content: [{ type: "text", text: "Read the docs" }] }];

test("muse@ gets its reasoning, commentary note and call back in the order it sent them", async () => {
  answers = [muse, muse];
  const handler = museHandler();
  open.push(handler);
  const content = await send(handler, firstMessages);
  await send(handler, nextClaudeMessages(content));

  expect(requests.map((r) => r.path)).toEqual(["/muse", "/muse"]);
  const items = modelItems(requests[1].body.input);
  expect(items.map((item) => [item.type, item.phase])).toEqual([
    ["reasoning", undefined],
    ["message", "commentary"],
    ["function_call", undefined],
  ]);
  expect(items[1].content).toEqual([
    { type: "output_text", text: "Now I will read 01-overview.md." },
  ]);
});

test("another model of the same provider gets the note without phase and no encrypted reasoning", async () => {
  answers = [muse, muse];
  const first = museHandler();
  const second = museHandler("muse-spark-1.3");
  open.push(first, second);
  const content = await send(first, firstMessages);
  await send(second, nextClaudeMessages(content));

  expect(requests.map((r) => r.body.model)).toEqual([MODEL, "muse-spark-1.3"]);
  const items = modelItems(requests[1].body.input);
  expect(items.map((item) => item.type)).toEqual(["message", "function_call"]);
  expect(items.filter((item) => "phase" in item)).toEqual([]);
});

for (const [name, receiver, replayed] of [
  ["goes back to a handler for the model that was sent", OTHER_MODEL, true],
  ["does not go to a plain handler for the model that was replaced", MODEL, false],
] as const) {
  test(`with --model-params model=<other>, encrypted reasoning ${name}`, async () => {
    answers = [muse, muse];
    const replaced = museHandler(MODEL, { model: OTHER_MODEL });
    const plain = museHandler(receiver);
    open.push(replaced, plain);
    const content = await send(replaced, firstMessages);
    await send(plain, nextClaudeMessages(content));

    expect(requests.map((r) => r.body.model)).toEqual([OTHER_MODEL, receiver]);
    const { input } = requests[1].body;
    expect(encryptedIn(input)).toEqual(replayed ? ["ENCRYPTED_REASONING_PLACEHOLDER"] : []);
    expect(modelItems(input).filter((item) => "phase" in item)).toHaveLength(replayed ? 1 : 0);
    expectEveryCallAnswered(input);
  });
}

test("a --model-params model that is no name leaves the selected model as the origin", async () => {
  answers = [muse, muse];
  const unnamed = museHandler(MODEL, { model: "" });
  const plain = museHandler();
  open.push(unnamed, plain);
  const content = await send(unnamed, firstMessages);
  await send(plain, nextClaudeMessages(content));

  expect(encryptedIn(requests[1].body.input)).toEqual(["ENCRYPTED_REASONING_PLACEHOLDER"]);
});

test("a fallback to another host sends it the note and the call, but no phase and no encrypted reasoning", async () => {
  const missing = () =>
    Response.json({ error: { message: "model not found", type: "not_found" } }, { status: 404 });
  answers = [muse, missing, muse];
  const handler = new FallbackHandler([
    { name: "Muse Code", provider: "meta-muse-code", handler: museHandler() },
    { name: "Other Responses", provider: "other-responses", handler: otherHandler() },
  ]);
  open.push(handler);
  const content = await send(handler, firstMessages);
  await send(handler, nextClaudeMessages(content));

  expect(requests.map((r) => r.path)).toEqual(["/muse", "/muse", "/other"]);
  // The host that refused was sent its own reasoning.
  expect(encryptedIn(requests[1].body.input)).toEqual(["ENCRYPTED_REASONING_PLACEHOLDER"]);
  const { input } = requests[2].body;
  expect(JSON.stringify(input)).not.toContain("encrypted_content");
  const items = modelItems(input);
  expect(items.map((item) => item.type)).toEqual(["message", "function_call"]);
  expect(items[0].content).toEqual([
    { type: "output_text", text: "Now I will read 01-overview.md." },
  ]);
  expect(items.filter((item) => "phase" in item)).toEqual([]);
  expectEveryCallAnswered(input);
});

test("after a switch away and back each host gets only the reasoning it made", async () => {
  answers = [muse, other, muse];
  const first = museHandler();
  const second = otherHandler();
  open.push(first, second);
  const afterFirst = nextClaudeMessages(await send(first, firstMessages));
  const answer = await send(second, afterFirst);
  await send(first, [...afterFirst, ...nextClaudeMessages(answer).slice(1)]);

  expect(requests.map((r) => r.path)).toEqual(["/muse", "/other", "/muse"]);
  expect(encryptedIn(requests[1].body.input)).toEqual([]);
  const { input } = requests[2].body;
  expect(modelItems(input).map((item) => [item.type, item.phase])).toEqual([
    ["reasoning", undefined],
    ["message", "commentary"],
    ["function_call", undefined],
    ["message", undefined],
    ["function_call", undefined],
  ]);
  expect(encryptedIn(input)).toEqual(["ENCRYPTED_REASONING_PLACEHOLDER"]);
  expectEveryCallAnswered(input);
});

test("a final answer goes back with its phase in the next request of the conversation", async () => {
  const final = () =>
    new Response(sseBody(readCapture("codex-exec-turn2.sse")), {
      headers: { "content-type": "text/event-stream" },
    });
  answers = [final, final];
  const handler = otherHandler();
  open.push(handler);
  const content = await send(handler, firstMessages);
  await send(handler, [
    ...firstMessages,
    { role: "assistant", content },
    { role: "user", content: [{ type: "text", text: "Go on" }] },
  ]);

  expect(requests.map((r) => r.path)).toEqual(["/other", "/other"]);
  expect(modelItems(requests[1].body.input)).toEqual([
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: content.find((b) => b.type === "text")?.text }],
      phase: "final_answer",
    },
  ]);
});
