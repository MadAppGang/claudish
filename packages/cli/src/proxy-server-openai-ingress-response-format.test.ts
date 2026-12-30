/**
 * #1993 — the client's `response_format` on `/v1/chat/completions` reaches a
 * CUSTOM openai-sse endpoint verbatim; every other serving lane does not get it
 * and says so in one console line.
 *
 * Measured symptom (25/12, hub, swift-1.5-27b): nine `json_schema` calls, nine
 * answers in free text — the converter never read the field and logged nothing.
 *
 * Route-level like proxy-server-openai-ingress-reasoning-effort.test.ts: the
 * REAL routes on a loopback port, endpoints registered through the real loader,
 * the OUTBOUND body read at the intercepted proxy→upstream leg.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { createRelayState } from "./fork/server/relay.js";
import { convertOpenAIRequestToAnthropic } from "./handlers/shared/format/openai-request-to-anthropic.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const ENGINE_BASE = "http://127.0.0.1:14993"; // fake engine (prefix-intercepted, never bound)
const HUB_BASE = "http://127.0.0.1:14994"; // fake hub (prefix-intercepted, never bound)
const BUILTIN_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";
const NATIVE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
/** An Anthropic-shaped credential, so the native lane lets the request leave (#296). */
const NATIVE_AUTH = { authorization: "Bearer sk-ant-api03-test-key" };

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-client-attribution.test.ts (#682).
const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
let proxyPort = 0;
const realFetch = globalThis.fetch;
const realConsoleLog = console.log.bind(console);
let consoleLines: string[] = [];

interface Hit {
  url: string;
  body: Record<string, any>;
  raw: string;
}
let hits: Hit[] = [];
/** Per-test override, keyed by a URL fragment. */
let answers: Record<string, () => Response> = {};

const chunk = (delta: unknown, finish: string | null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-e", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const sseResponse = (text: string) =>
  new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });

const openaiAnswer = () =>
  sseResponse(
    `${chunk({ role: "assistant", content: "SERVED" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`
  );

function anthropicAnswer(): Response {
  const frame = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return sseResponse(
    frame("message_start", {
      type: "message_start",
      message: {
        id: "msg_e",
        type: "message",
        role: "assistant",
        model: "fake",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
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
        delta: { type: "text_delta", text: "SERVED" },
      }) +
      frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
      frame("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 6 },
      }) +
      frame("message_stop", { type: "message_stop" })
  );
}

/** Anthropic's answer to a request that did not ask for a stream. */
const anthropicJsonAnswer = () =>
  new Response(
    JSON.stringify({
      id: "msg_e",
      type: "message",
      role: "assistant",
      model: "fake",
      content: [{ type: "text", text: "SERVED" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 6 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

/** The relay may gzip what it forwards; read either form. */
function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  const bytes = Buffer.from(body as Uint8Array);
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf-8");
}

beforeEach(() => {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  hits = [];
  answers = {};
  consoleLines = [];
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input?.href ?? "");
    const intercepted =
      url.startsWith(ENGINE_BASE) ||
      url.startsWith(HUB_BASE) ||
      url.startsWith("https://api.openai.com/") ||
      // the native lane: intercepted here, never the network
      url.startsWith("https://api.anthropic.com/");
    if (!intercepted) return realFetch(input, init);
    const raw = bodyText(init?.body ?? "");
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // kept verbatim in `raw`
    }
    hits.push({ url, body, raw });
    const override = Object.entries(answers).find(([fragment]) => url.includes(fragment));
    if (override) return override[1]();
    return url.includes("/v1/messages") ? anthropicAnswer() : openaiAnswer();
  }) as typeof fetch;
  console.log = ((...args: any[]) => {
    consoleLines.push(args.map(String).join(" "));
    realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
});

const simple = (path: string, format: "openai" | "anthropic") => ({
  kind: "simple",
  url: `${ENGINE_BASE}/${path}/v1`,
  format,
  apiKey: "test-key",
});

async function spin(
  customEndpoints: Record<string, unknown>,
  extra: { modelMap?: Record<string, string>; relayUpstream?: string } = {}
): Promise<void> {
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({ customEndpoints }), "utf-8");
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, extra.modelMap, {
    quiet: true,
    ...(extra.relayUpstream ? { relay: createRelayState({ upstream: extra.relayUpstream }) } : {}),
  });
  proxyPort = activeProxy.port;
}

