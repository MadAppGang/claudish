/**
 * The forecast history and its outcomes: what the allowance forecast predicted, kept only when it
 * changes materially, and what really happened at each switch, measured against the forecasts that
 * were current 1 h, 6 h and 24 h before it.
 *
 * Pure: the ledger writer stores the rows (`forecast` and `outcome` row kinds) and the stats
 * pipeline sends the events built here. A row holds numbers, closed sets and pattern-checked
 * account ids only, as every ledger row does (`ledger-row.ts`). A stats event holds no account id
 * and no label: an account is its position in the pool (`3` of `8`) and its plan's bucket.
 *
 * Everything comes from the one trajectory the panel draws (`report.trajectory`), never from a
 * second simulation.
 */

import type { StatsEvent } from "../../stats-otlp.js";
import type { AllowanceReport } from "./allowance-report-schema.js";
import { SWITCH_WHYS, type SwitchWhy } from "./ledger/ledger-row.js";
import { ACCOUNT_ID_PATTERN, LEGACY_CODEX_ACCOUNT_ID } from "./types.js";

// ── thresholds ────────────────────────────────────────────────────────────────

/** The usual switch time moves materially by more than the larger of this… */
export const SWITCH_MOVE_MIN_MS = 15 * 60_000;
/** …and this share of the time until it. */
export const SWITCH_MOVE_SHARE = 0.1;
/** A gap's length moves materially by more than this. */
export const GAP_MOVE_MS = 15 * 60_000;
/** The predicted lost share moves materially by more than this (5 points). */
export const LOST_SHARE_MOVE = 0.05;
/** The look-backs an outcome is measured at. */
export const OUTCOME_LOOKBACKS_MS = {
  before1h: 3_600_000,
  before6h: 6 * 3_600_000,
  before24h: 24 * 3_600_000,
} as const;

// ── rows ──────────────────────────────────────────────────────────────────────

export const FORECAST_STRATEGIES = ["sticky", "ebr", "lookahead"] as const;
export type ForecastStrategy = (typeof FORECAST_STRATEGIES)[number];

/** One forecast as stored: times in ms since the epoch, account ids pattern-checked, else null. */
export type ForecastRow = {
  kind: "forecast";
  at: number;
  /** when the forecast's horizon starts (the report's `forecastAt`, else its `generatedAt`) */
  horizonStart: number;
  /** the account the forecast switches to next; null: no switch inside the horizon */
  next: string | null;
  /** the next switch's usual (p50), soonest (p10) and latest (p90) times; null with no switch */
  usual: number | null;
  soonest: number | null;
  latest: number | null;
  /** the first gap ahead: when it starts and how long it lasts in minutes; null with none */
  gapStart: number | null;
  gapMinutes: number | null;
  /** the share of this week's allowance the forecast leaves unused; null when not sent */
  lostShare: number | null;
  strategy: ForecastStrategy;
  /** how many simulated paths the forecast drew on */
  paths: number;
};

export type SwitchKind = "auto" | "manual";

/** A forecast current some time before a switch, measured against it. */
export type OutcomeCheck = {
  /** the real switch time minus the predicted usual time, in whole minutes; null with no prediction */
  errorMinutes: number | null;
  /** whether the forecast's next account is the account switched to */
  matched: boolean;
};

/** One real switch as stored. */
export type OutcomeRow = {
  kind: "outcome";
  at: number;
  from: string | null;
  to: string | null;
  switchKind: SwitchKind;
  before1h: OutcomeCheck | null;
  before6h: OutcomeCheck | null;
  before24h: OutcomeCheck | null;
  /** whether the switch went to the account the screen's forecast expected; null: none expected */
  expectedMatched: boolean | null;
  /** an automatic switch's cause; absent on a manual one */
  why?: SwitchWhy;
};

/** What changed materially between two forecasts; `first` when there is no earlier one. */
export type ForecastChange = "first" | "next-account" | "switch-time" | "gap" | "lost-share";

/** An account id fit to store: the pool's id pattern, the legacy Codex id, or the single-login id. */
export function storableId(id: unknown): string | null {
  if (typeof id !== "string") return null;
  return ACCOUNT_ID_PATTERN.test(id) || id === LEGACY_CODEX_ACCOUNT_ID || id === "default"
    ? id
    : null;
}

function timeOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function shareOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
}

/**
 * The forecast row of a report, from its trajectory: the next switch away from the start account,
 * the first gap ahead, the week's unused share. null when the report is not `ok`.
 */
