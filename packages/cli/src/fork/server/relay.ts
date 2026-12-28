/**
 * Relay / sidecar mode (fork extension).
 *
 * A claudish container can run as a *sidecar* on each cluster machine:
 *   - NOMINAL   → forward raw Anthropic-API requests to a central hub (po-2023),
 *                 preserving the central live view + captures + 30:1 compression.
 *   - AUTONOMOUS→ when the hub is unreachable (detected with hysteresis), the
 *                 request falls through to the normal local pipeline so the
 *                 machine keeps serving during an outage.
 *
 * When no upstream is configured the process is the HUB itself: no RelayState is
 * created and the /v1/messages route behaves exactly as before (zero change).
 *
 * NEVER-HANG (priority #1): the forwarded response is piped through
 * `createAnthropicPassthroughStream` (ping keepalive + finalizeWithError), so a
 * mid-stream hub death still emits a terminal message_stop. A *pre-stream*
 * forward failure returns `null` → the caller falls through to local handling for
 * that single request, and the failure feeds the prober's hysteresis.
 *
 * Capture is mode-aware *for free*: the relay branch is wired BEFORE logRequest /
 * the handler capture points, so nominal forwards never capture locally (the hub
 * captures centrally). Autonomous requests skip the relay branch → normal path →
 * local capture (used for outage reconciliation). The forward's own response pipe
 * passes `capture: false` so it never writes an orphan resp-*.sse in nominal.
 */

import type { Context } from "hono";
import { gzipSync, gunzipSync } from "node:zlib";
import { log, logStderr } from "../../logger.js";
import { getInstanceId } from "../../instance-id.js";
import { setRelayModeSnapshot } from "../../handlers/shared/relay-mode-snapshot.js";
import type { RelayModeSnapshot } from "../../handlers/shared/relay-mode-snapshot.js";
import { createAnthropicPassthroughStream } from "../../handlers/shared/stream-parsers/anthropic-sse.js";
import { boundRetryUpstream } from "../../handlers/shared/first-event-watchdog.js";
import { carryNoticeHeader } from "../../handlers/shared/failover-stream-notice.js";
import { carryServedModelHeader } from "../../handlers/shared/served-model-header.js";
import {
  isMarkedUpstreamError,
  UPSTREAM_ERROR_HEADER,
  UPSTREAM_ERROR_MARKER,
} from "../../handlers/shared/upstream-error-marker.js";
import { isQuotaExhaustion } from "../failover.js";
import { isKeylessExempt } from "../../handlers/shared/keyless-exempt.js";
import { PROBE_HEADER, PROBE_MARKER } from "../../handlers/shared/liveness-probe.js";
import { assignRequestNumber, requestNumberFor } from "../middleware/request-logger.js";
import { ttftMarkerLine } from "../../handlers/shared/traffic-markers.js";
import { buildOverflowRecoveryMessage } from "../../handlers/shared/context-overflow.js";
import { anthropicMessageToChatCompletion } from "../../handlers/shared/anthropic-to-openai.js";

/** Headers we must not blindly forward to the upstream. */
const HOP_BY_HOP = new Set([
  "host", "connection", "keep-alive", "transfer-encoding", "te",
  "trailer", "upgrade", "content-length", "content-encoding",
]);

export interface RelayState {
  /** Upstream hub base URL, e.g. "http://192.168.0.50:3000" or "https://models.myia.io". */
  upstream: string;
  /** gzip the forwarded request body (WAN externals only). */
  compress: boolean;
  /** Injected as x-api-key on the forward so the hub's auth accepts it. */
  proxyKey?: string;
  /** Current health verdict (prober-owned). true → relay, false → autonomous. */
  alive: boolean;
  consecutiveFail: number;
  consecutiveOk: number;
  /** ms epoch of the last alive→false / false→true transition (recovery cooldown). */
  lastFlipAt: number;
  /**
   * #323 (review B1): the header-phase AbortControllers currently waiting on
   * upstream headers. The prober's NOMINAL→AUTONOMOUS flip aborts every one of
   * them: at a 360s budget the flip (~210s: stall detector 180s + 3 heartbeats)
   * is the FIRST thing that knows the waits are dead, and without this release
   * every forward dispatched inside the detection window would sit out the full
   * budget — ~160s of pure dead time per request, per machine, on the exact
   * 2026-09-02 wedge shape this module documents. Controllers are flagged
   * `_relayFlipAbort` before the abort so the fallthrough can label them apart
   * from a budget deadline (`aborted-on-autonomous`) and neither markFail a
   * second time nor get retried.
   */
  headerWaiters: Set<AbortController>;
  /**
   * #156: the upstream's /health published OUR OWN instanceId — the upstream IS
   * this process, whatever the URL says (the 2026-09-19 ARR-loop shape). Sticky
   * per detection: latched true by `heartbeat()`, cleared when a reply stops
   * matching. Published on /health as `selfLoop`.
   */
  selfLoop: boolean;
  /**
   * v27 — heartbeat FAILURE-EPISODE bookkeeping, log-only. `consecutiveFail`
   * feeds the hysteresis (and is shared with in-band forward failures); this
   * latch answers the other question, which the 2026-11-01 episodes left open:
   * *what* failed and *how long* it took. Open while heartbeats are failing,
   * null once one succeeds. Never read by a decision path.
   */
  hbEpisode?: { startedAt: number; failures: number; firstShape: string } | null;
  /**
   * #867 AC2 — recovery-episode bookkeeping, log-only, never read by a decision
   * path. `recoveredAt` is set when a heartbeat episode closes INTO a queue
   * (the RECOVERED line, only when the relay is already AUTONOMOUS — a blip
   * recovered in NOMINAL opens no queue, CR ai-01 6680495144), `probeAttempts`
   * is written by every deepProbe() call. proberTick ties them into ONE line at
   * the NOMINAL flip — queue RECOVERED→NOMINAL = wait (cooldown floor + tick
   * alignment) + probe (per-attempt latencies). Before this, the two ends of the
   * ~83 s median queue existed as separate log lines and only a hand re-assembly
   * of docker logs could link them; the cooldown's share was invisible.
   */
  recoveredAt?: number;
  probeAttempts?: { model: string; ms: number; ok: boolean; reason: string }[];
  /**
   * #587 g1 — the hub's last observed `/health` body, log-only (no decision path
   * reads it). The issue's minute-join had turned zero complete pairs because
   * the relay journaled only its own verdict: `eventLoopMax60sMs` and
   * `activeStreams` exist live on the hub and nowhere in this log. Every flip
   * now carries the last thing the hub said, in the same line. `null` values
   * mean the field was ABSENT on the hub image — never report absent as 0.
   */
  lastHealth?: {
    instanceId: string;
    eventLoopMax60sMs: number | null;
    activeStreams: number | null;
    at: number;
  };
}

// ── Hysteresis tuning ──────────────────────────────────────────────
// Failover FAST (the 2026-07-02 outage cost hours); recover SLOW (anti-flap on a
// degraded LAN). In-band forward failures and heartbeat failures feed the same
// counter, so a hard hub death flips on the third failing tick. Arithmetic on
// the prober alone (one tick every HEARTBEAT_INTERVAL_MS; a mute heartbeat
// ends at its HEARTBEAT_TIMEOUT_MS, a refused one at once): 20-30s after the
// death on an instant refusal, 24-34s on a mute hub at the 4s default
// (29-39s at the 9s maximum) — one interval more than the 2-failure arming
// this replaces. Only the flip waits: a forward that fails is re-served
// locally in the same request, whatever the counter holds.
/**
 * 3, not 2 (#1526 — user decision 2026-12-06, Q9 a). Two slow answers are not a
 * dead hub: on myia-po-2027 the heartbeat was killed at its 9 001ms budget while
 * the hub→seat leg had measured 1 098-5 904ms, and 03/12→06/12 the relay flipped
 * 117 times in 72h, each flip re-serving locally ~0.76 request whose header wait
 * it had aborted (never an already-visible stream, pinned both ways by #1494).
 * The cost of the third tick is ~10s more before AUTONOMOUS on a real hub death.
 * No kill switch: changing the threshold is a fleet decision, not a knob.
 */
const FAIL_THRESHOLD = 3; // consecutive failures → autonomous
const OK_THRESHOLD = 3; // consecutive OK heartbeats before attempting a deep probe
const RECOVERY_COOLDOWN_MS = 60_000; // min time autonomous before returning to relay
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 4_000;
/**
 * Legal range for CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS. The MIN keeps a hand-edit
 * from turning the prober into a coin flip on ordinary latency. MAX stays BELOW
 * HEARTBEAT_INTERVAL_MS on purpose: the prober ticks every 10s, so a budget at
 * or above the interval would let each tick launch another stalled heartbeat and
 * stack waits instead of measuring them.
 *
 * Why the knob exists (measured 2026-10-27, first WAN-upstream sidecar, po-2027):
 * the 4s default is calibrated against a LAN hub. Over the `models.myia.io` edge
 * the same seat measured header latencies of 3 897 ms and 18 118 ms, while the
 * deep probe — a far larger budget — answered message_stop in 1.0-1.4s EVERY
 * time. Two consecutive 4s timeouts therefore flipped the node AUTONOMOUS every
 * ~5-8 min for 2h36 (20 windows, 07:00:37Z-09:41:37Z), and each flip served the
 * in-flight requests LOCALLY: 102 glm-5.3-flash responses off-hub, on a
 * credential the hub never sees or audits. A liveness bound that is too tight
 * does not detect an outage — it manufactures one.
 */
export const MIN_RELAY_HEARTBEAT_TIMEOUT_MS = 2_000;
/**
 * The ceiling at the DEFAULT cadence. The EFFECTIVE ceiling follows the
 * resolved cadence (#1673): a seat that sets CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS
 * to 25 s can carry a 24 s budget — which is what a slow edge needs.
 */
export const MAX_RELAY_HEARTBEAT_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS - 1_000;
/**
 * Per-tick read of CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS (never cached — same
 * rationale as resolveForwardHeadersTimeoutMs: an operator turns this mid-incident).
 * Empty/unset mean the default: compose injects every listed name as ""
 * (#310 review) and Number("") === 0, so a naive parse would turn every
 * unconfigured container into a zero-timeout heartbeat. Garbage and out-of-range
 * values also fall back to the default rather than silently disarming the prober.
 */
export function resolveHeartbeatTimeoutMs(): number {
  const raw = process.env.CLAUDISH_RELAY_HEARTBEAT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return HEARTBEAT_TIMEOUT_MS;
  const n = Number(raw);
  if (
    !Number.isFinite(n) ||
    n < MIN_RELAY_HEARTBEAT_TIMEOUT_MS ||
    n > resolveMaxHeartbeatTimeoutMs()
  ) {
    return HEARTBEAT_TIMEOUT_MS;
  }
  return Math.floor(n);
}
/**
 * #1673 — the prober's CADENCE, per seat: CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS.
 *
 * Why (measured 2026-12-12, myia-po-2027, issue #1673): the hub's published
 * port holds a NEW connection's answer for 2.4-7.4 s (the coordinator's
 * three-path probe, 900 samples per path from po-2025) — and up to 23.8 s
 * through the `models.myia.io` gate — while an ESTABLISHED connection
 * answers in ~112 ms. The seat's 9 s heartbeat budget sits INSIDE that
 * distribution: six AUTONOMOUS episodes in 4h20 on 12/12, every one of them
 * a `timeout after 9000ms`, 9.9 % of the time in AUTONOMOUS. The edge was
 * never down — the bound was (the same lesson as 2026-10-27, above).
 *
 * The cadence is what CARRIES that bound: the timeout's ceiling is DERIVED
 * from it (interval − 1 s), so a seat that cannot raise the timeout alone
 * needs a longer interval. The price is latency on BOTH sides, and not the
 * same on each (#1681). The flip waits FAIL_THRESHOLD failing ticks — 2-3
 * cadences plus the heartbeat's budget: 24-34 s at the 10 s default on the
 * 4 s budget, 74-99 s at 25 s on a 24 s budget. The return waits
 * OK_THRESHOLD OK ticks AND the RECOVERY_COOLDOWN_MS cooldown since the
 * flip, then the deep probe: a hub back right after the flip returns at
 * 60-70 s at 10 s and 60-85 s at 25 s (the cooldown dominates); a hub back
 * after the cooldown, 20-30 s (at 10 s) / 50-75 s (at 25 s) after its
 * return. Arithmetic from the three constants; only the 10 s floor is
 * measured (relay-internals.md, #867).
 *
 * READ ONCE AT STARTUP: the cadence is a setInterval, so a mid-process change
 * could not take effect anyway, and the timeout's ceiling is derived from the
 * SAME value — the two must never disagree. A seat changes it by recreating
 * its container; the compose file is the only place that can carry it.
 *
 * Absent, empty, garbage or out of range = the 10 s default: the current
 * behaviour, unchanged.
 */
export const MIN_RELAY_HEARTBEAT_INTERVAL_MS = 5_000;
export const MAX_RELAY_HEARTBEAT_INTERVAL_MS = 60_000;

/** The ceiling the timeout's range is clamped to, at the resolved cadence. */
export function resolveMaxHeartbeatTimeoutMs(): number {
  return getHeartbeatIntervalMs() - 1_000;
}

