/**
 * #1697 (grain A) — the usage ledger, MODULE pins.
 *
 * Pins the contract of `fork/usage-ledger.ts` itself, away from any parser or
 * route: key order, the usage rule, `final`, the kill switch, the relay gate,
 * the never-hang writer. The parser lanes (pin 2) live in
 * `handlers/shared/stream-parsers/usage-ledger-parsers.test.ts`; the route
 * (pins 3, 7's stream half, 8) in `proxy-server-usage-ledger-route.test.ts`.
 *
 * Mutation discipline (one per guard — each test names the branch):
 *  - queue serialization: replace the single awaited drain by a fire-and-forget
 *    sink call per batch (measured) ⇒ "sink calls are serialized" goes RED
 *    (max in-flight becomes > 1, and the two-halves sink interleaves the
 *    lines);
 *  - usage rule: read `input_tokens` alone (cache counters forced to 0) ⇒
 *    "an absent counter reads 0, a PRESENT one is kept" goes RED;
 *  - `final`: write an ended line as soon as a later attempt ends, with
 *    `final` on the last one ⇒ "the answering attempt is not the last one"
 *    goes RED.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRelayModeSnapshot } from "../handlers/shared/relay-mode-snapshot.js";
import {
  __resetCaptureDirMemo,
  appendConnectionError,
  appendUpstreamError,
  createResponseCapture,
} from "../handlers/shared/response-capture.js";
import {
  assignRequestNumber,
  keyedRequestNumberFor,
  requestNumberFor,
} from "./middleware/request-logger.js";
import {
  type AttemptEnd,
  LEDGER_KEYS,
  LEDGER_STATUSES,
  type LedgerIdentity,
  UsageAccumulator,
  __resetUsageLedger,
  __setUsageLedgerSink,
  __usageLedgerIdle,
  answeredRequest,
  beginAttempt,
  deriveCwdTail,
  deriveCwdTailFromMessages,
  deriveSession8,
  deriveSubagentFlag,
  endUpstreamAttempt,
  noteRelayPlane,
  producedResponse,
  resolveUsageLedgerDir,
  retainIdentity,
  usageFrameBlock,
  usageLedgerConfigured,
  usageLedgerFileName,
  usageLedgerHealth,
} from "./usage-ledger.js";

const ROOT = join(tmpdir(), `claudish-usage-ledger-${process.pid}`);
const DIR = join(ROOT, "ledger");

const ENV_KEYS = [
  "CLAUDISH_USAGE_LEDGER",
  "CLAUDISH_USAGE_LEDGER_DIR",
  "CLAUDISH_CAPTURE_DIR",
] as const;
const savedEnv: Record<string, string | undefined> = {};

function clearEnv(): void {
  for (const k of ENV_KEYS) Reflect.deleteProperty(process.env, k);
}

function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = savedEnv[k];
  }
}

/** Wait until no line is queued and no append is in flight. */
async function waitIdle(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!__usageLedgerIdle() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(__usageLedgerIdle()).toBe(true);
}

function ledgerFiles(dir: string = DIR): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.startsWith("usage-"))
      .sort();
  } catch {
    return [];
  }
}

/** Every line of every ledger file; a line that is not valid JSON is returned as `{ __invalid }`. */
function readLines(dir: string = DIR): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of ledgerFiles(dir)) {
    for (const raw of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (raw.length === 0) continue;
      try {
        out.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        out.push({ __invalid: raw });
      }
    }
  }
  return out;
}

let nextReqN = 900_000;

function identity(over: Partial<LedgerIdentity> = {}): LedgerIdentity {
  nextReqN += 1;
  return {
    req_n: nextReqN,
    ts_req: "2026-12-13T10:00:00.000Z",
    machine: "seat-a",
    workspace: "claudish",
    lane: null,
    inbound_key: null,
    subagent: false,
    cwd_tail: "claudish",
    session8: "0a1b2c3d",
    device8: "deadbeef",
    entrypoint: "cli",
    workload: "main",
    model_req: "m-req",
    ...over,
  };
}

const OK_END: AttemptEnd = {
  parser: "openai",
  model_served: "m-served",
  provider: "P",
  http: 200,
  status: "ok",
  stop_reason: "end_turn",
  closed: true,
  usage_in: 120,
  usage_cache_read: 30,
  usage_cache_create: 0,
  usage_out: 45,
  ttft_ms: 812,
  elapsed_ms: 4000,
};

function jsonResponse(status: number): Response {
  return new Response("{}", { status, headers: { "content-type": "application/json" } });
}

function sseResponse(): Response {
  return new Response(
    new ReadableStream({
      start(c) {
        c.close();
      },
    }),
    {
      headers: { "content-type": "text/event-stream" },
    }
  );
}

/** One served attempt, closed the way the route closes it: produced → answered. */
function serve(over: Partial<LedgerIdentity> = {}, end: AttemptEnd = OK_END): number {
  const id = identity(over);
  retainIdentity(id);
  beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
  endUpstreamAttempt(id.req_n, end);
  const res = jsonResponse(200);
  producedResponse(id.req_n, res);
  answeredRequest(id.req_n, res);
  return id.req_n;
}

beforeEach(async () => {
  await waitIdle();
  __resetUsageLedger();
  __resetCaptureDirMemo();
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  clearEnv();
  setRelayModeSnapshot(null);
  rmSync(ROOT, { recursive: true, force: true });
  process.env.CLAUDISH_USAGE_LEDGER_DIR = DIR;
});

afterEach(async () => {
  await waitIdle();
  __resetUsageLedger();
  __resetCaptureDirMemo();
  setRelayModeSnapshot(null);
  restoreEnv();
  rmSync(ROOT, { recursive: true, force: true });
});

afterAll(async () => {
  await waitIdle();
  __resetUsageLedger();
});

// ---- pin 1 -----------------------------------------------------------------------

describe("#1697 pin 1 — one line per end point, every key ALWAYS present", () => {
  test("a served attempt writes exactly one line: the 35 keys, in the contract's order", async () => {
    const reqN = serve();
    await waitIdle();

    expect(ledgerFiles()).toEqual([expect.stringMatching(/^usage-\d{4}-\d{2}-\d{2}\.ndjson$/)]);
    const lines = readLines();
    expect(lines).toHaveLength(1);
    const line = lines[0];

    // Key ORDER is part of the schema (a reader may index positionally).
    expect(Object.keys(line)).toEqual([...LEDGER_KEYS]);
    expect(LEDGER_KEYS).toHaveLength(35);
    // No key is ever missing or `undefined`: unknown is null, never absent.
    for (const k of LEDGER_KEYS) expect(line[k], k).not.toBeUndefined();

    expect(line.v).toBe(1);
    expect(line.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(line.ts_req).toBe("2026-12-13T10:00:00.000Z");
    expect(line.instance).toEqual(expect.any(String));
    expect(line.req_n).toBe(reqN);
    expect(line.attempt).toBe(0);
    expect(line.final).toBe(true);
    // identity, joined by request number
    expect(line.machine).toBe("seat-a");
    expect(line.workspace).toBe("claudish");
    expect(line.cwd_tail).toBe("claudish");
    expect(line.session8).toBe("0a1b2c3d");
    expect(line.device8).toBe("deadbeef");
    expect(line.entrypoint).toBe("cli");
    expect(line.workload).toBe("main");
    expect(line.model_req).toBe("m-req");
    expect(line.lane).toBeNull();
    expect(line.inbound_key).toBeNull();
    expect(line.subagent).toBe(false);
    // routing
    expect(line.role).toBe("sonnet");
    expect(line.step).toBe(0);
    expect(line.direction).toBeNull();
    // outcome, usage, timing
    expect(line.status).toBe("ok");
    expect(line.http).toBe(200);
    expect(line.stop_reason).toBe("end_turn");
    expect(line.closed).toBe(true);
    expect(line.parser).toBe("openai");
    expect(line.provider).toBe("P");
    expect(line.model_served).toBe("m-served");
    expect(line.in).toBe(120);
    expect(line.cache_read).toBe(30);
    expect(line.cache_create).toBe(0);
    expect(line.out).toBe(45);
    expect(line.ttft_ms).toBe(812);
    expect(line.elapsed_ms).toBe(4000);
    expect(line.relay).toBe("hub");
    expect(usageLedgerHealth()).toEqual({ enabled: true, written: 1, dropped: 0, lastError: null });
  });

  test("the status vocabulary is the contract's five words, closed", () => {
    expect([...LEDGER_STATUSES]).toEqual([
      "ok",
      "upstream_error",
      "refused_local",
      "client_cancel",
      "broken",
    ]);
  });

  test("a second end point in the same attempt is a second line, attempt 1", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: null, step: 1, direction: "up" });
    endUpstreamAttempt(id.req_n, OK_END);
    endUpstreamAttempt(id.req_n, { ...OK_END, status: "broken", closed: false, stop_reason: null });
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.attempt)).toEqual([0, 1]);
    expect(lines.map((l) => l.final)).toEqual([false, true]);
    expect(lines[1].status).toBe("broken");
    expect(lines[1].step).toBe(1);
    expect(lines[1].direction).toBe("up");
    // With no routing announced, the routing keys are null — never guessed.
    expect(lines[0].role).toBeNull();
  });
});

