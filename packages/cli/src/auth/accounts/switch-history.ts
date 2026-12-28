/**
 * The switch history the auto-switch screen's history view draws: over the last 7 or 14 days,
 * the weighted tokens each Claude account served per hour (claudish's own traffic and Claude
 * Code's, from the usage store's hourly aggregates), and every real switch of Claude Code's
 * login with its cause. Read from the usage store only; null when no store can be used.
 *
 * A switch is a move of a login item from one account to another between two item-login
 * observations. Its cause comes from the outcome row claudish wrote for it (same target, at
 * most {@link MATCH_MS} apart): the automatic switch's `why`, or `manual`. A move with no
 * outcome row is `claudish` when claudish recorded it as its own switch (item-login cause
 * `switch`) but no cause (a switch made before outcome rows were written), else `outside`:
 * claudish has no record of making it (`/login` in Claude Code, or an older claudish). An
 * outcome row with no observed move is still a switch, and each refused switch is one, `refused`.
 *
 * Hours whose use is not known, because the transcripts of their day were not all read, are named
 * apart (`unknown`): what `served` has of them is only the part that was read.
 */

import { cuOf } from "./allowance/constants.js";
import type { TokenWeights } from "./allowance/types.js";
import type { FollowRefusalKind } from "./follow-refusal-kinds.js";
import { readCursorFile } from "./harness-usage/cursor.js";
import { READ_WAIT_DAYS, unknownSpans } from "./harness-usage/day-read.js";
import { hourlyMark } from "./ledger/hourly-mark.js";
import type { LedgerRow, SwitchWhy } from "./ledger/ledger-row.js";
import { type FeederFacts, type HourlyUsage, usageStore } from "./usage-store/usage-store.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** An outcome row and an observed move this close, to the same account, are one switch. */
export const MATCH_MS = 10 * 60_000;
/** The spans the history view offers, in days. */
export const HISTORY_SPANS = [7, 14] as const;
export type HistorySpan = (typeof HISTORY_SPANS)[number];

/** Why a switch happened, as the history view marks it. */
export type HistoryCause = SwitchWhy | "auto" | "manual" | "claudish" | "refused" | "outside";

export interface HistorySwitch {
  at: number;
  from: string | null;
  to: string | null;
  cause: HistoryCause;
  /** A refused switch's kind. */
  refusal?: FollowRefusalKind;
}

export interface SwitchHistory {
  /** Local midnight `days - 1` days before `end`'s day: the first hour drawn. */
  start: number;
  end: number;
  days: HistorySpan;
  /** Weighted tokens per account per hour (the hour's start), both sources summed; none zero. */
  served: Array<{ accountId: string; hour: number; tokens: number }>;
  /** Oldest first. */
  switches: HistorySwitch[];
  /** The hours whose use is not known, as time spans, ascending; absent when there are none. */
  unknown?: Array<{ from: number; to: number }>;
}

/** Local midnight of the day `days - 1` days before `now`'s. */
export function historyStart(now: number, days: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return d.getTime();
}

/** One hour's tokens, weighted as the model weighs them (each token once with no weights). */
export function weightedTokens(u: HourlyUsage, weights: TokenWeights | null): number {
  return cuOf(
    {
      input: u.input,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      cacheWrite1h: u.cacheWrite1h,
      output: u.output,
    },
    { provider: "anthropic", tokenWeights: weights ?? undefined }
  );
}

type Outcome = Extract<LedgerRow, { kind: "outcome" }>;
type Refused = Extract<LedgerRow, { kind: "switch-refused" }>;

/** The moves of each login item between consecutive observations, oldest first. */
function movesOf(
  logins: FeederFacts["observations"]
): Array<{ at: number; from: string | null; to: string | null; own: boolean }> {
  const last = new Map<string, string | null>();
  const moves: Array<{ at: number; from: string | null; to: string | null; own: boolean }> = [];
  for (const o of [...logins].sort((a, b) => a.at - b.at)) {
    if (last.has(o.item)) {
      const from = last.get(o.item) ?? null;
      if (from !== o.accountId) {
        moves.push({ at: o.at, from, to: o.accountId, own: o.cause === "switch" });
      }
    }
    last.set(o.item, o.accountId);
  }
  return moves;
}