/** The raw env read: the legal range, the empty guard, the default. */
export function resolveHeartbeatIntervalMs(): number {
  const raw = process.env.CLAUDISH_RELAY_HEARTBEAT_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return HEARTBEAT_INTERVAL_MS;
  const n = Number(raw);
  if (
    !Number.isFinite(n) ||
    n < MIN_RELAY_HEARTBEAT_INTERVAL_MS ||
    n > MAX_RELAY_HEARTBEAT_INTERVAL_MS
  ) {
    return HEARTBEAT_INTERVAL_MS;
  }
  return Math.floor(n);
}

/**
 * The STARTUP read (#1673: "read at startup"). Memoized on first use: the
 * cadence is a setInterval, and the timeout's ceiling is derived from this
 * same value — a mid-process change would let the two disagree.
 */
let heartbeatIntervalMs: number | null = null;
export function getHeartbeatIntervalMs(): number {
  if (heartbeatIntervalMs === null) heartbeatIntervalMs = resolveHeartbeatIntervalMs();
  return heartbeatIntervalMs;
}

/** Test-only: the memo above is a startup read by design (#1673). */
export function resetHeartbeatIntervalMsForTests(): void {
  heartbeatIntervalMs = null;
}
/**
 * Pre-stream deadline (the body stream itself is unbounded). This is NOT a liveness
 * detector — the heartbeat prober owns that (10s interval, FAIL_THRESHOLD
 * consecutive failures → AUTONOMOUS).
 * Its only job is to stop a black-holed connection from hanging a request forever,
 * so it must sit ABOVE the hub's normal header latency, not inside it.
 *
 * Measured on ai-01 → models.myia.io, 2026-08-10, ordinary glm-5.2 streaming POSTs:
 * first byte at 2.5s / 3.1s / 3.4s / **8.3s**. The former 5s bound sat in the middle
 * of that distribution, so routine upstream latency aborted the forward and the
 * request fell through to the local pipeline — silently (markFail only speaks
 * once the failure count reaches FAIL_THRESHOLD) and expensively (the hub's
 * in-flight provider call is orphaned but still billed, then the sidecar
 * re-runs the same prompt locally).
 * Worse, on a CLAUDISH_NO_ANTHROPIC machine that fallthrough reroutes a native
 * target to the budget model — a policy-visible behavior change caused by latency.
 *
 * #320: the 30s value sat inside the hub's own LEGITIMATE header waits, not above
 * them. The hub's header-phase contract is bounded by two mechanisms of its own
 * (composed-handler.ts): the first-event watchdog confines a mute upstream to
 * CLAUDISH_FIRST_EVENT_TIMEOUT_MS (300s default), and an overload path may hold the
 * response for "transport 60s + patient backoff ~305s ≈ 6 min, well under the
 * 10-min client timeout" — the contract a DIRECT client of the hub enjoys. A relay
 * cutting at 30s defeated both: measured 2026-10-03/04, every >30s hub header wait
 * was raw upstream latency in GLM bursts (salves 35-92s, queue to 221s, max 221s;
 * ZERO `[Overload]` patient-retry lines in 83,695 log lines — the backoff loop
 * never fired), so the relay was amputating waits the hub was faithfully holding
 * for its provider. Each cut stalled the client 30s, orphaned the hub's in-flight
 * (billed) call, replayed the prompt on the local cascade (invisible to central
 * capture, possibly PAYG), and could flip the machine AUTONOMOUS via the failure
 * streak. The default is now derived from the hub's contract, not the first-byte
 * sample: 360s = the ~6 min a live hub may legitimately spend before its first
 * header, still 4 min under the client's own 10-min timeout. The bound is a
 * BACKSTOP: a genuinely wedged hub is detected elsewhere and sooner — /health's
 * stall detector counts a request from the moment it enters the middleware
 * (stream-registry.ts, pendingRequests), so header-phase silences feed the 503 the
 * prober already acts on (180s default) — this deadline only guarantees the client
 * turn ends even if that whole chain somehow stays quiet.
 *
 * Abort-on-AUTONOMOUS-flip IS wired (#323 review B1). The residual without it is
 * not "one request": a wedged-but-/health-answering hub (the 2026-09-02 shape,
 * 2h27 fleet-wide) is detected in ~210s (stall detector 180s + 3 heartbeats) —
 * every forward dispatched inside that window (a sidecar holds 7-10 in flight,
 * plus each new arrival) would otherwise sit out the full 360s budget, ~160s of
 * dead time per request after the flip already knew. markFail's transition now
 * aborts every registered header waiter (RelayState.headerWaiters), the abort
 * carries its own fallthrough label (`aborted-on-autonomous`), and it never
 * markFails a second time. Liveness stays with the prober; this deadline is the
 * backstop for a flip that somehow never comes.
 */
export const FORWARD_HEADERS_TIMEOUT_MS = 360_000;

/**
 * Legal range for CLAUDISH_RELAY_HEADER_TIMEOUT_MS. The MIN keeps an operator from
 * re-creating the original 5s bug (first byte measured at up to 8.3s on ORDINARY
 * traffic — a budget inside that spread demotes routine requests to local). The
 * MAX is the client's documented 10-min timeout: past it the client has abandoned
 * the turn, so the bound protects no one while the local replay never happens.
 * `0` is NOT a legal "disable" here — an unbounded header wait is exactly the
 * never-hang violation this bound exists to prevent; use MAX for the longest wait.
 */
export const MIN_FORWARD_HEADERS_TIMEOUT_MS = 5_000;
export const MAX_FORWARD_HEADERS_TIMEOUT_MS = 600_000;

/**
 * Per-request read of CLAUDISH_RELAY_HEADER_TIMEOUT_MS (never cached — same
 * rationale as stallThresholdMs: this is a knob an operator turns mid-incident).
 * Empty/unset mean the default — NOT 0: compose injects every listed name as ""
 * (#310 review), and Number("") === 0, so a naive parse would turn every
 * unconfigured container into an instant-timeout relay. Garbage and out-of-range
 * values also fall back to the default rather than silently disarming the bound.
 */
export function resolveForwardHeadersTimeoutMs(): number {
  const raw = process.env.CLAUDISH_RELAY_HEADER_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return FORWARD_HEADERS_TIMEOUT_MS;
  const n = Number(raw);
  if (
    !Number.isFinite(n) ||
    n < MIN_FORWARD_HEADERS_TIMEOUT_MS ||
    n > MAX_FORWARD_HEADERS_TIMEOUT_MS
  ) {
    return FORWARD_HEADERS_TIMEOUT_MS;
  }
  return Math.floor(n);
}

/**
 * #1209 — the header deadline for a request whose answer is BUFFERED
 * (`stream` not `true`: both SDKs send the field, and the API's default is false).
 *
 * Why the streamed deadline cannot serve it: a non-streaming request is buffered
 * on the hub (`collectAnthropicSseToMessage`), so the hub sends its headers only
 * at the END of the generation. The 360 s bound therefore measured the whole
 * generation, not the time to first byte — and no setting could pass it, the
 * knob's ceiling being 600 s. At its expiry the relay replayed the request on
 * the local pipeline: a second generation of the same prompt, against a hub
 * that was still paying for the first. Measured on the ai-01 sidecar (08/12,
 * issue thread): six `gc@glm-5.4` `stream:false` turns (`max_tokens=65536`)
 * between 01:52Z and 03:03Z, the first replay landing in the GLM Coding
 * overload wall (`patient retry 1/6` …); the 03:00Z case was a ~645 s
 * generation, cut at 360 s and paid again locally.
 *
 * 900 s = 15 min: above the one buffered generation measured on this path
 * (~645 s), and under the caller budgets that matter — 1 200 s for the nb_coder
 * callers after their own mitigation, 1 800 s for the g5 judge. Still a BOUND,
 * on purpose: an unbounded header wait is the never-hang violation the streamed
 * bound exists to prevent, and a client that leaves ends the wait sooner
 * anyway (#1649). Past it the relay answers itself instead of replaying — see
 * `forwardToUpstream`.
 *
 * No knob yet, deliberately: no seat has asked for a value other than this one.
 * A knob is a compose name, a coverage test and an empty-safe resolver (#320,
 * #310); it is added when a seat needs it, not before.
 */
export const FORWARD_HEADERS_TIMEOUT_SYNC_MS = 900_000;

/**
 * #1209 — is this request answered by a BUFFERED response? The same predicate
 * the `[ttft]` sync label uses (the non-stream response branch below): `stream`
 * absent is the API's `stream:false`, so absent means buffered.
 */
export function isBufferedForward(body: unknown): boolean {
  return (body as { stream?: unknown } | undefined)?.stream !== true;
}

/**
 * #1209 — the header deadline a forward arms. `explicitMs` (tests, a caller
 * that decides for itself) wins for BOTH classes; the route passes nothing, and
 * each class then takes its own bound — the buffered class measures a
 * generation, the streamed class the time to first byte.
 */
export function effectiveForwardHeadersTimeoutMs(body: unknown, explicitMs?: number): number {
  if (explicitMs !== undefined) return explicitMs;
  return isBufferedForward(body)
    ? FORWARD_HEADERS_TIMEOUT_SYNC_MS
    : resolveForwardHeadersTimeoutMs();
}
export const DEEP_PROBE_TIMEOUT_MS = 30_000;

/**
 * Budget of the FIRST deep-probe attempt only (#867 track 2). The second attempt
 * (the glm-5.3 fallback, #636) keeps the full {@link DEEP_PROBE_TIMEOUT_MS}.
 *
 * Measured on po-2027 over 50 WAN flips (2026-11-03→05, docker logs, issue #867):
 * 27 of 39 completed first attempts on the haiku-shaped id EXPIRED at the full
 * 30 s (`first attempt … failed (TimeoutError)`), and every one of those was
 * followed by a fallback answer in 1 012–1 606 ms; the first attempts that did
 * succeed took 11.0–29.4 s, one at 29.4 s within 600 ms of the ceiling. The
 * recovery formula measured on the same seat: `window − probe ≈ 70 − t` (t =
 * heartbeat timeout) — i.e. every expired first attempt adds its WHOLE budget
 * on top of the cooldown floor, and it did so on 69 % of flips.
 *
 * Capping only the first attempt at 10 s moves the worst case from ~34 s of
 * probe to ~14 s WITHOUT touching coverage: a would-succeed-at-15s haiku
 * attempt now spills to the fallback, which answers in the SAME tick — the
 * probe was already defined as "true if either attempt passes" (#636). The
 * verdict changes in ONE case only: a first attempt that would have passed
 * between this budget and 30 s while the fallback fails on a non-quota error
 * (a quota wall already counts as liveness). That probe now reads false and
 * the gate waits for 3 more OK heartbeats. Every expired first attempt
 * measured on po-2027 was followed by a passing fallback. The arming
 * (FAIL_THRESHOLD heartbeat failures) and the cooldown (60 s, the anti-flap)
 * are NOT touched by this constant — that separation is the whole point of
 * putting the cap on the attempt, not on the recovery loop.
 *
 * Successful haiku first attempts measured at 11–16 s DO get preempted by this
 * cap; that is the accepted trade. The alternative (raising the whole probe to
 * 30 s and letting it ride) is exactly the 69 %-of-flips regression this bound
 * exists to remove.
 */
export const DEEP_PROBE_FIRST_ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * Legal range for CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS. The MIN keeps a
 * hand-edit from arming an effectively zero budget (below ~1 s the first
 * attempt becomes decorative — every probe would spill to the fallback, and a
 * TRANSIENT overload on haiku would never be measured on its own lane). The
 * MAX is {@link DEEP_PROBE_TIMEOUT_MS} itself: a first-attempt budget above
 * the probe's outer bound is the unbounded case re-entering by the window.
 */
export const MIN_PROBE_FIRST_ATTEMPT_TIMEOUT_MS = 1_000;
export const MAX_PROBE_FIRST_ATTEMPT_TIMEOUT_MS = DEEP_PROBE_TIMEOUT_MS;

/**
 * Per-call read of CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS (never cached — same
 * rationale as the resolvers above: an operator turns this mid-incident).
 * Empty/unset mean the 10 s default (compose injects every listed name as ""
 * and Number("") === 0, #310); garbage and out-of-range values fall back to the
 * default rather than arming a cap nobody asked for. **`0` is the kill
 * switch**: it restores the pre-#867 behavior byte for byte (first attempt at
 * the full 30 s) without a code change.
 */
export function resolveProbeFirstAttemptTimeoutMs(): number {
  const raw = process.env.CLAUDISH_RELAY_PROBE_FIRST_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEEP_PROBE_FIRST_ATTEMPT_TIMEOUT_MS;
  const n = Number(raw);
  if (n === 0) return DEEP_PROBE_TIMEOUT_MS;
  if (
    !Number.isFinite(n) ||
    n < MIN_PROBE_FIRST_ATTEMPT_TIMEOUT_MS ||
    n > MAX_PROBE_FIRST_ATTEMPT_TIMEOUT_MS
  ) {
    return DEEP_PROBE_FIRST_ATTEMPT_TIMEOUT_MS;
  }
  return Math.floor(n);
}
/** #80 part 2: one retry on a connect-phase failure before falling through
 * (the Docker Desktop tunnel's chronic resets — see forwardToUpstream). */
const CONNECT_RETRIES = 1;
const CONNECT_RETRY_DELAY_MS = 250;

/**
 * #1649 — the status of the answer a relay returns when ITS client left while
 * the forward waited for the hub's headers. Nobody reads it (the socket is
 * gone); it exists so the route sees a non-null Response and does NOT fall
 * through to the local pipeline, which would pay an upstream for a client who
 * is no longer there. 499 is the conventional "client closed request" code; the
 * body names no quota and no rate limit, so no failover classifier can match it.
 */
