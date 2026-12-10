/**
 * Selection policy. **Pure**: no I/O, no imports that do I/O, and no clock of its
 * own — `now` is a parameter, because a policy that reads `Date.now()` cannot be
 * tested at a window boundary without sleeping through it.
 *
 * ## The order, and why each step is where it is
 *
 * 1. **A pin wins.** `acquire({pin})` is the 401 forced re-sign of the SAME
 *    account; honouring anything else there would re-sign a different account and
 *    the retry would prove nothing.
 * 2. **The first account in the switching order under its switch-at.** The
 *    order ({@link switchOrderCompare}): the account whose weekly window refills
 *    soonest first, since allowance left at a refill is thrown away; refills
 *    within {@link REFILL_TIE_MS} are a tie, broken by the pinned order
 *    (`subscriptionAccounts.<provider>.priority`), else the measured one (most
 *    allowance per week first), else config order. An account with no weekly
 *    reset known goes after every one with one. When an account ahead in this
 *    order is usable again (its short window refilled) the next request goes
 *    back to it, the one preemption; it costs that session a cache rebuild.
 * 3. **Nothing under its switch-at: stay** on the account in use while it can
 *    still serve, else the account the harness's own login serves.
 * 4. **None, with blockers** — each account's reason, so the error can name it.
 *
 * ## Three rules that look like details and are not
 *
 * - **`unknown` is ELIGIBLE.** claudish never spends quota to measure quota, so
 *   an idle account's usage is genuinely unknown; skipping it would make "we
 *   have not asked" mean "it is full".
 * - **`unknown` is NOT what a stale reading decays into.** An account last seen
 *   at 92 % stays at 92 % for selection until its window's recorded reset
 *   passes, however old the reading is. Decaying it into `unknown` re-selects a
 *   spent account minutes after it rejected a request — and the reading, not the
 *   clock, is the evidence.
 * - **`unknown-failed` is eligible but ranked LAST.** An account whose state
 *   could not be READ may be chosen when nothing better exists, and never in
 *   preference to one with a known-good snapshot.
 */

import type { ChooseReason } from "./allowance/types.js";
import type { AccountBlocker } from "./errors.js";
import type { AccountRef, UsageSnapshot, UsageWindow } from "./types.js";
import { DEFAULT_SWITCH_AT } from "./types.js";

/** Everything the policy needs to know about one account. Data only. */
export interface AccountCandidate {
  ref: AccountRef;
  /** Position in the account list. The tiebreak, because it is stable across processes. */
  order: number;
  enabled: boolean;
  /** The latest snapshot, or null when there has never been a usable one. */
  usage: UsageSnapshot | null;
  /** True when the STATE READ failed — eligible, ranked last. */
  usageFailed: boolean;
  /** Epoch ms; the account cannot serve until then. */
  exhaustedUntil?: number;
  exhaustedEstimated?: boolean;
  /** Set while the account needs a browser re-login. */
  needsReauth?: { since: number; attempts: number; lastReason: string } | null;
  /** True for the account `state.json` currently calls active. */
  isActive: boolean;
  /**
   * This process failed to lease the account a moment ago (the refresh gate
   * was held, the store unreadable, the login missing). A LAST RESORT: never
   * sticky, and chosen only when no other eligible account exists — so one
   * wedged account costs one request its wait, not every request.
   */
  recentCredentialFailure?: boolean;
  /** Claude Code holds this Claude account, so claudish's copy of it is not used. */
  heldByClaudeCode?: boolean;
  /** Set when who holds this Claude account is not known: why. Treated as held. */
  ownershipUnknown?: string;
  /** The request's own bearer is this held account's, so it can serve without a token. */
  servableByInbound?: boolean;
  /** This account's own maximum per window slot; replaces the shared threshold there. */
  maxUsageByWindow?: Record<string, number>;
}