export function forecastRowOf(
  report: AllowanceReport,
  o: { now: number; paths: number }
): ForecastRow | null {
  if (report.status !== "ok") return null;
  const t = report.trajectory as AllowanceReport["trajectory"] & {
    startAccountId?: string | null;
    gaps?: { start?: unknown; end?: unknown }[];
    weekUnused?: { unusedShare?: unknown };
  };
  const start = t.startAccountId ?? report.accounts.find((a) => a.active === true)?.id ?? null;
  const ahead = (t.switches ?? [])
    .map((s) => ({
      id: s.accountId,
      usual: timeOf(s.usual),
      soonest: timeOf(s.soonest),
      latest: timeOf(s.latest),
    }))
    .filter((s) => s.usual !== null && s.id !== start)
    .sort((a, b) => (a.usual ?? 0) - (b.usual ?? 0));
  const first = ahead[0];
  const next = first ? storableId(first.id) : null;

  const runs = (Array.isArray(t.gaps) ? t.gaps : []).map((g) => ({
    from: timeOf(g.start),
    to: timeOf(g.end),
  }));
  const gap = runs
    .filter((g): g is { from: number; to: number | null } => g.from !== null)
    .sort((a, b) => a.from - b.from)[0];

  const strategy = (report.alertModel ?? report.strategy) as ForecastStrategy;
  return {
    kind: "forecast",
    at: o.now,
    horizonStart: timeOf(report.forecastAt) ?? timeOf(report.generatedAt) ?? o.now,
    next,
    usual: next !== null ? (first?.usual ?? null) : null,
    soonest: next !== null ? (first?.soonest ?? null) : null,
    latest: next !== null ? (first?.latest ?? null) : null,
    gapStart: gap?.from ?? null,
    gapMinutes:
      gap && gap.to !== null ? Math.max(0, Math.round((gap.to - gap.from) / 60_000)) : null,
    lostShare: shareOf(t.weekUnused?.unusedShare),
    strategy: FORECAST_STRATEGIES.includes(strategy) ? strategy : "sticky",
    paths: Math.max(0, Math.round(o.paths)),
  };
}

/** Every material change from `prev` to `next`, in a fixed order; [] when none. */
export function materialChanges(prev: ForecastRow | null, next: ForecastRow): ForecastChange[] {
  if (prev === null) return ["first"];
  const out: ForecastChange[] = [];
  if (prev.next !== next.next) out.push("next-account");
  if ((prev.usual === null) !== (next.usual === null)) out.push("switch-time");
  else if (prev.usual !== null && next.usual !== null) {
    // The time until it as last written: a move is judged against what was predicted.
    const until = Math.max(0, prev.usual - next.at);
    const allowed = Math.max(SWITCH_MOVE_MIN_MS, SWITCH_MOVE_SHARE * until);
    if (Math.abs(next.usual - prev.usual) > allowed) out.push("switch-time");
  }
  if ((prev.gapStart === null) !== (next.gapStart === null)) out.push("gap");
  else if (prev.gapStart !== null && next.gapStart !== null) {
    const a = prev.gapMinutes ?? 0;
    const b = next.gapMinutes ?? 0;
    // Its length or its start moving by more than GAP_MOVE_MS.
    if (
      Math.abs(b - a) * 60_000 > GAP_MOVE_MS ||
      Math.abs(next.gapStart - prev.gapStart) > GAP_MOVE_MS
    )
      out.push("gap");
  }
  if ((prev.lostShare === null) !== (next.lostShare === null)) out.push("lost-share");
  else if (
    prev.lostShare !== null &&
    next.lostShare !== null &&
    Math.round(Math.abs(next.lostShare - prev.lostShare) * 1000) > LOST_SHARE_MOVE * 1000
  )
    out.push("lost-share");
  return out;
}

/** Whether `next` is written after `prev` (the last written row): any material change. */
export function shouldWriteForecast(prev: ForecastRow | null, next: ForecastRow): boolean {
  return materialChanges(prev, next).length > 0;
}

/** The latest forecast written at or before `at`; undefined with none. */
function currentAt(history: readonly ForecastRow[], at: number): ForecastRow | undefined {
  let best: ForecastRow | undefined;
  for (const r of history) if (r.at <= at && (best === undefined || r.at > best.at)) best = r;
  return best;
}

/**
 * The outcome row of a real switch at `at` from `from` to `to`: per look-back, the forecast current
 * then (the latest written at or before it), its time error and whether it named `to`; and whether
 * `to` is the account the screen's forecast expected (`lastFollow.expected`).
 */
export function outcomeRowOf(i: {
  at: number;
  from: string | null;
  to: string | null;
  kind: SwitchKind;
  expected: string | null;
  history: readonly ForecastRow[];
  why?: SwitchWhy;
}): OutcomeRow {
  const to = storableId(i.to);
  const check = (lookback: number): OutcomeCheck | null => {
    const f = currentAt(i.history, i.at - lookback);
    if (f === undefined) return null;
    return {
      errorMinutes: f.usual === null ? null : Math.round((i.at - f.usual) / 60_000),
      matched: to !== null && f.next === to,
    };
  };
  const expected = storableId(i.expected);
  return {
    kind: "outcome",
    at: i.at,
    from: storableId(i.from),
    to,
    switchKind: i.kind,
    before1h: check(OUTCOME_LOOKBACKS_MS.before1h),
    before6h: check(OUTCOME_LOOKBACKS_MS.before6h),
    before24h: check(OUTCOME_LOOKBACKS_MS.before24h),
    expectedMatched: expected === null ? null : expected === to,
    ...(i.why && SWITCH_WHYS.includes(i.why) ? { why: i.why } : {}),
  };
}

