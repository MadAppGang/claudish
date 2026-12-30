/**
 * #1697 (grain A), PIN 2 — the ledger's usage is the terminal usage the client
 * received, on EVERY parser lane.
 *
 * The oracle here is the EMITTED wire, not the fixture: each test reads the SSE
 * bytes the parser handed to the client, collects every usage block the frames
 * carry (`message_start` → `.message.usage`, `message_delta` → `.usage`), and
 * applies the reader's coherent-triple rule to THAT text. The ledger line must
 * agree — which is what makes a ledger table and a capture table reconcile by
 * construction (grain C).
 *
 * Lanes: `openai-sse`, `anthropic-sse`, `openai-responses-sse`, `gemini-sse`,
 * `ollama-jsonl`, and the NATIVE passthrough (`NativeHandler`'s pump, driven
 * through a fetch stub — no credential, no network; template:
 * native-handler-sse-capture.test.ts). One lane, one pin: a parser that stops
 * handing its frames to the capture (`cap.usageFrame`) loses ITS pin only.
 *
 * Plus the join key: a parser is handed the request number through
 * `keyedRequestNumberFor` only. An UNKEYED context (no logged request object)
 * must write an orphan line — never borrow the latest request's number, which
 * is what `requestNumberFor`'s marker fallback would hand it.
 *
 * Mutation discipline (measured in the pass; each mutant's pins died by name):
 *  - `UsageAccumulator.block()` reading `input_tokens` alone (cache counters
 *    forced to 0) ⇒ the usage-rule pins in `usage-ledger.test.ts` go RED; a
 *    lane's split pin dies when THAT lane's tap is removed (cache_read 900 on
 *    the openai wire, 95312 on the Codex wire);
 *  - a parser passed `ledgerReqN: requestNumberFor(c.req)` ⇒ this file's
 *    join-key test goes RED (the orphan line carries the live request's number
 *    and identity, and the live request's own end point is then orphaned).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { assignRequestNumber, requestNumberFor } from "../../../fork/middleware/request-logger.js";
import {
  type LedgerIdentity,
  __resetUsageLedger,
  __usageLedgerIdle,
  answeredRequest,
  beginAttempt,
  producedResponse,
  retainIdentity,
} from "../../../fork/usage-ledger.js";
import { installStubFetch } from "../../../test-support/stub-fetch.js";
import { NativeHandler } from "../../native-handler.js";
import { setRelayModeSnapshot } from "../relay-mode-snapshot.js";
import { __resetCaptureDirMemo } from "../response-capture.js";
import { createAnthropicPassthroughStream } from "./anthropic-sse.js";
import { createGeminiSseStream } from "./gemini-sse.js";
import { createOllamaJsonlStream } from "./ollama-jsonl.js";
import { createResponsesStreamHandler } from "./openai-responses-sse.js";
import { createStreamingResponseHandler } from "./openai-sse.js";

const LEDGER_DIR = join(tmpdir(), `claudish-ledger-parsers-${process.pid}`);
const ENV_KEYS = [
  "CLAUDISH_USAGE_LEDGER",
  "CLAUDISH_USAGE_LEDGER_DIR",
  "CLAUDISH_CAPTURE_DIR",
] as const;
const savedEnv: Record<string, string | undefined> = {};

async function waitIdle(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!__usageLedgerIdle() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(__usageLedgerIdle()).toBe(true);
}

function ledgerLines(): Record<string, unknown>[] {
  let files: string[] = [];
  try {
    files = readdirSync(LEDGER_DIR).filter((f) => f.startsWith("usage-"));
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const f of files) {
    for (const raw of readFileSync(join(LEDGER_DIR, f), "utf8").split("\n")) {
      if (raw.length > 0) out.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return out;
}

interface MockContext {
  req: { raw?: Request };
  json: (body: unknown, status?: number) => Response;
  body: (stream: ReadableStream, init?: ResponseInit) => Response;
}

/** A parser's view of the request. Without `raw` it is UNKEYED (no logged request). */
function mockContext(raw?: Request): Context {
  const ctx: MockContext = {
    req: raw ? { raw } : {},
    json: (body, status) =>
      new Response(JSON.stringify(body), {
        status: status ?? 200,
        headers: { "content-type": "application/json" },
      }),
    body: (stream, init) => new Response(stream, init),
  };
  return ctx as unknown as Context;
}