const spinEngine = () => spin({ "rf-vllm": simple("oa", "openai") });
const MODEL = "rf-vllm@swift-1.5-27b";

const send = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  realFetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close", ...headers },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: "give me JSON" }],
      ...body,
    }),
  });

async function post(
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  const res = await send(body, headers);
  const text = await res.text();
  expect(res.status).toBe(200);
  expect(text).toContain("SERVED");
  return res;
}

/** One request, one upstream call: its body. */
async function wireFor(
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Hit> {
  hits = [];
  await post(body, headers);
  expect(hits.length).toBe(1);
  return hits[0];
}

const formatLines = () => consoleLines.filter((l) => l.includes("[ResponseFormat]"));

const SCHEMA_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "verdict",
    strict: true,
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" }, reason: { type: "string" } },
      required: ["ok", "reason"],
      additionalProperties: false,
    },
  },
};

describe("#1993 — response_format reaches a custom endpoint on the OpenAI wire", () => {
  test("json_schema is written back verbatim, streamed and not streamed", async () => {
    await spinEngine();
    for (const stream of [true, false]) {
      const { body } = await wireFor({ stream, response_format: SCHEMA_FORMAT });
      expect(body.response_format).toEqual(SCHEMA_FORMAT);
    }
    expect(formatLines()).toEqual([]);
  }, 30_000);

  test("json_object and text are written back too", async () => {
    await spinEngine();
    for (const type of ["json_object", "text"]) {
      const { body } = await wireFor({ response_format: { type } });
      expect(body.response_format).toEqual({ type });
    }
  }, 30_000);

  // #1999: the hub answered free text on 3/3 calls of this shape. This pins
  // what leaves the proxy for it, so the layer is named on a fact.
  test("tools + tool_choice none + response_format: all three reach the engine", async () => {
    await spinEngine();
    const parameters = {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    };
    const tools = [
      { type: "function", function: { name: "get_weather", description: "weather", parameters } },
    ];
    for (const stream of [true, false]) {
      const { body } = await wireFor({
        stream,
        tools,
        tool_choice: "none",
        response_format: SCHEMA_FORMAT,
      });
      expect(body.response_format).toEqual(SCHEMA_FORMAT);
      expect(body.tool_choice).toBe("none");
      expect(body.tools).toEqual(tools);
    }
    expect(formatLines()).toEqual([]);
  }, 30_000);

  test("a litellm endpoint is on the lane too", async () => {
    await spin({
      "rf-ll": {
        kind: "complex",
        displayName: "ll",
        transport: "litellm",
        baseUrl: `${ENGINE_BASE}/ll`,
        apiKey: "test-key",
      },
    });
    hits = [];
    await post({ model: "rf-ll@some-model", response_format: SCHEMA_FORMAT });
    const chat = hits.filter((h) => h.url.includes("/chat/completions"));
    expect(chat.length).toBe(1);
    expect(chat[0].body.response_format).toEqual(SCHEMA_FORMAT);
    expect(formatLines()).toEqual([]);
  }, 30_000);

  test("a strict-schema endpoint (omitReasoningContent) receives it: a standard OpenAI field", async () => {
    await spin({
      "rf-strict": {
        kind: "complex",
        displayName: "strict",
        transport: "openai",
        baseUrl: `${ENGINE_BASE}/oa/v1`,
        apiKey: "test-key",
        omitReasoningContent: true,
      },
    });
    const { body } = await wireFor({
      model: "rf-strict@some-model",
      response_format: SCHEMA_FORMAT,
    });
    expect(body.response_format).toEqual(SCHEMA_FORMAT);
  }, 30_000);

  test("the converted (Anthropic) body keeps today's shape: it carries nothing of the field", () => {
    const converted = convertOpenAIRequestToAnthropic({
      model: MODEL,
      messages: [{ role: "user", content: "hi" }],
      response_format: SCHEMA_FORMAT,
    } as any);
    expect(JSON.stringify(converted)).not.toContain("response_format");
    expect(JSON.stringify(converted)).not.toContain("json_schema");
  });

  test("any other shape is dropped with one log line, and the wire bytes are those without the field", async () => {
    await spinEngine();
    const baseline = (await wireFor({})).raw;
    const refused = ["json_object", { type: "xml" }, { json_schema: {} }, ["json_object"], 1];
    for (const bad of [...refused, false, 0, ""]) {
      consoleLines = [];
      const { body, raw } = await wireFor({ response_format: bad });
      expect(body.response_format).toBeUndefined();
      expect(raw).toBe(baseline);
      expect(formatLines().length).toBe(1);
      expect(formatLines()[0]).toContain("response_format dropped");
      // #1999: the line names the JS type of the value, never its content.
      // An object also names the JS type of its `type` field (`object, type:
      // string`) - still no character of the client's value.
      const isPlainObject = typeof bad === "object" && bad !== null && !Array.isArray(bad);
      const expected = isPlainObject
        ? `(got object, type: ${typeof (bad as { type?: unknown }).type})`
        : `(got ${typeof bad})`;
      expect(formatLines()[0]).toContain(expected);
    }
    consoleLines = [];
    await wireFor({ response_format: { type: "client-text-7f3a" } });
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).not.toContain("client-text-7f3a");
    // #1999: the shape of a malformed value is readable without its content.
    expect(formatLines()[0]).toContain("(got object, type: string)");
  }, 30_000);

  test("absent or null: nothing written, nothing logged", async () => {
    await spinEngine();
    for (const body of [{}, { response_format: null }]) {
      const hit = await wireFor(body);
      expect(hit.raw).not.toContain("response_format");
    }
    expect(formatLines()).toEqual([]);
  }, 30_000);
});