export interface SelectOptions {
  now: number;
  /** Fraction, per window. Default 0.90. */
  switchAt?: number;
  /** Per-window override, keyed on `UsageWindow.slot`. */
  switchAtByWindow?: Record<string, number>;
  exclude?: AccountRef[];
  pin?: AccountRef;
  /**
   * The allowance model's ranker (`strategy` `ebr` or `lookahead`). It only
   * REORDERS accounts already eligible here; absent, this function is today's
   * code path exactly.
   */
  rank?: AllowanceRank;
  /**
   * The priority order, account ids best first: the pinned order, else the measured one. An
   * eligible account it does not name goes after every named one, in config order. Absent:
   * config order.
   */
  priority?: readonly string[];
  /**
   * With every eligible account over its threshold, keep the active one (when
   * it is eligible) instead of the least full: the Claude pool's rule, where
   * the follow never moves to a spent account. Absent: lowest pressure (Codex).
   */
  stayWhenAllOver?: boolean;
  /**
   * `refill` (the default): the switching order ({@link switchOrderCompare}). The simulator's
   * comparison only, no caller in production passes the others: `priority`, the priority order
   * alone; `expiry`, stay and then the earliest period reset; `config`, stay and then config
   * order, lowest pressure when all are over.
   */
  order?: "refill" | "priority" | "expiry" | "config";
  /**
   * The account the user chose by hand (`manual-pick.ts`): while it is the active one and under
   * its switch-at it is selected before the order, as the follow makes no return away from it.
   */
  keep?: string;
}

export type SelectReason =
  | "pinned"
  | "sticky"
  | "first-under-threshold"
  | "lowest-pressure"
  | ChooseReason;

/**
 * Pick one of the eligible accounts, or decline with null. A decline, a throw
 * or an id that is not among them all revert to the sticky order with
 * `reverted` set — a ranker can never block a request or change who pays.
 */
export type AllowanceRank = (
  eligible: AccountCandidate[]
) => { id: string; reason: SelectReason } | null;

export type SelectResult =
  | { kind: "selected"; candidate: AccountCandidate; reason: SelectReason; reverted?: string }
  | { kind: "none"; blockers: AccountBlocker[] };

/**
 * The retry schedule for an account marked `needsReauth`: **1 min, then 5 min,
 * then a 30 min floor** for every subsequent attempt.
 *
 * A genuinely revoked token is therefore retried on this schedule rather than
 * pinned off after one failure. The cost is a bounded trickle of failed
 * exchanges and a persistent re-login line in `usage`; a false lockout
 * of a working paid account is strictly more expensive.
 */
export function reauthRetryDelayMs(attempts: number): number {
  if (attempts <= 1) return 60_000;
  if (attempts === 2) return 5 * 60_000;
  return 30 * 60_000;
}

/** Is a `needsReauth` account due for another attempt? */
export function isReauthRetryDue(
  record: { since: number; attempts: number } | null | undefined,
  lastAttemptAt: number,
  now: number
): boolean {
  if (!record) return true;
  return now - lastAttemptAt >= reauthRetryDelayMs(record.attempts);
}

/**
 * The `needsReauth` self-heal: is the STORED material no longer the material
 * the mark was recorded against?
 *
 * True when the stored refresh-token fingerprint differs from
 * `failedFingerprint` (the user logged in again, or another process wrote new
 * material), or the stored generation is past `failedGeneration` (a persist,
 * which only a successful exchange or a login produces). Either way the mark
 * describes material the account no longer holds, so it is cleared and the
 * account is eligible again at once — no exchange is spent to find out, and no
 * retry interval is waited out.
 *
 * False for the SAME material. That account stays on the retry schedule above,
 * so a revoked token costs a bounded trickle of exchanges and never a tight
 * loop: every heal needs a new write to the store.
 *
 * A baseline field that is missing or malformed (the mark is raw JSON from
 * `state.json`) is no evidence either way and never heals. Clearing on every
 * read is the failure the recorded baseline exists to prevent.
 */
export function reauthMaterialMoved(
  mark: { failedFingerprint?: unknown; failedGeneration?: unknown },
  stored: { fingerprint: string; generation: number }
): boolean {
  const fingerprintMoved =
    typeof mark.failedFingerprint === "string" && mark.failedFingerprint !== stored.fingerprint;
  const generationMoved =
    typeof mark.failedGeneration === "number" &&
    Number.isFinite(mark.failedGeneration) &&
    stored.generation > mark.failedGeneration;
  return fingerprintMoved || generationMoved;
}

/**
 * The windows that still SAY something at `now`.
 *
 * A window whose recorded reset has passed no longer constrains anything, so it
 * is dropped. A window with no recorded reset is kept indefinitely — dropping it
 * on age is the decay this policy refuses to do.
 */
export function liveWindows(usage: UsageSnapshot | null, now: number): UsageWindow[] {
  if (!usage) return [];
  return usage.windows.filter((w) => w.resetAt === undefined || w.resetAt > now);
}

