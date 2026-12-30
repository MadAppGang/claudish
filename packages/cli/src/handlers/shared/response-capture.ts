/**
 * Response-side SSE capture (temporary diagnostic — gated by CLAUDISH_CAPTURE_DIR).
 *
 * Pairs with the request-body capture in fork/middleware/request-logger.ts so we
 * can inspect the FULL request→response of a hung/blocked stream offline. Every
 * stream parser (anthropic-sse, openai-sse, native passthrough) taps its outgoing
 * bytes here. At stream close we write the accumulated SSE to a `resp-*.sse` file
 * and emit a one-line stdout marker visible in `docker logs`.
 *
 * No-op when CLAUDISH_CAPTURE_DIR is unset, so this is invisible in normal operation.
 *
 * The stdout marker is the key real-time signal: if a `[Request]` line appears in
 * docker logs but its matching `[resp ...]` marker never does, the stream hung
 * server-side (the parser loop never reached close).
 */

import { mkdirSync, appendFileSync } from "fs";
import { writeFile } from "fs/promises";

import { getInstanceId } from "../../instance-id.js";
import {
  endUpstreamAttempt,
  usageFrameBlock,
  usageLedgerConfigured,
  UsageAccumulator,
  type UsageLedgerStatus,
} from "../../fork/usage-ledger.js";
import { getRelayModeSnapshot } from "./relay-mode-snapshot.js";
import { respMarkerLine } from "./traffic-markers.js";

// The resp-*.sse write is FIRE-AND-FORGET, for the same reason the request-side
// capture is (commit 180f1cb, incident 2026-08-20): Bun is single-threaded, and
// over a Docker bind-mount to a Windows dir one slow writeFileSync freezes EVERY
// handler - including the 4s /health heartbeat the relay failover keys off.
// That fix landed on request-logger.ts only; this file kept writeFileSync while
// holding the LARGER payloads (a finalized glm-5.2 stream runs 700-950 KB against
// a request body's ~535 KB), so the response side stayed the bigger stall of the
// two. Diagnosed 2026-08-24 with po-2023: type-1 hub degradations (/health 4.5ms
// -> 7.8s, load-independent, self-resolving) are each preceded by a SALVE of
// giant response finalizations; an isolated giant produces none.
//
// The stdout marker is emitted BEFORE the write is dispatched, deliberately: it
// is the real-time hang signal (a [Request] line with no matching [resp] means
// the parser loop never reached close), so it must not wait on disk I/O.
let captureDirReady: string | null = null;

function ensureCaptureDir(dir: string): boolean {
  if (captureDirReady === dir) return true;
  try {
    mkdirSync(dir, { recursive: true }); // no-op on an existing dir, never throws EEXIST
    captureDirReady = dir;
    return true;
  } catch (e) {
    process.stdout.write(`  [resp] mkdir error: ${String(e)}\n`);
    return false;
  }
}

/** Test seam: forget the memoized dir so a fresh tmpdir is re-created. */
export function __resetCaptureDirMemo(): void {
  captureDirReady = null;
}

/**
 * The request counter request-logger increments (globalThis.__capN) — same
 * correlation key the [resp] marker uses. Exported for the [ttft] markers so
 * req→first-token→close lines join without re-reading the global ad hoc.
 */
export function currentRequestNumber(): number {
  const g = globalThis as Record<string, unknown>;
  return (g.__capN as number) ?? 0;
}

export interface ResponseCapture {
  /** Tap outgoing bytes (raw Uint8Array or a pre-encoded SSE string). */
  tap(chunk: Uint8Array | string): void;
  /** Record a lifecycle note (e.g. "message_stop", "synthetic-finalize", "error"). */
  note(label: string): void;
  /**
   * Ledger tap (#1697): hand over one EMITTED Anthropic-shaped frame. The
   * coherent-triple rule reads `.message.usage` on `message_start` and
   * `.usage` on `message_delta` — the object in hand, never a re-parse.
   *
   * `opts.seed` (#2103): the frame is the proxy's OWN synthetic start, whose
   * usage is the seed (#179/#518 — the session's previous context, or 100), not
   * the provider's measurement. A ledger line that only ever saw a seed says
   * its size is unknown instead of pricing the guess as fresh input.
   */
  usageFrame(frame: unknown, opts?: { seed?: boolean }): void;
  /** Flush to disk + emit stdout marker. Idempotent. */
  done(extra?: Record<string, unknown>): void;
}

