/**
 * The fold: `AllowanceEvent`s → `AllowanceState` (architecture §1.4, §1.1).
 *
 * - `observe` never mutates its input: it clones once and folds on the copy.
 *   `observeAll` clones once and folds every event in place on its own copy,
 *   so the shell's 30-day load costs O(events), not O(events × state).
 *   `observeAllInPlace` folds into the state it is given, for the shell's
 *   refresh, which owns its state.
 * - **Dedup and order.** A repeated event id is ignored. The current reading of
 *   a window is the one with the newest `at`; a late reading enters the
 *   history but never replaces the head.
 * - **Absence.** `windows: null` is no information. A window is retired only
 *   when two consecutive COMPLETE snapshots of its account omit it.
 * - **Censoring is pool-wide only.** A `no-eligible` opens a censored interval
 *   and the next successful response of ANY account closes it; one account's
 *   `quota` censors nothing. A rollup carries its hour's exact pool-wide figure
 *   (the same on every rollup of that hour), taken once, never summed.
 * - **Coverage.** `recordedFrom` is the first hour any ledger row (response,
 *   rollup, `no-eligible`) was folded for, zero cu included; `demand` holds
 *   only hours with cu or censoring.
 * - **Bounds.** 6 weeks of hourly demand, READINGS_MAX readings per window,
 *   sessions idle over SESSION_TTL_D dropped, at most SESSIONS_MAX sessions.
 *   A run of unchanged readings keeps only its first and newest point, so the
 *   readings bound change points, not time.
 *   Ages are measured from the newest event folded (`lastAt`), never a clock.
 */

import { cuOf, plainTokens } from "./constants.js";
import { tokenUse } from "./token-sources.js";
import type {
  AccountId,
  AccountTrack,
  AllowanceConfig,
  AllowanceEvent,
  AllowanceState,
  HourBucket,
  Ms,
  ReadingPoint,
  SessionKey,
  TokenCounts,
  WindowReading,
} from "./types.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** The dedup ring. */
const SEEN_MAX = 4096;

export function initialState(): AllowanceState {
  return {
    version: 1,
    accounts: {},
    demand: [],
    sessions: {},
    seen: [],
    censorOpenAt: null,
    lastAt: null,
    recordedFrom: null,
  };
}

/** One event folded into a NEW state; the input is never mutated. */
export function observe(
  s: AllowanceState,
  e: AllowanceEvent,
  cfg: AllowanceConfig
): AllowanceState {
  return observeAll(s, [e], cfg);
}

/** Every event folded, in order, into ONE copy of `s`. */
export function observeAll(
  s: AllowanceState,
  es: readonly AllowanceEvent[],
  cfg: AllowanceConfig
): AllowanceState {
  return observeAllInPlace(structuredClone(s) as AllowanceState, es, cfg);
}

/**
 * Every event folded into `s` ITSELF, which is returned. For an owner that
 * holds the only reference (the I/O shell's refresh), so a 5-minute fold does
 * not copy six weeks of state.
 */
export function observeAllInPlace(
  s: AllowanceState,
  es: readonly AllowanceEvent[],
  cfg: AllowanceConfig
): AllowanceState {
  const seen = new Set(s.seen);
  for (const e of es) fold(s, e, cfg, seen);
  prune(s, cfg);
  return s;
}

/** The id an event is deduplicated by, or null for one that is idempotent anyway. */
function eventId(e: AllowanceEvent): string | null {
  switch (e.kind) {
    case "response":
    case "rollup":
      return e.id;
    case "snapshot":
      return `snapshot:${e.account}:${e.at}`;
    case "no-eligible":
      return `no-eligible:${e.at}`;
    case "accounts":
      return null;
    case "item-login":
      return `item-login:${e.item}:${e.at}:${e.account ?? "-"}:${e.cause}`;
  }
}

function remember(s: AllowanceState, seen: Set<string>, id: string): void {
  seen.add(id);
  s.seen.push(id);
  while (s.seen.length > SEEN_MAX) {
    const dropped = s.seen.shift();
    if (dropped !== undefined) seen.delete(dropped);
  }
}