// ---- the status word ---------------------------------------------------------------

describe("#1697 pin 1 — the status word is read off the capture's own done() extras", () => {
  // One row per REAL close path: `extra` is the object a parser's `cap.done()`
  // call site hands (the row names that site), and every expectation is a
  // literal written here — none is computed from the extras. The capture gets
  // no ledger key, so its line is an orphan and the status is read straight
  // off the disk. These rows are the proof that an abnormal end is never
  // published `ok`.
  const ROWS: {
    site: string;
    extra: Record<string, unknown>;
    status: string;
    stop: string | null;
    closed: boolean | null;
  }[] = [
    // ── openai-sse: `finalize(reason)` and the refusal it surfaces itself ──
    {
      site: "openai-sse finalize(done) — ended on [DONE]",
      extra: {
        closed: true,
        stop_reason: "end_turn",
        reason: "done",
        tools: 0,
        text_len: 12,
        err: null,
      },
      status: "ok",
      stop: "end_turn",
      closed: true,
    },
    // The upstream reader ended with neither [DONE] nor a finish_reason.
    {
      site: "openai-sse finalize(unexpected) — the reader ended unterminated",
      extra: { closed: true, reason: "unexpected", tools: 0, text_len: 0, err: null },
      status: "broken",
      stop: null,
      closed: true,
    },
    {
      site: "openai-sse finalize(error) — an in-stream error surfaced",
      extra: {
        closed: true,
        stop_reason: undefined,
        reason: "error",
        tools: 0,
        text_len: 0,
        err: "x",
      },
      status: "broken",
      stop: null,
      closed: true,
    },
    {
      site: "openai-sse policy refusal surfaced (#65)",
      extra: {
        closed: true,
        stop_reason: "end_turn",
        reason: "policy-refusal",
        tools: 0,
        text_len: 0,
        err: "invalid_prompt: x",
      },
      status: "refused_local",
      stop: "end_turn",
      closed: true,
    },
    // ── every translated parser's `cancel()` ──
    {
      site: "anthropic/openai/responses/gemini/ollama cancel()",
      extra: { closed: false, stop_reason: "client-cancel", path: "cancel" },
      status: "client_cancel",
      stop: "client-cancel",
      closed: false,
    },
    // ── native passthrough ──
    {
      site: "native: client cancelled",
      extra: { closed: false, reason: "client-cancel" },
      status: "client_cancel",
      stop: null,
      closed: false,
    },
    {
      site: "native: reader done",
      extra: { closed: true, reason: "done" },
      status: "ok",
      stop: null,
      closed: true,
    },
    {
      site: "native: stream error",
      extra: { closed: true, reason: "error", err: "x" },
      status: "broken",
      stop: null,
      closed: true,
    },
    // ── anthropic-sse ──
    {
      site: "anthropic-sse normal",
      extra: { closed: true, stop_reason: "end_turn", sawMessageStop: true, path: "normal" },
      status: "ok",
      stop: "end_turn",
      closed: true,
    },
    // Documented limit: an end without message_stop is repaired by the parser
    // with a synthetic tail, and nothing on the extras tells it apart.
    {
      site: "anthropic-sse normal, no message_stop seen (repaired)",
      extra: { closed: true, stop_reason: "end_turn", sawMessageStop: false, path: "normal" },
      status: "ok",
      stop: "end_turn",
      closed: true,
    },
    {
      site: "anthropic-sse in-stream error handled gracefully",
      extra: { closed: true, stop_reason: "error-graceful", path: "reader-exception" },
      status: "broken",
      stop: "error-graceful",
      closed: true,
    },
    {
      site: "anthropic-sse exception",
      extra: { closed: true, stop_reason: "exception", path: "catch", error: "x" },
      status: "broken",
      stop: "exception",
      closed: true,
    },
    {
      site: "anthropic-sse exception, already closed",
      extra: { closed: true, stop_reason: "exception", path: "catch-already-closed", error: "x" },
      status: "broken",
      stop: "exception",
      closed: true,
    },
    // ── gemini-sse / ollama-jsonl: `finalize(reason)` ──
    {
      site: "gemini/ollama finalize(error)",
      extra: { closed: true, stop_reason: "exception", reason: "error", path: "finalize" },
      status: "broken",
      stop: "exception",
      closed: true,
    },
    {
      site: "gemini/ollama finalize(done)",
      extra: { closed: true, stop_reason: "end_turn", reason: "done", path: "finalize" },
      status: "ok",
      stop: "end_turn",
      closed: true,
    },
    // ── openai-responses-sse (Codex) ──
    {
      site: "openai-responses-sse normal",
      extra: { closed: true, stop_reason: "end_turn", path: "normal", tools: 0 },
      status: "ok",
      stop: "end_turn",
      closed: true,
    },
    // The connection to the model provider was interrupted mid-stream.
    {
      site: "openai-responses-sse interrupted",
      extra: {
        closed: true,
        stop_reason: "interrupted",
        path: "interrupted",
        detail: "x",
        tools: 0,
      },
      status: "broken",
      stop: "interrupted",
      closed: true,
    },
    // An API error event, surfaced as a notice inside a 200.
    {
      site: "openai-responses-sse api-error",
      extra: {
        closed: true,
        stop_reason: "end_turn",
        path: "api-error",
        error: "server_error",
        tools: 0,
      },
      status: "broken",
      stop: "end_turn",
      closed: true,
    },
    // ── no extras at all (no production call site does; the default is pinned) ──
    { site: "done() with no extras", extra: {}, status: "ok", stop: null, closed: null },
    // ── order of the rules: first match wins ──
    {
      site: "a refusal that also carries an exception path",
      extra: { closed: true, stop_reason: "exception", reason: "policy-refusal", path: "catch" },
      status: "refused_local",
      stop: "exception",
      closed: true,
    },
    {
      site: "a cancellation that also carries an exception path",
      extra: { closed: false, stop_reason: "exception", reason: "error", path: "catch" },
      status: "client_cancel",
      stop: "exception",
      closed: false,
    },
  ];

  test(`${ROWS.length} real close paths: the status word, the stop reason and the closed flag`, async () => {
    for (const row of ROWS) {
      await waitIdle();
      __resetUsageLedger();
      rmSync(DIR, { recursive: true, force: true });
      const cap = createResponseCapture("openai", "m", true, 555_000, {
        status: 200,
        provider: "P",
      });
      cap.done(row.extra);
      await waitIdle();

      const lines = readLines();
      expect([row.site, lines.length]).toEqual([row.site, 1]);
      expect([row.site, lines[0].status, lines[0].stop_reason, lines[0].closed]).toEqual([
        row.site,
        row.status,
        row.stop,
        row.closed,
      ]);
    }
  });

  test("`done()` a second time is not a second end point", async () => {
    const cap = createResponseCapture("openai", "m", true, 555_001, { status: 200, provider: "P" });
    cap.done({ closed: true, reason: "done" });
    cap.done({ closed: true, reason: "error" });
    await waitIdle();
    expect(readLines().map((l) => l.status)).toEqual(["ok"]);
  });
});

