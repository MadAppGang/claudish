import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resetFailoverForTests } from "./fork/failover.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// #2027 — a function tool's `strict` on the Codex Responses wire, read at route
// level on BOTH ingresses.
//
// Contract:
//  - T1 `/v1/messages`: a function tool leaves with `strict: false` and keeps
//    only `command` required — the Responses API otherwise normalizes an
//    absent `strict` to strict mode and Bash comes back with five required
//    fields, so the model fills in `run_in_background`;
//  - T2 `CLAUDISH_CODEX_TOOL_STRICT_FALSE=0`: the previous wire, no `strict` key;
//  - T3 `/v1/chat/completions`: a tool that carries its own `strict` keeps it.
//    The Anthropic shape has no `strict`, so the translated ingress used to lose
//    it and the default turned an explicitly strict tool into a lax one
//    (measured 27/12 on main, #2028 merged: `strict: false` on the wire);
//  - T4 the same ingress, a tool that carries none: the default, nothing else;
//  - T5 the same ingress under the switch at 0: no `strict` key, the client's
//    or the default;
//  - T6 what carries it between the two shapes reaches no wire: served by the
//    native lane, the request leaves for api.anthropic.com without a trace of
//    `strict`;
//  - T7 unstreamed, the wire is the same.
//
// No fixed port is claimed here (same contract as #1702): the proxy listens on
// an ephemeral port and every upstream is a fetch stub — nothing reaches a
// network. The harness follows proxy-server-system-prompt-route.test.ts.

const strictEnv = "CLAUDISH_CODEX_TOOL_STRICT_FALSE";
const configDir = join(homedir(), ".claudish");
const configPath = sandboxedHomePath(join(configDir, "config.json"));
const model = "cx@gpt-6.1-terra";
const CODEX_URL = "https://api.openai.com/v1/responses";
const NATIVE_URL = "https://api.anthropic.com/v1/messages";
/** An Anthropic-shaped credential, so the native lane lets the request leave (#296). */
const NATIVE_AUTH = { authorization: "Bearer sk-ant-api03-test-key" };
let backup: string | null = null;
let savedEnv: Record<string, string | undefined> = {};
let proxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
let upstream: Record<string, any>[] = [];
let nativeRaw = "";
const realFetch = globalThis.fetch;