function fold(s: AllowanceState, e: AllowanceEvent, cfg: AllowanceConfig, seen: Set<string>): void {
  const id = eventId(e);
  if (id !== null) {
    if (seen.has(id)) return;
    remember(s, seen, id);
  }
  switch (e.kind) {
    case "response": {
      record(s, hourOf(e.at));
      const account = e.account === null ? null : ensureAccount(s, e.account);
      const cu = cuOf(e.tokens, cfg);
      if (cu > 0) {
        if (account) insertServed(account, e.at, cu);
        addDemand(s, hourOf(e.at), cu, plainTokens(e.tokens, cfg), 1, account === null);
        if (e.session !== null && e.account !== null)
          addSession(s, e.session, e.at, e.account, cu, e.tokens, e.model, 1, e.parent ?? null);
      }
      if (e.outcome === "ok") closeCensor(s, e.at);
      if (account && e.windows !== null) applySnapshot(account, e.at, e.windows, cfg);
      touch(s, e.at);
      return;
    }
    case "snapshot":
      applySnapshot(ensureAccount(s, e.account), e.at, e.windows, cfg);
      touch(s, e.at);
      return;
    case "item-login":
      foldItemLogin(s, e);
      touch(s, e.at);
      return;
    case "no-eligible":
      record(s, hourOf(e.at));
      if (e.until === undefined) {
        if (s.censorOpenAt === null) s.censorOpenAt = e.at;
      } else {
        // A sealed interval: an interval still open (the previous day's `continues`) ends here.
        closeCensor(s, e.at);
        sealCensor(s, e.at, e.until);
        if (e.continues) s.censorOpenAt = e.until;
      }
      touch(s, e.at);
      return;
    case "accounts": {
      // The list is authoritative: an account absent from it was removed and gives no capacity.
      const listed = new Set(e.accounts.map((entry) => entry.id));
      for (const account of Object.values(s.accounts)) {
        if (!listed.has(account.id)) account.enabled = false;
      }
      for (const entry of e.accounts) {
        const account = ensureAccount(s, entry.id);
        account.order = entry.order;
        account.enabled = entry.enabled;
        account.planClass = entry.planClass;
        if (entry.planGroup) account.planGroup = entry.planGroup;
        else delete account.planGroup;
        if (entry.exhaustedUntil !== undefined) account.exhaustedUntil = entry.exhaustedUntil;
        else delete account.exhaustedUntil;
        if (entry.maxUsageByWindow) account.maxUsageByWindow = { ...entry.maxUsageByWindow };
        else delete account.maxUsageByWindow;
        if (entry.eligible === false) account.eligible = false;
        else delete account.eligible;
      }
      if (e.active !== undefined) s.poolActive = e.active;
      touch(s, e.at);
      return;
    }
    case "rollup": {
      record(s, e.hour);
      const account = e.account === null ? null : ensureAccount(s, e.account);
      const cu = cuOf(e.tokens, cfg);
      const mid = e.hour + HOUR_MS / 2;
      if (cu > 0) {
        if (account) insertServed(account, mid, cu);
        if (e.session !== null && e.account !== null)
          addSession(s, e.session, mid, e.account, cu, e.tokens, e.model, e.n, e.parent ?? null);
      }
      const bucket = addDemand(s, e.hour, cu, plainTokens(e.tokens, cfg), e.n, account === null);
      bucket.censoredMinutes = Math.min(60, Math.max(bucket.censoredMinutes, e.censoredMinutes));
      // The last reading of the hour at its end, so the hour's served cu (placed
      // at its middle) is credited to it, as a raw row's cu is credited to the
      // reading taken with it; the first, when the hour has more rows, at its
      // start. A one-row hour's only reading goes at the end: at the start it
      // preceded its own cu, which then fell to the next reading or, with none,
      // was never credited.
      if (account && e.first !== null && e.n > 1) applySnapshot(account, e.hour, e.first, cfg);
      if (account && e.last !== null) applySnapshot(account, e.hour + HOUR_MS - 1, e.last, cfg);
      touch(s, e.hour + HOUR_MS - 1);
      return;
    }
  }
}

/** Two observations of an item further apart than this do not cover the time between. */
export const ITEM_RUN_GAP_MS = 2 * HOUR_MS;
/** Runs kept per item; the oldest go first. */
const ITEM_RUNS_MAX = 2048;

/**
 * One `item-login` observation into its item's runs. An observation of the
 * run's own account within ITEM_RUN_GAP_MS extends the run; a `switch` first
 * extends the run it ends to the switch itself (the item held that account
 * until then); anything else starts a new run. An observation older than the
 * item's newest one is ignored: the ledger is read in time order.
 */