// ---- the usage rule ---------------------------------------------------------------

describe("#1697 — the usage rule is the coherent triple of the capture reader", () => {
  test("each usage block is one snapshot: the LAST block stating inputs wins WHOLE", () => {
    const u = new UsageAccumulator();
    u.block({ input_tokens: 0, output_tokens: 0 }); // message_start seed
    u.block({ input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 900 });
    u.block({ input_tokens: 50, output_tokens: 7 }); // a later block that states inputs
    expect(u.snapshot()).toEqual({
      in: 50,
      cache_read: 0,
      cache_create: 0,
      out: 7,
      measured: true,
    });
  });

  test("a counter ABSENT from the winning block reads 0; a PRESENT one is kept", () => {
    const u = new UsageAccumulator();
    // MiniMax's terminal message_delta: no cache_creation key at all.
    u.block({ input_tokens: 150556, output_tokens: 339, cache_read_input_tokens: 2176 });
    expect(u.snapshot()).toEqual({
      in: 150556,
      cache_read: 2176,
      cache_create: 0,
      out: 339,
      measured: true,
    });

    const v = new UsageAccumulator();
    // M2.5's: every key present, one of them a stated 0.
    v.block({
      input_tokens: 71911,
      output_tokens: 69,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 17280,
    });
    expect(v.snapshot()).toEqual({
      in: 71911,
      cache_read: 17280,
      cache_create: 0,
      out: 69,
      measured: true,
    });
  });

  test("`out` is the LAST output_tokens seen, even from a block that states no input", () => {
    const u = new UsageAccumulator();
    u.block({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 });
    u.block({ input_tokens: 0, output_tokens: 7 });
    expect(u.snapshot()).toEqual({
      in: 10,
      cache_read: 5,
      cache_create: 0,
      out: 7,
      measured: true,
    });
  });

  test("blocks exist but none states an input → zeros with the output; no block → four nulls", () => {
    const zeroOnly = new UsageAccumulator();
    zeroOnly.block({ input_tokens: 0, output_tokens: 3 });
    expect(zeroOnly.snapshot()).toEqual({
      in: 0,
      cache_read: 0,
      cache_create: 0,
      out: 3,
      measured: false,
    });

    const none = new UsageAccumulator();
    none.block(null);
    none.block("usage");
    expect(none.snapshot()).toEqual({
      in: null,
      cache_read: null,
      cache_create: null,
      out: null,
      measured: false,
    });
  });

  test("a non-finite or negative counter is unknown, never a number", () => {
    const u = new UsageAccumulator();
    u.block({ input_tokens: Number.NaN, output_tokens: -3, cache_read_input_tokens: "12" });
    expect(u.snapshot()).toEqual({
      in: 0,
      cache_read: 0,
      cache_create: 0,
      out: 0,
      measured: false,
    });
  });

  test("usageFrameBlock reads .message.usage on message_start and .usage on message_delta, nothing else", () => {
    expect(
      usageFrameBlock({ type: "message_start", message: { usage: { input_tokens: 1 } } })
    ).toEqual({
      input_tokens: 1,
    });
    expect(usageFrameBlock({ type: "message_delta", usage: { output_tokens: 2 } })).toEqual({
      output_tokens: 2,
    });
    expect(usageFrameBlock({ type: "content_block_delta", delta: { text: "x" } })).toBeNull();
    expect(usageFrameBlock({ type: "message_stop" })).toBeNull();
    expect(usageFrameBlock(null)).toBeNull();
  });
});

// ---- #2103 — the seed is not a measurement ------------------------------------------

describe("#2103 — a line whose usage never came from the provider says so", () => {
  // The seed (#179/#518) is the proxy's stand-in for a context it cannot know
  // yet: the session's PREVIOUS request, or 100. On the wire it is what the
  // client records as the conversation size; in the ledger it is a GUESS, and
  // pricing it as fresh input is how a cancelled answer became a few dollars a
  // day of phantom DeepSeek tokens.
  test("a SEED block leaves the snapshot unmeasured; the provider's block measures it", () => {
    const seeded = new UsageAccumulator();
    seeded.block({ input_tokens: 150556, output_tokens: 1, cache_read_input_tokens: 0 }, true);
    expect(seeded.snapshot()).toEqual({
      in: 150556,
      cache_read: 0,
      cache_create: 0,
      out: 1,
      measured: false,
    });

    // The provider's own block replaces the seed and measures.
    const measured = new UsageAccumulator();
    measured.block({ input_tokens: 150556, output_tokens: 1 }, true);
    measured.block({ input_tokens: 42, output_tokens: 7 });
    expect(measured.snapshot()).toEqual({
      in: 42,
      cache_read: 0,
      cache_create: 0,
      out: 7,
      measured: true,
    });
  });

  test("a block that states NO input never measures the context, whoever sent it", () => {
    // A provider's start frame of zeros, and a delta with only `out`: the
    // context was never stated, so its size is unknown — not zero, and never
    // the seed's guess.
    const u = new UsageAccumulator();
    u.block({ input_tokens: 0, output_tokens: 0 });
    u.block({ output_tokens: 7 });
    expect(u.snapshot()).toEqual({
      in: 0,
      cache_read: 0,
      cache_create: 0,
      out: 7,
      measured: false,
    });
  });

  test("a cancelled line whose only usage was the seed carries nulls, and keeps `out`", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    const cap = createResponseCapture("openai", "m-served", true, id.req_n, {
      status: 200,
      provider: "deepseek",
      ledgerReqN: id.req_n,
    });
    // The proxy's own synthetic start: the seed, at the previous context.
    cap.usageFrame(
      { type: "message_start", message: { usage: { input_tokens: 150556, output_tokens: 1 } } },
      { seed: true }
    );
    cap.done({ closed: false, stop_reason: "client-cancel", path: "cancel" });
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      status: "client_cancel",
      in: null,
      cache_read: null,
      cache_create: null,
      out: 1,
    });
  });

  test("a line cancelled AFTER the provider's usage frame keeps its measured figures", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    const cap = createResponseCapture("openai", "m-served", true, id.req_n, {
      status: 200,
      provider: "deepseek",
      ledgerReqN: id.req_n,
    });
    cap.usageFrame(
      { type: "message_start", message: { usage: { input_tokens: 150556, output_tokens: 1 } } },
      { seed: true }
    );
    // The provider's own usage frame: from here the figures are measured.
    cap.usageFrame({
      type: "message_delta",
      usage: { input_tokens: 1200, output_tokens: 34, cache_read_input_tokens: 900 },
    });
    cap.done({ closed: false, stop_reason: "client-cancel", path: "cancel" });
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      status: "client_cancel",
      in: 1200,
      cache_read: 900,
      cache_create: 0,
      out: 34,
    });
  });
});

// ---- final ------------------------------------------------------------------------