/**
 * Ingestion, the way `logRequest` + the cascade loop do it: the request
 * number is keyed to the REQUEST OBJECT (`assignRequestNumber`), the identity
 * is retained against it, the attempt's routing is announced.
 */
function ingest(raw: Request = new Request("http://ledger.test/v1/messages", { method: "POST" })): {
  reqN: number;
  ctx: Context;
} {
  const reqN = assignRequestNumber(raw);
  const id: LedgerIdentity = {
    req_n: reqN,
    ts_req: new Date().toISOString(),
    machine: "seat-a",
    workspace: "claudish",
    lane: null,
    inbound_key: null,
    subagent: false,
    cwd_tail: "claudish",
    session8: "00112233",
    device8: "aabbccdd",
    entrypoint: "cli",
    workload: "main",
    model_req: "m-req",
  };
  retainIdentity(id);
  beginAttempt(reqN, { role: "sonnet", step: 0, direction: null });
  return { reqN, ctx: mockContext(raw) };
}

/** The route's side of the answer: produced → answered (the parser already ended). */
function closeRequest(reqN: number, response: Response): void {
  producedResponse(reqN, response);
  answeredRequest(reqN, response);
}

type Usage4 = { in: number; cache_read: number; cache_create: number; out: number };

/**
 * The reader's rule (`scripts/lane-out-trend.py` `scan_usage`/`select_usage`),
 * applied to the EMITTED wire: every usage block in emission order is one
 * snapshot; the LAST block whose input counters sum above zero wins WHOLE (a
 * counter absent from it reads 0); `out` is the last `output_tokens` seen.
 */
function wireUsage(emitted: string): Usage4 {
  const num = (x: unknown): number =>
    typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.trunc(x) : 0;
  const isObj = (u: unknown): u is Record<string, unknown> => !!u && typeof u === "object";
  let chosen: Usage4 | null = null;
  let lastOut: number | null = null;
  let sawBlock = false;
  for (const line of emitted.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line.slice(6)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const block: unknown =
      frame.type === "message_start"
        ? (frame.message as Record<string, unknown> | undefined)?.usage
        : frame.type === "message_delta"
          ? frame.usage
          : null;
    if (!isObj(block)) continue;
    sawBlock = true;
    const out = num(block.output_tokens);
    if (typeof block.output_tokens === "number") lastOut = out;
    const tin = num(block.input_tokens);
    const cr = num(block.cache_read_input_tokens);
    const cc = num(block.cache_creation_input_tokens);
    if (tin + cr + cc > 0 || chosen === null)
      chosen = { in: tin, cache_read: cr, cache_create: cc, out };
  }
  if (!sawBlock || !chosen) throw new Error("oracle: the emitted stream carried no usage block");
  return { ...chosen, out: lastOut ?? 0 };
}

function usageOf(line: Record<string, unknown>): Usage4 {
  return {
    in: line.in as number,
    cache_read: line.cache_read as number,
    cache_create: line.cache_create as number,
    out: line.out as number,
  };
}