/**
 * How full an account is: the MAXIMUM used fraction across its live windows.
 *
 * Maximum, not average: a spent weekly window is spent no matter how empty the
 * five-hour one is. Returns `null` when nothing is known, which callers read as
 * "no evidence", never as zero.
 */
export function pressure(candidate: AccountCandidate, now: number): number | null {
  const windows = liveWindows(candidate.usage, now);
  if (windows.length === 0) return null;
  return windows.reduce((max, w) => Math.max(max, w.usedFraction), 0);
}

/**
 * The threshold for one window: the account's own maximum for it, else the
 * window's override, else the pool default. An account's own maximum replaces
 * the shared value in either direction: 0.6 switches earlier than a 0.9
 * `switchAt`, and 1.0 lets that one account drain to its limit.
 */
export function thresholdFor(
  slot: string,
  opts: Pick<SelectOptions, "switchAt" | "switchAtByWindow">,
  own?: Record<string, number>
): number {
  return own?.[slot] ?? opts.switchAtByWindow?.[slot] ?? opts.switchAt ?? DEFAULT_SWITCH_AT;
}

/**
 * The pool's own value for one window, with no account value and no default: the window's
 * override, else the pool's one value; undefined when neither is set. The same precedence as
 * {@link thresholdFor}, for a caller that must tell "set" from "the default".
 */
export function poolSwitchAtFor(
  slot: string,
  opts: Pick<SelectOptions, "switchAt" | "switchAtByWindow">
): number | undefined {
  return opts.switchAtByWindow?.[slot] ?? opts.switchAt;
}

/** Below the switch-at by more than this, a window is no longer near it (10 points). */
export const NEAR_SWITCH_AT = 0.1;
/** Below the switch-at by at most this, a window is close to it (5 points). */
export const CLOSE_TO_SWITCH_AT = 0.05;

/**
 * How near a window is to its switch-at: 0 at or past it, 1 within {@link CLOSE_TO_SWITCH_AT}
 * under it, 2 within {@link NEAR_SWITCH_AT}; null further away. Compared in tenths of a point, so
 * 0.99 − 0.05 does not miss 0.94 by a float's last digit.
 */
export function switchAtNearness(used: number, switchAt: number): 0 | 1 | 2 | null {
  if (!Number.isFinite(used) || !Number.isFinite(switchAt)) return null;
  const tenths = (v: number) => Math.round(v * 1000);
  if (tenths(used) >= tenths(switchAt)) return 0;
  if (tenths(used) > tenths(switchAt - CLOSE_TO_SWITCH_AT)) return 1;
  if (tenths(used) > tenths(switchAt - NEAR_SWITCH_AT)) return 2;
  return null;
}

/**
 * Is any live window at or past its threshold?
 *
 * Per window, because the thresholds are per window: a 0.95 five-hour window is
 * a reason to switch even when the weekly one is at 0.10.
 */
export function isOverThreshold(
  candidate: AccountCandidate,
  now: number,
  opts: SelectOptions
): boolean {
  return isUsageOverThreshold(candidate.usage, now, {
    ...(opts.switchAt !== undefined ? { switchAt: opts.switchAt } : {}),
    ...(opts.switchAtByWindow ? { switchAtByWindow: opts.switchAtByWindow } : {}),
    ...(candidate.maxUsageByWindow ? { maxUsageByWindow: candidate.maxUsageByWindow } : {}),
  });
}

/** {@link isOverThreshold} on a usage reading alone; `maxUsageByWindow` is the account's own. */
export function isUsageOverThreshold(
  usage: UsageSnapshot | null | undefined,
  now: number,
  opts: Pick<SelectOptions, "switchAt" | "switchAtByWindow"> & {
    maxUsageByWindow?: Record<string, number>;
  }
): boolean {
  return liveWindows(usage ?? null, now).some(
    (w) => w.usedFraction >= thresholdFor(w.slot, opts, opts.maxUsageByWindow)
  );
}

function isExcluded(candidate: AccountCandidate, opts: SelectOptions): boolean {
  return (opts.exclude ?? []).some(
    (e) => e.provider === candidate.ref.provider && e.id === candidate.ref.id
  );
}