/** What the caller knows about the upstream response (#1697 ledger fields). */
export interface ResponseCaptureOptions {
  /** Upstream HTTP status — the ledger's `http`. */
  status?: number;
  /** Provider name — the ledger's `provider`. */
  provider?: string;
  /** Header latency; with the first-chunk time it yields `ttft_ms`. */
  headerLatencyMs?: number;
  /**
   * The ledger's join key: the request number as `keyedRequestNumberFor`
   * returns it (undefined when the request is not keyed). Deliberately NOT
   * the capture's own `reqN`: that one falls back to the global counter for
   * callers without a request object, which is fine for a file name and
   * wrong for an attribution.
   */
  ledgerReqN?: number;
}

const NOOP: ResponseCapture = {
  tap() {},
  note() {},
  usageFrame() {},
  done() {},
};

/**
 * Derive the ledger `status` from a capture's `done()` extras — the words the
 * parsers ALREADY hand the capture, never a threshold of the ledger's own:
 *
 *   `refused_local`  a policy refusal the proxy surfaces itself (`reason`);
 *   `client_cancel`  the client left (`closed === false`);
 *   `broken`         the attempt did not end the way the provider meant it to:
 *                    an exception path (`stop_reason` "exception" — every
 *                    `catch*` path carries it, measured), an in-stream error
 *                    that was handled
 *                    ("error-graceful", the Responses lane's "api-error"), a
 *                    death (`reason` "error"), an end without the wire's
 *                    terminator (openai's "unexpected", the Responses lane's
 *                    "interrupted");
 *   `ok`             every other closed end — the ones no marker
 *                    distinguishes included: an unterminated end on
 *                    gemini/ollama (their `finalize("done")` covers it) and an
 *                    anthropic end without `message_stop`, which the parser
 *                    repairs with a synthetic tail.
 *
 * First match wins: a refusal classified by the refusal layer stays a refusal
 * whatever else the extras carry.
 */
function deriveEndStatus(extra?: Record<string, unknown>): {
  status: UsageLedgerStatus;
  stop_reason: string | null;
  closed: boolean | null;
} {
  const closed = typeof extra?.closed === "boolean" ? extra.closed : null;
  const stop = typeof extra?.stop_reason === "string" ? extra.stop_reason : null;
  const reason = typeof extra?.reason === "string" ? extra.reason : null;
  const path = typeof extra?.path === "string" ? extra.path : null;
  let status: UsageLedgerStatus = "ok";
  if (reason === "policy-refusal") status = "refused_local";
  else if (closed === false) status = "client_cancel";
  else if (
    stop === "exception" ||
    stop === "error-graceful" ||
    reason === "error" ||
    reason === "unexpected" ||
    path === "interrupted" ||
    path === "api-error"
  )
    status = "broken";
  return { status, stop_reason: stop, closed };
}

/**
 * Create a response capture for one stream. `label` identifies the parser
 * (e.g. "anthropic", "openai", "native"). Returns a no-op when capture is off
 * — unless the usage ledger is configured (#1697): the ledger works with
 * `CLAUDISH_USAGE_LEDGER_DIR` alone, and `enabled = false` (relay nominal
 * forward) keeps it silent by contract.
 */