function sseResponse(raw: string): Response {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

/** One joined line for `reqN`, its usage asserted against the wire's own rule. */
function assertJoinedLine(reqN: number, emitted: string, parser: string): Record<string, unknown> {
  const lines = ledgerLines();
  expect(lines).toHaveLength(1);
  const line = lines[0];
  expect(line.req_n).toBe(reqN);
  expect(line.attempt).toBe(0);
  expect(line.final).toBe(true);
  expect(line.parser).toBe(parser);
  expect(line.status).toBe("ok");
  expect(usageOf(line)).toEqual(wireUsage(emitted));
  return line;
}

beforeEach(() => {
  __resetUsageLedger();
  __resetCaptureDirMemo();
  // The mailbox is process-wide: a NOMINAL value left by another file would
  // suppress every line below (the enqueue gate). Neutral here, restored to
  // neutral after — this file must not depend on what ran before it.
  setRelayModeSnapshot(null);
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
  Reflect.deleteProperty(process.env, "CLAUDISH_USAGE_LEDGER");
  process.env.CLAUDISH_USAGE_LEDGER_DIR = LEDGER_DIR;
  rmSync(LEDGER_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  await waitIdle();
  __resetUsageLedger();
  setRelayModeSnapshot(null);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = savedEnv[k];
  }
  rmSync(LEDGER_DIR, { recursive: true, force: true });
});

// ---- openai-sse -------------------------------------------------------------------

describe("#1697 pin 2 — openai-sse: the ledger reads the terminal message_delta it emitted", () => {
  // The cache split (#99/#1578 C) is the part a naive reader loses: prompt_tokens
  // is the FULL input, the cached share is broken out beside it.
  const OPENAI_FRAMES = `data: ${JSON.stringify({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  })}\n\ndata: ${JSON.stringify({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
  })}\n\ndata: ${JSON.stringify({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 7,
      total_tokens: 1007,
      prompt_tokens_details: { cached_tokens: 900 },
    },
  })}\n\ndata: [DONE]\n\n`;

  test("cached openai lane: in 100 / cache_read 900 / out 7, exactly as emitted", async () => {
    const { reqN, ctx } = ingest();
    const res = createStreamingResponseHandler(
      ctx,
      sseResponse(OPENAI_FRAMES),
      {
        processTextContent: (t: string) => ({ cleanedText: t, wasTransformed: false }),
      } as unknown as never,
      "glm-5.2",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    );
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    const line = assertJoinedLine(reqN, emitted, "openai");
    expect(line).toMatchObject({
      in: 100,
      cache_read: 900,
      cache_create: 0,
      out: 7,
      model_served: "glm-5.2",
    });
  });
});

// ---- anthropic-sse ----------------------------------------------------------------

describe("#1697 pin 2 — anthropic-sse: the passthrough frames ARE the ledger's source", () => {
  // Real shapes (MiniMax-M2.5 wire): message_start seeds zero; the terminal
  // message_delta carries the full input and the cache read; MiniMax omits
  // cache_creation entirely.
  const MINIMAX_FRAMES = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"MiniMax-M2.5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":150556,"output_tokens":339,"cache_read_input_tokens":2176}}\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n',
  ].join("\n");

  test("zero seed, then the terminal delta: in 150556 / cache_read 2176 / cache_create 0 (absent) / out 339", async () => {
    const { reqN, ctx } = ingest();
    const res = createAnthropicPassthroughStream(ctx, sseResponse(MINIMAX_FRAMES), {
      modelName: "MiniMax-M2.5",
      providerName: "MiniMax",
    });
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    const line = assertJoinedLine(reqN, emitted, "anthropic");
    expect(line).toMatchObject({
      in: 150556,
      cache_read: 2176,
      cache_create: 0,
      out: 339,
      provider: "MiniMax",
      model_served: "MiniMax-M2.5",
      machine: "seat-a",
      workspace: "claudish",
      role: "sonnet",
      step: 0,
    });
  });

  // A terminal delta with NO usage object: the last block that stated inputs
  // (here message_start's) stands — the reader's rule, not a zeroed line.
  test("a terminal delta without usage: message_start's block stands whole", async () => {
    const START_ONLY_FRAMES = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","type":"message","role":"assistant","content":[],"model":"k","stop_reason":null,"usage":{"input_tokens":321,"output_tokens":1,"cache_read_input_tokens":100}}}\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n',
    ].join("\n");
    const { reqN, ctx } = ingest();
    const res = createAnthropicPassthroughStream(ctx, sseResponse(START_ONLY_FRAMES), {
      modelName: "k",
      providerName: "Kimi",
    });
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    assertJoinedLine(reqN, emitted, "anthropic");
    expect(usageOf(ledgerLines()[0])).toEqual({
      in: 321,
      cache_read: 100,
      cache_create: 0,
      out: 1,
    });
  });
});

// ---- gemini-sse -------------------------------------------------------------------