/** The blocker of an account claudish does not hold and the request cannot serve. */
function heldBlocker(candidate: AccountCandidate): AccountBlocker | null {
  if (candidate.servableByInbound) return null;
  if (candidate.heldByClaudeCode) {
    return { kind: "unavailable", ref: candidate.ref, reason: "held by Claude Code" };
  }
  if (candidate.ownershipUnknown === undefined) return null;
  return {
    kind: "unavailable",
    ref: candidate.ref,
    reason: `ownership unknown: ${candidate.ownershipUnknown}`,
  };
}

/**
 * Why this account cannot serve, or null when it can.
 *
 * Exported because `usage` must be able to say why EACH account is
 * blocked, whether or not some other account happens to be selectable — reading
 * the blocker list off a failed selection shows nothing at all whenever the pool
 * still has one working account, which is the case a user is most likely to be
 * looking at.
 */
export function blockerFor(
  candidate: AccountCandidate,
  now: number,
  opts: SelectOptions
): AccountBlocker | null {
  if (isExcluded(candidate, opts)) return { kind: "excluded", ref: candidate.ref };
  if (!candidate.enabled) return { kind: "disabled", ref: candidate.ref };
  if (candidate.exhaustedUntil !== undefined && candidate.exhaustedUntil > now) {
    return {
      kind: "exhausted",
      ref: candidate.ref,
      resetAt: candidate.exhaustedUntil,
      ...(candidate.exhaustedEstimated ? { estimated: true } : {}),
    };
  }
  const held = heldBlocker(candidate);
  if (held) return held;
  // A servable one is signed with the request's own bearer, not the stored login.
  if (candidate.needsReauth && !candidate.servableByInbound) {
    return {
      kind: "needs-reauth",
      ref: candidate.ref,
      reason: candidate.needsReauth.lastReason,
    };
  }
  return null;
}

/**
 * Sort key: known-good state first, then config order.
 *
 * This is the `unknown-failed` rule. Removing it lets an account whose state
 * could not be read outrank one with a known-good snapshot, which is how an
 * unreadable file quietly becomes the preferred account.
 */
function rankKey(candidate: AccountCandidate): [number, number] {
  return [candidate.usageFailed ? 1 : 0, candidate.order];
}

function byRank(a: AccountCandidate, b: AccountCandidate): number {
  const [af, ao] = rankKey(a);
  const [bf, bo] = rankKey(b);
  return af - bf || ao - bo;
}

/**
 * Choose the account for this request.
 *
 * A `pin` is honoured for any account that exists and is not excluded, INCLUDING
 * one over threshold or marked exhausted: the caller has asked to re-sign one
 * specific account (the 401 forced refresh), and quietly substituting another
 * would make that retry a different experiment.
 */
export function selectAccount(candidates: AccountCandidate[], opts: SelectOptions): SelectResult {
  const { now } = opts;

  if (opts.pin) {
    const pinned = candidates.find(
      (c) => c.ref.provider === opts.pin?.provider && c.ref.id === opts.pin?.id
    );
    if (!pinned) {
      return {
        kind: "none",
        blockers: [
          { kind: "unavailable", ref: opts.pin, reason: "pinned account is no longer configured" },
        ],
      };
    }
    if (!pinned.enabled) return { kind: "none", blockers: [{ kind: "disabled", ref: pinned.ref }] };
    if (isExcluded(pinned, opts))
      return { kind: "none", blockers: [{ kind: "excluded", ref: pinned.ref }] };
    const held = heldBlocker(pinned);
    if (held) return { kind: "none", blockers: [held] };
    return { kind: "selected", candidate: pinned, reason: "pinned" };
  }

  const blockers: AccountBlocker[] = [];
  const eligible: AccountCandidate[] = [];
  for (const candidate of candidates) {
    const blocker = blockerFor(candidate, now, opts);
    if (blocker) blockers.push(blocker);
    else eligible.push(candidate);
  }
  if (eligible.length === 0) return { kind: "none", blockers };

  // Accounts this process just failed to lease are a last resort: the normal
  // order runs over the rest, and only when nothing else is eligible over them.
  const preferred = eligible.filter((c) => !c.recentCredentialFailure || c.servableByInbound);
  const pool = preferred.length > 0 ? preferred : eligible;
  if (opts.rank) {
    try {
      const r = opts.rank(pool);
      const hit = r && pool.find((c) => c.ref.id === r.id);
      if (hit && r) return { kind: "selected", candidate: hit, reason: r.reason };
      return reverted(
        selectAmong(pool, opts),
        r ? "rank chose an ineligible account" : "rank declined"
      );
    } catch (err) {
      return reverted(
        selectAmong(pool, opts),
        `rank threw: ${String((err as Error)?.message ?? err).slice(0, 120)}`
      );
    }
  }
  return selectAmong(pool, opts);
}