export const RELAY_CLIENT_GONE_STATUS = 499;

/** #1649 — the countable marker of a forward cancelled by its client's departure. */
export const RELAY_CLIENT_GONE_MARKER = "forward cancelled — client gone";

function relayClientGoneResponse(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "api_error",
        message: "client closed the request before the hub answered (#1649)",
      },
    }),
    { status: RELAY_CLIENT_GONE_STATUS, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * #1209 — countable marker of a buffered forward the relay answered itself:
 * its header wait ended on the deadline and the request was NOT replayed locally.
 */
export const RELAY_SYNC_TIMEOUT_MARKER =
  "header-timeout on a non-stream request — recoverable turn returned";

/**
 * #1209 — response header of that turn, carrying the wait the request actually
 * spent. A programmatic consumer cannot tell a factual notice from a model's
 * text by the body alone; the header is how it tells them apart. Set on no
 * other path.
 */
export const RELAY_SYNC_TIMEOUT_HEADER = "x-claudish-relay-sync-timeout";

/**
 * #1209 — the factual notice a buffered forward gets at its header deadline.
 * `timeoutMs` is the deadline this request was GIVEN; pass the elapsed wait
 * when the runtime's own bound ended it (#1590), never a budget it never had.
 */
export function relaySyncTimeoutText(elapsedMs: number, timeoutMs: number): string {
  // One template literal, no concatenation: lint/style/useTemplate rejects a
  // literal + expression chain, and one unused template would be its own
  // finding (measured 13/12, gates C). The text is load-bearing — the pin
  // asserts "within 20 ms" and "was not replayed locally" verbatim.
  return `[claudish] The hub did not return this non-streaming answer within ${Math.round(
    timeoutMs
  )} ms (${Math.round(elapsedMs)} ms waited). A non-streaming answer carries its headers only at the end of the generation, so that deadline measured the generation. The request was not replayed locally — no second generation was started here — and the hub may still be generating it. Retrying sends a new request. A streamed request (stream: true) carries its headers with the first event and is not bound this way.`;
}

/**
 * #1209 — the recoverable turn for a buffered forward that spent its header
 * deadline: the house's #79 shape (HTTP 200 + a factual text — the same
 * constructor the context-overflow and policy-refusal turns use), on the
 * client's OWN wire, since the relay is path-aware.
 *
 * Why 200 and not an error status: the measured callers are SDK clients, and
 * an SDK replays a 5xx, a 429 or a 408 on its own (openai-python: twice by
 * default) — a 504 here would re-POST the request and buy the third generation
 * this change exists to prevent. A 4xx would stop the SDK by blaming a
 * well-formed request. The 200 turn ends the client's turn with the facts.
 *
 * 0 input tokens, like the policy-refusal turn: nothing was read for THIS
 * answer, and inventing a size would move the client's context gauge. No
 * `x-claudish-served-model`: nothing served (#1128 — omitted, never guessed).
 */
function relaySyncTimeoutResponse(
  reqPath: string,
  body: unknown,
  elapsedMs: number,
  timeoutMs: number
): Response {
  const clientModel = (body as { model?: unknown } | undefined)?.model;
  const model = typeof clientModel === "string" && clientModel.length > 0 ? clientModel : "unknown";
  const message = buildOverflowRecoveryMessage(
    relaySyncTimeoutText(elapsedMs, timeoutMs),
    0,
    model
  );
  const wait = String(Math.round(elapsedMs));
  if (reqPath === "/v1/chat/completions") {
    return new Response(JSON.stringify(anthropicMessageToChatCompletion(message, model)), {
      status: 200,
      headers: { "Content-Type": "application/json", [RELAY_SYNC_TIMEOUT_HEADER]: wait },
    });
  }
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      [RELAY_SYNC_TIMEOUT_HEADER]: wait,
    },
  });
}

/**
 * Read the JSON request body, inflating a gzipped body if present.
 *
 * WAN external sidecars gzip the forwarded request body (Content-Encoding: gzip)
 * to save uplink on the constrained asymmetric link; the hub inflates here. Most
 * runtimes do NOT auto-inflate request bodies, but some do — so we detect the
 * gzip magic bytes (0x1f 0x8b) rather than trusting the header blindly, which
 * makes this correct (and non-throwing) whether or not the runtime already
 * inflated. Falls back to plain c.req.json() when no gzip encoding is declared —
 * zero cost on the LAN path.
 */
export async function readRequestBody(c: Context): Promise<any> {
  const encoding = (c.req.header("content-encoding") ?? "").toLowerCase();
  if (!encoding.includes("gzip")) {
    return c.req.json();
  }
  const raw = Buffer.from(await c.req.arrayBuffer());
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const jsonBuf = isGzip ? gunzipSync(raw) : raw;
  return JSON.parse(jsonBuf.toString("utf-8"));
}

export function createRelayState(opts: {
  upstream: string;
  compress?: boolean;
  proxyKey?: string;
}): RelayState {
  // A relay is configured in THIS process ⇒ the capture layer can say the mode
  // from boot (#877). On a hub this constructor never runs, so the snapshot
  // stays null and connection-error lines carry no relay fields at all.
  setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
  return {
    upstream: opts.upstream.replace(/\/+$/, ""),
    compress: opts.compress ?? false,
    proxyKey: opts.proxyKey,
    alive: true, // optimistic at boot; the first heartbeat corrects within ~HEARTBEAT_INTERVAL_MS
    consecutiveFail: 0,
    consecutiveOk: 0,
    lastFlipAt: 0,
    headerWaiters: new Set(),
    selfLoop: false,
  };
}

/**
 * #877 — the flip's reason, reduced to the stable vocabulary the durable
 * connection-error line joins on (`heartbeat` / `forward-connect` /
 * `forward-http-<status>`). markFail's raw reason can carry a detail suffix
 * (`forward-connect: getaddrinfo ENOTFOUND …`); the detail stays in the log
 * line, the snapshot keeps the class.
 */
function triggerFromReason(reason: string): string {
  const colon = reason.indexOf(":");
  return (colon === -1 ? reason : reason.slice(0, colon)).trim();
}

/** Single write point for the snapshot — keeps mode and trigger coherent. */
function publishRelayMode(snapshot: RelayModeSnapshot): void {
  setRelayModeSnapshot(snapshot);
}

/**
 * Strip userinfo from an upstream that `new URL` cannot parse.
 *
 * `[^/]*` (not `[^/@]+`) so the cut lands on the LAST `@` before the path: an
 * unencoded `@` inside the password made the narrow class stop at the first one
 * and republish the tail. Measured 2026-09-20 in review of #159:
 * `https://user:p@ss@not a url` → `https://ss@not a url`. `new URL` reads that
 * form correctly, so the hole existed only on the unparseable branch — which is
 * precisely the branch whose whole job is to leak nothing.
 *
 * Shared by `/health` publication and by log redaction so the regex, and the
 * reason it is written this way, live in ONE place.
 */
function stripUnparseableUserinfo(upstream: string): string {
  return upstream.replace(/\/\/[^/]*@/, "//");
}

/**
 * #160: the upstream, safe to LOG. `/health` already refused to publish
 * credentials (see `relayHealthFields`), but three log lines interpolated
 * `state.upstream` verbatim — boot, and both hysteresis transitions. A relay
 * upstream may legitimately carry basic-auth userinfo (`https://user:pass@host`,
 * the documented SearXNG form), and `docker logs` is read by every cycle, quoted
 * into dashboard reports and archived: a credential there outlives the session
 * that printed it.
 *
 * Deliberately NARROWER than the `/health` field, which publishes the origin
 * only: a log keeps host, port and path, because those are what makes a
 * misconfigured upstream diagnosable. **A credential-free upstream is returned
 * byte-identical**, so on every machine in the fleet today these lines do not
 * change at all — the redaction arms only for the form that needs it.
 *
 * Never throws: an unparseable upstream degrades to the regex above.
 */
export function redactUpstreamForLog(upstream: string): string {
  try {
    const u = new URL(upstream);
    if (!u.username && !u.password) return upstream;
    u.username = "";
    u.password = "";
    // `toString()` re-adds the trailing slash `createRelayState` strips.
    return u.toString().replace(/\/+$/, "");
  } catch {
    return stripUnparseableUserinfo(upstream);
  }
}

/**
 * #157: the role this node believes it is playing, for `/health`. On
 * 2026-09-19 a hub recreated as a relay forwarding to ITSELF (ARR loops back)
 * served 4h40 of `200 {"status":"ok"}` while flapping 193 times — healthy and
 * false at the same time, invisible to every prober, because `/health` said
 * nothing about the role. Same family as the 02/09 outage this handler's
 * comment documents: a 200 that doesn't say what the process is.
 *
 * Reads two in-memory fields — constant-time, no I/O, never throws. The
 * upstream is published as ORIGIN ONLY: `/health` is unauthenticated, and an
 * upstream configured with userinfo (`https://user:pass@host`, the documented
 * SearXNG form) would leak a credential on it.
 */
export function relayHealthFields(
  relay?: RelayState
): { role: "hub" | "relay-nominal" | "relay-autonomous"; upstream: string | null } {
  if (!relay?.upstream) return { role: "hub", upstream: null };
  let upstream: string;
  try {
    upstream = new URL(relay.upstream).origin;
  } catch {
    // Unparseable config: still never publish credentials — strip any userinfo.
    // See `stripUnparseableUserinfo` for why the class is `[^/]*`.
    upstream = stripUnparseableUserinfo(relay.upstream);
  }
  return { role: relay.alive ? "relay-nominal" : "relay-autonomous", upstream };
}

function markFail(state: RelayState, reason: string): void {
  state.consecutiveOk = 0;
  state.consecutiveFail++;
  if (state.alive && state.consecutiveFail >= FAIL_THRESHOLD) {
    state.alive = false;
    state.lastFlipAt = Date.now();
    // #877 — the durable connection-error line must be able to say the seat
    // was AUTONOMOUS *and why it flipped*, for the windows `docker logs` no
    // longer holds after a recreate.
    publishRelayMode({ mode: "autonomous", downTrigger: triggerFromReason(reason) });
    // #323 (review B1) — release the in-flight header waits on the flip. The
    // flip is the earliest trustworthy verdict that those waits are dead (the
    // stall detector + 3 heartbeats ≈ 210s, vs a 360s budget they would each
    // otherwise sit out). Flag BEFORE aborting so forwardToUpstream's catch can
    // tell a flip-abort from its own deadline (distinct fallthrough label, no
    // second markFail, no pointless retry).
    if (state.headerWaiters) {
      for (const ctl of state.headerWaiters) {
        (ctl as any)._relayFlipAbort = true;
        ctl.abort();
      }
    }
    log(
      `[Relay] upstream ${redactUpstreamForLog(state.upstream)} DOWN after ${state.consecutiveFail} failure(s) (${reason}) → AUTONOMOUS`,
      true
    );
  }
}

/**
 * Log EVERY per-request fallthrough. `markFail` only speaks once the failure
 * count reaches FAIL_THRESHOLD, so a single forward failure used to be
 * completely invisible while still changing behavior: the request is served by the local pipeline, so it
 * escapes central capture (attribution hole) and, on a CLAUDISH_NO_ANTHROPIC
 * machine, a native target is rerouted to the budget model. Silent degradation of
 * that kind is the one thing a relay must never do.
 * Not called from the prober — heartbeat failures would spam one line per 10s tick.
 */
function logFallthrough(state: RelayState, reason: string): void {
  log(
    `[Relay] forward failed (${reason}) → this request served LOCALLY ` +
      `[${state.consecutiveFail}/${FAIL_THRESHOLD} before AUTONOMOUS]`,
    true
  );
}

/**
 * #763 — a relayed request that DIES upstream before its first client-visible
 * event leaves no local trace at all, and the seat that emitted it therefore
 * cannot answer "did it pass through me?" from its own logs.
 *
 * Why it is invisible today, by construction: `[ttft]` is written on the first
 * USEFUL event (a 4xx has none), `[Request]` comes from `logRequest` — never
 * called on the relay branch — and a nominal relay writes no capture on purpose
 * (the hub captures centrally). So a burst of rejected requests reads exactly
 * like a burst that bypassed the sidecar.
 *
 * One bounded line per forwarded non-OK response: status, route, and the
 * request size as the CLIENT sent it (pre-gzip — the compressed figure would
 * make two seats' `bytes_in` incomparable). Never a body, never a header value:
 * the docker log is readable by the whole hub, the same discipline #761 states
 * for the STEP-ADVANCE marker. Instrumentation only — no new retry, no capture,
 * no behavior change on any path.
 *
 * Measured shape it exists for (#763): 26 `POST /v1/chat/completions` rejected
 * 400 before inference, bodies 890 524 → 1 002 085 bytes, and zero lines in the
 * sidecar's log naming the route.
 */
function logUpstreamNonOk(
  status: number,
  route: string,
  bytesIn: number,
  contentLength: string | null
): void {
  const out = contentLength && /^\d+$/.test(contentLength) ? contentLength : "-";
  logStderr(
    `[relay] upstream-nonok status=${status} route=${route} bytes_in=${bytesIn} bytes_out=${out}`
  );
}