describe("#1697 — `final`: exactly one true per request that reached an answer", () => {
  test("a cascade walk: the nominal refuses, a step serves → 2 lines, the STEP is final", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    appendUpstreamError({
      model: "m-nom",
      provider: "P",
      status: 402,
      body: "wall",
      reqN: id.req_n,
    });
    const refused = jsonResponse(402);
    producedResponse(id.req_n, refused);

    beginAttempt(id.req_n, { role: "sonnet", step: 1, direction: "down" });
    endUpstreamAttempt(id.req_n, { ...OK_END, model_served: "m-step" });
    const served = jsonResponse(200);
    producedResponse(id.req_n, served);
    answeredRequest(id.req_n, served);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.req_n)).toEqual([id.req_n, id.req_n]);
    expect(lines.map((l) => l.attempt)).toEqual([0, 1]);
    expect(lines.map((l) => l.final)).toEqual([false, true]);
    expect(lines[0].status).toBe("upstream_error");
    expect(lines[0].http).toBe(402);
    expect(lines[0].step).toBe(0);
    expect(lines[1].status).toBe("ok");
    expect(lines[1].step).toBe(1);
    expect(lines[1].direction).toBe("down");
    expect(lines[1].model_served).toBe("m-step");
  });

  test("the answering attempt is NOT always the last one: the nominal's own refusal can be surfaced", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    appendUpstreamError({
      model: "m-nom",
      provider: "P",
      status: 402,
      body: "wall",
      reqN: id.req_n,
    });
    const refused = jsonResponse(402);
    producedResponse(id.req_n, refused);

    beginAttempt(id.req_n, { role: "sonnet", step: 1, direction: "down" });
    appendUpstreamError({
      model: "m-step",
      provider: "P2",
      status: 402,
      body: "wall too",
      reqN: id.req_n,
    });
    const stepRefused = jsonResponse(402);
    producedResponse(id.req_n, stepRefused);

    // The walk failed everywhere and the loop hands back the NOMINAL's response.
    answeredRequest(id.req_n, refused);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    // A "last ended line is final" rule puts the true on attempt 1 — wrong.
    expect(lines.map((l) => l.final)).toEqual([true, false]);
  });

  test("a route that throws: held lines resolve, plus ONE refused_local line that is final", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "opus", step: 0, direction: null });
    appendUpstreamError({ model: "m", provider: "P", status: 529, body: "busy", reqN: id.req_n });
    answeredRequest(id.req_n, null);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      attempt: 0,
      final: false,
      status: "upstream_error",
      http: 529,
    });
    expect(lines[1]).toMatchObject({
      attempt: 1,
      final: true,
      status: "refused_local",
      http: null,
      parser: null,
      model_served: null,
      in: null,
      out: null,
      ttft_ms: null,
    });
    expect(lines[1].elapsed_ms).toEqual(expect.any(Number));
  });

  test("an answer the proxy built itself, with no upstream attempt: one refused_local line carrying its status", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "haiku", step: 0, direction: null });
    const local = jsonResponse(429);
    producedResponse(id.req_n, local);
    answeredRequest(id.req_n, local);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      status: "refused_local",
      http: 429,
      final: true,
      attempt: 0,
      role: "haiku",
      parser: null,
      model_served: null,
    });
  });

  test("a client-gone answer is client_cancel, not a refusal", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "haiku", step: 0, direction: null });
    const gone = new Response(null, {
      status: 499,
      headers: { "x-claudish-client-gone": "1", "content-type": "application/json" },
    });
    producedResponse(id.req_n, gone);
    answeredRequest(id.req_n, gone);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: "client_cancel", http: 499, final: true });
  });

  test("a handed stream writes its line at ITS end point, final:true, then the request is forgotten", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    const stream = sseResponse();
    producedResponse(id.req_n, stream);
    answeredRequest(id.req_n, stream);
    await waitIdle();
    // Nothing is written while the client still holds the stream.
    expect(readLines()).toEqual([]);

    endUpstreamAttempt(id.req_n, OK_END);
    await waitIdle();
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ req_n: id.req_n, attempt: 0, status: "ok", final: true });
  });

  test("a refused attempt BEFORE the hand-off resolves as not final", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    appendUpstreamError({
      model: "m-nom",
      provider: "P",
      status: 402,
      body: "wall",
      reqN: id.req_n,
    });
    beginAttempt(id.req_n, { role: "sonnet", step: 1, direction: "down" });
    const stream = sseResponse();
    producedResponse(id.req_n, stream);
    answeredRequest(id.req_n, stream);
    await waitIdle();
    expect(readLines().map((l) => [l.attempt, l.final, l.status])).toEqual([
      [0, false, "upstream_error"],
    ]);

    endUpstreamAttempt(id.req_n, OK_END);
    await waitIdle();
    expect(readLines().map((l) => [l.attempt, l.final, l.status, l.step])).toEqual([
      [0, false, "upstream_error", 0],
      [1, true, "ok", 1],
    ]);
  });

  test("an end point with no retained identity is an orphan line: identity null, never guessed", async () => {
    appendUpstreamError({ model: "m", provider: "P", status: 500, body: "x", reqN: 424242 });
    endUpstreamAttempt(undefined, { ...OK_END, status: "broken", http: null });
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      req_n: 424242,
      attempt: null,
      final: null,
      machine: null,
      workspace: null,
      model_req: null,
      status: "upstream_error",
      http: 500,
    });
    expect(lines[1]).toMatchObject({ req_n: null, final: null, status: "broken" });
  });
});

// ---- pin 4 ------------------------------------------------------------------------

describe("#1697 pin 4 — a non-ok upstream refusal is upstream_error with its HTTP status", () => {
  test("appendUpstreamError: status, http, the model and provider; no usage, no timing", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    appendUpstreamError({
      model: "glm-5.3",
      provider: "Z.AI",
      status: 429,
      body: "rate",
      reqN: id.req_n,
    });
    const res = jsonResponse(429);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      status: "upstream_error",
      http: 429,
      final: true,
      model_served: "glm-5.3",
      provider: "Z.AI",
      parser: null,
      in: null,
      cache_read: null,
      cache_create: null,
      out: null,
      ttft_ms: null,
      elapsed_ms: null,
    });
  });

  test("appendConnectionError: broken, with NO HTTP status", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    appendConnectionError({
      model: "glm-5.3",
      provider: "Z.AI",
      kind: "unreachable",
      code: "ECONNRESET",
      endpoint: "https://example.invalid/v1",
      elapsed_ms: 321.6,
      reqN: id.req_n,
    });
    const res = jsonResponse(502);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      status: "broken",
      http: null,
      final: true,
      provider: "Z.AI",
      elapsed_ms: 322,
    });
  });

  test("both are written with NO capture directory: the ledger has its own", async () => {
    Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
    endUpstreamAttempt(7, { ...OK_END, status: "upstream_error", http: 503 });
    await waitIdle();
    expect(readLines()).toHaveLength(1);
  });
});

// ---- pin 5 ------------------------------------------------------------------------

describe("#1697 pin 5 — a NOMINAL relay seat writes nothing", () => {
  test("relay mode nominal: nothing reaches the file, even for a configured ledger", async () => {
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    expect(usageLedgerConfigured()).toBe(true); // configured — and still silent
    serve();
    appendUpstreamError({ model: "m", provider: "P", status: 500, body: "x" });
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
    expect(usageLedgerHealth().written).toBe(0);
  });

  test("the relay's nominal forward creates a NOOP capture (enabled=false): done() is not an end point", async () => {
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    const cap = createResponseCapture("native", "claude-sonnet-5", false, id.req_n, {
      status: 200,
    });
    cap.usageFrame({ type: "message_delta", usage: { input_tokens: 9, output_tokens: 2 } });
    cap.done({ stop_reason: "end_turn", closed: true });
    // The relay check sits at enqueue time too: a capture built BEFORE the flip
    // to nominal must stay silent (second gate, same contract).
    const other = createResponseCapture(
      "native",
      "claude-sonnet-5",
      true,
      identity({ req_n: id.req_n + 1 }).req_n
    );
    other.done({ stop_reason: "end_turn", closed: true });
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
  });

  test("an AUTONOMOUS seat writes, and says so; no relay configured says hub", async () => {
    setRelayModeSnapshot({ mode: "autonomous", downTrigger: "heartbeat" });
    serve();
    setRelayModeSnapshot(null);
    serve();
    await waitIdle();
    expect(readLines().map((l) => l.relay)).toEqual(["autonomous", "hub"]);
  });
});

// ---- #2052 — the plane is stamped at ADMISSION, never read at the write ------------