/** The sticky result, marked as a revert from the ranker. */
function reverted(result: SelectResult, why: string): SelectResult {
  return result.kind === "selected" ? { ...result, reverted: why } : result;
}

/**
 * Some live window of the account's reading is at 100 % (or refused): it has nothing left to
 * serve. A window whose reset has passed is refilled (`liveWindows`).
 */
function atLimit(candidate: AccountCandidate, now: number): boolean {
  return liveWindows(candidate.usage ?? null, now).some(
    (w) => w.rejected === true || w.usedFraction >= 1
  );
}

/** The soonest reset among the windows that hold the account over its switch-at, when one says. */
function soonestOverReset(
  candidate: AccountCandidate,
  now: number,
  opts: SelectOptions
): number | undefined {
  let soonest: number | undefined;
  for (const w of candidate.usage?.windows ?? []) {
    if (w.resetAt === undefined || w.resetAt <= now) continue;
    if (w.usedFraction < thresholdFor(w.slot, opts, candidate.maxUsageByWindow)) continue;
    soonest = soonest === undefined ? w.resetAt : Math.min(soonest, w.resetAt);
  }
  return soonest;
}

/** Minutes up to which a window is short (the 5-hour kind); a longer one is a period window. */
export const SHORT_WINDOW_MINUTES = 360;

/** A window's length in minutes: its own, else read from its slot or display id (`5h`, `7d`). */
function windowMinutes(w: UsageWindow): number | null {
  if (w.lengthMinutes !== undefined && Number.isFinite(w.lengthMinutes)) return w.lengthMinutes;
  for (const name of [w.slot, w.displayId]) {
    const m = /^(\d+)([hd])$/.exec(name ?? "");
    if (m) return Number(m[1]) * (m[2] === "h" ? 60 : 1440);
  }
  return null;
}

/**
 * The window that ranks an account: its period window (the longest live window), whose unused
 * allowance is what a reset throws away; an account with only a short window ranks by that one.
 */
function rankWindow(c: AccountCandidate, now: number): UsageWindow | null {
  let best: UsageWindow | null = null;
  let bestLength = Number.NEGATIVE_INFINITY;
  for (const w of liveWindows(c.usage ?? null, now)) {
    const length = windowMinutes(w) ?? 0;
    if (length > bestLength) {
      best = w;
      bestLength = length;
    }
  }
  return best;
}

/**
 * The `expiry` ranking among usable accounts: the earliest reset of the period window first (the
 * allowance that would expire unused first); then more of that window left below its switch-at;
 * then config order. A state that could not be read ranks last, and
 * an account with no reset known after every account with one.
 */
function byExpiry(opts: SelectOptions, now: number) {
  return (a: AccountCandidate, b: AccountCandidate): number => {
    const failed = (a.usageFailed ? 1 : 0) - (b.usageFailed ? 1 : 0);
    if (failed !== 0) return failed;
    const wa = rankWindow(a, now);
    const wb = rankWindow(b, now);
    const ra = wa?.resetAt ?? Number.POSITIVE_INFINITY;
    const rb = wb?.resetAt ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra < rb ? -1 : 1;
    // Compared to a millionth: float residue (0.13999999999999999 against 0.14) is not "more left".
    const left = (c: AccountCandidate, w: UsageWindow | null) =>
      w ? Math.round((thresholdFor(w.slot, opts, c.maxUsageByWindow) - w.usedFraction) * 1e6) : 0;
    const more = left(b, wb) - left(a, wa);
    if (more !== 0) return more;
    return a.order - b.order;
  };
}

/**
 * A candidate's place in the priority order: its index in `priority`, an id the order does not
 * name after every named one (config order among them). A state that could not be read ranks
 * last.
 */
function byPriority(priority: readonly string[] | undefined) {
  const at = new Map((priority ?? []).map((id, i) => [id, i]));
  const place = (c: AccountCandidate) => at.get(c.ref.id) ?? at.size + c.order;
  return (a: AccountCandidate, b: AccountCandidate): number =>
    (a.usageFailed ? 1 : 0) - (b.usageFailed ? 1 : 0) || place(a) - place(b) || a.order - b.order;
}