export function createResponseCapture(
  label: string,
  model: string,
  enabled = true,
  reqN?: number,
  opts?: ResponseCaptureOptions
): ResponseCapture {
  const captureDir = process.env.CLAUDISH_CAPTURE_DIR;
  // `enabled = false` lets the relay nominal forward reuse the passthrough stream
  // without writing an orphan resp-*.sse (no matching req capture on the sidecar;
  // the hub captures centrally) — and, by the same contract, without a ledger
  // line either (#1697 pin 5: a NOMINAL seat writes nothing).
  const captureUsable = !!captureDir && enabled;
  const ledgerUsable = enabled && usageLedgerConfigured();
  if (!captureUsable && !ledgerUsable) return NOOP;

  const decoder = new TextDecoder();
  let sse = "";
  const notes: string[] = [];
  let events = 0;
  let finished = false;
  const startedAt = Date.now();
  let firstChunkAt: number | null = null;
  const usage = new UsageAccumulator();

  // Correlate with the request counter. Callers pass the number frozen at
  // ingestion (requestNumberFor) — reading the global here instead would label
  // this capture with whichever request is current at response time, breaking
  // the req-*↔resp-* pairing under concurrency. Global stays as fallback for
  // callers without a request object — for the resp-* name only: the ledger
  // joins on `opts.ledgerReqN` (keyedRequestNumberFor), and never guesses.
  const g = globalThis as Record<string, unknown>;
  const reqNumber = reqN ?? (g.__capN as number) ?? 0;

  return {
    tap(chunk: Uint8Array | string) {
      if (firstChunkAt === null) firstChunkAt = Date.now();
      if (!captureUsable) return;
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      sse += text;
      // Count SSE events (data: lines) for a quick at-a-glance summary.
      let idx = 0;
      while ((idx = text.indexOf("\ndata:", idx)) !== -1) {
        events++;
        idx += 6;
      }
    },
    note(noteLabel: string) {
      if (!captureUsable) return;
      notes.push(`+${Date.now() - startedAt}ms ${noteLabel}`);
    },
    usageFrame(frame: unknown, opts?: { seed?: boolean }) {
      if (!ledgerUsable) return;
      const block = usageFrameBlock(frame);
      if (block) usage.block(block, opts?.seed === true);
    },
    done(extra?: Record<string, unknown>) {
      if (finished) return;
      finished = true;
      try {
        if (ledgerUsable) {
          const end = deriveEndStatus(extra);
          const snap = usage.snapshot();
          endUpstreamAttempt(opts?.ledgerReqN, {
            parser: label,
            model_served: model || null,
            provider: opts?.provider ?? null,
            http: opts?.status ?? null,
            status: end.status,
            stop_reason: end.stop_reason,
            closed: end.closed,
            // #2103 — the input counters are the PROVIDER's, or they are
            // unknown. The seed (#179/#518: the session's previous context, or
            // 100) is a guess the proxy made for the client's sake; a line that
            // only ever saw it says `null` instead of carrying a number the
            // cost readers would price as fresh input. `out` keeps what was
            // streamed, measured or not.
            usage_in: snap.measured ? snap.in : null,
            usage_cache_read: snap.measured ? snap.cache_read : null,
            usage_cache_create: snap.measured ? snap.cache_create : null,
            usage_out: snap.out,
            ttft_ms:
              opts?.headerLatencyMs !== undefined && firstChunkAt !== null
                ? Math.max(0, opts.headerLatencyMs + (firstChunkAt - startedAt))
                : null,
            elapsed_ms: Date.now() - startedAt,
          });
        }
      } catch {
        // the ledger must never break the capture
      }
      if (!captureUsable) return;
      try {
        if (!ensureCaptureDir(captureDir)) return;
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const safeModel = String(model).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
        const file = `${captureDir}/resp-${process.pid}-r${String(reqNumber).padStart(4, "0")}-${ts}-${label}-${safeModel}.sse`;
        const header =
          `# claudish response capture\n` +
          `# parser=${label} model=${model} reqN=${reqNumber} pid=${process.pid}\n` +
          // #662 — same rationale as the request side: `pid` is 1 in every
          // container life, the instanceId discriminates lives. Its OWN header
          // line, never the filename: the .sse readers anchor on the
          // `^# parser=...` line (compaction-trend, native-consumption,
          // ws-out-census) — an extra line is invisible to them.
          `# instance=${getInstanceId()}\n` +
          `# elapsed_ms=${Date.now() - startedAt} events~=${events}\n` +
          `# notes=${notes.join(" | ")}\n` +
          (extra ? `# extra=${JSON.stringify(extra)}\n` : "") +
          `# ${"=".repeat(60)}\n\n`;
        const stopReason = extra?.stop_reason ?? "?";
        const closed = extra?.closed ?? "?";
        process.stdout.write(
          respMarkerLine(label, model, reqNumber, events, sse.length, closed, stopReason, Date.now() - startedAt, file)
        );
        // Fire-and-forget: see the note at the top of this file.
        writeFile(file, header + sse).catch((e) => {
          process.stdout.write(`  [resp] capture write error: ${String(e)}\n`);
        });
      } catch (e) {
        process.stdout.write(`  [resp] capture error: ${String(e)}\n`);
      }
    },
  };
}