describe("#1993 — every other serving lane: not sent, and said", () => {
  test("an anthropic-wire endpoint receives nothing of it; one line names the field and the wire", async () => {
    await spin({ "rf-anth": simple("an", "anthropic") });
    const { raw } = await wireFor({
      model: "rf-anth@swift-1.5-27b",
      response_format: SCHEMA_FORMAT,
    });
    expect(raw).not.toContain("response_format");
    expect(raw).not.toContain("json_schema");
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).toContain("response_format not sent");
    expect(formatLines()[0]).toContain("wire anthropic-sse");
    // #1999: one line per attempt, so it must not read as the request's outcome.
    expect(formatLines()[0]).toContain("this attempt goes without it");
  }, 30_000);

  test("a BUILT-IN openai-sse provider is not a custom endpoint: same bytes as without the field", async () => {
    process.env.OPENAI_API_KEY = "test-openai-key";
    await spin({});
    const without = await wireFor({ model: "oai@gpt-4o" });
    const withField = await wireFor({ model: "oai@gpt-4o", response_format: SCHEMA_FORMAT });
    expect(withField.url).toBe(BUILTIN_CHAT_COMPLETIONS_URL);
    expect(withField.raw).toBe(without.raw);
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).toContain("wire openai-sse");
  }, 30_000);

  test("a custom openai transport whose declared wire is Anthropic receives nothing", async () => {
    answers["/agg/"] = anthropicAnswer;
    await spin({
      "rf-agg": {
        kind: "complex",
        displayName: "agg-anthropic",
        transport: "openai",
        baseUrl: `${ENGINE_BASE}/agg/v1`,
        apiKey: "test-key",
        streamFormat: "anthropic-sse",
      },
    });
    const { raw } = await wireFor({ model: "rf-agg@some-model", response_format: SCHEMA_FORMAT });
    expect(raw).not.toContain("response_format");
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).toContain("wire anthropic-sse");
  }, 30_000);

  test("the native Anthropic lane says it too, streamed and not (a claude-* id)", async () => {
    await spin({});
    answers["api.anthropic.com"] = () =>
      hits[hits.length - 1].body.stream === true ? anthropicAnswer() : anthropicJsonAnswer();
    for (const stream of [true, false]) {
      consoleLines = [];
      const { url, raw } = await wireFor(
        { model: "claude-sonnet-5", stream, response_format: SCHEMA_FORMAT },
        NATIVE_AUTH
      );
      expect(url).toBe(NATIVE_MESSAGES_URL);
      expect(raw).not.toContain("response_format");
      expect(raw).not.toContain("json_schema");
      expect(formatLines().length).toBe(1);
      expect(formatLines()[0]).toContain("response_format not sent to native Anthropic");
    }
    consoleLines = [];
    await wireFor({ model: "claude-sonnet-5" }, NATIVE_AUTH);
    expect(formatLines()).toEqual([]);
  }, 30_000);

  test("a refused native attempt says it, and the custom step that takes over carries the field", async () => {
    answers["api.anthropic.com"] = () =>
      new Response(
        JSON.stringify({ type: "error", error: { type: "billing_error", message: "no credit" } }),
        { status: 402, headers: { "content-type": "application/json" } }
      );
    await spin({ "rf-step": simple("s0", "openai") }, { modelMap: { sonnet: "claude-sonnet-5" } });
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "rf-step@fake-s0",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    setRoleNominalResolver((r) => (r === "sonnet" ? "claude-sonnet-5" : undefined));

    await post({ model: "claude-sonnet-5", response_format: SCHEMA_FORMAT }, NATIVE_AUTH);

    const native = hits.filter((h) => h.url === NATIVE_MESSAGES_URL);
    const step = hits.filter((h) => h.url.includes("/s0/"));
    expect(native.length).toBe(1);
    expect(step.length).toBe(1);
    expect(native[0].raw).not.toContain("response_format");
    expect(step[0].body.response_format).toEqual(SCHEMA_FORMAT);
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).toContain("native Anthropic");
  }, 30_000);

  test("a custom openai transport declaring a third wire receives nothing: Gemini, Codex Responses", async () => {
    const declaring = (path: string, streamFormat: string) => ({
      kind: "complex",
      displayName: path,
      transport: "openai",
      baseUrl: `${ENGINE_BASE}/${path}/v1`,
      apiKey: "test-key",
      streamFormat,
    });
    await spin({
      "rf-gem": declaring("gem", "gemini-sse"),
      "rf-resp": declaring("resp", "openai-responses-sse"),
    });
    for (const [model, wire] of [
      ["rf-gem@some-model", "gemini-sse"],
      ["rf-resp@some-model", "openai-responses-sse"],
    ]) {
      hits = [];
      consoleLines = [];
      // The fake engine answers Chat Completions, which these parsers do not
      // read: only the outbound leg is under test.
      await (await send({ model, response_format: SCHEMA_FORMAT })).text();
      expect(hits.length).toBeGreaterThan(0);
      for (const hit of hits) expect(hit.raw).not.toContain("response_format");
      expect(formatLines().length).toBeGreaterThan(0);
      for (const line of formatLines()) expect(line).toContain(`wire ${wire}`);
    }
  }, 30_000);

  test("cascade walk: the engine attempt carries it, the Anthropic-wire step does not", async () => {
    answers["/nm/"] = () =>
      new Response(
        JSON.stringify({ detail: "Check your subscription on https://example.invalid/sub" }),
        { status: 402, headers: { "content-type": "application/json" } }
      );
    await spin(
      { "rf-nom": simple("nm", "openai"), "rf-step": simple("s0", "anthropic") },
      { modelMap: { sonnet: "rf-nom@fake-nom" } }
    );
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "rf-step@fake-s0",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    setRoleNominalResolver((r) => (r === "sonnet" ? "rf-nom@fake-nom" : undefined));

    await post({ model: "claude-sonnet-5", response_format: SCHEMA_FORMAT });

    const nominal = hits.filter((h) => h.url.includes("/nm/"));
    const step = hits.filter((h) => h.url.includes("/s0/"));
    expect(nominal.length).toBe(1);
    expect(step.length).toBe(1);
    expect(nominal[0].body.response_format).toEqual(SCHEMA_FORMAT);
    expect(step[0].raw).not.toContain("response_format");
    expect(formatLines().length).toBe(1);
    expect(formatLines()[0]).toContain("wire anthropic-sse");
  }, 30_000);
});