describe("#2052 — a request in flight across a relay mode change keeps its plane", () => {
  test("admitted AUTONOMOUS, the seat recovers to NOMINAL before the write: the line is written, relay autonomous", async () => {
    const id = identity();
    retainIdentity(id);
    noteRelayPlane(id.req_n, "autonomous");
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    // The recovery lands while the attempt is in flight — the write-time
    // snapshot now says nominal (the pin-5 gate would have swallowed the line).
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    endUpstreamAttempt(id.req_n, OK_END);
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      req_n: id.req_n,
      final: true,
      relay: "autonomous",
      status: "ok",
    });
  });

  test("a handed stream that ends after the recovery writes its line at its end point, plane autonomous", async () => {
    const id = identity();
    retainIdentity(id);
    noteRelayPlane(id.req_n, "autonomous");
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    const res = sseResponse();
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res); // handed: not ended yet
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    endUpstreamAttempt(id.req_n, OK_END); // the stream's own end point
    await waitIdle();
    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ req_n: id.req_n, final: true, relay: "autonomous" });
  });

  test("served locally on a NOMINAL seat (forward fell through, loop-back): relay local — the two routing modes share the word", async () => {
    for (const mode of ["forward-fell-through", "loop-back"] as const) {
      const id = identity();
      retainIdentity(id);
      noteRelayPlane(id.req_n, mode);
      beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
      endUpstreamAttempt(id.req_n, OK_END);
      const res = jsonResponse(200);
      producedResponse(id.req_n, res);
      answeredRequest(id.req_n, res);
    }
    await waitIdle();
    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.relay)).toEqual(["local", "local"]);
  });

  test("no relay upstream (null): hub — the stamp names the hub as the write-time word did", async () => {
    const id = identity();
    retainIdentity(id);
    noteRelayPlane(id.req_n, null);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    endUpstreamAttempt(id.req_n, OK_END);
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();
    expect(readLines().map((l) => l.relay)).toEqual(["hub"]);
  });

  test("the FIRST stamp stands; an unknown request number and an undefined number are no-ops", async () => {
    const id = identity();
    retainIdentity(id);
    noteRelayPlane(id.req_n, "autonomous");
    noteRelayPlane(id.req_n, null); // a later, different decision cannot relabel it
    expect(() => noteRelayPlane(id.req_n + 500_000, "loop-back")).not.toThrow();
    expect(() => noteRelayPlane(undefined, "autonomous")).not.toThrow();
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    endUpstreamAttempt(id.req_n, OK_END);
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();
    expect(readLines().map((l) => l.relay)).toEqual(["autonomous"]);
  });

  test("an unstamped line (no admitted request) keeps the write-time gate: nominal stays silent", async () => {
    // Pin 5's contract from the other side: the gate now covers only lines
    // nothing stamped at admission.
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    endUpstreamAttempt(undefined, OK_END); // orphan: no request number at all
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
  });
});

// ---- pin 6 ------------------------------------------------------------------------

describe("#1697 pin 6 — CLAUDISH_USAGE_LEDGER=0 writes nothing", () => {
  test("the kill switch off: configured() is false, nothing is written, /health says disabled", async () => {
    process.env.CLAUDISH_USAGE_LEDGER = "0";
    expect(usageLedgerConfigured()).toBe(false);
    serve();
    endUpstreamAttempt(1, OK_END);
    appendUpstreamError({ model: "m", provider: "P", status: 500, body: "x", reqN: 1 });
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
    expect(usageLedgerHealth().enabled).toBe(false);
  });

  test('unset and "" (the compose default) are ON', () => {
    Reflect.deleteProperty(process.env, "CLAUDISH_USAGE_LEDGER");
    expect(usageLedgerConfigured()).toBe(true);
    process.env.CLAUDISH_USAGE_LEDGER = "";
    expect(usageLedgerConfigured()).toBe(true);
    process.env.CLAUDISH_USAGE_LEDGER = " 0 ";
    expect(usageLedgerConfigured()).toBe(false);
  });

  test("the switch is live: read again at each write, no restart", async () => {
    serve();
    process.env.CLAUDISH_USAGE_LEDGER = "0";
    serve();
    process.env.CLAUDISH_USAGE_LEDGER = "";
    serve();
    await waitIdle();
    expect(readLines()).toHaveLength(2);
  });

  test("no directory at all (neither variable set): every hook is a no-op", async () => {
    Reflect.deleteProperty(process.env, "CLAUDISH_USAGE_LEDGER_DIR");
    expect(resolveUsageLedgerDir()).toBeNull();
    expect(usageLedgerConfigured()).toBe(false);
    serve();
    await waitIdle();
    expect(ledgerFiles()).toEqual([]);
  });
});

// ---- pin 7 ------------------------------------------------------------------------

describe("#1697 pin 7 — an unwritable directory never throws and is counted", () => {
  function blockDir(): string {
    // A FILE where the directory should be: mkdir of anything under it fails.
    const blocker = join(ROOT, "blocker");
    mkdirSync(ROOT, { recursive: true });
    writeFileSync(blocker, "not a directory");
    return join(blocker, "usage-ledger");
  }

  test("the end point does not throw; dropped and lastError say why", async () => {
    process.env.CLAUDISH_USAGE_LEDGER_DIR = blockDir();
    expect(() => serve()).not.toThrow();
    expect(() => serve()).not.toThrow();
    await waitIdle();

    const health = usageLedgerHealth();
    expect(health.written).toBe(0);
    expect(health.dropped).toBe(2);
    expect(health.lastError).toMatch(/^append: /);
    expect(health.enabled).toBe(true);
  });

  test("the capture's done() does not throw either, and its line is the one counted", async () => {
    process.env.CLAUDISH_USAGE_LEDGER_DIR = blockDir();
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    // The parsers hand the join key through `ledgerReqN` (keyedRequestNumberFor).
    const cap = createResponseCapture("openai", "m", true, id.req_n, {
      status: 200,
      provider: "P",
      ledgerReqN: id.req_n,
    });
    cap.tap("data: x\n\n");
    cap.usageFrame({ type: "message_delta", usage: { input_tokens: 9, output_tokens: 2 } });
    expect(() => cap.done({ stop_reason: "end_turn", closed: true })).not.toThrow();
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    expect(() => answeredRequest(id.req_n, res)).not.toThrow();
    await waitIdle();

    expect(usageLedgerHealth().dropped).toBe(1);
    expect(usageLedgerHealth().lastError).toMatch(/^append: /);
  });

  test("a sink that rejects never rejects out of the queue (no unhandled rejection)", async () => {
    __setUsageLedgerSink(async () => {
      throw new Error("EACCES: permission denied");
    });
    serve();
    serve();
    await waitIdle();
    expect(usageLedgerHealth()).toMatchObject({
      written: 0,
      dropped: 2,
      lastError: "append: EACCES: permission denied",
    });
  });

  test("a full queue is counted, never blocks the caller", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    __setUsageLedgerSink(async () => {
      await gate;
    });
    try {
      // One line held inside the sink; the next ones wait in the queue.
      endUpstreamAttempt(1, OK_END);
      for (let i = 0; i < 10_100; i++) endUpstreamAttempt(1, OK_END);
      const health = usageLedgerHealth();
      expect(health.dropped).toBeGreaterThan(0);
      expect(health.lastError).toBe("queue-overflow");
    } finally {
      release();
      await waitIdle();
    }
  });
});

// ---- pin 9 ------------------------------------------------------------------------