// ── #279: per-request hop marker ────────────────────────────────────
// #156's heartbeat identity sees a node forwarding to ITSELF (its own /health
// comes back). It cannot see (a) the boot window — `alive` starts optimistic,
// so a request arriving before the ~10s first heartbeat still forwards — nor
// (b) an A→B→A cycle, where each node's /health is answered by the OTHER node
// and every id comparison says "healthy, not self". The request itself is the
// only witness that traverses the loop: each forward appends its sender's
// instanceId to a hop list, and a node that finds ITS OWN id in the list it
// received is, by construction, re-receiving a request it already forwarded.

/**
 * #279: the hop-list header. Appended-to on every forward (never replaced —
 * upstream ids are the evidence), checked on arrival. A plain custom header in
 * the same survival class as X-Claudish-Machine (which the copy loop in
 * `forwardToUpstream` preserves across the hop); it must never collide with
 * `authorization` / `x-proxy-key` handling, and it carries nothing but random
 * per-process nonces, derived from nothing.
 */
export const HOPS_HEADER = "x-claudish-hops";

/**
 * #1445 — the consumer's own credential, carried beside the cluster key.
 *
 * The relay authenticates the HOP with `x-proxy-key`; the credential that
 * decides a scoped allowlist is the client's. `authorization` already travels
 * verbatim, but this branch overwrites `x-proxy-key` with the cluster key and
 * deletes `x-api-key` (a stale copy of the cluster key there would re-arm the
 * hub's proxyKey→Anthropic swap). Rather than conditionally keeping either —
 * which would need the relay to know every key the HUB accepts, including the
 * previous one during a rotation — every client value that is not THIS relay's
 * cluster key is re-homed into this dedicated header first, and the hub reads
 * it for the scope decision only. An HTTP list: a client may hold two such
 * values (one per header), and a chained relay merges into what arrived.
 * Stripped before api.anthropic.com with every other `x-claudish-*` header
 * (native-handler.ts), so a consumer secret never reaches a provider.
 */
export const CONSUMER_KEY_HEADER = "x-claudish-consumer-key";

/** Split an HTTP list header into its trimmed, non-empty items. */
function splitList(value: string | undefined | null): string[] {
  if (!value) return [];
  return value.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * The most list items CONSUMER_KEY_HEADER may carry. The relay writes at most
 * two values per hop and a key rarely holds a comma, so 16 leaves a wide margin.
 * The runs below grow with the square of the item count and are built before
 * any credential is checked: the list has to be bounded.
 */
export const CONSUMER_KEY_MAX_ITEMS = 16;

/**
 * #1445 — the credentials carried in CONSUMER_KEY_HEADER, as the hub presents
 * them to the scope decision. A key value is an opaque string and may itself
 * contain a comma, so every contiguous run of list items is a candidate too:
 * a comma-bearing key still authenticates after the hop, and is never dropped
 * from the scope decision. (Only the relay writes a list here, joining with a
 * bare comma — the shape this recovers.)
 *
 * `null` past CONSUMER_KEY_MAX_ITEMS: the caller must REFUSE the request.
 * Reading only the first items would drop a credential from the scope decision,
 * and a client could then hide its own scoped key behind filler.
 */
export function parseConsumerKeys(value: string | undefined | null): string[] | null {
  const items = splitList(value);
  if (items.length > CONSUMER_KEY_MAX_ITEMS) return null;
  const candidates: string[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j <= items.length; j++) {
      candidates.push(items.slice(i, j).join(","));
    }
  }
  return candidates;
}

export function parseHops(value: string | undefined | null): string[] {
  return splitList(value);
}

/** Append `id` to the incoming hop list, preserving whatever arrived. */
export function appendHop(value: string | undefined | null, id: string): string {
  return [...parseHops(value), id].join(",");
}

/** True when the hop list names THIS process — a forward of ours came back. */
export function hopsContainSelf(value: string | undefined | null): boolean {
  return parseHops(value).includes(getInstanceId());
}

/**
 * #279 route seam: did one of OUR forwards come back to us? The caller serves
 * the request locally instead of forwarding again (never-hang outranks
 * diagnostic cleanliness — a refusal would stall the agent) and logs one
 * forceConsole marker. Only meaningful on a relay (`options.relay` set): a hub
 * legitimately receives hop-marked forwards from its sidecars and must ignore
 * the header. Accepted trade-off: `instanceId` is published on the
 * unauthenticated `/health`, so a client COULD forge a one-hop list naming us
 * to force local serving of its own request — worst case is one request served
 * by the local cascade instead of the hub, loudly logged by the marker.
 */
export function requestLoopedBack(c: Context): boolean {
  return hopsContainSelf(c.req.raw.headers.get(HOPS_HEADER));
}

/**
 * Forward a request to the upstream hub. Returns the piped Response on success,
 * or `null` on a pre-stream failure (caller falls through to local handling).
 * A client that left before the hub's headers arrived gets neither: the forward
 * is cancelled and a 499 comes back, so the caller does not fall through (#1649).
 * A buffered (non-stream) request whose header wait ends on the deadline gets a
 * recoverable 200 turn instead of a local replay (#1209) — see
 * `FORWARD_HEADERS_TIMEOUT_SYNC_MS` for the measurement and the branch below
 * for which natures it covers. Never throws.
 */
