/**
 * #2069 — the output cap that leaves for the provider when a
 * `/v1/chat/completions` request sends none.
 *
 * Symptom (the issue's own reading of the hub ledger, 24/12 → 28/12 12:20Z —
 * quoted, not re-measured here): the ingress wrote `max_tokens: 4096` for every
 * such request, and 113 of 3 217 answers of a bot (3.5 %) came back cut on
 * `stop_reason: max_tokens`. On the OpenAI wire an absent cap means "up to the
 * model's limit"; the Anthropic shape requires the field, and the placeholder
 * that filled it had become the cut.
 *
 * Route-level like proxy-server-openai-ingress-response-format.test.ts: the
 * REAL routes on a loopback port, endpoints registered through the real loader,
 * and the number read in the OUTBOUND body at the intercepted proxy→upstream
 * leg — never from the converter's return value.
 *
 * Mutation proofs (each run against this file, 28/12, restore verified by
 * sha256):
 *  - m1: put 4096 back as the ingress default ⇒ 8 fail / 1 pass — R1, R2, R3,
 *    R5, R6, R7, R8, R9 red with 4096 on the wire (R9 red on its `low` rung,
 *    8001 on the wire); R4 stays green, a client cap is not the ingress's to
 *    touch.
 *  - m2: remove the #431 `maxOutputTokens` clamp (composed-handler step 4) ⇒
 *    R2 red (16384 on the wire) and R4's declared-limit line red (64000).
 *  - m3: remove the #441 `contextLimit` clamp ⇒ R3 red (16384 on the wire).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

const ENGINE_BASE = "http://127.0.0.1:14995"; // fake engine (prefix-intercepted, never bound)
const NATIVE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
/** An Anthropic-shaped credential, so the native lane lets the request leave (#296). */
const NATIVE_AUTH = { authorization: "Bearer sk-ant-api03-test-key" };

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-client-attribution.test.ts (#682),
// plus the #2069 knob: a host value must neither lean on nor leak into a pin.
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
  "CLAUDISH_OPENAI_INGRESS_MAX_TOKENS",
  "CLAUDISH_EXACT_COUNT",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
let proxyPort = 0;
const realFetch = globalThis.fetch;

interface Hit {
  url: string;
  body: Record<string, any>;
  raw: string;
}
let hits: Hit[] = [];
/** The engine's tokenizer probe, if any — answered 404 (no tokenizer at that root). */
let tokenizeProbes: string[] = [];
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
  tokenizeProbes = [];
  answers = {};
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  resetFailoverForTests({});
  setRoleNominalResolver(() => undefined);
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input?.href ?? "");
    const intercepted = url.startsWith(ENGINE_BASE) || url.startsWith("https://api.anthropic.com/");
    if (!intercepted) return realFetch(input, init);
    if (url.endsWith("/tokenize") || url.includes("/tokenize?")) {
      // The #674 exact-count probe: this engine has no tokenizer route.
      tokenizeProbes.push(url);
      return new Response("not found", { status: 404 });
    }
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
    return url.includes("/v1/messages")
      ? body.stream === true
        ? anthropicAnswer()
        : anthropicJsonAnswer()
      : openaiAnswer();
  }) as typeof fetch;
});

afterEach(async () => {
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

const simple = (
  path: string,
  format: "openai" | "anthropic",
  extra: Record<string, unknown> = {}
) => ({
  kind: "simple",
  url: `${ENGINE_BASE}/${path}/v1`,
  format,
  apiKey: "test-key",
  ...extra,
});

/** No bound declared: nothing downstream stands between the default and the wire. */
const MODEL = "mt-vllm@swift-1.5-27b";
/** A limit the proxy KNOWS: the endpoint's own declared output cap (#431). */
const CAPPED = "mt-cap@swift-1.5-27b";
/** A declared window: the bound is the room left after the prompt (#441). */
const WINDOWED = "mt-ctx@swift-1.5-27b";
const ANTHROPIC_WIRE = "mt-anth@swift-1.5-27b";

async function up(): Promise<void> {
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "mt-vllm": simple("vllm", "openai"),
        "mt-cap": simple("cap", "openai", { maxOutputTokens: 8192 }),
        "mt-ctx": simple("ctx", "openai", { contextLimit: 262_144 }),
        // The anthropic transport appends `/v1/messages` to the base itself.
        "mt-anth": {
          kind: "simple",
          url: `${ENGINE_BASE}/anth`,
          format: "anthropic",
          apiKey: "test-key",
        },
      },
    }),
    "utf-8"
  );
  activeProxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
    quiet: true,
  });
  proxyPort = activeProxy.port;
}

const send = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  realFetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close", ...headers },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: "say hi" }],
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

/** The output cap an upstream body carries, under either OpenAI spelling. */
const capOf = (body: Record<string, any>): number | undefined =>
  body.max_tokens ?? body.max_completion_tokens;