describe("#1993 — the relay forwards the raw body: a sidecar needs nothing", () => {
  test("a NOMINAL sidecar forwards response_format untouched to the hub's same route", async () => {
    await spin({}, { relayUpstream: HUB_BASE });
    answers[HUB_BASE] = openaiAnswer;
    const hit = await wireFor({ response_format: SCHEMA_FORMAT });
    expect(hit.url).toBe(`${HUB_BASE}/v1/chat/completions`);
    expect(hit.body.response_format).toEqual(SCHEMA_FORMAT);
  }, 30_000);
});

describe("#2011 — deferred references on the messages route", () => {
  const reference = (tool_name: string) => ({ type: "tool_reference", tool_name });
  const messages = [
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }] },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: [{ type: "text", text: "found" }, reference("CronList"), reference("Missing")],
        },
      ],
    },
  ];
  const tools = [
    { name: "CronList", description: "list", input_schema: { type: "object", properties: {} } },
  ];
  async function sendMessages(
    model: string,
    headers: Record<string, string> = {},
    inputMessages: unknown = messages,
    inputTools: unknown = tools
  ) {
    hits = [];
    const res = await realFetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close", ...headers },
      body: JSON.stringify({
        model,
        max_tokens: 64,
        stream: true,
        messages: inputMessages,
        tools: inputTools,
      }),
    });
    await res.text();
    expect(res.status).toBe(200);
    expect(hits.length).toBe(1);
    return hits[0].body;
  }
  for (const format of ["anthropic", "openai"] as const) {
    test(`${format} upstream gets declared and undeclared sentences alongside text`, async () => {
      await spin({ "ref-ep": simple(format === "anthropic" ? "anthropic" : "oa", format) });
      const wire = await sendMessages("ref-ep@fake-model");
      const serialized = JSON.stringify(wire.messages);
      expect(serialized).toContain("found");
      expect(serialized).toContain("Loaded: CronList. It is in your tool list now.");
      expect(serialized).toContain("Not loaded: Missing. It is not in your tool list.");
      expect(serialized).not.toContain("tool_reference");
      expect(serialized).not.toContain("unsupported tool references omitted");
    }, 30_000);
  }
  test("OpenAI cap: references name only tools surviving the 128-tool slice", async () => {
    await spin({ "ref-ep": simple("oa", "openai") });
    const many = Array.from({ length: 129 }, (_, i) => ({
      name: i === 128 ? "CronList" : `tool_${i}`,
      description: "test",
      input_schema: { type: "object", properties: {} },
    }));
    const history = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [reference("tool_127"), reference("CronList")],
          },
        ],
      },
    ];
    const wire = await sendMessages("ref-ep@fake-model", {}, history, many);
    expect(wire.tools).toHaveLength(128);
    const serialized = JSON.stringify(wire.messages);
    expect(serialized).toContain("Loaded: tool_127. It is in your tool list now.");
    expect(serialized).toContain("Not loaded: CronList. It is not in your tool list.");
    expect(JSON.stringify(wire.tools)).not.toContain("CronList");
  }, 30_000);
  test("an invalid nameless pointer still produces nonempty Anthropic result text", async () => {
    await spin({ "ref-ep": simple("anthropic", "anthropic") });
    const invalid = [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference" }] },
        ],
      },
    ];
    const wire = await sendMessages("ref-ep@fake-model", {}, invalid);
    expect(wire.messages[0].content[0].content).toEqual([
      { type: "text", text: "[unsupported tool references omitted]" },
    ]);
  }, 30_000);
  test("native Anthropic receives the original references unchanged", async () => {
    await spin({});
    const wire = await sendMessages("claude-sonnet-5", NATIVE_AUTH);
    expect(wire.messages).toEqual(messages);
  }, 30_000);
});