/**
 * Durably append an upstream error body to a survives-recreates log.
 *
 * Non-ok upstream responses (429 quota, 402 payment, 500, …) short-circuit
 * BEFORE the stream parser runs, so `createResponseCapture` never taps them —
 * their bodies lived only in stdout, which a `docker compose up` recreate
 * wipes. That made the exact 429 wording needed to calibrate `isQuotaExhaustion`
 * unreachable after the fact (incident 2026-08-11 morning: the GLM cap-5h 429
 * body was lost to a container recreate done the same evening for the failover
 * deploy). This appends one JSON line per error to
 * `${CLAUDISH_CAPTURE_DIR}/upstream-errors.log`, which is bind-mounted on the
 * hub and so survives recreates — the next saturation leaves a durable trail.
 *
 * No-op when `CLAUDISH_CAPTURE_DIR` is unset. Never throws.
 */
export function appendUpstreamError(entry: {
  model: string;
  provider: string;
  status: number;
  body: string;
  /** #1697 — the ledger join key (`keyedRequestNumberFor`); omitted when the request is not keyed. */
  reqN?: number;
  /**
   * #1697 — the `provider`/`model_served` pair a SERVED line publishes for the
   * same attempt (the provider profile's `name`, the bare model name the resp-*
   * capture records). The log line keeps `model`/`provider` as they always
   * were; the ledger takes this pair, so one convention holds across its
   * served and refused lines. Falls back to `model`/`provider`.
   */
  ledgerModel?: string;
  ledgerProvider?: string;
  /**
   * #1876 — which subscription window refused, and the reset it announced
   * (a native 429's `representative-claim`, read by anthropic-usage-watch).
   * Additive on the NDJSON line: readers of the five original fields ignore
   * it. `unknown` / null mean the refusal named no window; any other status
   * leaves the line the five fields it always was.
   */
  rateLimitWindow?: string;
  rateLimitResetAt?: number | null;
}): void {
  // #1697 — a non-ok upstream refusal is a finished upstream attempt: its
  // ledger line is `status:"upstream_error"` with the HTTP status. Written even
  // when no capture dir is configured (the ledger has its own directory).
  try {
    endUpstreamAttempt(entry.reqN, {
      parser: null,
      model_served: entry.ledgerModel || entry.model || null,
      provider: entry.ledgerProvider || entry.provider || null,
      http: entry.status,
      status: "upstream_error",
      stop_reason: null,
      closed: null,
      usage_in: null,
      usage_cache_read: null,
      usage_cache_create: null,
      usage_out: null,
      ttft_ms: null,
      elapsed_ms: null,
    });
  } catch {
    // the ledger must never break the capture
  }
  const captureDir = process.env.CLAUDISH_CAPTURE_DIR;
  if (!captureDir) return;
  try {
    if (!ensureCaptureDir(captureDir)) return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      model: entry.model,
      provider: entry.provider,
      status: entry.status,
      body: String(entry.body).slice(0, 2048),
      // #1876 — additive: only present when the caller read a refusal's window.
      ...(entry.rateLimitWindow !== undefined && { rateLimitWindow: entry.rateLimitWindow }),
      ...(entry.rateLimitResetAt !== undefined && { rateLimitResetAt: entry.rateLimitResetAt }),
    });
    // Kept SYNCHRONOUS on purpose: appends must not interleave, the payload is
    // capped at 2 KB, and this path only runs on an upstream error - it is not
    // the per-response hot path the fire-and-forget note above describes.
    appendFileSync(`${captureDir}/upstream-errors.log`, line + "\n");
  } catch {
    // capture must never crash claudish
  }
}

