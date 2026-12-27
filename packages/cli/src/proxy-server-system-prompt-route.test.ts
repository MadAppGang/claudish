/**
 * #2010 — what each upstream receives as its system prompt, route-level.
 *
 * Claude Code sends `system` as three blocks: a billing line of its own, the
 * identity opener, then the harness text. Two texts of ours used to open the
 * prompt of every non-native request:
 *  - the billing block, emptied by the ingress strip and then written into the
 *    prompt as its own JSON (`{"type":"text","text":""}`);
 *  - "IMPORTANT: You are NOT Claude. …", prepended by `filterIdentity`.
 *
 * Every pin compares the WHOLE system text with `toBe`, never a substring: an
 * addition of any kind, by any layer, turns it red.
 *
 * Mutation proof (run before the PR):
 *  - the empty-text branch of `transformOpenAIToClaude` removed ⇒ S1 S2 S3 S5 red;
 *  - the prepended sentence put back in `filterIdentity` ⇒ S1 S5 S6 red;
 *  - the ingress strip applied to native traffic too ⇒ S4 red.
 *
 * Harness: ephemeral proxy port (#1702), fetch stub as the upstream (#604).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests } from "./fork/failover.js";
import { filterIdentity } from "./handlers/shared/format/identity-filter.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;

const BILLING = "x-anthropic-billing-header: cc_version=2.1.353.6d5; cc_entrypoint=claude-vscode;";
const OPENER =
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
const HARNESS = "You are an interactive agent.\n\n# Harness\n - Text you output is shown to the user.";
/** Claude Code's real `system` shape (captured 26/12, texts shortened). */
const CLIENT_SYSTEM = [
  { type: "text", text: BILLING },
  { type: "text", text: OPENER, cache_control: { type: "ephemeral", ttl: "1h" } },
  { type: "text", text: HARNESS, cache_control: { type: "ephemeral", ttl: "1h" } },
];
/** The opener as the OpenAI-shaped wires carry it: rewritten in place. */
const OPENER_REWRITTEN =
  "This is Claude Code, an AI-powered CLI tool for Claude, running within the Claude Agent SDK.";

/** Every variable that would move a request to another lane or edit its prompt. */
const sandboxKeys = (): string[] => [
  ...new Set([
    "OPENAI_CODEX_API_KEY",
    "OPENAI_CODEX_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_")),
  ]),
];
let savedEnv: Record<string, string | undefined> = {};
let proxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
/** The upstream request bodies, in order — THE instrument of this file. */
let upstream: { url: string; body: Record<string, unknown> }[] = [];

const sse = (frames: [string | null, unknown][]): Response =>
  new Response(
    frames
      .map(([event, data]) =>
        `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`
      )
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );

const anthropicAnswer = (): Response =>
  sse([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fake",
          type: "message",
          role: "assistant",
          content: [],
          model: "fake",
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);

const responsesAnswer = (): Response =>
  sse([
    [null, { type: "response.created", response: { id: "resp_fake" } }],
    [
      null,
      {
        type: "response.output_text.delta",
        item_id: "m",
        output_index: 0,
        content_index: 0,
        delta: "ok",
      },
    ],
    [
      null,
      {
        type: "response.completed",
        response: { id: "resp_fake", usage: { input_tokens: 5, output_tokens: 2 } },
      },
    ],
  ]);

const chatAnswer = (): Response => {
  const chunk = (delta: unknown, finish_reason: string | null) => ({
    id: "c",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake",
    choices: [{ index: 0, delta, finish_reason }],
  });
  return sse([
    [null, chunk({ role: "assistant", content: "ok" }, null)],
    [null, chunk({}, "stop")],
    [null, "[DONE]"],
  ]);
};

function answerFor(url: string): Response {
  if (url.endsWith("/responses")) return responsesAnswer();
  if (url.endsWith("/messages")) return anthropicAnswer();
  if (url.endsWith("/chat/completions")) return chatAnswer();
  throw new Error(`hermetic stub: unexpected call ${url}`);
}

function readBody(init?: RequestInit): Record<string, unknown> {
  const raw = init?.body;
  if (typeof raw === "string") return JSON.parse(raw);
  if (!(raw instanceof Uint8Array)) throw new Error("unreadable upstream body");
  const gzipped = new Headers(init?.headers).get("content-encoding") === "gzip";
  return JSON.parse(new TextDecoder().decode(gzipped ? Bun.gunzipSync(new Uint8Array(raw)) : raw));
}

/** The system text on whichever wire the upstream speaks. */
function systemOf(body: Record<string, unknown>): unknown {
  if ("instructions" in body) return body.instructions;
  if ("system" in body) return body.system;
  const messages = body.messages as { role: string; content: unknown }[];
  const system = messages.filter((m) => m.role === "system");
  expect(system.length).toBeLessThanOrEqual(1);
  return system[0]?.content;
}

/** Post one request and return the system text its single upstream call carried. */
async function served(
  model: string,
  system: unknown,
  headers: Record<string, string> = {}
): Promise<unknown> {
  const response = await realFetch(`http://127.0.0.1:${proxy?.port}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: true,
      system,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
  await response.text();
  expect(response.status).toBe(200);
  expect(upstream.length).toBe(1);
  return systemOf(upstream[0].body);
}

beforeEach(async () => {
  upstream = [];
  savedEnv = {};
  for (const key of sandboxKeys()) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.OPENAI_CODEX_API_KEY = "test-key";
  configBackup = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "oa-ep": {
          kind: "simple",
          url: "http://127.0.0.1:19981/oa/v1",
          format: "openai",
          apiKey: "test-key",
        },
        "an-ep": {
          kind: "complex",
          displayName: "Anthropic-shaped",
          transport: "anthropic",
          baseUrl: "http://127.0.0.1:19981/an",
          apiPath: "/v1/messages",
          streamFormat: "anthropic-sse",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const answer = answerFor(url);
    upstream.push({ url, body: readBody(init) });
    return answer;
  }) as typeof fetch;
  proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
  resetFailoverForTests({});
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
  await proxy?.shutdown();
  proxy = null;
  delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (configBackup === null) rmSync(REAL_CONFIG_PATH, { force: true });
  else writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
});

describe("#2010 — the system prompt an upstream receives is the client's, with nothing of ours in front", () => {
  test("S1: OpenAI-shaped — the billing block leaves no trace, the opener is rewritten in place", async () => {
    expect(await served("oa-ep@fake-model", CLIENT_SYSTEM)).toBe(`${OPENER_REWRITTEN}\n\n${HARNESS}`);
  }, 30_000);

  test("S2: Anthropic-shaped — the client's text, minus the billing block", async () => {
    expect(await served("an-ep@fake-model", CLIENT_SYSTEM)).toBe(`${OPENER}\n\n${HARNESS}`);
  }, 30_000);

  test("S3: Codex — `instructions` is the client's text, minus the billing block", async () => {
    expect(await served("cx@gpt-6.1-terra", CLIENT_SYSTEM)).toBe(`${OPENER}\n\n${HARNESS}`);
  }, 30_000);

  test("S4: native Anthropic — the three blocks arrive as the client sent them", async () => {
    const received = await served("claude-opus-5-6", CLIENT_SYSTEM, {
      authorization: `Bearer sk-ant-oat01-${"x".repeat(90)}`,
    });
    expect(received).toEqual(CLIENT_SYSTEM);
  }, 30_000);

  test("S5: a block the CLIENT sent empty is dropped too, and a block of another shape still goes through", async () => {
    const odd = { type: "note", value: 1 };
    const received = await served("oa-ep@fake-model", [
      { type: "text", text: "" },
      { type: "text", text: "Kept." },
      odd,
    ]);
    expect(received).toBe(`Kept.\n\n${JSON.stringify(odd)}`);
  }, 30_000);

  test("S6: filterIdentity rewrites and adds nothing — a prompt without markers comes back unchanged", () => {
    expect(filterIdentity(HARNESS)).toBe(HARNESS);
    expect(filterIdentity("")).toBe("");
  });

  test("S7: a dotted model version is rewritten whole, not cut at its decimal point", async () => {
    const line = (name: string) => `You are powered by ${name}. Assistant knowledge cutoff is June 2026.`;
    expect(await served("oa-ep@fake-model", line("the model named Haiku 5.5"))).toBe(
      line("an AI model")
    );
    expect(filterIdentity("You are powered by the model named Opus 5.5.</env>")).toBe(
      "You are powered by an AI model.</env>"
    );
    expect(filterIdentity("You are powered by the model named Opus.")).toBe(
      "You are powered by an AI model."
    );
    // #2012 review, note 1: the bound never crosses a line end. A name line
    // with no full stop is left alone — not eaten up to the NEXT line's full
    // stop (the mutant `[^\n]` → any character survived without this).
    const noStop =
      "You are powered by the model named Opus 5.5\nAssistant knowledge cutoff is June 2026.";
    expect(filterIdentity(noStop)).toBe(noStop);
  }, 30_000);
});