/** The history from its parts. Pure. */
export function switchHistoryOf(i: {
  now: number;
  days: HistorySpan;
  hourly: readonly HourlyUsage[];
  outcomes: readonly Outcome[];
  refusals: readonly Refused[];
  /** Item logins from at least a day before the start, so the first move in the span is seen. */
  logins: FeederFacts["observations"];
  weights: TokenWeights | null;
  /** The hours whose use is not known; cut here to the history's span. */
  unknown?: ReadonlyArray<{ from: number; to: number }>;
}): SwitchHistory {
  const start = historyStart(i.now, i.days);
  const inSpan = (t: number) => t >= start && t <= i.now;
  const byKey = new Map<string, { accountId: string; hour: number; tokens: number }>();
  for (const u of i.hourly) {
    if (u.accountId === null || u.provider !== "native-anthropic") continue;
    if (u.hour + HOUR_MS <= start || u.hour > i.now) continue;
    const tokens = weightedTokens(u, i.weights);
    if (!(tokens > 0)) continue;
    const key = `${u.accountId}\u0000${u.hour}`;
    const kept = byKey.get(key);
    if (kept) kept.tokens += tokens;
    else byKey.set(key, { accountId: u.accountId, hour: u.hour, tokens });
  }
  const served = [...byKey.values()].sort(
    (a, b) => a.hour - b.hour || (a.accountId < b.accountId ? -1 : 1)
  );

  const outcomes = i.outcomes.filter((o) => inSpan(o.at));
  const used = new Set<Outcome>();
  const switches: HistorySwitch[] = [];
  const causeOf = (o: Outcome): HistoryCause =>
    o.switchKind === "manual" ? "manual" : (o.why ?? "auto");
  for (const m of movesOf(i.logins)) {
    if (!inSpan(m.at)) continue;
    const match = outcomes.find(
      (o) => !used.has(o) && o.to === m.to && Math.abs(o.at - m.at) <= MATCH_MS
    );
    if (match) {
      used.add(match);
      switches.push({ at: match.at, from: match.from ?? m.from, to: m.to, cause: causeOf(match) });
    } else {
      switches.push({ at: m.at, from: m.from, to: m.to, cause: m.own ? "claudish" : "outside" });
    }
  }
  for (const o of outcomes) {
    if (!used.has(o)) switches.push({ at: o.at, from: o.from, to: o.to, cause: causeOf(o) });
  }
  for (const r of i.refusals) {
    if (inSpan(r.at)) {
      switches.push({ at: r.at, from: r.from, to: r.to, cause: "refused", refusal: r.refusal });
    }
  }
  switches.sort((a, b) => a.at - b.at);
  const unknown = (i.unknown ?? [])
    .map(({ from, to }) => ({ from: Math.max(from, start), to: Math.min(to, i.now) }))
    .filter(({ from, to }) => to > from);
  return {
    start,
    end: i.now,
    days: i.days,
    served,
    switches,
    ...(unknown.length > 0 ? { unknown } : {}),
  };
}

/**
 * The history over the last `days` days from the usage store, synced first; null when no
 * store can be used. Never throws.
 */
export function readSwitchHistory(
  env: NodeJS.ProcessEnv,
  o: { now: number; days: HistorySpan; weights: TokenWeights | null }
): SwitchHistory | null {
  try {
    const store = usageStore(env, { now: o.now });
    if (store === null) return null;
    const start = historyStart(o.now, o.days);
    // Which items a day waits for depends on the logins of the days before it.
    const seen = store.itemLogins(start - (1 + READ_WAIT_DAYS) * DAY_MS);
    const logins = seen.filter((l) => l.at >= start - DAY_MS);
    const first = store.firstHour("native-anthropic");
    return switchHistoryOf({
      now: o.now,
      days: o.days,
      hourly: store.hourly({ provider: "native-anthropic", sinceMs: start - HOUR_MS }),
      outcomes: store.outcomes({ sinceMs: start }),
      refusals: store.switchRefusals({ sinceMs: start }),
      logins,
      weights: o.weights,
      unknown: unknownSpans({
        now: o.now,
        firstAt: first === null ? null : Math.max(first, start - DAY_MS),
        cursor: readCursorFile(env),
        itemsOf: (from, to) => seen.flatMap((l) => (l.at >= from && l.at < to ? [l.item] : [])),
        marked: (day) => hourlyMark(day, env)?.complete === true,
      }),
    });
  } catch {
    return null;
  }
}