describe("#1697 pin 2 — gemini-sse: the camelCase usageMetadata, read from the emitted frame", () => {
  // Gemini's own spellings (#444): cumulative `usageMetadata` on every chunk,
  // the cached share under `cachedContentTokenCount`. The parser maps them to
  // the shared shape on the terminal `message_delta`; the ledger reads THAT.
  const GEMINI_FRAMES =
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "bon" }] } }],
      usageMetadata: {
        promptTokenCount: 4321,
        candidatesTokenCount: 3,
        cachedContentTokenCount: 4000,
      },
    })}\n\n` +
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "jour" }] }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: 4321,
        candidatesTokenCount: 42,
        cachedContentTokenCount: 4000,
      },
    })}\n\n`;

  test("the prompt is split the way the wire shaped it: in 321 / cache_read 4000 / cache_create 0 / out 42", async () => {
    const { reqN, ctx } = ingest();
    const res = createGeminiSseStream(ctx, sseResponse(GEMINI_FRAMES), {
      modelName: "gemini-2.0-flash",
    });
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    const line = assertJoinedLine(reqN, emitted, "gemini");
    expect(line).toMatchObject({
      in: 321,
      cache_read: 4000,
      cache_create: 0,
      out: 42,
      model_served: "gemini-2.0-flash",
      http: 200,
    });
    // The three input counters sum back to the prompt the provider billed.
    expect((line.in as number) + (line.cache_read as number) + (line.cache_create as number)).toBe(
      4321
    );
  });
});

// ---- ollama-jsonl -----------------------------------------------------------------

describe("#1697 pin 2 — ollama-jsonl: the done=true counters, read from the emitted frame", () => {
  // JSONL, not SSE; the last line carries the counters (#179/#444). No cache
  // field on this wire: all of the prompt is ordinary input.
  const OLLAMA_LINES =
    `${JSON.stringify({ model: "llama3.2", message: { role: "assistant", content: "bonjour" }, done: false })}\n` +
    `${JSON.stringify({
      model: "llama3.2",
      message: { role: "assistant", content: "" },
      done: true,
      prompt_eval_count: 777,
      eval_count: 9,
    })}\n`;

  test("no cache on this wire: in 777 / cache_read 0 / cache_create 0 / out 9", async () => {
    const { reqN, ctx } = ingest();
    const res = createOllamaJsonlStream(ctx, new Response(OLLAMA_LINES), { modelName: "llama3.2" });
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    const line = assertJoinedLine(reqN, emitted, "ollama");
    expect(line).toMatchObject({
      in: 777,
      cache_read: 0,
      cache_create: 0,
      out: 9,
      model_served: "llama3.2",
    });
  });
});

// ---- the join key is strict -------------------------------------------------------

describe("#1697 — the join key: an unkeyed caller never borrows the latest request's number", () => {
  const FRAMES =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m3","type":"message","role":"assistant","content":[],"model":"k","stop_reason":null,"usage":{"input_tokens":50,"output_tokens":2}}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":50,"output_tokens":9}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';

  test("unkeyed → an orphan line (req_n and identity null); the live request keeps its own join", async () => {
    const live = ingest(); // the LATEST request, still mid-attempt
    // Control that can fail: the marker fallback WOULD hand an unkeyed caller
    // the live request's number — that is exactly what the ledger must not take.
    expect(requestNumberFor({})).toBe(live.reqN);

    const orphanRes = createAnthropicPassthroughStream(mockContext(), sseResponse(FRAMES), {
      modelName: "k",
      providerName: "Kimi",
    });
    await orphanRes.text();
    await waitIdle();

    const orphan = ledgerLines();
    expect(orphan).toHaveLength(1);
    expect(orphan[0].req_n).toBeNull();
    expect(orphan[0].attempt).toBeNull();
    expect(orphan[0].final).toBeNull();
    for (const key of [
      "machine",
      "workspace",
      "cwd_tail",
      "session8",
      "device8",
      "model_req",
      "role",
    ]) {
      expect(orphan[0][key]).toBeNull();
    }
    expect(usageOf(orphan[0])).toEqual({ in: 50, cache_read: 0, cache_create: 0, out: 9 });

    // The live request's state was not consumed by the stranger's end point:
    // its own stream still joins, as attempt 0, final.
    const liveRes = createAnthropicPassthroughStream(live.ctx, sseResponse(FRAMES), {
      modelName: "k",
      providerName: "Kimi",
    });
    const emitted = await liveRes.text();
    closeRequest(live.reqN, liveRes);
    await waitIdle();

    const lines = ledgerLines();
    expect(lines).toHaveLength(2);
    const joined = lines.find((l) => l.req_n === live.reqN);
    expect(joined).toBeDefined();
    expect(joined).toMatchObject({
      attempt: 0,
      final: true,
      machine: "seat-a",
      workspace: "claudish",
    });
    expect(usageOf(joined as Record<string, unknown>)).toEqual(wireUsage(emitted));
  });
});

