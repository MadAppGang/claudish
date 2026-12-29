/**
 * #2075 — the WALK HOLD: a session served by an overload walk keeps that step
 * while the nominal bucket is still contended.
 *
 * The measurement (hub usage ledger, sonnet role, 28/12 00:00Z → 20:00Z):
 * a request that CHANGES model costs about four times one that stays (18 407
 * fresh tokens against 564, at DeepSeek's price — 0,83 ¢ against 0,22 ¢), and
 * 11 % of the requests change model for 44 % of the fresh tokens. The cause is
 * ours: the #299-B walk serves "this request only" and writes no pin, so a
 * session is sent out again and again while the plan is contended, and every
 * return to the nominal pays the whole conversation again.
 *
 * The hold is the smallest thing that fixes the round trip: while the nominal
 * bucket is still refusing overloads, the session's next requests go straight
 * to the step that served it. It writes NO failure state (no arm, no mark, no
 * wall, no dwell pin) — it is a memory of where the session was served, not a
 * verdict on a provider.
 *
 * Three rules make it safe rather than clever:
 *
 *  1. OFF by default. `CLAUDISH_FAILOVER_WALK_HOLD_MS` unset, empty, `0` or
 *     not all digits ⇒ nothing differs from today, and not one line of the
 *     request path changes.
 *  2. The hold EXPIRES on its own, and a read never extends it: the expiry is
 *     fixed at the walk. A session that stops talking loses its entry at the
 *     next read.
 *  3. The hold is read only while the contention is REAL: the nominal bucket
 *     must have been refused for overload (1302, 529, queue expiry) within
 *     the last `CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS` (default 30 000), by
 *     ANY session — the contention is collective. When it is over, the next
 *     request goes back to the nominal.
 *
 * The gain is NOT proved by this module: holding a session moves requests off
 * GLM, and it pays only if the slots they free serve other sessions. Point 3
 * exists for that reason — it bounds the downside to "the contention is still
 * observable", which is the only honest reading of a plan's health.
 */

/** The hold's own key: role, nominal bucket, session. A session is a session
 *  of ONE role on ONE bucket — the same conversation asking for another role
 *  is another session as far as this memory is concerned. */
function holdKey(role: string, bucket: string, session: string): string {
  return JSON.stringify([role, bucket, session]);
}

/** The contention signal's key: role + nominal bucket, no session — the
 *  contention is a property of the plan, not of one conversation. */
function overloadKey(role: string, bucket: string): string {
  return JSON.stringify([role, bucket]);
}

/** One held session: the step that served it, the concrete that was called,
 *  the expiry (fixed at the walk) and the status the nominal ended with (the
 *  one fact a notice may state about why the walk opened). */
export interface WalkHoldRecord {
  role: string;
  bucket: string;
  session: string;
  stepIndex: number;
  concrete: string;
  expiresAt: number;
  triggerStatus: number;
}

/** The live holds. Bounded: a session that stops talking leaves its entry
 *  behind, and the cap keeps a long-lived process from growing without end
 *  (the expired entries are swept on every write). */
const HOLDS_MAX = 4096;
const holds = new Map<string, WalkHoldRecord>();

/** The last overload refusal of a nominal bucket, by ANY session — the
 *  contention signal the hold is read against. */
const overloadAt = new Map<string, number>();

/** How long a contention signal stays fresh once no prune has run. The
 *  window is read per request (`CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS`), so
 *  the sweep keeps a generous multiple of it: an entry nobody reads is
 *  dropped rather than kept for the process lifetime. */
const OVERLOAD_SIGNAL_MAX_AGE_MS = 10 * 60_000;

/**
 * `CLAUDISH_FAILOVER_WALK_HOLD_MS` — how long a served session keeps its
 * step. Read PER REQUEST (like the other per-request switches), so the fleet
 * can flip it without a restart.
 *
 * Off means off: unset, empty, `0`, a negative value or anything that is not
 * all digits reads as 0 — the hold never fires, and the request path is
 * byte-identical to today's.
 */
export function readWalkHoldMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_FAILOVER_WALK_HOLD_MS ?? "").trim();
  if (raw === "" || !/^\d+$/.test(raw)) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

/**
 * `CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS` — how long a nominal bucket's
 * overload refusal stays evidence of contention. Default 30 000. Unset,
 * empty or not all digits ⇒ the default; `0` ⇒ the contention must be
 * simultaneous with the request, which in practice means the hold never
 * fires (the window is then shorter than the round trip that reads it).
 */