export async function forwardToUpstream(
  c: Context,
  body: unknown,
  state: RelayState,
  headerTimeoutMs: number = effectiveForwardHeadersTimeoutMs(body)
): Promise<Response | null> {
  // Build outbound headers: copy inbound minus hop-by-hop (this PRESERVES
  // X-Claudish-Machine so central attribution survives the relay — the whole
  // point of the capture-machine-attribution foundation), then inject the
  // cluster proxy key so the hub's auth accepts the forward.
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  for (const [key, value] of c.req.raw.headers.entries()) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    if (typeof value !== "string") continue;
    headers[key] = value;
  }
  // #279 — append this process's id to the hop list (an inbound list is
  // preserved verbatim before our id: the upstream ids ARE the evidence a
  // re-visited node will check). Overwrites the copy the loop above made of
  // the inbound value, if any.
  headers[HOPS_HEADER] = appendHop(c.req.raw.headers.get(HOPS_HEADER), getInstanceId());
  // #416 — the relay's cluster key authenticates the RELAY, never its client.
  //
  // The auth middleware (registerForkExtensions, mounted before every route)
  // marks a request whose Anthropic-shaped target it admitted WITHOUT the
  // caller holding a key of its own (keyless-exempt.ts, #412). Injecting the
  // cluster key here on such a request would hand that client the fleet's
  // credential at the hub — the elevation #412 exists to close, reopened by the
  // very hop that carries it. Measured shape: a keyless native client through a
  // sidecar arrives at the hub authenticated, and `[InboundKey]`/keyless
  // accounting never sees it.
  const keyless = isKeylessExempt(c.req.raw);
  if (state.proxyKey && !keyless) {
    // Inject the cluster proxy key as x-proxy-key (NOT x-api-key). The hub's
    // auth gate accepts x-proxy-key, but NativeHandler's proxyKey→Anthropic swap
    // only triggers on x-api-key/authorization == proxyKey. Using x-proxy-key
    // means a relayed native (Opus) request does NOT swap → the client's own
    // OAuth (preserved below) passes through to Anthropic. This is what lets
    // ai-01's Opus traverse sidecar → hub → Anthropic: the hub stores no
    // Anthropic key of its own, so the x-api-key swap path would 401. Executors
    // (glm/minimax) are unaffected — they carry no OAuth, and the gate still
    // passes on x-proxy-key. See memory proxy-key-custom-header-auth.
    // #1445 — the client's OWN credential must not vanish with the two lines
    // below. A consumer authenticating with a scoped inbound key reaches the
    // hub as "fleet" unless the hub can still see that key, and the hub
    // decides every scope (#1427's pin included) from it. Re-homed, not kept
    // in place: a client value equal to a proxy key is exactly what the delete
    // and the overwrite exist for, and the relay cannot know every key the hub
    // accepts (the previous one during a rotation) — so no value it does not
    // own is judged, and none is re-presented as x-api-key or x-proxy-key.
    // BOTH headers: a scoped key presented in `x-proxy-key` is the shape a
    // relay-configured consumer naturally sends (the fleet's own carrier), and
    // overwriting it alone lost the scope on the same path the delete did.
    // See CONSUMER_KEY_HEADER.
    const carried: string[] = [];
    for (const name of ["x-proxy-key", "x-api-key"]) {
      const value = headers[name];
      if (typeof value === "string" && value.length > 0 && value !== state.proxyKey) {
        carried.push(value);
      }
    }
    if (carried.length > 0) {
      // A list, deduped, merged with whatever arrived in the carrier (a chained
      // relay re-homes into it the same way).
      headers[CONSUMER_KEY_HEADER] = [
        ...new Set([...splitList(headers[CONSUMER_KEY_HEADER]), ...carried]),
      ].join(",");
    }
    delete headers["x-api-key"]; // a stale client x-api-key==proxyKey would re-arm the hub swap
    headers["x-proxy-key"] = state.proxyKey;
    // KEEP authorization — preserves the client OAuth for native passthrough.
  } else if (keyless) {
    // Explicit decision on the two neighbouring headers, on the keyless path:
    //
    // - `x-api-key` is KEPT, unlike the keyed branch above. On that branch the
    //   delete exists to stop a stale copy of OUR cluster key re-arming the
    //   hub's proxyKey→Anthropic swap; here the value cannot be our cluster key
    //   at all — the middleware only marks keyless after `matchesProxyKey`
    //   failed on exactly this header value at THIS process's key list. What it
    //   can be is the client's own `sk-ant-…` API key, and deleting it would
    //   strip the only credential of a native client authenticating that way:
    //   the hub would then see no credential, take the #296 shape-A path, and
    //   answer 403 where the pre-#412 relay worked. The exemption means "spends
    //   its OWN credential" — so its own credential travels.
    // - `x-proxy-key` is DROPPED anyway. It is the relay's own header: a hub
    //   with a different key value would read a non-matching forwarded copy as
    //   an authentication attempt, and nothing legitimate ever puts a client
    //   value there (a matching one would have authenticated this request one
    //   line earlier, so this branch cannot see one). Not forwarding it keeps
    //   the "no key" reading at the hub unambiguous.
    delete headers["x-proxy-key"];
    // logStderr, not log(): a sidecar runs with debug off, where log() is
    // file-only and the marker would be invisible to `docker logs` — the same
    // reason the sibling `[InboundKey]` / `[Relay] forward connect failed`
    // markers exist (#212 lesson). One line per keyless forward is the
    // countable evidence for the post-deploy consumer check (#416 DoD).
    logStderr("[Relay] keyless-exempt forward — cluster key not injected (#416)");
  }

  // Serialize (body already consumed by the route's readRequestBody). Optionally
  // gzip for WAN externals — the uplink (system + history + tools) is the
  // constrained direction; the hub inflates via readRequestBody().
  let payload: Uint8Array | string = JSON.stringify(body);
  // #763 — the request size as the CLIENT sent it, captured before the optional
  // gzip: `bytes_in` must mean the same thing on a compressing WAN external and
  // on a LAN sidecar, otherwise two seats' bursts cannot be compared.
  const requestBytes = Buffer.byteLength(payload as string, "utf-8");
  if (state.compress) {
    try {
      payload = gzipSync(Buffer.from(payload as string, "utf-8"));
      headers["content-encoding"] = "gzip";
    } catch (e) {
      log(`[Relay] gzip failed, sending uncompressed: ${String(e)}`);
      payload = JSON.stringify(body);
    }
  }

  // Bound ONLY the header-fetch phase, not the (arbitrarily long) body stream.
  // AbortSignal.timeout() would keep firing after headers arrive and abort the
  // streaming body mid-flight — truncating every real response at ~5s. So use an
  // AbortController and clear the timer the instant fetch() resolves (= headers
  // received); the body then streams unbounded, and a mid-stream hub death is
  // handled by createAnthropicPassthroughStream's finalizeWithError (never-hang).
  //
  // #80 part 2 — one connect retry before falling through. The container →
  // host.docker.internal tunnel resets chronically (~1 per 8 min measured over
  // 12 h, 87 failures, while the hub itself answered /health in 4 ms throughout:
  // the defect is the Docker Desktop transport, not the hub). A connect failure
  // is a FAST failure (socket refused/reset in ms), so one retry at +250 ms
  // absorbs the blip at no perceptible cost — and an ABSORBED retry does not
  // markFail, so the chronic blips stop feeding the AUTONOMOUS hysteresis and
  // stop diverting requests to the local cascades (which the central capture
  // never sees, and which may bill PAYG the hub's subscriptions would have
  // covered). A header deadline is NOT retried (that would double the budgeted
  // stall), and neither is an HTTP 5xx (the hub answered; hysteresis owns it).
  //
  // #1590 — a runtime header timeout is a header deadline, not a connect failure.
  // Bun's own fetch timeout bounds the wait for the headers at ~300 s (measured
  // on 1.4.5: a per-request deadline enforced by a sweep about every 60 s — 9
  // staggered fetches died at the same millisecond, ages 304-360 s), so it fires
  // before our 360 s. It surfaces as `TimeoutError`, which this catch did not
  // recognise: the whole request was re-POSTed to a hub whose provider was
  // already slow (37 duplicates measured on the ai-01 sidecar, 08/12
  // 16:15-16:26Z) and markFail fed the hysteresis from a slow provider. Both legs
  // now pass `timeout: false` so headerTimer is the only bound, and a
  // `TimeoutError` that slips through anyway is classified like our own deadline
  // (no retry, no markFail).
  let res: Response | null = null;
  let lastErr: unknown = null;
  let lastWasHeaderDeadline = false;
  let lastWasRuntimeTimeout = false;
  let lastHeaderElapsedMs = 0;
  let lastWasFlipAbort = false;
  let fetchStartedAt = performance.now();
  // #1566 g2 — when the hub's headers arrived, on the last attempt. The buffered
  // branch below splits its elapsed time into the same `headers` / body fields a
  // streamed forward reports, so one histogram reads both.
  let headersAtMs = 0;
  // Path-aware forward: relay to the SAME route the client hit, so an OpenAI
  // request (/v1/chat/completions) reaches the hub's OpenAI ingress rather
  // than /v1/messages. Falls back to /v1/messages when the path is missing
  // (older callers / tests) to preserve the historical behavior.
  const reqPath =
    typeof c.req?.path === "string" && c.req.path.startsWith("/v1/")
      ? c.req.path
      : "/v1/messages";
  // #323 (review B2): ONE header deadline for the whole relayed turn. Every
  // header leg — the initial attempt, its connect retry, and each #170
  // re-forward — arms `max(0, deadline − now)`, never a fresh budget: 3 legs ×
  // 360s would spend 1 080s in headers alone, past the client's 10-min timeout,
  // and the client would abandon the turn with a timeout error instead of
  // receiving the relay's well-formed finalization. When no budget remains the
  // leg aborts immediately and returns null, so the parser surfaces the
  // original death exactly as it does today.
  const headerDeadlineAt = Date.now() + headerTimeoutMs;
  // #1649 — the CLIENT's departure, linked to every header leg. Without it a
  // client that left while the hub queued its request kept the forward alive:
  // the hub saw a live client, #1635 could not splice the waiter out of its
  // FIFO, the waiter took a plan slot, and the answer was piped into a closed
  // socket the moment its headers came back (hub `[resp] … client-cancel`
  // under 1 s; 54-64 % of glm-5.4 answers per 10-min bucket on 11/12 02:00Z).
  // The signal is the one @hono/node-server aborts when the response socket
  // closes before anything was written — always true during this phase. On a
  // runtime that never surfaces the departure (bun < 1.4, `/health`
  // `clientGoneDetect`) it never fires, and every leg behaves as before.
  // Linked to the header phase ONLY: the listener goes with the controller's
  // registration in the finally, so a forward whose headers arrived is never
  // aborted from here (its body departure is the passthrough's to handle).
  const clientSignal: AbortSignal | undefined = c.req?.raw?.signal ?? undefined;
  let lastWasClientGone = false;
  for (let attempt = 0; attempt <= CONNECT_RETRIES; attempt++) {
    // Gone before this leg starts (on arrival, or during the #80 retry pause):
    // no POST at all.
    if (clientSignal?.aborted) {
      lastWasClientGone = true;
      lastErr ??= new Error("client gone before the forward");
      lastHeaderElapsedMs = attempt === 0 ? 0 : Math.round(performance.now() - fetchStartedAt);
      break;
    }
    const headerController = new AbortController();
    const headerTimer = setTimeout(
      () => headerController.abort(),
      Math.max(0, headerDeadlineAt - Date.now())
    );
    const onClientGone = () => {
      (headerController as any)._relayClientGone = true;
      headerController.abort();
    };
    clientSignal?.addEventListener("abort", onClientGone, { once: true });
    fetchStartedAt = performance.now();
    // Registered for the prober's flip-abort (see RelayState.headerWaiters) —
    // only while headers are pending; a controller whose headers arrived must
    // not be aborted by a later flip (the body is unbounded by design).
    (state.headerWaiters ??= new Set()).add(headerController);
    try {
      // `timeout` is a Bun extension absent from bun-types 1.3.x; `false`
      // disables the runtime's own header bound so headerTimer is the only one
      // (#1590).
      const forwardInit: RequestInit & { timeout?: number | false } = {
        method: "POST",
        headers,
        body: payload,
        signal: headerController.signal,
        timeout: false,
      };
      res = await fetch(`${state.upstream}${reqPath}`, forwardInit);
      headersAtMs = performance.now();
      clearTimeout(headerTimer); // headers in → stop bounding; body is unbounded
      lastErr = null;
      break;
    } catch (e) {
      clearTimeout(headerTimer);
      lastErr = e;
      const errName = (e as { name?: unknown } | null)?.name;
      // #1649 — a departed client outranks every other reading: whatever the
      // fetch died of, nobody is left to serve, locally or by a retry.
      lastWasClientGone = (headerController as any)._relayClientGone === true;
      lastWasFlipAbort = !lastWasClientGone && (headerController as any)._relayFlipAbort === true;
      lastWasHeaderDeadline = errName === "AbortError" && !lastWasFlipAbort && !lastWasClientGone;
      lastWasRuntimeTimeout = errName === "TimeoutError" && !lastWasFlipAbort && !lastWasClientGone;
      lastHeaderElapsedMs =
        lastWasRuntimeTimeout || lastWasHeaderDeadline || lastWasClientGone
          ? Math.round(performance.now() - fetchStartedAt)
          : 0;
      // A slow upstream or a flipped hub: retrying either doubles the stall or
      // forwards to a hub we just declared dead. A runtime header timeout is the
      // same nature (#1590) — it must not re-POST the request. Nor may a
      // departed client's (#1649).
      if (lastWasClientGone || lastWasHeaderDeadline || lastWasRuntimeTimeout || lastWasFlipAbort) break;
      if (attempt < CONNECT_RETRIES) {
        log(
          `[Relay] forward connect failed (${String(e).slice(0, 80)}) — retrying ${attempt + 1}/${CONNECT_RETRIES}`,
          true
        );
        await new Promise((r) => setTimeout(r, CONNECT_RETRY_DELAY_MS));
      }
    } finally {
      state.headerWaiters.delete(headerController);
      clientSignal?.removeEventListener("abort", onClientGone);
    }
  }
  if (lastErr !== null && lastWasClientGone) {
    // #1649 — the fourth nature. Says nothing about the hub (no markFail), is
    // not latency (no header-timeout label), and above all is NOT a
    // fallthrough: the local pipeline would pay an upstream for nobody. The
    // non-null answer is what keeps the route from falling through.
    log(
      `[Relay] ${RELAY_CLIENT_GONE_MARKER} during the hub's header wait after ${lastHeaderElapsedMs}ms — no local fallthrough, no markFail (#1649)`,
      true
    );
    return relayClientGoneResponse();
  }
  if (
    lastErr !== null &&
    isBufferedForward(body) &&
    (lastWasHeaderDeadline || lastWasRuntimeTimeout)
  ) {
    // #1209 — the fifth nature, and the one that must NOT fall through. A
    // buffered answer carries its headers at the END of the generation, so a
    // header deadline on this request says "the generation outran the bound",
    // not "the hub is silent": the hub is alive (it may be generating still —
    // /health answered throughout on 08/12), and the request was already PAID
    // there. The local replay that used to follow bought the same generation a
    // second time (ai-01 08/12: six times in 71 min, the first against the GLM
    // overload wall). The non-null answer is what keeps the route from
    // replaying — the same lever as #1649, for a client that is still there.
    //
    // Two natures only, on purpose. A connect failure never reached the hub —
    // nothing is owed, and the fallthrough below is the right service. A
    // flip-abort means the prober just declared the hub dead — local service is
    // then the answer, and its label keeps it apart in the logs. A departed
    // client outranks both (the branch above). No markFail either: the deadline
    // is not liveness evidence, exactly as below.
    log(
      `[Relay] ${RELAY_SYNC_TIMEOUT_MARKER} after ${lastHeaderElapsedMs}ms (${
        lastWasRuntimeTimeout ? "runtime fetch timeout" : `${headerTimeoutMs}ms budget`
      }) — no local replay, no markFail (#1209)`,
      true
    );
    return relaySyncTimeoutResponse(
      reqPath,
      body,
      lastHeaderElapsedMs,
      lastWasRuntimeTimeout ? lastHeaderElapsedMs : headerTimeoutMs
    );
  }
  if (lastErr !== null) {
    // Three outcomes of opposite natures land here, and only one of them
    // says anything about whether the HUB is alive. (#1209: a BUFFERED request
    // at a header deadline no longer lands here — the branch above answers it.)
    //
    // A refused / reset / DNS-failed connection is direct evidence the hub is
    // unreachable, so it feeds the hysteresis — that is what the hysteresis is for.
    //
    // Our OWN header deadline firing is not. It says the upstream PROVIDER was slow
    // to first byte; the hub may be answering /health in under 100ms throughout.
    // Feeding markFail here let a throttled provider drive the hub's state machine:
    // two slow POSTs in a row flipped the whole machine to AUTONOMOUS, and because
    // markFail also zeroes `consecutiveOk`, it erased progress toward recovery.
    // That contradicts this module's own design, stated at FORWARD_HEADERS_TIMEOUT_MS:
    // the bound "is NOT a liveness detector — the heartbeat prober owns that".
    //
    // Measured on ai-01, 2026-08-24: 23 header-deadline fallthroughs in 24h, 21 of
    // them a single failure short of the threshold, and 1 of the day's 2 AUTONOMOUS
    // episodes (3m06s, machine-wide, all traffic off the hub) caused this way while
    // the hub stayed healthy. The blast radius, not the 3 minutes, is the point.
    //
    // Trade-off, accepted knowingly: a hub that answered /health but black-holed
    // POSTs would no longer be demoted by this path, so every request would spend
    // the full deadline before falling through. That was justified with "Never
    // observed" — and on 2026-09-02 it was observed, fleet-wide: the hub went
    // silent at 03:20:45Z, kept answering /health from a wedged process, and no
    // machine failed over until a manual reboot 2h27 later. The conclusion was
    // still right (this path must not own liveness) but the gap was real, so it
    // is now closed twice over: /health itself reports whether the request
    // pipeline is MOVING (streams in flight with no byte for
    // CLAUDISH_STALL_THRESHOLD_MS → 503), which the prober below already acts on
    // (see fork/server/stream-registry.ts) — and since #323 the NOMINAL→AUTONOMOUS
    // flip proactively aborts the in-flight header waits, so a wedged hub no
    // longer costs each request its full budget.
    //
    // A flip-abort is the third nature: the waiter was aborted by the prober's
    // transition (markFail), not by its own deadline. The flip has already spoken
    // (this very markFail is what aborted us), so it must neither markFail again
    // — double-counting one verdict — nor read as latency. Its fallthrough label
    // `aborted-on-autonomous` is what keeps the three apart in the logs.
    //
    // The request itself still falls through — a streamed one does; a buffered
    // one is answered above (#1209) — and every fallthrough is still logged.
    // Only the machine-wide contagion is removed.
    const detail = String(lastErr).slice(0, 80);
    if (!lastWasHeaderDeadline && !lastWasRuntimeTimeout && !lastWasFlipAbort) {
      markFail(state, `forward-connect: ${detail}`);
    }
    // Label the natures apart. Reporting a header deadline as `connect:` is what hid
    // this: the log named a connection failure while the cause was latency. The
    // runtime's own timeout reports the wait it actually spent — printing the
    // configured 360 000 ms for it would be a number the request never reached.
    logFallthrough(
      state,
      lastWasFlipAbort
        ? "aborted-on-autonomous"
        : lastWasRuntimeTimeout
          ? `header-timeout after ${lastHeaderElapsedMs}ms (runtime fetch timeout)`
          : lastWasHeaderDeadline
            ? `header-timeout after ${headerTimeoutMs}ms`
            : `connect: ${detail}`
    );
    return null;
  }
  if (!res) return null; // unreachable: loop exits with res set or lastErr set

  // #318 — a 503 the hub marked as its OWN drain admission freeze is
  // deliberate and temporary (the hub is about to restart; Retry-After: 15).
  // Same family as the 529 below: the hub spoke, so this is liveness
  // evidence, not a failure. Unmarked 503s keep the fallthrough — a hub's
  // own death is still a real 503, and that discrimination is why the marker
  // must be an explicit header (real provider overloads emit an
  // Anthropic-shaped overloaded_error body too, so body sniffing cannot tell
  // them apart).
  const drainFreeze503 = res.status === 503 && res.headers.get("x-claudish-drain-freeze") === "1";

  // #1213 — a 5xx the hub marked as RELAYED from its upstream provider. Third
  // member of the same family: the hub spoke, so it is liveness evidence. An
  // upstream 502 leaves a LIVE hub as a plain 502 (composed-handler.ts), and
  // the branch below read it as the hub's own death: markFail + a local replay
  // against the SAME provider (two provider calls per client attempt, the
  // request leaving the central capture), and two in a row flipped the whole
  // seat AUTONOMOUS for every role while the hub was serving all the others.
  // Measured 26/11 on myia-po-2028: 32 replays and one 66.7 s flip, for ONE
  // dead model. Both conjuncts of the predicate are load-bearing: a 4xx that
  // carries the header keeps its ordinary 4xx path, and a foreign value is
  // inert. An old hub never sends the header, so nothing changes against one.
  const upstreamError5xx = isMarkedUpstreamError(res);

  // An UNMARKED 5xx keeps the fallthrough — a hub's own failure is NOT passed
  // through. (500/502/504 and an unmarked 503 CAN be the hub's own.)
  if (res.status !== 529 && !drainFreeze503 && !upstreamError5xx && res.status >= 500) {
    // Hub answered 5xx → treat as unhealthy, fall back to local for this request.
    // (500/502/504 and an UNMARKED 503 keep this behavior — those CAN be the
    // hub's own failure.)
    markFail(state, `forward-http-${res.status}`);
    logFallthrough(state, `hub HTTP ${res.status}`);
    return null;
  }

  // RELAYED from here on: every fall-through path returned above, so this
  // request never reaches logRequest, where a locally served one takes its
  // number. Take it now, or the [ttft] marker the passthrough emits below
  // resolves the global counter instead — which no relayed request advances.
  // Measured on a NOMINAL sidecar (25/11, 6 h): 2 311 relayed [ttft] lines
  // under ONE reqN. Readers key on it: traffic-live.ps1's session loop check
  // reads a reqN seen >= 6 times as a stuck loop.
  assignRequestNumber(c.req.raw);

  // #1239 — a MARKED 529 is the liveness probe's fast answer, and the marked
  // branch below already speaks for it: one event, one line. The status alone
  // (an unmarked 529) keeps this one, exactly as before.
  if (res.status === 529 && !upstreamError5xx) {
    // #299 A — provider overload relayed by a LIVE hub. The hub answered, so it
    // is healthy: 529 is the upstream provider saying "overloaded", the same
    // principle the header deadline established ("a throttled provider must not
    // drive the hub's state machine"). Falling through to local here would (a)
    // replay the request against the SAME overloaded provider, doubling its
    // load on every client retry, (b) move the request off the central capture,
    // and (c) two in a row would flip the whole machine AUTONOMOUS for every
    // role. Pass it through exactly like a 4xx: the hub spoke, the client hears it.
    // forceConsole: the fallthrough line this replaces was forceConsole, and a
    // plain log() is file-only — a no-op on a production relay (debug off).
    log(`[Relay] hub HTTP 529 (provider overload) — passed through to client, no local replay (#299)`, true);
  }

  if (drainFreeze503) {
    // #318 — our own drain window, passed through for the same reasons as the
    // 529: the hub is alive and deliberate, and a local replay would (a) fight
    // the drain it exists to survive, (b) eject the request from the central
    // capture onto the relay's local cascades (budget/PAYG where the hub's
    // subscriptions would have served), and (c) let two freezes flip the relay
    // AUTONOMOUS because the hub is being maintained. forceConsole, countable.
    log(`[Relay] hub HTTP 503 (drain admission freeze, marked) — passed through to client, no local replay (#318)`, true);
  }

  if (upstreamError5xx) {
    // #1213 — passed through for the same three reasons as its two siblings:
    // the hub is alive; a local replay would call the SAME failing provider
    // (measured: one client attempt = about 22 s at the hub + about 21 s on the
    // replay); and the replay lands on the relay's local cascades, off the
    // central capture. forceConsole, countable — one line per response.
    log(`[Relay] hub HTTP ${res.status} (upstream error relayed by a live hub, marked) — passed through to client, no local replay (#1213)`, true);
  }

  // Success (2xx/3xx/4xx), a relayed 529, a marked drain-freeze 503, or a
  // marked upstream 5xx (#1213). Reset the failure streak; a 4xx is a real
  // client error that local handling would reproduce, a 529 is the provider's
  // overload, a marked 5xx the provider's own failure — none is evidence about
  // the hub's health, so pass through rather than replay locally.
  state.consecutiveFail = 0;

  // #763 — every non-OK response that reaches this point is passed through to
  // the client, and that is exactly the class that used to leave no local
  // trace. The 529, the marked drain-freeze and the marked upstream 5xx
  // (#1213) already logged their own line just above (a different fact: "no
  // local replay"), so they are excluded — one event, one line. An unmarked
  // 5xx never reaches here (it falls through above).
  if (res.status >= 400 && res.status !== 529 && !drainFreeze503 && !upstreamError5xx) {
    logUpstreamNonOk(
      res.status,
      reqPath,
      requestBytes,
      res.headers.get("content-length")
    );
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream")) {
    // Non-streaming (e.g. /compact stream:false, or a 4xx JSON error) — buffer + return.
    // #229: the hub may set the failover-notice header on this branch too (an
    // OpenAI client's non-streamed answer); this rebuild must not be where it dies.
    const text = await res.text().catch(() => "");
    const bodyDoneAt = performance.now();
    // #1566 g2 — a relayed BUFFERED answer used to leave no line at all: the
    // two [ttft] producers live in the local parsers, and a NOMINAL relay
    // writes neither a capture nor a [Request] line (#763). Measured on ai-01
    // 08/12: four `stream`-less forwards (119-306 s, served by the hub) and
    // nothing in the sidecar journal. One line per served sync forward, here:
    // the same `[ttft]` shape every reader already parses, label `relay` to
    // keep it distinct from a header-deadline fallthrough — which is served by
    // the LOCAL pipeline and logs a parser label (`openai`/`anthropic`) with
    // its own reqN. `reqN` is the number assignRequestNumber took above, so a
    // sync relay now advances the counter visibly instead of invisibly.
    // `firstEvent` on this label is the buffered body's arrival (there is no
    // first `data:` line to observe); `headers` is dispatch → hub headers,
    // exactly as a streamed forward reports it. Errors are excluded: a 4xx or a
    // passed-through 529 already logs its own line (#763), one event one line.
    // #1209 — the ONE predicate: the deadline and this label cannot drift apart.
    const requestedSync = isBufferedForward(body);
    if (requestedSync && res.status < 400) {
      const clientModel = (body as { model?: unknown } | undefined)?.model;
      const headersAt = headersAtMs > 0 ? headersAtMs : bodyDoneAt;
      process.stdout.write(
        ttftMarkerLine(
          "relay",
          typeof clientModel === "string" && clientModel.length > 0 ? clientModel : "(relay)",
          requestNumberFor(c.req.raw),
          Math.round(headersAt - fetchStartedAt),
          Math.round(bodyDoneAt - headersAt),
          { sync: true }
        )
      );
    }
    // #318 — a 503 (drain freeze, or any relayed error) is almost always
    // application/json, so THIS rebuild is the pass-through path for it. The
    // hub's Retry-After is the freeze's contract with the client ("retry in
    // 15s") and the old rebuild dropped it for every relayed non-streaming
    // error; preserve it whenever the hub sent one.
    const retryAfter = res.headers.get("retry-after");
    // #318 review — the marker must survive the hop too. In a chain A→B→hub,
    // B passes the freeze 503 through to A, and A is itself a relay: without
    // the marker on the relayed response, A reads a plain 503 and does exactly
    // what #318 removes (markFail + local replay + AUTONOMOUS flips, all
    // because the hub is being drained). Chains are a supported topology
    // (#279's hop list exists because A→B shapes happen), so the property
    // has to compose. Fixed literal set by our own hub — nothing sensitive.
    const drainFreezeMarker = res.headers.get("x-claudish-drain-freeze");
    // #1055 g2 CR B2 — the typed lane refusal survives the hop the same way.
    // The pilot's harness reaches the hub THROUGH its sidecar, and an untyped
    // 429 arriving at the harness cannot be told apart from a quota wall — the
    // whole point of the typed header. A lane refusal is a JSON 429 (never
    // SSE), so it always lands on this rebuild branch, whatever `stream` the
    // client asked for. Fixed literal set by our own hub — same as above.
    const laneRefusalMarker = res.headers.get("x-claudish-lane-refusal");
    // #1213 — the upstream-error marker rides the same rebuild, for the same
    // reason as the drain-freeze marker: in a chain A→B→hub, B passes a marked
    // 5xx through and A is itself a relay — without the marker A reads a plain
    // 5xx and replays locally, exactly what #1213 removes. THIS rebuild is the
    // pass-through path: the hub builds the marked 5xx as a JSON envelope, so
    // it is never an `text/event-stream` response. Carried in its honoured
    // form only (5xx + the exact value our hub writes) — a foreign value is
    // not relayed as if it were ours.
    // #1128: the hub's served-model header rides the same rebuild-preservation
    // family — a relayed /compact answer names its concrete like a streamed one.
    return carryServedModelHeader(
      res,
      carryNoticeHeader(
        res,
        new Response(text, {
          status: res.status,
          headers: {
            "Content-Type": contentType || "application/json",
            ...(retryAfter ? { "retry-after": retryAfter } : {}),
            ...(drainFreezeMarker ? { "x-claudish-drain-freeze": drainFreezeMarker } : {}),
            ...(laneRefusalMarker ? { "x-claudish-lane-refusal": laneRefusalMarker } : {}),
            ...(upstreamError5xx ? { [UPSTREAM_ERROR_HEADER]: UPSTREAM_ERROR_MARKER } : {}),
          },
        })
      )
    );
  }

  // Streaming — reuse the battle-tested passthrough (ping keepalive +
  // finalizeWithError). capture:false → the hub captures centrally; the sidecar
  // must not double-capture (nor write an orphan resp-*.sse) in nominal mode.
  const model = (body as { model?: string } | undefined)?.model ?? "(relay)";
  // #170 — re-issue the forward when the hub dies before any client-visible event.
  // A hub restart cuts every in-flight SSE on every relaying machine; the streams
  // that had not yet emitted are recoverable, and this closure is what makes them
  // so. Header-bounded like the original forward (an unbounded re-forward against a
  // wedged hub would hang the very turn this exists to save), and it deliberately
  // does NOT markFail: a recovery attempt is not a liveness measurement — the same
  // separation #80 part 2 established for the absorbed connect retry. The heartbeat
  // prober owns the hysteresis. boundRetryUpstream gives the REPLACEMENT stream its
  // own first-event watchdog, which matters more here than on any other lane: the
  // relay bypasses ComposedHandler, so there is no outer wrap to inherit and a
  // mute-but-200 replacement would hang the client (#108's exact failure mode).
  const reforward = boundRetryUpstream(async () => {
    const reforwardController = new AbortController();
    // #323 (review B2): the re-forward draws on the turn's ONE header deadline
    // (headerDeadlineAt), never a fresh budget — 2 re-forwards × a fresh 360s
    // each would spend 1 080s in headers on one turn, past the client's 10-min
    // timeout. Zero remaining aborts immediately → null → the parser surfaces
    // the original death. Registered in headerWaiters like the initial attempt:
    // a prober flip while a re-forward waits on headers releases it too.
    const reforwardTimer = setTimeout(
      () => reforwardController.abort(),
      Math.max(0, headerDeadlineAt - Date.now())
    );
    (state.headerWaiters ??= new Set()).add(reforwardController);
    // #1649 — same link as the initial legs: a client gone while the
    // re-forward waits on headers must not keep a hub slot busy for nobody.
    const onClientGone = () => reforwardController.abort();
    if (clientSignal?.aborted) reforwardController.abort();
    else clientSignal?.addEventListener("abort", onClientGone, { once: true });
    try {
      const reforwardInit: RequestInit & { timeout?: number | false } = {
        method: "POST",
        headers,
        body: payload,
        signal: reforwardController.signal,
        timeout: false, // #1590 — same reason as the initial leg
      };
      return await fetch(`${state.upstream}${reqPath}`, reforwardInit);
    } catch {
      return null; // refused / reset / deadline / flip-abort → the parser surfaces the original death
    } finally {
      clearTimeout(reforwardTimer);
      state.headerWaiters.delete(reforwardController);
      clientSignal?.removeEventListener("abort", onClientGone);
    }
  }, String(model));
  // #229: the passthrough rebuilds its response headers from a fresh literal,
  // so the hub's failover-notice header (set by the hub's own /v1/chat/completions
  // translation) is carried across explicitly — a sidecar-relayed OpenAI client
  // must see the same notice signal a direct-to-hub client sees.
  // #1128: the hub's served-model header dies at the same seam — carried the
  // same way, so a NOMINAL sidecar relays the hub's concrete verbatim (an
  // AUTONOMOUS sidecar runs the local pipeline and sets its own).
  return carryServedModelHeader(
    res,
    carryNoticeHeader(
      res,
      createAnthropicPassthroughStream(c, res, {
        modelName: String(model),
        capture: false,
        retryUpstream: reforward,
        // #1578 B — the OpenAI ingress answers OpenAI SSE. Wrapping it in the
        // Anthropic framing injected `event: ping` keepalives and a terminal
        // message_delta/message_stop pair into the client's chunk stream
        // (measured by Epita through the ai-01 sidecar; a direct hub call shows
        // zero `event:` lines). The passthrough keeps the never-hang contract
        // either way: `: ping` comment keepalives, and `data: [DONE]` as the end.
        framing: reqPath.startsWith("/v1/chat/completions") ? "openai" : "anthropic",
        // Relay-side TTFT: fetch dispatch → hub headers. The [ttft] marker this
        // feeds is the measurement that splits "upstream slow to first byte"
        // from "long generation" — the exact question the header deadline raises.
        headerLatencyMs: Math.round(performance.now() - fetchStartedAt),
      })
    )
  );
}