function foldItemLogin(
  s: AllowanceState,
  e: Extract<AllowanceEvent, { kind: "item-login" }>
): void {
  const all = s.itemRuns ?? {};
  s.itemRuns = all;
  const runs = all[e.item] ?? [];
  all[e.item] = runs;
  const last = runs[runs.length - 1];
  if (last && e.at < last.to) return;
  const near = last !== undefined && e.at - last.to <= ITEM_RUN_GAP_MS;
  if (last && near && last.account === e.account) {
    last.to = e.at;
    return;
  }
  if (last && near && e.cause === "switch" && last.account !== null) last.to = e.at;
  runs.push({ account: e.account, from: e.at, to: e.at });
  while (runs.length > ITEM_RUNS_MAX) runs.shift();
}

/** A ledger row was folded for `hour`: the usage grid's coverage starts at the first one. */
function record(s: AllowanceState, hour: Ms): void {
  const from = s.recordedFrom ?? null;
  if (from === null || hour < from) s.recordedFrom = hour;
}

function touch(s: AllowanceState, at: Ms): void {
  if (s.lastAt === null || at > s.lastAt) s.lastAt = at;
}

export function hourOf(at: Ms): Ms {
  return Math.floor(at / HOUR_MS) * HOUR_MS;
}

function ensureAccount(s: AllowanceState, id: AccountId): AccountTrack {
  let account = s.accounts[id];
  if (!account) {
    account = {
      id,
      order: Object.keys(s.accounts).length,
      enabled: true,
      planClass: null,
      windows: {},
      served: [],
      lastCompleteAt: null,
    };
    s.accounts[id] = account;
  }
  return account;
}

function insertServed(account: AccountTrack, at: Ms, cu: number): void {
  const served = account.served;
  let i = served.length;
  while (i > 0 && (served[i - 1]?.at ?? 0) > at) i--;
  served.splice(i, 0, { at, cu });
}

/** The hour's bucket, created in order when absent. */
function bucketFor(s: AllowanceState, hour: Ms): HourBucket {
  const demand = s.demand;
  let i = demand.length;
  while (i > 0 && (demand[i - 1]?.hour ?? 0) > hour) i--;
  const existing = demand[i - 1];
  if (existing && existing.hour === hour) return existing;
  const bucket: HourBucket = { hour, cu: 0, n: 0, censoredMinutes: 0 };
  demand.splice(i, 0, bucket);
  return bucket;
}

function addDemand(
  s: AllowanceState,
  hour: Ms,
  cu: number,
  tokens: number,
  n: number,
  noAccount: boolean
): HourBucket {
  const bucket = bucketFor(s, hour);
  if (tokens !== cu || bucket.tokens !== undefined)
    bucket.tokens = (bucket.tokens ?? bucket.cu) + tokens;
  bucket.cu += cu;
  if (noAccount && cu > 0) bucket.noAccountCu = (bucket.noAccountCu ?? 0) + cu;
  bucket.n += n;
  return bucket;
}

/** Close an open censored interval at `at`, spreading its minutes over the hours it spans. */
function closeCensor(s: AllowanceState, at: Ms): void {
  const open = s.censorOpenAt;
  if (open === null) return;
  s.censorOpenAt = null;
  for (let hour = hourOf(open); hour < at; hour += HOUR_MS) {
    const from = Math.max(open, hour);
    const to = Math.min(at, hour + HOUR_MS);
    if (to <= from) continue;
    const bucket = bucketFor(s, hour);
    bucket.censoredMinutes = Math.min(60, bucket.censoredMinutes + (to - from) / MINUTE_MS);
  }
}

/**
 * Credit a sealed interval [from, to). Per hour it is the MAX with what the
 * hour holds, never a sum: the same day's rollups carry each hour's exact
 * total of every interval (taken once, by max), and an hour with no rollup is
 * touched by one interval only (any close is an `ok`, which makes a rollup).
 */
function sealCensor(s: AllowanceState, from: Ms, to: Ms): void {
  for (let hour = hourOf(from); hour < to; hour += HOUR_MS) {
    const overlap = Math.min(to, hour + HOUR_MS) - Math.max(from, hour);
    if (overlap <= 0) continue;
    const bucket = bucketFor(s, hour);
    bucket.censoredMinutes = Math.min(60, Math.max(bucket.censoredMinutes, overlap / MINUTE_MS));
  }
}