export function readWalkHoldFreshMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS ?? "").trim();
  if (raw === "" || !/^\d+$/.test(raw)) return 30_000;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 30_000;
  return parsed;
}

/**
 * `CLAUDISH_FAILOVER_WALK_HOLD_LAST=1` — allow the hold on the LAST rung.
 * Off by default: the last rung is billed per use (PAYG), and that is the
 * user's decision, not the proxy's.
 */
export function walkHoldLastRungAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CLAUDISH_FAILOVER_WALK_HOLD_LAST ?? "").trim() === "1";
}

/**
 * Record that a nominal bucket was refused for overload (1302, 529, queue
 * expiry). Called for EVERY such refusal, by every session — the contention
 * is collective, and one session's departure says nothing about the plan's
 * health on its own.
 */
export function noteNominalOverload(role: string, bucket: string, now: number = Date.now()): void {
  if (!role || !bucket) return;
  overloadAt.set(overloadKey(role, bucket), now);
}

/**
 * True when the nominal bucket was refused for overload within the freshness
 * window — the hold may be read. An expired signal is dropped as it is read.
 */
export function nominalBucketContended(
  role: string,
  bucket: string,
  freshMs: number,
  now: number = Date.now()
): boolean {
  if (!role || !bucket || freshMs <= 0) return false;
  const key = overloadKey(role, bucket);
  const at = overloadAt.get(key);
  if (at === undefined) return false;
  if (now - at > freshMs) {
    overloadAt.delete(key);
    return false;
  }
  return true;
}

/**
 * Write the hold for a session the walk just served.
 *
 * Refusals (all of them silent — a hold that cannot be written changes
 * nothing):
 *  - the hold is off (`ttlMs <= 0`);
 *  - the request carries no session (nothing to hold);
 *  - the step is the LAST rung, and the operator did not allow it.
 *
 * The expiry is FIXED here (now + ttlMs): a request that reads the hold
 * never extends it.
 */
export function writeWalkHold(args: {
  role: string;
  bucket: string;
  session: string | null;
  stepIndex: number;
  concrete: string;
  triggerStatus: number;
  ttlMs: number;
  isLastRung: boolean;
  allowLastRung: boolean;
  now?: number;
}): void {
  const {
    role,
    bucket,
    session,
    stepIndex,
    concrete,
    triggerStatus,
    ttlMs,
    isLastRung,
    allowLastRung,
  } = args;
  if (ttlMs <= 0) return;
  if (!role || !bucket || !session) return;
  if (isLastRung && !allowLastRung) return;
  const now = args.now ?? Date.now();
  const key = holdKey(role, bucket, session);
  holds.set(key, {
    role,
    bucket,
    session,
    stepIndex,
    concrete,
    expiresAt: now + ttlMs,
    triggerStatus,
  });
  pruneHolds(now);
}

/**
 * The hold for this session, if it is live. An expired entry is dropped as it
 * is read — the expiry is fixed at the walk, so a read never extends it.
 */
export function readWalkHold(
  role: string,
  bucket: string,
  session: string | null,
  now: number = Date.now()
): WalkHoldRecord | null {
  if (!role || !bucket || !session) return null;
  const key = holdKey(role, bucket, session);
  const record = holds.get(key);
  if (!record) return null;
  if (record.expiresAt <= now) {
    holds.delete(key);
    return null;
  }
  return record;
}

/**
 * Drop the hold — its step failed, refused this request, is excluded for this
 * machine or became unservable. The request then follows today's path,
 * nominal first.
 */
export function dropWalkHold(role: string, bucket: string, session: string | null): void {
  if (!role || !bucket || !session) return;
  holds.delete(holdKey(role, bucket, session));
}

/** Sweep the expired entries and keep the map bounded. */
function pruneHolds(now: number): void {
  for (const [key, record] of holds) {
    if (record.expiresAt <= now) holds.delete(key);
  }
  for (const [key, at] of overloadAt) {
    if (now - at > OVERLOAD_SIGNAL_MAX_AGE_MS) overloadAt.delete(key);
  }
  if (holds.size <= HOLDS_MAX) return;
  // The oldest expiry goes first — the map holds entries whose expiry is
  // fixed, so the order of insertion is the order of expiry.
  const sorted = [...holds.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [key] of sorted.slice(0, holds.size - HOLDS_MAX)) holds.delete(key);
}

/** Test seam: drop every hold and every contention signal. */
export function resetWalkHoldForTests(): void {
  holds.clear();
  overloadAt.clear();
}