/**
 * Cheap liveness heartbeat: the hub's unauthenticated /health endpoint.
 *
 * #156 — self-loop detection. The 2026-09-19 incident (a hub recreated as a
 * relay forwarding to itself through ARR) flapped 193 times in 4h40 while
 * serving 200s: string comparison cannot see a public URL looping back, but
 * IDENTITY can. /health publishes a per-process `instanceId` (see
 * instance-id.ts); when the upstream's equals ours, the upstream IS this
 * process — whatever the URL. The first detection logs one forceConsole
 * marker, and the heartbeat counts as failed so the hysteresis settles
 * AUTONOMOUS (the node serves locally, which is right for a hub misconfigured
 * as a relay) instead of flapping. Detection is deliberately conservative: a
 * reply with no `instanceId` (older image), a non-JSON body, or a different id
 * is NOT a self-loop, and the verdict falls back to `res.ok` exactly as before.
 *
 * Exported for the regression test only.
 */
export async function heartbeat(state: RelayState): Promise<boolean> {
  const startedAt = Date.now();
  const budgetMs = resolveHeartbeatTimeoutMs();
  // v27 — the prober identifies itself (#587 instrument gap). The hub logs one
  // `[Health] hit peer=… machine=…` line per arrival; without this header every
  // sidecar's heartbeat is an anonymous peer, and a gap can be attributed to
  // the wrong machine. Empty id ⇒ no header (the hub never probes itself).
  const machine = machineName();
  const headers: Record<string, string> = machine ? { "X-Claudish-Machine": machine } : {};
  try {
    const res = await fetch(`${state.upstream}/health`, {
      method: "GET",
      headers,
      // Per-tick resolve: a WAN edge needs a larger budget than the 4s LAN
      // default, and the operator flips it mid-incident (#711/WAN, 2026-10-27).
      signal: AbortSignal.timeout(budgetMs),
    });
    if (!res.ok) return noteHeartbeatFailure(state, startedAt, `HTTP ${res.status}`);
    // Body-read failure is a fetch failure (false), NOT "not detected" — an
    // aborted read must not be laundered into a healthy verdict.
    let text: string;
    try {
      text = await res.text();
    } catch {
      return noteHeartbeatFailure(state, startedAt, "body read aborted");
    }
    // JSON.parse failure IS "not detected": a non-JSON 200 keeps the pre-#156
    // verdict (true) rather than reaching the outer catch as a failure.
    let parsed: Record<string, unknown> | null = null;
    try {
      const body = JSON.parse(text) as unknown;
      if (body && typeof body === "object") parsed = body as Record<string, unknown>;
    } catch {
      // non-JSON → not detected
    }
    const upstreamId = parsed?.instanceId;
    // #587 g1 — keep the body's dated fields for the flip lines. Log-only;
    // a non-JSON 200 leaves the previous snapshot in place (it is still the
    // last thing the hub actually said).
    noteHubHealth(state, parsed);
    if (typeof upstreamId === "string") {
      const isSelf = upstreamId === getInstanceId();
      if (isSelf !== state.selfLoop) {
        state.selfLoop = isSelf;
        if (isSelf) {
          log(
            `[Relay] upstream resolves to SELF — misconfigured topology (${redactUpstreamForLog(state.upstream)}) — heartbeat counted as failed, settling AUTONOMOUS`,
            true
          );
        } else {
          log(
            `[Relay] upstream no longer resolves to SELF (${redactUpstreamForLog(state.upstream)}) — resuming normal health evaluation`
          );
        }
      }
      if (isSelf) return noteHeartbeatFailure(state, startedAt, "self-loop (the upstream IS this process)");
    }
    noteHeartbeatRecovered(state);
    return true;
  } catch (err) {
    return noteHeartbeatFailure(state, startedAt, shapeOfHeartbeatError(err, budgetMs));
  }
}