function addSession(
  s: AllowanceState,
  session: string,
  at: Ms,
  account: AccountId,
  cu: number,
  tokens: TokenCounts,
  model: string,
  n: number,
  parent: SessionKey | null
): void {
  let track = s.sessions[session];
  if (!track) {
    track = {
      firstAt: at,
      lastAt: at,
      hours: [],
      tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      models: {},
    };
    s.sessions[session] = track;
  }
  track.firstAt = Math.min(track.firstAt, at);
  track.lastAt = Math.max(track.lastAt, at);
  const hour = hourOf(at);
  const cell = track.hours.find((h) => h.hour === hour && h.account === account);
  if (cell) cell.cu += cu;
  else track.hours.push({ hour, account, cu });
  track.tokens.input += tokens.input;
  track.tokens.cacheRead += tokens.cacheRead;
  track.tokens.cacheWrite += tokens.cacheWrite;
  if ((tokens.cacheWrite1h ?? 0) > 0) {
    track.tokens.cacheWrite1h = (track.tokens.cacheWrite1h ?? 0) + (tokens.cacheWrite1h ?? 0);
  }
  track.tokens.output += tokens.output;
  track.models[model] = (track.models[model] ?? 0) + n;
  // A session has one delegator: the first one seen stays.
  if (parent !== null && (track.parent ?? null) === null) track.parent = parent;
}

/**
 * A reading's quantum. A Claude reading is a whole percent even where the
 * ledger stored it as exact (quantum 0, written before Claude readings carried
 * their quantum).
 */
function quantumOf(r: WindowReading, cfg: Pick<AllowanceConfig, "provider" | "QUANTUM_CLAUDE">) {
  return cfg.provider === "anthropic" ? Math.max(r.quantum, cfg.QUANTUM_CLAUDE) : r.quantum;
}

/**
 * Do `a` and `b` read the same: one used fraction, one rejected flag and a
 * reset within EPOCH_TOL_MS (a vendor reset jitters by a second or two)?
 */
export function unchanged(
  a: ReadingPoint | undefined,
  b: ReadingPoint | undefined,
  cfg: Pick<AllowanceConfig, "EPOCH_TOL_MS">
): boolean {
  if (a === undefined || b === undefined) return false;
  if (a.usedFraction !== b.usedFraction || a.rejected !== b.rejected) return false;
  if (a.resetAt === null || b.resetAt === null) return a.resetAt === b.resetAt;
  return Math.abs(a.resetAt - b.resetAt) <= cfg.EPOCH_TOL_MS;
}

/**
 * Fold one reading of an account. A snapshot with at least one window is
 * COMPLETE: a window it omits counts one miss, and two consecutive misses
 * retire the window. A late snapshot (older than the newest complete one)
 * enters each window's history but never counts a miss or revives a window.
 */
function applySnapshot(
  account: AccountTrack,
  at: Ms,
  readings: readonly WindowReading[],
  cfg: AllowanceConfig
): void {
  const current = account.lastCompleteAt === null || at >= account.lastCompleteAt;
  for (const r of readings) {
    let track = account.windows[r.key];
    if (!track) {
      track = {
        key: r.key,
        slot: r.slot,
        lengthMinutes: r.lengthMinutes,
        quantum: quantumOf(r, cfg),
        readings: [],
        missedComplete: 0,
        retired: false,
      };
      account.windows[r.key] = track;
    }
    const point = { at, usedFraction: r.usedFraction, resetAt: r.resetAt, rejected: r.rejected };
    const list = track.readings;
    let i = list.length;
    while (i > 0 && (list[i - 1]?.at ?? 0) > at) i--;
    const same = list[i - 1];
    const duplicate =
      same !== undefined &&
      same.at === at &&
      same.usedFraction === point.usedFraction &&
      same.resetAt === point.resetAt;
    if (duplicate) {
      // The same reading at the same time: nothing new.
    } else if (
      i === list.length &&
      unchanged(list[i - 2], list[i - 1], cfg) &&
      unchanged(list[i - 1], point, cfg)
    ) {
      // A run of unchanged readings keeps its first and newest point: slide the newest forward,
      // so READINGS_MAX bounds change points, not time (a reading every 2 min fills 512 in 17 h).
      list[i - 1] = point;
    } else {
      list.splice(i, 0, point);
    }
    while (list.length > cfg.READINGS_MAX) list.shift();
    if (current) {
      track.slot = r.slot;
      track.lengthMinutes = r.lengthMinutes ?? track.lengthMinutes;
      track.quantum = quantumOf(r, cfg);
      track.missedComplete = 0;
      track.retired = false;
    }
  }
  if (readings.length === 0 || !current) return;
  const present = new Set(readings.map((r) => r.key));
  for (const track of Object.values(account.windows)) {
    if (present.has(track.key)) continue;
    track.missedComplete++;
    if (track.missedComplete >= 2) track.retired = true;
  }
  account.lastCompleteAt = at;
}