describe("#1697 pin 9 — 200 end points, 200 valid lines, none interleaved", () => {
  test("the real sink: 200 lines on disk, each valid JSON with the 35 keys", async () => {
    const reqNs = new Set<number>();
    for (let i = 0; i < 200; i++)
      reqNs.add(serve({ machine: `seat-${i % 7}`, model_req: `m-${i}` }));
    await waitIdle();

    expect(ledgerFiles().length).toBeGreaterThanOrEqual(1);
    const raw = readFileSync(join(DIR, ledgerFiles()[0]), "utf8");
    expect(raw.endsWith("\n")).toBe(true); // a line ends with its newline
    expect(raw.split("\n").filter((l) => l.length > 0)).toHaveLength(200);
    const lines = readLines();
    expect(lines).toHaveLength(200);
    expect(lines.filter((l) => l.__invalid !== undefined)).toEqual([]);
    const seen = new Set<number>();
    for (const line of lines) {
      expect(Object.keys(line)).toEqual([...LEDGER_KEYS]);
      seen.add(line.req_n as number);
      expect(line.final).toBe(true);
    }
    expect(seen.size).toBe(200);
    expect([...seen].sort((a, b) => a - b)).toEqual([...reqNs].sort((a, b) => a - b));
    expect(usageLedgerHealth()).toMatchObject({ written: 200, dropped: 0, lastError: null });
  });

  test("sink calls are serialized: never two appends in flight, never a split line", async () => {
    mkdirSync(DIR, { recursive: true });
    let inFlight = 0;
    let phaseMax = 0;
    let calls = 0;
    // An append that is slow and lands in TWO halves — the shape in which two
    // concurrent writers corrupt a file. Only the queue can keep it safe.
    __setUsageLedgerSink(async (target, text) => {
      calls += 1;
      inFlight += 1;
      phaseMax = Math.max(phaseMax, inFlight);
      try {
        const mid = Math.floor(text.length / 2);
        await appendFile(target, text.slice(0, mid), "utf8");
        await new Promise((r) => setTimeout(r, 8));
        await appendFile(target, text.slice(mid), "utf8");
      } finally {
        inFlight -= 1;
      }
    });
    // No retained state → an orphan line, straight to the queue.
    const push = (n: number): void => endUpstreamAttempt(n, OK_END);
    // Phase 1 — a same-tick burst.
    phaseMax = 0;
    for (let i = 0; i < 40; i++) push(10_000 + i);
    const burstMax = phaseMax;
    // Phase 2 — staggered: each line lands while the previous append is still
    // inside its 8 ms sleep, i.e. exactly where a second writer would enter.
    phaseMax = 0;
    for (let i = 0; i < 12; i++) {
      push(20_000 + i);
      await new Promise((r) => setTimeout(r, 0));
    }
    const staggeredMax = phaseMax;
    await waitIdle();

    // Every defect is collected, then asserted at once: a mutation of the queue
    // shows BOTH of its faces — concurrent appends, and what they did to the file.
    const problems: string[] = [];
    if (burstMax !== 1)
      problems.push(`same-tick burst: ${burstMax} appends in flight (1 expected)`);
    if (staggeredMax !== 1)
      problems.push(`staggered: ${staggeredMax} appends in flight (1 expected)`);
    // Phase 1 + phase 2 = 52 lines, each whole and valid, none interleaved.
    const files = ledgerFiles();
    if (files.length !== 1) problems.push(`${files.length} ledger files (1 expected)`);
    const textLines =
      files.length === 1
        ? readFileSync(join(DIR, files[0]), "utf8")
            .split("\n")
            .filter((l) => l.length > 0)
        : [];
    if (textLines.length !== 52) problems.push(`${textLines.length} lines on disk (52 expected)`);
    const parsed: Record<string, unknown>[] = [];
    const broken = textLines.filter((l) => {
      try {
        const o = JSON.parse(l) as Record<string, unknown>;
        if (JSON.stringify(Object.keys(o)) !== JSON.stringify(LEDGER_KEYS)) return true;
        parsed.push(o);
        return false;
      } catch {
        return true;
      }
    });
    if (broken.length > 0) problems.push(`${broken.length} lines not a whole 35-key JSON object`);
    const expectedOrder = [
      ...Array.from({ length: 40 }, (_, i) => 10_000 + i),
      ...Array.from({ length: 12 }, (_, i) => 20_000 + i),
    ];
    if (JSON.stringify(parsed.map((l) => l.req_n)) !== JSON.stringify(expectedOrder)) {
      problems.push(`order on disk: ${parsed.map((l) => l.req_n).join(",")}`);
    }
    if (calls < 2) problems.push(`${calls} sink calls (the staggered phase needs more than one)`);
    expect(problems).toEqual([]);
  });
});

// ---- the two memory bounds --------------------------------------------------------

describe("#1697 — the two memory bounds are counted, never silent", () => {
  test("held lines: the 65th end point of ONE request is dropped and counted; the 64 others are written", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    for (let i = 0; i < 65; i++) endUpstreamAttempt(id.req_n, OK_END);
    expect(usageLedgerHealth()).toMatchObject({
      written: 0,
      dropped: 1,
      lastError: "held-lines-overflow",
    });

    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(64);
    expect(lines.map((l) => l.attempt)).toEqual(Array.from({ length: 64 }, (_, i) => i));
    expect(usageLedgerHealth()).toMatchObject({
      written: 64,
      dropped: 1,
      lastError: "held-lines-overflow",
    });
  });

  test("retained identities: past 8192 the OLDEST request is evicted — counted, and never joined again", async () => {
    const first = identity();
    retainIdentity(first);
    beginAttempt(first.req_n, { role: "sonnet", step: 0, direction: null });
    endUpstreamAttempt(first.req_n, OK_END); // one line held for it
    // 8192 more fill the table: the last of them evicts `first`.
    for (let i = 0; i < 8192; i++) retainIdentity(identity());
    // Its held line is not lost silently…
    expect(usageLedgerHealth().dropped).toBe(1);

    // …and nothing of it is left to join: its next end point is an orphan.
    // (Without the bound this line joins `first` as its attempt 1, machine "seat-a".)
    endUpstreamAttempt(first.req_n, OK_END);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      req_n: first.req_n,
      attempt: null,
      final: null,
      machine: null,
    });
    expect(usageLedgerHealth()).toMatchObject({ written: 1, dropped: 1 });
  });
});

// ---- a drain abandoned by the reset -----------------------------------------------

describe("#1697 — a drain abandoned by a test reset never becomes a second writer", () => {
  // The reset seam bumps the epoch while a drain may still be parked inside its
  // append. That drain wakes LATER, in the new epoch, where a new drain can
  // already be running. Each of its three epoch reads guards one thing:
  //  - the loop (`break`): it must not consume the new epoch's queue;
  //  - the counter (`written`): its own late batch must not be counted;
  //  - the `finally`: it must not clear the new epoch's `draining` flag —
  //    else the next line enters the sink beside the new drain.
  test("it exits touching nothing of the new epoch: 3 sink calls, 3 counted, one writer", async () => {
    const gate = (): { promise: Promise<void>; open: () => void } => {
      let release: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, open: () => release() };
    };
    const abandoned = gate(); // sink call 1, parked BEFORE its append
    const running = gate(); // sink call 2, parked AFTER its append
    let calls = 0;
    let inFlight = 0;
    let secondLanded = false;
    const spySink = async (target: string, text: string): Promise<void> => {
      calls += 1;
      const n = calls;
      inFlight += 1;
      try {
        if (n === 1) await abandoned.promise;
        await appendFile(target, text, "utf8");
        if (n === 2) {
          secondLanded = true;
          await running.promise;
        }
      } finally {
        inFlight -= 1;
      }
    };
    // A bounded wait on a state the sink itself announces — never a timed sleep.
    const until = async (pred: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
      expect(pred()).toBe(true);
    };
    try {
      mkdirSync(DIR, { recursive: true });
      __setUsageLedgerSink(spySink);
      endUpstreamAttempt(10_001, OK_END); // drain 1 (epoch 0) takes it and parks
      expect(calls).toBe(1);

      __resetUsageLedger(); // epoch 1: `draining` is false again, the sink is the default one
      __setUsageLedgerSink(spySink);
      endUpstreamAttempt(10_002, OK_END); // drain 2 (epoch 1) takes it, parks after writing
      endUpstreamAttempt(10_003, OK_END); // waits in ITS queue
      await until(() => secondLanded);
      expect(calls).toBe(2);

      // The abandoned drain wakes: its append lands and it must simply exit —
      // without taking the queue's line, without clearing `draining`.
      abandoned.open();
      await until(() => inFlight === 1);
      expect(calls).toBe(2);

      // A new line must join drain 2's queue, not start a third writer.
      endUpstreamAttempt(10_004, OK_END);
      expect(calls).toBe(2);
      expect(inFlight).toBe(1);

      running.open();
      await waitIdle();
      expect(calls).toBe(3); // A, then B, then the batch [C, D]
      // A is on disk but not counted: the counters were reset before it landed.
      expect(usageLedgerHealth()).toMatchObject({ written: 3, dropped: 0, lastError: null });
      expect(readLines().map((l) => l.req_n)).toEqual([10_002, 10_001, 10_003, 10_004]);
    } finally {
      abandoned.open();
      running.open();
    }
  });
});

// ---- the join key -----------------------------------------------------------------