/**
 * v27 — the failure SHAPE, which is what splits the two incidents the hub-side
 * journal alone could not tell apart: a `timeout` took the full budget (the
 * peer answered slowly or not at all), while a fast `ECONNREFUSED` never had a
 * listener, and `HTTP 503` proves the hub ANSWERED (its own stall verdict).
 * Never throws — a logging instrument that can fail the prober is worse than
 * none.
 */
function shapeOfHeartbeatError(err: unknown, budgetMs: number): string {
  try {
    const e = err as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown } };
    const name = typeof e?.name === "string" ? e.name : "Error";
    if (name === "TimeoutError" || name === "AbortError") return `timeout after ${budgetMs}ms`;
    const code = e?.cause?.code ?? e?.code;
    if (typeof code === "string") return `${code} (${name})`;
    const msg = typeof e?.message === "string" ? e.message : "";
    return msg ? `${name}: ${msg}` : name;
  } catch {
    return "unknown";
  }
}

/**
 * #587 g1 — record the hub's `/health` body fields that date a flip. Log-only
 * and never throwing: a logging instrument that can fail the prober is worse
 * than none. A field the image does not publish stays `null`, so the line says
 * `none` — coercing it to 0 would manufacture "no loop stall" evidence forever
 * (the 24/10 trap on this issue).
 */
function noteHubHealth(state: RelayState, body: Record<string, unknown> | null): void {
  try {
    if (!body) return;
    const rawId = typeof body.instanceId === "string" ? body.instanceId : "";
    const max =
      typeof body.eventLoopMax60sMs === "number" && Number.isFinite(body.eventLoopMax60sMs)
        ? body.eventLoopMax60sMs
        : null;
    const streams =
      typeof body.activeStreams === "number" && Number.isFinite(body.activeStreams)
        ? body.activeStreams
        : null;
    if (!rawId && max === null && streams === null) return; // nothing worth dating a flip with
    state.lastHealth = {
      instanceId: rawId.slice(0, 64),
      eventLoopMax60sMs: max,
      activeStreams: streams,
      at: Date.now(),
    };
  } catch {
    // never throw out of an instrument
  }
}

/**
 * #587 g1 — the hub-side half of a relay flip, appended to BOTH the failure and
 * the NOMINAL line so the issue's minute-join reads one journal. `age` is the
 * distance to the body read: ~0 s on a recovery (the beat that decided it),
 * minutes on a failure that outlived the last answer. `none` means never read
 * or not published by that image — never 0.
 */
function hubHealthSegment(state: RelayState, now = Date.now()): string {
  const h = state.lastHealth;
  if (!h) return " — hub-last=none (no /health body read yet)";
  const max = h.eventLoopMax60sMs === null ? "none" : String(h.eventLoopMax60sMs);
  const streams = h.activeStreams === null ? "none" : String(h.activeStreams);
  return (
    ` — hub-last instanceId=${h.instanceId || "none"} eventLoopMax60sMs=${max}` +
    ` activeStreams=${streams} age=${((now - h.at) / 1000).toFixed(1)}s`
  );
}

/** First failure of an episode is logged WITH its shape and elapsed time; the
 * rest are counted silently (a multi-hour outage must not become a log flood),
 * then one recovery line closes the episode with the totals. */
function noteHeartbeatFailure(state: RelayState, startedAt: number, shape: string): false {
  const elapsed = Date.now() - startedAt;
  const ep = state.hbEpisode;
  if (!ep) {
    state.hbEpisode = { startedAt, failures: 1, firstShape: shape };
    log(
      `[Relay] heartbeat FAILED after ${elapsed}ms — ${shape} (${redactUpstreamForLog(state.upstream)})${hubHealthSegment(state)}`,
      true
    );
  } else {
    ep.failures++;
  }
  return false;
}

function noteHeartbeatRecovered(state: RelayState): void {
  const ep = state.hbEpisode;
  if (!ep) return; // steady state: silence is the healthy signal
  state.hbEpisode = null;
  // #867 AC2: a RECOVERED opens the recovery queue ONLY when there is one —
  // a one-failure blip recovered while the relay is still NOMINAL leaves no
  // stamp to fabricate a later flip's queue from (CR ai-01 6680495144:
  // reproduced, queue 3600.0s dated from an hour-old NOMINAL blip).
  if (!state.alive) state.recoveredAt = Date.now();
  const over = Date.now() - ep.startedAt;
  log(
    `[Relay] heartbeat RECOVERED after ${ep.failures} failure(s) over ${(over / 1000).toFixed(1)}s — first: ${ep.firstShape}`,
    true
  );
}

/**
 * Canonical fleet id for THIS process, or `""` when unknown (#345).
 *
 * Sourced from `CLAUDISH_MACHINE`, which `install-sidecar.ps1 -Machine` writes
 * into the per-machine `.env` (compose injects it — a name absent from the
 * compose list never reaches the container, #304). Deliberately NOT derived
 * from the host: inside a container `os.hostname()`/`HOSTNAME` is the container
 * id and `COMPUTERNAME` is the engine's, never the machine's — a WRONG value
 * here is worse than none, because it forks attribution (the exact defect
 * `verify-machine-header.py` exists to catch). Read per call, like every
 * runtime knob here; empty = send no header (= the hub, where the relay branch —
 * and therefore this probe — never runs).
 */
function machineName(): string {
  const v = process.env.CLAUDISH_MACHINE;
  return typeof v === "string" ? v.trim() : "";
}

/**
 * Role-shaped Anthropic id, so the probe measures the HUB's servability **on its
 * haiku lane** rather than one provider's (#613): `modelMap.haiku` when that
 * mapping is non-native, otherwise `modelMap.sonnet` through the
 * `CLAUDISH_NO_ANTHROPIC` reroute (`noAnthropicDecision`, pinned in
 * `proxy-server-role-map.test.ts`), and the haiku cascade only when its bucket is
 * walled, a config arm covers it (`haiku@<machine>` — the probe's own
 * `X-Claudish-Machine` decides) or a transient overload walks it once.
 */
const DEFAULT_PROBE_MODEL = "claude-haiku-4-5-20251001";

/**
 * Probe model, read per call like every runtime knob here. The probe must
 * measure the HUB's servability, not one provider's (#613): a concrete z.ai
 * model gates recovery on z.ai, so a z.ai-only outage with a healthy hub
 * keeps every sidecar AUTONOMOUS while the hub serves fine. Empty/unset =
 * {@link DEFAULT_PROBE_MODEL}; `CLAUDISH_RELAY_PROBE_MODEL=glm-5.3` restores
 * the pre-#613 behavior byte for byte.
 */
function probeModel(): string {
  const v = process.env.CLAUDISH_RELAY_PROBE_MODEL;
  const trimmed = typeof v === "string" ? v.trim() : "";
  return trimmed || DEFAULT_PROBE_MODEL;
}

/**
 * Second-attempt model for the deep probe (#636 review). The haiku-shaped id is
 * only served through `modelMap` / the `CLAUDISH_NO_ANTHROPIC` reroute: on a hub
 * WITHOUT a modelMap it stays NATIVE, and the probe — which sends no
 * `authorization`, by design — gets a `503` refusal or a `401`. Reading that as
 * "hub down" keeps the sidecar AUTONOMOUS forever after its next hub cut, with
 * no outage to explain it. The same tick therefore retries on a model the hub
 * resolves on the SONNET role (`glm-5.3`), the pre-#613 probe model.
 *
 * Read per call like every runtime knob here; empty/unset = the built-in
 * default. An explicit value is NOT required to differ from
 * {@link probeModel} — an identical retry is left in place on purpose: a
 * transient 5xx otherwise waits a full prober interval for its second chance.
 */
const DEFAULT_PROBE_FALLBACK_MODEL = "glm-5.3";

function probeFallbackModel(): string {
  const v = process.env.CLAUDISH_RELAY_PROBE_FALLBACK_MODEL;
  const trimmed = typeof v === "string" ? v.trim() : "";
  return trimmed || DEFAULT_PROBE_FALLBACK_MODEL;
}

/**
 * Deep probe (port of scripts/claudish-watchdog.ps1 Test-ProxyWithTools): a real
 * tool-call stream must complete with a terminal `message_stop`. Confirms the
 * WHOLE pipeline works — not just that /health answers — before returning to
 * relay. Only run during recovery, so its handful of budget tokens is negligible.
 *
 * **A quota wall is liveness, not death.** The probe asks the hub for a model
 * and the hub answers on whatever its haiku lane serves ({@link probeModel}) —
 * `modelMap.haiku`, the sonnet reroute, or a cascade step — so this moves the
 * dependency off z.ai but does not remove one: a non-walk-class 5xx from the
 * haiku nominal still fails the probe. When that lane's plan is spent the hub
 * answers 429/402 —
 * which it can only do by being alive, authenticating the request, routing it and
 * reaching the provider. Reading that as "hub down" holds the recovery gate shut
 * for as long as the wall lasts, and AUTONOMOUS is the worse place to wait: the
 * sidecar then serves the *same* walled model locally, where the failover cascade
 * is usually not configured (measured on ai-01, 2026-08-24→25: 25 of 43
 * locally-served requests died on that exact wall in 20.6h).
 *
 * `isQuotaExhaustion` is the same predicate the budget failover arms on, not a
 * copy — 402 on status alone, 429 only when the body names a quota/credit/balance/
 * weekly/plan wall. Its narrowness is the safety property: a per-minute burst
 * still reads as "not proven alive", and 401/404 never qualify, so a bad proxy key
 * or a bad model id can never be laundered into a health verdict.
 *
 * **A MARKED 529 is liveness too (#1535).** The probe names itself
 * (`x-claudish-probe: 1`, so the hub serves it uncapped), and that same name
 * makes the hub answer a BUSY nominal at once with a 529 carrying the #1213
 * marker — patience and recovery walk are skipped for a probe. Read as death,
 * that answer holds the recovery gate shut through every provider-busy minute;
 * `claudish-watchdog.ps1` already reads it as "the proxy answered". So does
 * the probe — on the exact marker alone: a bare 529 still fails it.
 *
 * Bounded like the rest of the probe: the `fetch` carries an
 * `AbortSignal.timeout` — the short first-attempt budget, the full
 * `DEEP_PROBE_TIMEOUT_MS` on the fallback (#867) — which covers the
 * error-body read too, and any throw lands in the catch below as `false`.
 *
 * No evidence exists that this defect has fired. 24h of ai-01 sidecar logs show 5
 * AUTONOMOUS switches and 5 returns to NOMINAL, every duration explained by a
 * genuine hub absence. It is fixed on correctness and observability, not on a
 * measured incident.
 *
 * **A failed first attempt gets exactly one retry in the SAME tick**, on
 * {@link probeFallbackModel} (#636 review): the haiku-shaped id is native-only
 * on a hub without a modelMap, where the credential-less probe collects a 503
 * or a 401 — a wiring shape that would otherwise pin a sidecar AUTONOMOUS
 * indefinitely. The probe is TRUE if either attempt passes, and every line
 * names the model that decided it. Bound: two fetches per tick, never a third.
 *
 * Exported for the regression test only.
 */