// ---- openai-responses-sse ---------------------------------------------------------

describe("#1697 pin 2 — openai-responses-sse (Codex): the cached share survives the split", () => {
  // SEED-responses-cached-tokens.sse, inline: input_tokens 98765 with
  // cached_tokens 95312 under input_tokens_details.
  const RESPONSES_FRAMES = `data: ${JSON.stringify({ type: "response.created", response: { id: "r1", model: "gpt-5.6-sol" } })}\n\ndata: ${JSON.stringify(
    {
      type: "response.output_text.delta",
      item_id: "i1",
      delta: "hi",
    }
  )}\n\ndata: ${JSON.stringify({
    type: "response.completed",
    response: {
      id: "r1",
      model: "gpt-5.6-sol",
      status: "completed",
      output: [],
      usage: {
        input_tokens: 98765,
        input_tokens_details: { cached_tokens: 95312 },
        output_tokens: 214,
      },
    },
  })}\n\ndata: [DONE]\n\n`;

  test("the emitted split is the ledger's line: cache_read 95312, cache_create 0", async () => {
    const { reqN, ctx } = ingest();
    const res = createResponsesStreamHandler(ctx, sseResponse(RESPONSES_FRAMES), {
      modelName: "gpt-5.6-sol",
      providerName: "Codex",
    });
    const emitted = await res.text();
    closeRequest(reqN, res);
    await waitIdle();

    const line = assertJoinedLine(reqN, emitted, "responses");
    expect(line).toMatchObject({ cache_read: 95312, cache_create: 0, out: 214, provider: "Codex" });
    // The whole prompt is preserved across the three input counters.
    expect((line.in as number) + (line.cache_read as number) + (line.cache_create as number)).toBe(
      98765
    );
  });
});

// ---- native passthrough -----------------------------------------------------------

describe("#1697 pin 2 — native passthrough: the pump's own usage-bearing lines feed the ledger", () => {
  const STUB_API_KEY = "sk-ant-stub-not-a-real-credential";
  const NATIVE_FRAMES =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"claude-stub-opus","content":[],"stop_reason":null,"usage":{"input_tokens":11,"output_tokens":1}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"bonjour"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":925,"output_tokens":283,"cache_read_input_tokens":768}}\n\n' +
    'event: message_stop\ndata: {"type":"message_stop"}\n\n';

  test("the terminal message_delta's usage, cache read included", async () => {
    let reqN = -1;
    const restore = installStubFetch(() =>
      Promise.resolve(
        new Response(sseResponse(NATIVE_FRAMES).body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "anthropic-version": "2023-06-01" },
        })
      )
    );
    try {
      const app = new Hono();
      const handler = new NativeHandler();
      // The route's ingestion, in front of the handler: the number is keyed to
      // the request object Hono built, exactly as `logRequest` keys it.
      app.use("*", async (c, next) => {
        const ingested = ingest(c.req.raw);
        reqN = ingested.reqN;
        await next();
      });
      app.post("/v1/messages", async (c) => handler.handle(c, await c.req.json()));
      const res = await app.request("/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": STUB_API_KEY,
          "x-claudish-machine": "seat-a",
        },
        body: JSON.stringify({
          model: "claude-stub-opus",
          stream: true,
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        }),
      });
      expect(res.status).toBe(200);
      const emitted = await res.text();
      closeRequest(reqN, res);
      await waitIdle();

      const line = assertJoinedLine(reqN, emitted, "native");
      expect(line).toMatchObject({
        in: 925,
        cache_read: 768,
        cache_create: 0,
        out: 283,
        model_served: "claude-stub-opus",
        provider: "Anthropic (native)",
      });
    } finally {
      restore();
    }
  });
});

// ---- #2103 — the client leaves before the provider's usage frame -------------------