/**
 * Durable one-line record of a connection-CLASS upstream failure (#844).
 *
 * `appendUpstreamError` above records HTTP non-ok responses — a body the
 * upstream wrote. A connection failure (dns/refused/unreachable/closed,
 * classified by connection-error.ts) never gets an HTTP response, so it
 * produced NO durable line: the `{kind, code}` the classifier computes went
 * to stdout only, and a container recreate erased it. Measured 03/11
 * (po-2027): the 16:37:23Z "Cannot reach Z.AI" left zero entries while the
 * 14:56:34Z 1308 of the same afternoon sits in the log with its exact
 * request_id — after the fact, the transport failure was undiagnosable
 * (was it ETIMEDOUT? ENETUNREACH? the classifier's catch-all? the message
 * cannot say, `unreachable` is also the default for unknown codes).
 *
 * Same contract as `appendUpstreamError`: synchronous append, only on the
 * failure path (never the hot loop), payload capped, never throws, no-op
 * without CLAUDISH_CAPTURE_DIR. Sibling file — `upstream-errors.log`'s
 * NDJSON shape (status/body) is read by traffic tooling and must not grow
 * a second variant.
 *
 * #877: the line also carries the relay context of THIS process when one is
 * configured — `relay_mode` ("autonomous"|"nominal") and `relay_down_trigger`
 * (the flip's reason class, empty when not flipped). Measured po-2027
 * (03→05/11): 199 client-visible 400s where 185/199 sat inside an AUTONOMOUS
 * episode, and after a recreate `docker logs` is gone, so nothing durable
 * could join "the hub was unreachable" with "the provider was unreachable" —
 * the only distinction between THIS seat's WAN and a provider outage. On a
 * hub (no relay state) both fields are absent; there is nothing to say.
 */
export function appendConnectionError(entry: {
  model: string;
  provider: string;
  kind: string;
  code: string;
  endpoint: string;
  elapsed_ms: number;
  /** #1697 — the ledger join key (`keyedRequestNumberFor`); omitted when the request is not keyed. */
  reqN?: number;
  /** #1697 — same meaning as `appendUpstreamError`'s: the served-line pair. */
  ledgerModel?: string;
  ledgerProvider?: string;
}): void {
  // #1697 — the upstream attempt died with no HTTP status at all: a FINISHED
  // attempt that served nothing, `broken` on the ledger (never a local refusal
  // — the proxy's own answer that follows is the consequence, not the cause).
  try {
    endUpstreamAttempt(entry.reqN, {
      parser: null,
      model_served: entry.ledgerModel || entry.model || null,
      provider: entry.ledgerProvider || entry.provider || null,
      http: null,
      status: "broken",
      stop_reason: null,
      closed: null,
      usage_in: null,
      usage_cache_read: null,
      usage_cache_create: null,
      usage_out: null,
      ttft_ms: null,
      elapsed_ms: Math.round(entry.elapsed_ms),
    });
  } catch {
    // the ledger must never break the capture
  }
  const captureDir = process.env.CLAUDISH_CAPTURE_DIR;
  if (!captureDir) return;
  try {
    if (!ensureCaptureDir(captureDir)) return;
    const relay = getRelayModeSnapshot();
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      model: entry.model,
      provider: entry.provider,
      kind: entry.kind,
      code: entry.code,
      endpoint: String(entry.endpoint).slice(0, 512),
      elapsed_ms: Math.round(entry.elapsed_ms),
      ...(relay ? { relay_mode: relay.mode, relay_down_trigger: relay.downTrigger } : {}),
    });
    appendFileSync(`${captureDir}/connection-errors.log`, line + "\n");
  } catch {
    // capture must never crash claudish
  }
}