export async function deepProbe(state: RelayState): Promise<boolean> {
  const first = probeModel();
  // #867 track 2: the first attempt rides a SHORT budget — read per call so an
  // operator can widen it mid-incident (`0` restores the full 30 s). The
  // fallback below keeps the full budget: it is the attempt that carries the
  // verdict when the first expires, so it must never be the one cut short.
  const firstBudget = resolveProbeFirstAttemptTimeoutMs();
  const firstResult = await probeAttempt(state, first, firstBudget, 1);
  // #867 AC2: record each attempt's latency for the recovery line proberTick
  // emits on success. Overwritten per call (a failed probe's attempts are
  // visible through their own failure lines; only the winning probe's record
  // is ever read).
  state.probeAttempts = [
    { model: first, ms: firstResult.ms, ok: firstResult.ok, reason: firstResult.reason },
  ];
  if (firstResult.ok) return true;
  const fallback = probeFallbackModel();
  // #867: elapsed AND budget on the line — the timeout reason names what
  // expired, not what it cost or under which bound. AC3's before/after
  // measurement greps these numbers; the elapsed is the operator's only
  // evidence of how much of the recovery gate the first attempt burned.
  log(
    `[Relay] deep probe: first attempt on ${first} failed after ${firstResult.ms}ms ` +
      `(budget ${firstBudget}ms, ${firstResult.reason}) — ` +
      `second attempt on ${fallback} in the same tick`,
    true
  );
  const secondResult = await probeAttempt(state, fallback, DEEP_PROBE_TIMEOUT_MS, 2);
  state.probeAttempts.push({
    model: fallback,
    ms: secondResult.ms,
    ok: secondResult.ok,
    reason: secondResult.reason,
  });
  // No second "OK" line here: the attempt already logged one, naming the model
  // that passed. The line above names the model that failed. Two OK lines per
  // recovery would read as two probes.
  if (secondResult.ok) return true;
  log(
    `[Relay] deep probe failed on both models: ${first} (${firstResult.reason}), ` +
      `${fallback} (${secondResult.reason})`,
    true
  );
  return false;
}

/** One deep-probe request. No logging of the verdict — the caller owns it.
 * `timeoutMs` bounds THIS attempt's fetch and body read; the first attempt
 * passes the short #867 budget, the fallback the full one. `ms` is the attempt's
 * own latency (#867 AC2) — what the recovery line reports per attempt.
 * `attemptNo` (1 = nominal, 2 = fallback) lands on the success lines, so a
 * grep says WHICH attempt served without knowing the model pairing (#867). */
async function probeAttempt(
  state: RelayState,
  model: string,
  timeoutMs = DEEP_PROBE_TIMEOUT_MS,
  attemptNo = 1
): Promise<{ ok: boolean; reason: string; ms: number }> {
  // Above the try on purpose: the catch computes the attempt's latency too
  // (#867 AC2), and a `const` born inside the try is not visible there.
  const startedAt = Date.now();
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (state.proxyKey) headers["x-proxy-key"] = state.proxyKey;
    // #345: identify ourselves so the hub attributes this probe to its machine
    // instead of filing it as a header-less phantom lane. Only when the name is
    // known — an unset CLAUDISH_MACHINE keeps the request byte-identical to
    // before, which is the hub's case (no relay branch, so no probe at all).
    const machine = machineName();
    if (machine) headers["X-Claudish-Machine"] = machine;
    // #1535 (follow-up of the #1505 review): the deep probe IS a liveness probe,
    // so it says so. The hub serves a request carrying `x-claudish-probe: 1`
    // UNCAPPED (#1239 C7) and without the recovery walk: against a last step
    // saturated past its bound, a probe without this header would read the cap's
    // 529 as a dead hub, or expire inside the cap's hold — the sidecar would then
    // stay AUTONOMOUS while the hub is alive, which is the #1239 failure shape
    // this header exists to prevent. Not on the forwarded client path, which
    // already carries whatever the client sent.
    headers[PROBE_HEADER] = PROBE_MARKER;
    const body = JSON.stringify({
      model,
      max_tokens: 100,
      stream: true,
      tools: [
        {
          name: "Bash",
          description: "Run a shell command",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
        {
          name: "Read",
          description: "Read a file",
          input_schema: {
            type: "object",
            properties: { file_path: { type: "string" } },
            required: ["file_path"],
          },
        },
      ],
      messages: [{ role: "user", content: "List the current directory using Bash. Do it now." }],
    });
    const res = await fetch(`${state.upstream}/v1/messages`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      if (isQuotaExhaustion(res.status, errBody)) {
        log(
          `[Relay] deep probe: upstream answered ${res.status} naming a quota/plan wall — ` +
            `that IS liveness (it routed the request to answer), returning to NOMINAL ` +
            `(model=${model}, attempt ${attemptNo}/2)`,
          true
        );
        return { ok: true, reason: "quota wall = liveness", ms: Date.now() - startedAt };
      }
      // #1535 retouche: naming itself (the liveness-probe header set above, line
      // ~1558) opts the probe
      // into more than the uncapped path. On the hub the same header makes a
      // BUSY nominal answer at once — overload patience skipped
      // (composed-handler.ts, #1239), recovery walk skipped (proxy-server.ts)
      // — with a 529 carrying the #1213 marker: "the pipeline spoke, its
      // provider is busy". `claudish-watchdog.ps1` reads that as alive; a probe
      // that did not would hold the sidecar AUTONOMOUS, the worse place to
      // wait, for exactly as long as the provider stays busy. Same reasoning as
      // the quota branch, same shared predicate. Narrow on purpose: the status
      // keeps a marked 4xx on its wiring verdict, and a BARE 529 (the hub's own
      // conversion, or an old hub that never heard of the header) stays a
      // failure — only the exact marker says a provider answered.
      if (res.status === 529 && isMarkedUpstreamError(res)) {
        log(
          `[Relay] deep probe: upstream answered 529 marked ${UPSTREAM_ERROR_HEADER}: ${UPSTREAM_ERROR_MARKER} — that IS liveness (it routed the request, its provider answered busy), returning to NOMINAL (model=${model}, attempt ${attemptNo}/2)`,
          true
        );
        return { ok: true, reason: "marked 529 = liveness", ms: Date.now() - startedAt };
      }
      return { ok: false, reason: `upstream HTTP ${res.status}`, ms: Date.now() - startedAt };
    }
    if (!res.body) {
      return { ok: false, reason: `HTTP ${res.status} with no body`, ms: Date.now() - startedAt };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let acc = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
      if (acc.includes("message_stop")) {
        // #298 b1: a SUCCESSFUL probe used to leave no trace — its only
        // evidence was the "healthy again" line a cooldown later, so "the
        // probe ran, silently" was indistinguishable from "recovery happened
        // without a probe" (that silence produced a retracted false reading
        // about where the probe is served, 06/10). One bounded line per
        // probe, on the deep-probe path only — never per heartbeat.
        const ms = Date.now() - startedAt;
        log(
          `[Relay] deep probe OK — message_stop after ${ms}ms (model=${model}, attempt ${attemptNo}/2)`,
          true
        );
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return { ok: true, reason: "", ms };
      }
      if (acc.length > 200_000) break; // bound memory
    }
    // Reached only by a stream that ended (or overran) without a terminal frame.
    return {
      ok: false,
      reason: `stream ended after ${acc.length} bytes without message_stop`,
      ms: Date.now() - startedAt,
    };
  } catch (e) {
    // Every other exit names its reason; this one carries the last. Without
    // these lines a sidecar held in AUTONOMOUS behind a healthy hub gave no
    // signal at all — the gate was invisible in the logs.
    //
    // A timeout names its BUDGET (#867): `String(e)` alone says "TimeoutError"
    // without saying WHICH bound expired, and the two budgets now differ (10 s
    // first attempt, 30 s fallback). The recovery formula (window − probe ≈
    // 70 − t) is verified by grepping these lines — an unlabeled 30 s expiry
    // on the first attempt is exactly the regression this change removes, and
    // it must stay visible as such in the logs.
    const name = (e as { name?: string })?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        ok: false,
        reason: `timed out after ${timeoutMs}ms (${name})`,
        ms: Date.now() - startedAt,
      };
    }
    return { ok: false, reason: String(e).slice(0, 200), ms: Date.now() - startedAt };
  }
}

/**
 * One prober pass: heartbeat → hysteresis. Extracted from `startUpstreamProber`
 * (#156) so the self-loop regression can drive the REAL decision loop (not a
 * re-implementation) without waiting on wall-clock intervals. Behavior-identical
 * to the former inline closure; the "at most one in-flight deep probe per state"
 * guard lives in a WeakSet so it survives the extraction.
 *
 * Exported for the regression test only — production reaches it through
 * `startUpstreamProber`.
 */
const probingStates = new WeakSet<RelayState>();

export async function proberTick(state: RelayState): Promise<void> {
  const ok = await heartbeat(state);
  if (state.alive) {
    // Nominal: any heartbeat failure counts toward failover.
    if (ok) state.consecutiveFail = 0;
    else markFail(state, "heartbeat");
    return;
  }
  // Autonomous: accumulate OK heartbeats, then confirm with a deep probe
  // (+ cooldown) before returning to relay — avoids flapping on a flaky link.
  if (!ok) {
    state.consecutiveOk = 0;
    return;
  }
  state.consecutiveOk++;
  if (
    state.consecutiveOk >= OK_THRESHOLD &&
    Date.now() - state.lastFlipAt >= RECOVERY_COOLDOWN_MS &&
    !probingStates.has(state)
  ) {
    probingStates.add(state);
    try {
      const probeStartAt = Date.now();
      const deep = await deepProbe(state);
      if (deep) {
        state.alive = true;
        state.consecutiveFail = 0;
        state.consecutiveOk = 0;
        state.lastFlipAt = Date.now();
        publishRelayMode({ mode: "nominal", downTrigger: "" });
        // #867 AC2 — ONE line per recovery closing the queue the RECOVERED line
        // opened: queue = wait + probe, exactly (same clock, three stamps). The
        // wait is where the 60 s cooldown gate and the 10 s tick alignment live
        // (the issue's invisible cost); the probe segment names every attempt
        // with its own latency. Grep targets keep their substrings: the line is
        // an APPEND to the historical "healthy again → NOMINAL (relay resumed)".
        const now = Date.now();
        const attempts = (state.probeAttempts ?? [])
          .map((a) => `${a.model} ${a.ms}ms ${a.ok ? "ok" : `fail (${a.reason})`}`)
          .join("; ");
        const probeS = ((now - probeStartAt) / 1000).toFixed(1);
        const queueSeg =
          state.recoveredAt !== undefined
            ? ` — queue RECOVERED→NOMINAL ${((now - state.recoveredAt) / 1000).toFixed(1)}s = ` +
              `wait ${((probeStartAt - state.recoveredAt) / 1000).toFixed(1)}s ` +
              `(cooldown floor ${RECOVERY_COOLDOWN_MS / 1000}s) + probe ${probeS}s [${attempts}]`
            : ` — probe ${probeS}s [${attempts}]`;
        state.recoveredAt = undefined; // next episode opens its own queue
        log(
          `[Relay] upstream ${redactUpstreamForLog(state.upstream)} healthy again → NOMINAL (relay resumed)${queueSeg}${hubHealthSegment(state, now)}`,
          true
        );
      } else {
        // deepProbe logged the reason on every false path.
        state.consecutiveOk = 0; // keep waiting
      }
    } finally {
      probingStates.delete(state);
    }
  }
}

/**
 * Start the background prober. Returns a stop function. Only call when an upstream
 * is configured (i.e. this process is a sidecar, not the hub). Never throws.
 */
export function startUpstreamProber(state: RelayState): () => void {
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      await proberTick(state);
    } catch (e) {
      // The prober must never throw.
      log(`[Relay] prober tick error: ${String(e)}`);
    }
  };

  // #1673 — the cadence is the RESOLVED one (read at startup, default 10 s).
  const cadenceMs = getHeartbeatIntervalMs();
  const interval = setInterval(() => void tick(), cadenceMs);
  void tick(); // correct boot-time state fast
  log(
    `[Relay] sidecar mode: upstream=${redactUpstreamForLog(state.upstream)} compress=${state.compress} heartbeat_interval=${cadenceMs}ms`,
    true
  );

  return () => {
    stopped = true;
    clearInterval(interval);
  };
}