/**
 * Two weekly refills this close are a tie. A refill is read on the hour plus a few milliseconds,
 * and each reading of the same refill differs by that much: compared exactly, two accounts that
 * refill in the same hour would swap places from one reading to the next and the login would move
 * between them. One hour is the grain the vendor resets on.
 */
export const REFILL_TIE_MS = 3_600_000;

/** A window this long or longer is a weekly (period) window: a day, as `windowMinutes` reads it. */
const PERIOD_WINDOW_MINUTES = 1440;

/**
 * When the account's weekly window refills: the reset of its longest live window of a day or
 * more, in units of {@link REFILL_TIE_MS} (rounded, so readings of one refill compare equal).
 * Infinity with no such window or no reset time known.
 */
function refillSlot(usage: UsageSnapshot | null | undefined, now: number): number {
  let best: UsageWindow | null = null;
  let bestLength = Number.NEGATIVE_INFINITY;
  for (const w of liveWindows(usage ?? null, now)) {
    const length = windowMinutes(w) ?? 0;
    if (length >= PERIOD_WINDOW_MINUTES && length > bestLength) {
      best = w;
      bestLength = length;
    }
  }
  const at = best?.resetAt;
  return at === undefined || !Number.isFinite(at)
    ? Number.POSITIVE_INFINITY
    : Math.round(at / REFILL_TIE_MS);
}

/** What the switching order reads of an account. */
export interface SwitchOrderFacts {
  id: string;
  usage?: UsageSnapshot | null;
  /** Config order; a tiebreak after the priority order. */
  order?: number;
  usageFailed?: boolean;
}

/**
 * The switching order, the one place it is decided: a state that could not be read last; then
 * the account whose weekly window refills soonest (allowance left at a refill is thrown away),
 * refills within {@link REFILL_TIE_MS} a tie, no refill time known after every one with one; then
 * the priority order (`priority`: pinned, else measured), an id it does not name after every
 * named one; then config order. Negative: `a` first.
 */
export function switchOrderCompare(
  a: SwitchOrderFacts,
  b: SwitchOrderFacts,
  priority: readonly string[] | undefined,
  now: number
): number {
  const failed = (a.usageFailed ? 1 : 0) - (b.usageFailed ? 1 : 0);
  if (failed !== 0) return failed;
  const ra = refillSlot(a.usage, now);
  const rb = refillSlot(b.usage, now);
  if (ra !== rb) return ra < rb ? -1 : 1;
  const at = new Map((priority ?? []).map((id, i) => [id, i]));
  const place = (f: SwitchOrderFacts) => at.get(f.id) ?? at.size + (f.order ?? 0);
  return place(a) - place(b) || (a.order ?? 0) - (b.order ?? 0);
}

/** Is `a` ahead of `b` in the switching order ({@link switchOrderCompare})? */
export function ranksAhead(
  a: SwitchOrderFacts,
  b: SwitchOrderFacts,
  priority: readonly string[] | undefined,
  now: number
): boolean {
  return switchOrderCompare(a, b, priority, now) < 0;
}

function bySwitchOrder(priority: readonly string[] | undefined, now: number) {
  return (a: AccountCandidate, b: AccountCandidate): number =>
    switchOrderCompare(
      { id: a.ref.id, usage: a.usage, order: a.order, usageFailed: a.usageFailed },
      { id: b.ref.id, usage: b.usage, order: b.order, usageFailed: b.usageFailed },
      priority,
      now
    );
}

/** No account under its switch-at: stay while the account in use can serve, else none. */
function nothingUsable(
  ranked: AccountCandidate[],
  active: AccountCandidate | undefined,
  opts: SelectOptions
): SelectResult {
  const { now } = opts;
  const stay = active && !atLimit(active, now) ? active : ranked.find((c) => c.servableByInbound);
  if (stay) return { kind: "selected", candidate: stay, reason: "sticky" };
  return {
    kind: "none",
    blockers: ranked.map((c) => {
      const resetAt = soonestOverReset(c, now, opts);
      return {
        kind: "exhausted" as const,
        ref: c.ref,
        ...(resetAt !== undefined ? { resetAt } : {}),
        estimated: true,
      };
    }),
  };
}