describe("#2103 — a cancelled answer's line says its size is unknown", () => {
  /**
   * An upstream that sends its frames and then STAYS OPEN: the provider's usage
   * frame never comes, which is exactly what a client that leaves early sees.
   * The line that lands must say "unknown", not carry the seed as a size.
   */
  function openSseResponse(frames: string): Response {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames));
        // never closed on purpose: no usage frame, no end.
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  }

  /** Let the parser take the frames it was given, then abort like a client does. */
  async function abort(res: Response): Promise<void> {
    await new Promise((r) => setTimeout(r, 50));
    await res.body!.cancel();
  }

  /** The line of a request whose client left before the provider's usage frame. */
  async function cancelledLine(reqN: number): Promise<Record<string, unknown>> {
    await waitIdle();
    const lines = ledgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].req_n).toBe(reqN);
    expect(lines[0].status).toBe("client_cancel");
    return lines[0];
  }

  const OPENAI_NO_USAGE = `data: ${JSON.stringify({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  })}\n\ndata: ${JSON.stringify({
    id: "chatcmpl-x",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
  })}\n\n`;

  test("openai-sse: the seed alone → the size is unknown (null), not the seed's number", async () => {
    const { reqN, ctx } = ingest();
    const res = createStreamingResponseHandler(
      ctx,
      openSseResponse(OPENAI_NO_USAGE),
      {
        processTextContent: (t: string) => ({ cleanedText: t, wasTransformed: false }),
      } as unknown as never,
      "glm-5.2",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    );
    await abort(res);
    closeRequest(reqN, res);
    const line = await cancelledLine(reqN);
    expect(line).toMatchObject({
      parser: "openai",
      in: null,
      cache_read: null,
      cache_create: null,
    });
  });

  test("anthropic-sse: the provider's start frame states no input → unknown", async () => {
    const ANTHROPIC_NO_USAGE =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"MiniMax-M2.5","stop_reason":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n';
    const { reqN, ctx } = ingest();
    const res = createAnthropicPassthroughStream(ctx, openSseResponse(ANTHROPIC_NO_USAGE), {
      modelName: "MiniMax-M2.5",
      providerName: "MiniMax",
    });
    await abort(res);
    closeRequest(reqN, res);
    const line = await cancelledLine(reqN);
    expect(line).toMatchObject({
      parser: "anthropic",
      in: null,
      cache_read: null,
      cache_create: null,
    });
  });

  test("openai-responses-sse (Codex): the lane's own zero seed → unknown", async () => {
    const RESPONSES_NO_USAGE = `data: ${JSON.stringify({
      type: "response.created",
      response: { id: "r1", model: "gpt-5.6-sol" },
    })}\n\ndata: ${JSON.stringify({
      type: "response.output_text.delta",
      item_id: "i1",
      delta: "hi",
    })}\n\n`;
    const { reqN, ctx } = ingest();
    const res = createResponsesStreamHandler(ctx, openSseResponse(RESPONSES_NO_USAGE), {
      modelName: "gpt-5.6-sol",
      providerName: "Codex",
    });
    await abort(res);
    closeRequest(reqN, res);
    const line = await cancelledLine(reqN);
    expect(line).toMatchObject({
      parser: "responses",
      in: null,
      cache_read: null,
      cache_create: null,
    });
  });

  test("native passthrough: the pump's start frame states no input → unknown", async () => {
    const STUB_API_KEY = "sk-ant-stub-not-a-real-credential";
    const NATIVE_NO_USAGE =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_x","type":"message","role":"assistant","model":"claude-stub-opus","content":[],"stop_reason":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"bonjour"}}\n\n';
    let reqN = -1;
    const restore = installStubFetch(() =>
      Promise.resolve(
        new Response(openSseResponse(NATIVE_NO_USAGE).body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "anthropic-version": "2023-06-01" },
        })
      )
    );
    try {
      const app = new Hono();
      const handler = new NativeHandler();
      app.use("*", async (c, next) => {
        const ingested = ingest(c.req.raw);
        reqN = ingested.reqN;
        await next();
      });
      app.post("/v1/messages", async (c) => handler.handle(c, await c.req.json()));
      const res = await app.request("/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": STUB_API_KEY,
          "x-claudish-machine": "seat-a",
        },
        body: JSON.stringify({
          model: "claude-stub-opus",
          stream: true,
          max_tokens: 64,
          messages: [{ role: "user", content: "ping" }],
        }),
      });
      expect(res.status).toBe(200);
      await abort(res);
      closeRequest(reqN, res);
      const line = await cancelledLine(reqN);
      expect(line).toMatchObject({
        parser: "native",
        in: null,
        cache_read: null,
        cache_create: null,
      });
    } finally {
      restore();
    }
  });
});