function prune(s: AllowanceState, cfg: AllowanceConfig): void {
  if (s.lastAt === null) return;
  const horizon = s.lastAt - cfg.DEMAND_WEEKS * WEEK_MS;
  const firstHour = hourOf(horizon);
  while ((s.demand[0]?.hour ?? Number.POSITIVE_INFINITY) < firstHour) s.demand.shift();
  for (const account of Object.values(s.accounts)) {
    while ((account.served[0]?.at ?? Number.POSITIVE_INFINITY) < horizon) account.served.shift();
  }
  for (const runs of Object.values(s.itemRuns ?? {})) {
    while ((runs[0]?.to ?? Number.POSITIVE_INFINITY) < horizon) runs.shift();
  }
  const ttl = s.lastAt - cfg.SESSION_TTL_D * DAY_MS;
  for (const [key, track] of Object.entries(s.sessions)) {
    if (track.lastAt < ttl) delete s.sessions[key];
  }
  const keys = Object.keys(s.sessions);
  if (keys.length > cfg.SESSIONS_MAX) {
    const oldest = keys
      .map((key) => ({ key, lastAt: s.sessions[key]?.lastAt ?? 0 }))
      .sort((a, b) => a.lastAt - b.lastAt || (a.key < b.key ? -1 : 1))
      .slice(0, keys.length - cfg.SESSIONS_MAX);
    for (const { key } of oldest) delete s.sessions[key];
  }
}

/** Days the ledger covers at `now`: from the first hour with demand, 0 with none. */
export function ledgerDays(s: AllowanceState, now: Ms): number {
  const first = tokenUse(s).demand[0];
  return first ? Math.max(0, (now - first.hour) / DAY_MS) : 0;
}

/** True when some account has ever been read. */
export function hasReadings(s: AllowanceState): boolean {
  return Object.values(s.accounts).some((a) =>
    Object.values(a.windows).some((w) => w.readings.length > 0)
  );
}

/**
 * The evidence level (§1.7): `none` with no reading of any account;
 * `window-only` under 1 day of ledger; `partial` for 1–7 days; `full` from 7.
 */
export function evidenceOf(
  s: AllowanceState,
  now: Ms
): "none" | "window-only" | "partial" | "full" {
  if (!hasReadings(s)) return "none";
  const days = ledgerDays(s, now);
  if (days < 1) return "window-only";
  return days < 7 ? "partial" : "full";
}

/** How far back the served tokens are read to say which account is being spent now. */
export const SPENDING_NOW_MS = 60 * 60 * 1000;

/**
 * The account being spent now, by evidence: the one that served the most tokens
 * in the last {@link SPENDING_NOW_MS} (each account's `served`, which the ledger
 * fills from Claude Code's transcripts and claudish's own responses). Null when
 * none served in that span. A pool's recorded active account can be stale (the
 * user's Claude Code serving on its own login with no claudish request); the
 * tokens being charged are not.
 */
export function spendingNow(s: AllowanceState, now: Ms): AccountId | null {
  let best: AccountId | null = null;
  let most = 0;
  for (const [id, track] of Object.entries(s.accounts)) {
    let cu = 0;
    for (let i = track.served.length - 1; i >= 0; i--) {
      const entry = track.served[i] as { at: Ms; cu: number };
      if (entry.at < now - SPENDING_NOW_MS) break;
      if (entry.at <= now) cu += entry.cu;
    }
    if (cu > most) {
      most = cu;
      best = id;
    }
  }
  return best;
}