describe("#2069 — a /v1/chat/completions request that sends no cap: the number that leaves", () => {
  test("R1: nothing bounds the request — 16384 leaves for the provider, not 4096", async () => {
    await up();
    const { url, body } = await wireFor({ model: MODEL });
    expect(url).toBe(`${ENGINE_BASE}/vllm/v1/chat/completions`);
    expect(capOf(body)).toBe(16_384);
    expect(body.max_completion_tokens).toBeUndefined();
  }, 30_000);

  test("R2: a limit the proxy knows — the endpoint's declared maxOutputTokens (8192) leaves", async () => {
    await up();
    const { body } = await wireFor({ model: CAPPED });
    expect(capOf(body)).toBe(8_192);
  }, 30_000);

  test("R3: a declared window and a long prompt — the remainder of the window leaves", async () => {
    await up();
    // The RX95 compaction shape: 999 400 chars → ~249 880 tokens (the house /4
    // estimate) against a 262 144 window; 262144 − est − max(2048, est/64)
    // lands at 8353 (measured 28/12, three identical runs). The bounds leave
    // room for the envelope JSON's exact size (model id, metadata…).
    const longPrompt = "y".repeat(999_400);
    const { body } = await wireFor({
      model: WINDOWED,
      messages: [{ role: "user", content: longPrompt }],
    });
    const shipped = capOf(body);
    expect(shipped).toBeGreaterThan(7_500);
    expect(shipped).toBeLessThanOrEqual(8_400);
    expect(shipped).toBeLessThan(16_384); // actually clamped, from the new default

    // Same endpoint, a short prompt: the whole default fits — nothing to clamp.
    const short = await wireFor({ model: WINDOWED });
    expect(capOf(short.body)).toBe(16_384);

    // An endpoint that declares NO window ships the default verbatim (#441 is
    // inert when absent): the long prompt is the caller's — and the engine's —
    // to judge, exactly as a client-sent 16384 always was.
    const unbounded = await wireFor({
      model: MODEL,
      messages: [{ role: "user", content: longPrompt }],
    });
    expect(capOf(unbounded.body)).toBe(16_384);
  }, 30_000);

  test("R4: a client cap is never touched — and an endpoint's declared limit still bounds it (#431)", async () => {
    await up();
    expect(capOf((await wireFor({ model: CAPPED, max_tokens: 1500 })).body)).toBe(1_500);
    expect(capOf((await wireFor({ model: MODEL, max_tokens: 64000 })).body)).toBe(64_000);
    const completion = await wireFor({ model: MODEL, max_completion_tokens: 777 });
    expect(capOf(completion.body)).toBe(777);
    expect(completion.body.max_completion_tokens).toBeUndefined();
    // Above the endpoint's declared limit, the endpoint's clamp applies — to a
    // client cap and to the default alike; that is #431, not the ingress.
    expect(capOf((await wireFor({ model: CAPPED, max_tokens: 64000 })).body)).toBe(8_192);
  }, 30_000);

  test("R5: an Anthropic-wire endpoint carries the same number", async () => {
    await up();
    const { url, body } = await wireFor({ model: ANTHROPIC_WIRE });
    expect(url).toBe(`${ENGINE_BASE}/anth/v1/messages`);
    expect(body.max_tokens).toBe(16_384);
  }, 30_000);

  test("R6: streamed and not streamed — the same number", async () => {
    await up();
    for (const stream of [true, false]) {
      const { body } = await wireFor({ model: MODEL, stream });
      expect(capOf(body)).toBe(16_384);
    }
  }, 30_000);

  test("R7: the knob restores the earlier number, read per request (same proxy)", async () => {
    await up();
    process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS = "4096";
    expect(capOf((await wireFor({ model: MODEL })).body)).toBe(4_096);
    expect(capOf((await wireFor({ model: CAPPED })).body)).toBe(4_096);
    process.env.CLAUDISH_OPENAI_INGRESS_MAX_TOKENS = "";
    expect(capOf((await wireFor({ model: MODEL })).body)).toBe(16_384);
  }, 30_000);

  test("R8: the native Anthropic lane carries the same number — no clamp stands behind it", async () => {
    await up();
    for (const stream of [true, false]) {
      const { url, body } = await wireFor({ model: "claude-sonnet-5", stream }, NATIVE_AUTH);
      expect(url).toBe(NATIVE_MESSAGES_URL);
      expect(body.max_tokens).toBe(16_384);
    }
  }, 30_000);

  test("R9: the #435 effort mapping beside the new number — 'high' raises the cap by one, 'low' leaves it", async () => {
    await up();
    const high = await wireFor({ model: "claude-sonnet-5", reasoning_effort: "high" }, NATIVE_AUTH);
    expect(high.body.max_tokens).toBe(32_001);
    expect(high.body.thinking).toEqual({ type: "enabled", budget_tokens: 32_000 });
    const low = await wireFor({ model: "claude-sonnet-5", reasoning_effort: "low" }, NATIVE_AUTH);
    expect(low.body.max_tokens).toBe(16_384);
    expect(low.body.thinking).toEqual({ type: "enabled", budget_tokens: 8_000 });
  }, 30_000);
});