describe("#1697 — the join key is the request object's own number, never a borrowed one", () => {
  test("keyedRequestNumberFor: keyed → the number; unkeyed → undefined, where requestNumberFor borrows", () => {
    const raw = new Request("http://ledger.test/v1/messages");
    expect(keyedRequestNumberFor(raw)).toBeUndefined(); // not logged yet
    expect(keyedRequestNumberFor({ raw })).toBeUndefined();
    const n = assignRequestNumber(raw);
    expect(n).toBeGreaterThan(0);
    expect(keyedRequestNumberFor(raw)).toBe(n);
    expect(keyedRequestNumberFor({ raw })).toBe(n); // the HonoRequest shape
    // Control that can fail: the marker fallback hands an unkeyed caller the
    // latest number — the value the ledger must refuse.
    expect(requestNumberFor({})).toBe(n);
    expect(keyedRequestNumberFor({})).toBeUndefined();
    expect(keyedRequestNumberFor(undefined)).toBeUndefined();
  });

  // Mutation: `endUpstreamAttempt(opts?.ledgerReqN ?? reqN, …)` in the capture
  // ⇒ RED — the stranger's end point joins the live request as its attempt 0.
  test("a capture without the keyed key writes an orphan; the retained state is untouched", async () => {
    const id = identity();
    retainIdentity(id);
    beginAttempt(id.req_n, { role: "sonnet", step: 0, direction: null });
    // The NAMING number is deliberately the live request's own: it must not be
    // taken for the join.
    const cap = createResponseCapture("openai", "m", true, id.req_n, {
      status: 200,
      provider: "P",
    });
    cap.usageFrame({ type: "message_delta", usage: { input_tokens: 9, output_tokens: 2 } });
    cap.done({ stop_reason: "end_turn", closed: true });

    // The live request then ends for real, and joins.
    endUpstreamAttempt(id.req_n, OK_END);
    const res = jsonResponse(200);
    producedResponse(id.req_n, res);
    answeredRequest(id.req_n, res);
    await waitIdle();

    const lines = readLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      req_n: null,
      attempt: null,
      final: null,
      machine: null,
      parser: "openai",
      in: 9,
      cache_read: 0,
      cache_create: 0,
      out: 2,
    });
    expect(lines[1]).toMatchObject({
      req_n: id.req_n,
      attempt: 0,
      final: true,
      machine: "seat-a",
      status: "ok",
    });
  });
});

// ---- derivations ------------------------------------------------------------------

describe("#1697 — identity derivations mirror the Python readers", () => {
  describe("cwd_tail (scripts/lib/cwd_lane.py) — the reader's axis value, character for character", () => {
    test("basename of the LAST `Primary working directory:` marker, lowercased", () => {
      expect(deriveCwdTail("Primary working directory: D:\\Dev\\claudish\n")).toBe("claudish");
      expect(deriveCwdTail("Primary working directory: /home/dev/roo-extensions")).toBe(
        "roo-extensions"
      );
      expect(deriveCwdTail("Primary working directory: C:\\Users\\dev\\My Project")).toBe(
        "my project"
      );
      expect(deriveCwdTail("Primary working directory: \\\\server\\share\\ws")).toBe("ws");
    });

    test("the `(was …)` / `(previously …)` group is removed; a trailing separator too", () => {
      expect(
        deriveCwdTail("Primary working directory: d:\\dev\\alpha-lane (was c:\\dev\\alpha-lane)")
      ).toBe("alpha-lane");
      expect(
        deriveCwdTail("Primary working directory: D:\\Dev\\claudish (previously D:\\old)")
      ).toBe("claudish");
      expect(deriveCwdTail("Primary working directory: D:\\Dev\\claudish\\")).toBe("claudish");
    });

    test("LAST marker wins (a body may quote an older preamble)", () => {
      expect(
        deriveCwdTail(
          "Primary working directory: d:\\old\r\n…quoted echo…\nPrimary working directory: d:\\new"
        )
      ).toBe("new");
    });

    test("a bare word, a relative path, a lone backslash or a quoted example is not a cwd → null", () => {
      expect(deriveCwdTail("Primary working directory: claudish")).toBeNull();
      expect(deriveCwdTail("Primary working directory: .\\repo")).toBeNull();
      expect(deriveCwdTail("Primary working directory: \\s*([^\\n]+)")).toBeNull();
      expect(deriveCwdTail("Primary working directory: <your-project-directory>")).toBeNull();
      expect(deriveCwdTail("Primary working directory: d:\\dev\\<lane-workspace>")).toBeNull();
      // A drive letter WITHOUT a separator: `C:\` loses its trailing separator first.
      expect(deriveCwdTail("Primary working directory: C:\\")).toBeNull();
      expect(deriveCwdTail("Primary working directory: \nnext line")).toBeNull();
      expect(deriveCwdTail("no marker here")).toBeNull();
      expect(deriveCwdTail(null)).toBeNull();
      expect(deriveCwdTail("")).toBeNull();
    });

    test("a POSIX root publishes the axis value `(root)`", () => {
      expect(deriveCwdTail("Primary working directory: /")).toBe("(root)");
    });

    test("not rewritten: a workspace may end in `)`, carry a space or an accent", () => {
      expect(deriveCwdTail("Primary working directory: d:\\dev\\ws (main)")).toBe("ws (main)");
      expect(deriveCwdTail("Primary working directory: d:\\dev\\aé b|c")).toBe("aé b|c");
    });

    test("the line stops at the first quote (the JSON string ends there)", () => {
      expect(deriveCwdTail('Primary working directory: d:\\dev\\ws","cache_edits":{"x":1}')).toBe(
        "ws"
      );
    });
  });

  describe("subagent (scripts/lib/subagent_flag.py)", () => {
    const header = (flag: string) =>
      `x-anthropic-billing-header: cc_version=2.1.273.abc; cc_entrypoint=cli; cc_workload=main; ${flag}`;

    test("the billing header's cc_is_subagent decides: true, or false when the flag is absent", () => {
      expect(deriveSubagentFlag(header("cc_is_subagent=true"), null)).toBe(true);
      expect(deriveSubagentFlag(header("cc_is_subagent=false"), null)).toBe(false);
      expect(deriveSubagentFlag(header("other=1"), null)).toBe(false);
    });

    test("the LAST header segment carrying pairs wins (a quoted echo cannot override it)", () => {
      expect(
        deriveSubagentFlag(
          `${header("cc_is_subagent=true")}\n…\n${header("cc_is_subagent=false")}`,
          null
        )
      ).toBe(false);
      expect(
        deriveSubagentFlag(
          `${header("cc_is_subagent=false")}\n…\n${header("cc_is_subagent=true")}`,
          null
        )
      ).toBe(true);
    });

    test("the last value of a header ends with its line — the next line is not part of it", () => {
      const text = `${header("cc_is_subagent=true")}\nx-anthropic-other-ids: 1; 2; 3`;
      expect(deriveSubagentFlag(text, null)).toBe(true);
    });

    test("no header: the JSON-key fallback form says true, anything else is unknown (null)", () => {
      expect(deriveSubagentFlag(null, '{"device_id":"abc","session_id":"s"}')).toBeNull();
      expect(deriveSubagentFlag("plain system text", null)).toBeNull();
      expect(deriveSubagentFlag(null, '{"cc_is_subagent": true}')).toBe(true);
      expect(deriveSubagentFlag(null, '{"cc_is_subagent":true}')).toBe(true);
      expect(deriveSubagentFlag(null, '{"cc_is_subagent": false}')).toBeNull();
      // The fallback is read ONLY when no header exists.
      expect(deriveSubagentFlag(header("cc_workload=main"), '{"cc_is_subagent":true}')).toBe(false);
    });
  });

  describe("session8", () => {
    test("first 8 hex chars of metadata.user_id's session_id, lowercased", () => {
      expect(
        deriveSession8('{"device_id":"deadbeef-1234","session_id":"0A1B2C3D-9988-7766"}')
      ).toBe("0a1b2c3d");
      expect(deriveSession8("user_abc")).toBeNull();
      expect(deriveSession8(null)).toBeNull();
      expect(deriveSession8('{"session_id":"xyz"}')).toBeNull();
    });
  });
});

// ---- #1797: the cwd_tail fallback --------------------------------------------------