// ── stats events ──────────────────────────────────────────────────────────────

export const PLAN_BUCKETS = [
  "free",
  "pro",
  "plus",
  "max",
  "team",
  "business",
  "enterprise",
  "other",
  "unknown",
] as const;
export type PlanBucket = (typeof PLAN_BUCKETS)[number];

/** A plan's name or class → a closed bucket: never the text itself. */
export function planBucketOf(plan: string | null | undefined): PlanBucket {
  if (typeof plan !== "string" || plan.trim() === "") return "unknown";
  if (plan.includes("@")) return "other";
  // `default_claude_max_20x`, `claude-pro`: an underscore or a dash separates words here.
  const p = plan.toLowerCase().replace(/[_-]+/g, " ");
  for (const b of ["enterprise", "business", "team", "max", "plus", "pro", "free"] as const)
    if (new RegExp(`\\b${b}\\b`, "u").test(p)) return b;
  return "other";
}

/** The pool a stats event names positions in: the account ids in pool order, and their plans. */
export type StatsPool = {
  provider: "native-anthropic" | "openai-codex";
  order: readonly string[];
  plans: Readonly<Record<string, string | null | undefined>>;
};

/** The allowance fields of a StatsEvent: only these are set on an allowance event. */
export type AllowanceStats = Pick<
  StatsEvent,
  Extract<keyof StatsEvent, `allowance_${string}`> | "event_kind"
>;

function positionOf(pool: StatsPool, id: string | null): number | undefined {
  if (id === null) return undefined;
  const i = pool.order.indexOf(id);
  return i < 0 ? undefined : i + 1;
}

function minutesAhead(t: number | null, at: number): number | undefined {
  return t === null ? undefined : Math.round((t - at) / 60_000);
}

/** The stats event of a written forecast row: positions, plan bucket, minutes ahead, the changes. */
export function forecastStatsOf(
  row: ForecastRow,
  changes: readonly ForecastChange[],
  pool: StatsPool
): AllowanceStats {
  const out: AllowanceStats = {
    event_kind: "allowance.forecast",
    allowance_provider: pool.provider,
    allowance_pool_size: pool.order.length,
    allowance_strategy: row.strategy,
    allowance_path_count: row.paths,
    allowance_changes: [...changes],
  };
  const position = positionOf(pool, row.next);
  if (position !== undefined) {
    out.allowance_next_position = position;
    out.allowance_next_plan = planBucketOf(pool.plans[row.next!]);
  }
  const usual = minutesAhead(row.usual, row.at);
  const soonest = minutesAhead(row.soonest, row.at);
  const latest = minutesAhead(row.latest, row.at);
  const gapStart = minutesAhead(row.gapStart, row.at);
  if (usual !== undefined) out.allowance_switch_usual_min = usual;
  if (soonest !== undefined) out.allowance_switch_soonest_min = soonest;
  if (latest !== undefined) out.allowance_switch_latest_min = latest;
  if (gapStart !== undefined) out.allowance_gap_start_min = gapStart;
  if (row.gapMinutes !== null) out.allowance_gap_min = row.gapMinutes;
  if (row.lostShare !== null) out.allowance_lost_share = row.lostShare;
  return out;
}

/** The stats event of an outcome row: from and to as positions, each look-back's error and match. */
export function outcomeStatsOf(row: OutcomeRow, pool: StatsPool): AllowanceStats {
  const out: AllowanceStats = {
    event_kind: "allowance.outcome",
    allowance_provider: pool.provider,
    allowance_pool_size: pool.order.length,
    allowance_switch_kind: row.switchKind,
  };
  const from = positionOf(pool, row.from);
  const to = positionOf(pool, row.to);
  if (from !== undefined) out.allowance_from_position = from;
  if (to !== undefined) {
    out.allowance_to_position = to;
    out.allowance_to_plan = planBucketOf(pool.plans[row.to!]);
  }
  const put = (
    c: OutcomeCheck | null,
    error: "allowance_error_1h_min" | "allowance_error_6h_min" | "allowance_error_24h_min",
    match: "allowance_match_1h" | "allowance_match_6h" | "allowance_match_24h"
  ) => {
    if (c === null) return;
    if (c.errorMinutes !== null) out[error] = c.errorMinutes;
    out[match] = c.matched;
  };
  put(row.before1h, "allowance_error_1h_min", "allowance_match_1h");
  put(row.before6h, "allowance_error_6h_min", "allowance_match_6h");
  put(row.before24h, "allowance_error_24h_min", "allowance_match_24h");
  if (row.expectedMatched !== null) out.allowance_expected_matched = row.expectedMatched;
  return out;
}