/**
 * Steps 2-4, over accounts already known to be eligible: the one switching rule, the same for
 * every provider, over generic windows (a short one and a period one, each optional).
 *
 * 2. The first account in the switching order ({@link switchOrderCompare}) with every live window
 *    under its switch-at, whichever account is in use. An account whose short window refilled is
 *    usable again, so the pool goes back to an account ahead in the order as soon as it can serve.
 * 3. Nothing usable: stay on the account in use while it can still serve (no window at its
 *    limit), else on the account the harness's own login serves; with neither, no account is
 *    chosen. Never the least full of the accounts over their switch-at.
 */
function selectAmong(eligible: AccountCandidate[], opts: SelectOptions): SelectResult {
  if (opts.order === "config") return selectAmongByConfig(eligible, opts);
  if (opts.order === "expiry") return selectAmongByExpiry(eligible, opts);
  const { now } = opts;
  const ranked = [...eligible].sort(
    opts.order === "priority" ? byPriority(opts.priority) : bySwitchOrder(opts.priority, now)
  );
  const active = ranked.find((c) => c.isActive);
  if (opts.keep && active?.ref.id === opts.keep && !isOverThreshold(active, now, opts)) {
    return { kind: "selected", candidate: active, reason: "sticky" };
  }
  const top = ranked.find((c) => !isOverThreshold(c, now, opts));
  if (top) {
    return {
      kind: "selected",
      candidate: top,
      reason: top.isActive ? "sticky" : "first-under-threshold",
    };
  }
  return nothingUsable(ranked, active, opts);
}

/** The `expiry` rule: stay while usable, then the earliest period reset ({@link byExpiry}). */
function selectAmongByExpiry(eligible: AccountCandidate[], opts: SelectOptions): SelectResult {
  const { now } = opts;
  const ranked = [...eligible].sort(byRank);
  const active = ranked.find((c) => c.isActive);
  if (active && !isOverThreshold(active, now, opts)) {
    return { kind: "selected", candidate: active, reason: "sticky" };
  }
  const usable = ranked.filter((c) => !isOverThreshold(c, now, opts)).sort(byExpiry(opts, now));
  const top = usable[0];
  if (top) return { kind: "selected", candidate: top, reason: "first-under-threshold" };
  return nothingUsable(ranked, active, opts);
}

/** The earlier rule (`order: "config"`), kept for the simulator's comparison. */
function selectAmongByConfig(eligible: AccountCandidate[], opts: SelectOptions): SelectResult {
  const { now } = opts;
  const ranked = [...eligible].sort(byRank);

  // 2. Sticky, while it is under threshold.
  const active = ranked.find((c) => c.isActive);
  if (active && !isOverThreshold(active, now, opts)) {
    return { kind: "selected", candidate: active, reason: "sticky" };
  }

  // 3. First under threshold, in config order. An account with NO live windows
  //    is under threshold by construction — `unknown` is eligible, and being
  //    untried is not evidence of being full.
  const under = ranked.find((c) => !isOverThreshold(c, now, opts));
  if (under) return { kind: "selected", candidate: under, reason: "first-under-threshold" };

  // 4. Everything is over threshold. The Claude pool does not move: it stays on the account in
  //    use while that one can still serve (no window at its limit), else on the account Claude
  //    Code's own login serves; with neither, no account is chosen. It never takes over another
  //    account by lowest pressure, as the follow and the simulator do not.
  if (opts.stayWhenAllOver) {
    const stay = active && !atLimit(active, now) ? active : ranked.find((c) => c.servableByInbound);
    if (stay) return { kind: "selected", candidate: stay, reason: "sticky" };
    return {
      kind: "none",
      blockers: ranked.map((c) => {
        const resetAt = soonestOverReset(c, now, opts);
        return {
          kind: "exhausted" as const,
          ref: c.ref,
          ...(resetAt !== undefined ? { resetAt } : {}),
          estimated: true,
        };
      }),
    };
  }
  // Otherwise the least full wins, `unknown-failed` last.
  let best = ranked[0] as AccountCandidate;
  let bestPressure = pressure(best, now) ?? 0;
  for (const candidate of ranked.slice(1)) {
    const p = pressure(candidate, now) ?? 0;
    if (p < bestPressure) {
      best = candidate;
      bestPressure = p;
    }
  }
  return { kind: "selected", candidate: best, reason: "lowest-pressure" };
}