function responsesSSE(): Response {
  const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(
    [
      frame({ type: "response.created", response: { id: "resp_fake" } }),
      frame({
        type: "response.output_text.delta",
        item_id: "m",
        output_index: 0,
        content_index: 0,
        delta: "ok",
      }),
      frame({
        type: "response.completed",
        response: { id: "resp_fake", usage: { input_tokens: 5, output_tokens: 2 } },
      }),
    ].join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

function anthropicSSE(): Response {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response(
    frame("message_start", {
      type: "message_start",
      message: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: "fake",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    }) +
      frame("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }) +
      frame("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "ok" },
      }) +
      frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
      frame("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      }) +
      frame("message_stop", { type: "message_stop" }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** Claude Code's Bash tool, in the shape `/v1/messages` receives. */
const bashSchema = {
  type: "object",
  properties: {
    command: { type: "string" },
    timeout: { type: "number" },
    description: { type: "string" },
    run_in_background: { type: "boolean" },
    dangerouslyDisableSandbox: { type: "boolean" },
  },
  required: ["command"],
};

async function post(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${proxy?.port}${path}`, {
    method: "POST",
    headers: {
      connection: "close",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function readResponse(response: Response): Promise<string> {
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(text).toContain("ok");
  return text;
}

/** The body the Responses endpoint received for one request. */
async function wireOf(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  await readResponse(await post(path, body));
  expect(upstream.length).toBe(1);
  return upstream[0];
}

/** `/v1/chat/completions` with one function tool, as a strict-mode client writes it. */
function chatBody(functionFields: Record<string, unknown>, id = model) {
  return {
    model: id,
    stream: true,
    messages: [{ role: "user", content: "say hi" }],
    tools: [
      {
        type: "function",
        function: {
          name: "Bash",
          description: "Run a command",
          parameters: bashSchema,
          ...functionFields,
        },
      },
    ],
  };
}

beforeEach(() => {
  upstream = [];
  nativeRaw = "";
  savedEnv = {};
  const keys = new Set([
    "OPENAI_CODEX_API_KEY",
    "OPENAI_CODEX_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_")),
  ]);
  for (const key of keys) {
    savedEnv[key] = process.env[key];
    // biome-ignore lint/performance/noDelete: the sandbox starts from UNSET — "" would be read as a value
    delete process.env[key];
  }
  process.env.OPENAI_CODEX_API_KEY = "test-key"; // the API-key wire: api.openai.com, stubbed
  backup = existsSync(configPath) ? readFileSync(configPath, "utf-8") : null;
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ customEndpoints: {} }), "utf-8");
  restoreFetch = installStubFetch(async (req) => {
    // The test NEVER touches api.openai.com or api.anthropic.com, credential or
    // not; anything but these two endpoints is a hermeticity failure, never a
    // real call. A body may leave gzipped (#909): read either form.
    const bytes = new Uint8Array(await req.arrayBuffer());
    const raw = (
      bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : Buffer.from(bytes)
    ).toString("utf-8");
    if (req.url === CODEX_URL) {
      upstream.push(JSON.parse(raw));
      return responsesSSE();
    }
    if (req.url === NATIVE_URL) {
      nativeRaw = raw;
      return anthropicSSE();
    }
    throw new Error(`hermetic stub: unexpected call ${req.url.split("/")[2]}`);
  });
});
afterEach(async () => {
  restoreFetch?.();
  restoreFetch = null;
  globalThis.fetch = realFetch;
  process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
  await proxy?.shutdown();
  proxy = null;
  // biome-ignore lint/performance/noDelete: a variable that was UNSET returns to UNSET
  delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      // biome-ignore lint/performance/noDelete: a variable that was UNSET returns to UNSET
      delete process.env[key];
    } else process.env[key] = value;
  }
  if (backup === null) rmSync(configPath, { force: true });
  else writeFileSync(configPath, backup, "utf-8");
});

const messagesBody = {
  model,
  max_tokens: 64,
  stream: true,
  messages: [{ role: "user", content: "say hi" }],
  tools: [{ name: "Bash", description: "Run a command", input_schema: bashSchema }],
};

describe("#2027 Responses function tools on the wire, both ingresses", () => {
  test("T1 /v1/messages: Bash leaves with strict false and only command required", async () => {
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const payload = await wireOf("/v1/messages", messagesBody);
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({
      type: "function",
      name: "Bash",
      strict: false,
      parameters: { required: ["command"] },
    });
    expect(Object.keys(payload.tools[0].parameters.properties)).toHaveLength(5);
  }, 30_000);

  test("T2 the switch at 0 restores the previous wire: no strict key", async () => {
    process.env[strictEnv] = "0";
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const payload = await wireOf("/v1/messages", messagesBody);
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({ type: "function", name: "Bash" });
    expect(payload.tools[0]).not.toHaveProperty("strict");
  }, 30_000);

  test("T3 /v1/chat/completions: a tool that carries its own strict keeps it", async () => {
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const payload = await wireOf("/v1/chat/completions", chatBody({ strict: true }));
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({ type: "function", name: "Bash", strict: true });
  }, 30_000);

  test("T4 /v1/chat/completions: a tool that carries none takes the default, nothing else", async () => {
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const payload = await wireOf("/v1/chat/completions", chatBody({}));
    expect(payload.tools).toEqual([
      {
        type: "function",
        name: "Bash",
        description: "Run a command",
        parameters: bashSchema,
        strict: false,
      },
    ]);
  }, 30_000);

  test("T5 /v1/chat/completions under the switch at 0: no strict key, the client's or the default", async () => {
    process.env[strictEnv] = "0";
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const carried = await wireOf("/v1/chat/completions", chatBody({ strict: true }));
    expect(carried.tools[0]).not.toHaveProperty("strict");
    upstream = [];
    const plain = await wireOf("/v1/chat/completions", chatBody({}));
    // The schema differs by design: a strict tool's is closed
    // (`additionalProperties: false`), as on every other wire.
    const withoutSchema = (tool: Record<string, unknown>) => ({ ...tool, parameters: null });
    expect(withoutSchema(plain.tools[0])).toEqual(withoutSchema(carried.tools[0]));
  }, 30_000);

  test("T7 the same, unstreamed: a JSON answer does not change the wire", async () => {
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    const response = await post("/v1/chat/completions", {
      ...chatBody({ strict: true }),
      stream: false,
    });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text).object).toBe("chat.completion");
    expect(upstream).toHaveLength(1);
    expect(upstream[0].tools[0]).toMatchObject({ type: "function", name: "Bash", strict: true });
  }, 30_000);

  test("T6 what carries it between the two shapes reaches no wire: native Anthropic", async () => {
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, {}, { quiet: true });
    resetFailoverForTests({});
    await readResponse(
      await post("/v1/chat/completions", chatBody({ strict: true }, "claude-sonnet-5"), NATIVE_AUTH)
    );
    expect(upstream).toEqual([]);
    expect(nativeRaw).toContain('"name":"Bash"');
    expect(nativeRaw).not.toContain("strict");
    expect(nativeRaw).not.toContain("clientOpenAITools");
  }, 30_000);
});