describe("#1797 — cwd_tail fallback: the preamble is read where Claude Code writes it", () => {
  const text = (t: string) => ({ type: "text", text: t });
  const user = (...blocks: unknown[]) => ({ role: "user", content: blocks });
  /** The harness preamble: a long message, the marker deep inside (measured: ≥ 5 000 chars in). */
  const preamble = (cwd: string) =>
    `You are Claude Code.\n${"context line\n".repeat(400)}# Environment info\n- Primary working directory: ${cwd}\n- Is a git repository: true`;

  test('an inline `role: "system"` message is read wherever it sits: index 1 (fresh), index 4 (after a compaction)', () => {
    expect(
      deriveCwdTailFromMessages([
        user(text("hello")),
        { role: "system", content: preamble("D:\\Dev\\CoursIA-2") },
      ])
    ).toBe("coursia-2");
    expect(
      deriveCwdTailFromMessages([
        user(text("This session is being continued from a previous conversation…")),
        { role: "assistant", content: [text("Understood.")] },
        user(text("continue")),
        { role: "assistant", content: [text("Working…")] },
        { role: "system", content: [text(preamble("d:\\dev\\roo-extensions"))] },
      ])
    ).toBe("roo-extensions");
  });

  test("the traffic-mxws.py window: the first 3 text blocks of each of the first 2 messages", () => {
    // The older `<env>` harness block, in the first user message.
    expect(
      deriveCwdTailFromMessages([
        user(text("<env>\nPrimary working directory: d:\\dev\\alpha-lane"), text("go on")),
      ])
    ).toBe("alpha-lane");
    // Third block of the first message: still inside the window.
    expect(
      deriveCwdTailFromMessages([
        user(text("a"), text("b"), text("Primary working directory: /home/dev/ws")),
      ])
    ).toBe("ws");
    // The second message counts too, string or blocks.
    expect(
      deriveCwdTailFromMessages([
        user(text("hi")),
        { role: "user", content: "Primary working directory: D:\\Dev\\ws-b" },
      ])
    ).toBe("ws-b");
  });

  test("a deeper echo never wins: block 4+ of the first messages, any block of a later user / assistant / tool message", () => {
    // Measured shape (64 of 1 218 rows): the compaction summary QUOTES an
    // older preamble, as the 15th block of the first user message.
    const summaryEcho = [
      ...Array.from({ length: 14 }, (_, i) => text(`context ${i}`)),
      text(
        "This session is being continued…\n…\nPrimary working directory: D:\\Dev\\quoted-old-lane\n…"
      ),
    ];
    expect(
      deriveCwdTailFromMessages([
        user(...summaryEcho),
        { role: "system", content: preamble("D:\\Dev\\ci-relance-32322") },
      ])
    ).toBe("ci-relance-32322");
    // A tool_result, an assistant message and a later user message are not searched.
    expect(
      deriveCwdTailFromMessages([
        user(text("hi")),
        { role: "system", content: preamble("D:\\Dev\\real-lane") },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: "Primary working directory: D:\\Dev\\tool-echo",
            },
          ],
        },
        {
          role: "assistant",
          content: [text("Primary working directory: D:\\Dev\\assistant-echo")],
        },
        user(text("the log said: Primary working directory: D:\\Dev\\user-echo")),
      ])
    ).toBe("real-lane");
    // With no harness message, an echo past the window leaves the value null.
    expect(deriveCwdTailFromMessages([user(...summaryEcho)])).toBeNull();
    expect(
      deriveCwdTailFromMessages([
        user(
          text("a"),
          text("b"),
          text("c"),
          text("Primary working directory: D:\\Dev\\block-3-echo")
        ),
      ])
    ).toBeNull();
  });

  test("LAST marker wins across what is read: a later `# Environment` update overrides the first preamble", () => {
    // Measured shape (112 of 1 218 rows): the working directory changed mid-session.
    expect(
      deriveCwdTailFromMessages([
        user(text("hi")),
        { role: "system", content: preamble("D:\\Dev\\roo-extensions") },
        { role: "assistant", content: [text("ok")] },
        user(text("more")),
        {
          role: "system",
          content:
            "# Environment information (updated during session):\n" +
            "- Primary working directory: D:\\Dev\\roo-extensions\\.claude\\worktrees\\wt-5386-preservation (was D:\\Dev\\roo-extensions)\n" +
            "- Is a git repository: true",
        },
      ])
    ).toBe("wt-5386-preservation");
    // Two markers in one harness message: the last one.
    expect(
      deriveCwdTailFromMessages([
        {
          role: "system",
          content: "Primary working directory: d:\\old\n…\nPrimary working directory: d:\\new",
        },
      ])
    ).toBe("new");
  });

  test("the LAST marker decides even when it does not parse — the capture reader's rule, so a later quoted example nulls an earlier path", () => {
    expect(
      deriveCwdTailFromMessages([
        { role: "system", content: preamble("D:\\Dev\\real-lane") },
        {
          role: "system",
          content:
            "<system-reminder>\nThe user sent a new message while you were working:\n" +
            "Primary working directory: <your-project-directory>\n</system-reminder>",
        },
      ])
    ).toBeNull();
  });

  test("not an array, empty, or malformed entries: null, and nothing throws", () => {
    expect(deriveCwdTailFromMessages(undefined)).toBeNull();
    expect(deriveCwdTailFromMessages(null)).toBeNull();
    expect(deriveCwdTailFromMessages("messages")).toBeNull();
    expect(deriveCwdTailFromMessages([])).toBeNull();
    expect(
      deriveCwdTailFromMessages([
        null,
        "x",
        7,
        { role: "system" },
        { role: "system", content: 42 },
        { role: "system", content: [null, 3, { type: "text", text: 9 }] },
      ])
    ).toBeNull();
  });

  test("bounded read: past 1 MiB of text the marker is simply not sought", () => {
    const filler = { role: "system", content: "x".repeat(600_000) };
    const late = { role: "system", content: preamble("D:\\Dev\\too-late") };
    expect(deriveCwdTailFromMessages([filler, late])).toBe("too-late");
    expect(deriveCwdTailFromMessages([filler, filler, late])).toBeNull();
  });
});

// ---- location ---------------------------------------------------------------------

describe("#1697 — location and file name", () => {
  test("CLAUDISH_USAGE_LEDGER_DIR wins; else <capture dir>/usage-ledger; else nothing", () => {
    expect(resolveUsageLedgerDir()).toBe(DIR);
    process.env.CLAUDISH_USAGE_LEDGER_DIR = "  ";
    process.env.CLAUDISH_CAPTURE_DIR = join(ROOT, "captures");
    expect(resolveUsageLedgerDir()).toBe(join(ROOT, "captures", "usage-ledger"));
    process.env.CLAUDISH_USAGE_LEDGER_DIR = join(ROOT, "explicit");
    expect(resolveUsageLedgerDir()).toBe(join(ROOT, "explicit"));
    Reflect.deleteProperty(process.env, "CLAUDISH_USAGE_LEDGER_DIR");
    Reflect.deleteProperty(process.env, "CLAUDISH_CAPTURE_DIR");
    expect(resolveUsageLedgerDir()).toBeNull();
  });

  test("the capture dir alone configures the ledger (the hub's default shape)", async () => {
    Reflect.deleteProperty(process.env, "CLAUDISH_USAGE_LEDGER_DIR");
    const captures = join(ROOT, "captures");
    process.env.CLAUDISH_CAPTURE_DIR = captures;
    serve();
    await waitIdle();
    const lines = readLines(join(captures, "usage-ledger"));
    expect(lines).toHaveLength(1);
  });

  test("file name is the UTC day", () => {
    expect(usageLedgerFileName(new Date("2026-12-13T23:59:59.999Z"))).toBe(
      "usage-2026-12-13.ndjson"
    );
    expect(usageLedgerFileName(new Date("2027-01-01T00:00:00.000Z"))).toBe(
      "usage-2027-01-01.ndjson"
    );
    expect(usageLedgerFileName(new Date("2028-02-29T12:00:00.000Z"))).toBe(
      "usage-2028-02-29.ndjson"
    );
  });
});
