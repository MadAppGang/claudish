/**
 * claudish's allowance report (`claudish.allowance.v1`) → the view the panel and the row draw.
 * The field rules of the magus claudish mod's decoder (`hooks/status/allowance-source.ts`), over
 * the typed report: accounts numbered by `order + 1`, windows keyed by length (`len:300`,
 * `len:10080`) or display id (`5h`, `7d`), ISO times as epoch ms, display text sanitized and cut.
 * Pure: no I/O, no clock.
 */

import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import {
  type BlockingFollowRefusalKind,
  isBlockingRefusalKind,
} from "../auth/accounts/follow-refusal-kinds.js";
import type {
  AllowanceGap,
  AllowanceHistory,
  AllowanceHourly,
  AllowancePoint,
  AllowanceRefill,
  AllowanceSpan,
  AllowanceSwitch,
  AllowanceView,
  AllowanceViewAccount,
  AllowanceWeekUnused,
  AllowanceWindow,
  SwitchAtValues,
} from "./view.js";

const HOUR_MS = 3_600_000;

/** The display caps (characters). */
const LABEL_MAX = 40;
const PLAN_MAX = 40;
const REMEDY_MAX = 160;

/** The one rate unit the view holds: the report's burn rates and safe pace are tokens per hour. */
const RATE_UNIT = "tok/h";

/** A window key → its span; any other window is not drawn. */
const SPAN_OF: Readonly<Record<string, AllowanceSpan>> = {
  "len:300": "5h",
  "5h": "5h",
  "len:10080": "week",
  "7d": "week",
};

/** A switch-at window key (`5h`, `7d`) → its span. */
const SWITCH_AT_SPAN_OF: Readonly<Record<string, AllowanceSpan>> = { "5h": "5h", "7d": "week" };

// Terminal control sequences and bidi controls: never drawn.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what these remove
const CSI = /\u001b\[[0-?]*[ -\/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what these remove
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what these remove
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Text the panel shows: control sequences removed, whitespace folded, cut to `max`; null when nothing is left. */
function display(text: string | null | undefined, max: number): string | null {
  if (typeof text !== "string") return null;
  const clean = text
    .replace(CSI, "")
    .replace(OSC, "")
    .replace(CONTROLS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  return clean === "" ? null : clean;
}

/** An ISO time → epoch ms; null when absent or unparseable. */
function time(v: string | null | undefined): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A fraction 0..1, or null. */
function fraction(v: number | null | undefined): number | null {
  const n = num(v);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}

type Account = AllowanceReport["accounts"][number];
type Trajectory = AllowanceReport["trajectory"];
type ReportSwitch = NonNullable<Trajectory["switches"]>[number];

/** An account's number: `order + 1`, or its 1-based position when the report sends no order. */
function numberOf(a: Account, i: number): number {
  const order = a.order;
  return typeof order === "number" && Number.isInteger(order) && order >= 0 ? order + 1 : i + 1;
}

/** Account label and id → its number. */
type Numbering = ReadonlyMap<string, number>;

function numbering(accounts: readonly Account[]): { byLabel: Numbering; byId: Numbering } {
  const byLabel = new Map<string, number>();
  const byId = new Map<string, number>();
  accounts.forEach((a, i) => {
    const n = numberOf(a, i);
    if (!byLabel.has(a.label)) byLabel.set(a.label, n);
    if (!byId.has(a.id)) byId.set(a.id, n);
  });
  return { byLabel, byId };
}

function windowOf(w: Account["windows"][number]): AllowanceWindow | null {
  const span = SPAN_OF[w.key];
  const used = num(w.usedFraction);
  if (span === undefined || used === null) return null;
  return {
    span,
    usedFraction: used,
    resetAt: time(w.resetAt),
    observed: w.provenance === "observed",
  };
}

/** One account per report account, numbered; a 5h and a week window at most. */
function accountsOf(accounts: readonly Account[]): AllowanceViewAccount[] {
  return accounts.map((a, i) => {
    const windows: AllowanceWindow[] = [];
    for (const w of a.windows) {
      const mapped = windowOf(w);
      if (mapped && !windows.some((x) => x.span === mapped.span)) windows.push(mapped);
    }
    const lost = a.lostAtReset ?? null;
    const lostShare = lost ? fraction(lost.p50) : null;
    return {
      number: numberOf(a, i),
      label: display(a.label, LABEL_MAX),
      plan: display(a.planClass, PLAN_MAX),
      windows,
      active: typeof a.active === "boolean" ? a.active : null,
      lostShare,
      lostAt: lost && lostShare !== null ? time(lost.at) : null,
      binding: typeof a.binding === "string" ? (SPAN_OF[a.binding] ?? null) : null,
      ...(a.sizing ? { sizing: a.sizing } : {}),
      ...priorityFieldsOf(a),
    };
  });
}

/** An account's priority-fill fields, where the report sends them (`accounts[]`, optional). */
function priorityFieldsOf(
  a: Account
): Pick<
  AllowanceViewAccount,
  "weeklyTokens" | "priority" | "unusedDays" | "apiPriceWeek" | "usedTokensWeek"
> {
  const r = a as {
    weeklyTokens?: unknown;
    priority?: unknown;
    unusedDays?: unknown;
    apiPriceWeek?: unknown;
  };
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const weeklyTokens = count(r.weeklyTokens);
  const priority = count(r.priority);
  const unusedDays = count(r.unusedDays);
  const apiPriceWeek = apiPriceWeekOf(r.apiPriceWeek);
  const usedTokensWeek =
    r.apiPriceWeek !== null && typeof r.apiPriceWeek === "object"
      ? count((r.apiPriceWeek as { tokens?: unknown }).tokens)
      : null;
  return {
    ...(weeklyTokens !== null ? { weeklyTokens } : {}),
    ...(priority !== null && Number.isInteger(priority) && priority >= 1 ? { priority } : {}),
    ...(unusedDays !== null ? { unusedDays: Math.floor(unusedDays) } : {}),
    ...(apiPriceWeek !== null ? { apiPriceWeek } : {}),
    ...(usedTokensWeek !== null ? { usedTokensWeek } : {}),
  };
}

/** An account's `apiPriceWeek` → the view's dollars and unpriced tokens; null when it does not decode. */
function apiPriceWeekOf(v: unknown): AllowanceViewAccount["apiPriceWeek"] | null {
  if (v === null || typeof v !== "object") return null;
  const { usd, unpricedTokens } = v as { usd?: unknown; unpricedTokens?: unknown };
  const unpriced =
    typeof unpricedTokens === "number" && Number.isFinite(unpricedTokens) && unpricedTokens >= 0
      ? unpricedTokens
      : null;
  if (unpriced === null) return null;
  if (usd === null) return { usd: null, unpricedTokens: unpriced };
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  return { usd, unpricedTokens: unpriced };
}

/** The accounts in priority order where every one has a rank; else as the report lists them. */
function inPriorityOrder(accounts: AllowanceViewAccount[]): AllowanceViewAccount[] {
  if (accounts.length === 0 || !accounts.every((a) => a.priority !== undefined)) return accounts;
  return [...accounts].sort((x, y) => (x.priority ?? 0) - (y.priority ?? 0) || x.number - y.number);
}

/** One gap of the trajectory (`trajectory.gaps[]`), as the report sends it. */
type TrajectoryGap = {
  start: string;
  end?: string | null;
  hours?: number | null;
  probability: number;
  level?: string;
  accountIds?: string[];
  remedy?: string;
};

/**
 * The future gaps: the trajectory's own (`trajectory.gaps`), the one prediction every graph draws.
 * None when the report does not send them; a gap that does not decode is dropped.
 */
function gapsOf(raw: unknown, byId: Numbering): AllowanceGap[] {
  if (!Array.isArray(raw)) return [];
  const out: AllowanceGap[] = [];
  for (const g of raw as TrajectoryGap[]) {
    if (g === null || typeof g !== "object") continue;
    const startAt = time(g.start);
    const pGap = fraction(g.probability);
    if (startAt === null || pGap === null) continue;
    const endAt = time(g.end ?? null);
    const bound = new Set<number>();
    for (const id of Array.isArray(g.accountIds) ? g.accountIds : []) {
      const n = byId.get(id);
      if (n !== undefined) bound.add(n);
    }
    out.push({
      level: g.level === "critical" ? "critical" : "warn",
      startAt,
      endAt,
      hours: num(g.hours ?? null) ?? (endAt !== null ? (endAt - startAt) / 3_600_000 : null),
      pGap,
      remedy: display(g.remedy, REMEDY_MAX) ?? "",
      accounts: [...bound].sort((x, y) => x - y),
    });
  }
  return out.sort((a, b) => a.startAt - b.startAt);
}

/** The accounts to add to keep the pace, from the trajectory (`trajectory.accountsNeeded`); null when absent. */
function accountsNeededOf(raw: unknown): AllowanceView["accountsNeeded"] {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const add = r.add;
  if (typeof add !== "number" || !Number.isInteger(add) || add < 0) return null;
  if (r.at !== "week" && r.at !== "5h") return null;
  if (r.pace !== "short" && r.pace !== "long") return null;
  return { add, at: r.at, pace: r.pace };
}

function refillsOf(resets: Trajectory["resets"], byLabel: Numbering): AllowanceRefill[] {
  const out: AllowanceRefill[] = [];
  for (const r of resets) {
    const at = time(r.at);
    if (at === null) continue;
    out.push({
      at,
      account: byLabel.get(r.account) ?? null,
      span: SPAN_OF[r.window] ?? null,
      projected: r.projected === true,
    });
  }
  return out;
}

function forecastOf(points: Trajectory["forecast"]): AllowancePoint[] {
  const out: AllowancePoint[] = [];
  for (const p of points) {
    const at = time(p.at);
    const [p10, p50, p90, pBlocked] = [num(p.p10), num(p.p50), num(p.p90), num(p.pBlocked)];
    if (at === null || p10 === null || p50 === null || p90 === null || pBlocked === null) continue;
    out.push({ at, p10, p50, p90, pBlocked });
  }
  return out;
}

/** The takeovers, by number; null when the report has none listed. An unknown account is dropped. */
function switchesOf(
  switches: readonly ReportSwitch[] | undefined,
  byId: Numbering
): AllowanceSwitch[] | null {
  if (switches === undefined) return null;
  const out: AllowanceSwitch[] = [];
  for (const s of switches) {
    const account = byId.get(s.accountId);
    const [soonest, at, latest] = [time(s.soonest), time(s.usual), time(s.latest)];
    if (account === undefined || soonest === null || at === null || latest === null) continue;
    const probability = fraction(s.probability);
    out.push({
      account,
      at,
      soonest,
      latest,
      ...(probability !== null ? { probability } : {}),
    });
  }
  return out;
}

/** Each account's last 24 hours, by number; null when the report has none listed. */
function historyOf(
  history: Trajectory["historyByAccount"],
  byId: Numbering
): AllowanceHistory[] | null {
  if (history === undefined) return null;
  const out: AllowanceHistory[] = [];
  for (const h of history) {
    const account = byId.get(h.accountId);
    if (account === undefined) continue;
    const points = h.history.flatMap((p) => {
      const at = time(p.at);
      const remaining = num(p.remaining);
      return at === null || remaining === null
        ? []
        : [{ at, remaining, observed: p.provenance === "observed" }];
    });
    out.push({ account, points });
  }
  return out;
}

/** Switch-at fractions keyed `5h` / `7d` → the view's spans; other keys and non-finite values are dropped. */
function switchAtValuesOf(values: Readonly<Record<string, number>> | undefined): SwitchAtValues {
  const out: SwitchAtValues = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    const span = SWITCH_AT_SPAN_OF[key];
    if (span !== undefined && typeof value === "number" && Number.isFinite(value))
      out[span] = value;
  }
  return out;
}

export type ViewOfReportOptions = {
  vendor: "Codex" | "Claude";
  /** the account id the switching rule picks next */
  nextAccountId?: string | null;
  /** switch-at fractions by window key (`5h`, `7d`): the pool's, and each account's own by account id */
  switchAt?: {
    pool: Record<string, number>;
    accounts: Record<string, Record<string, number>>;
  };
};

/** The trajectory's `weekUnused` → the view's; null when absent or any count does not decode. */
function weekUnusedOf(raw: unknown): AllowanceWeekUnused | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const inUse = count(r.accountsInUse);
  const accounts = count(r.accounts);
  const unusedShare = typeof r.unusedShare === "number" ? fraction(r.unusedShare) : null;
  if (inUse === null || accounts === null || unusedShare === null || inUse > accounts) return null;
  const tokens = typeof r.unusedTokens === "number" ? num(r.unusedTokens) : null;
  return {
    inUse,
    accounts,
    unusedShare,
    unusedTokens: tokens !== null && tokens >= 0 ? tokens : null,
  };
}

/** The most hours of an hourly series the view keeps: a week. */
const HOURLY_MAX = 168;

/**
 * The trajectory's `hourly` or `hourlyFraction` → the view's: per hour the parts served by account
 * number, each part's `tokens` or `accountFraction` as its `amount`. A part of an account the view does not
 * list, or with no finite amount, is dropped; null when absent or its start does not decode.
 */
function hourlyOf(raw: unknown, byId: Numbering): AllowanceHourly | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as { start?: unknown; stepHours?: unknown; served?: unknown };
  const start = typeof r.start === "string" ? time(r.start) : null;
  if (start === null || r.stepHours !== 1 || !Array.isArray(r.served)) return null;
  const served = r.served.slice(0, HOURLY_MAX).map((parts: unknown) =>
    Array.isArray(parts)
      ? parts.flatMap((p: { accountId?: unknown; tokens?: unknown; accountFraction?: unknown }) => {
          const account = typeof p?.accountId === "string" ? byId.get(p.accountId) : undefined;
          const sent = p?.tokens ?? p?.accountFraction;
          const amount = typeof sent === "number" ? num(sent) : null;
          return account === undefined || amount === null || amount < 0
            ? []
            : [{ account, amount }];
        })
      : []
  );
  return { start, served };
}

/**
 * The report's `usage` → the view's `pastUse`: the ledger's tokens per hour, summed over every
 * account it lists and the use of no known account. An account the view does not list counts too:
 * all of it is in the rates and the forecast's level. A cell that is no positive number adds nothing; null when absent or its start does not decode.
 */
function pastUseOf(raw: unknown): AllowanceView["pastUse"] {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as {
    start?: unknown;
    stepHours?: unknown;
    accounts?: unknown;
    noAccount?: unknown;
  };
  const start = typeof r.start === "string" ? time(r.start) : null;
  if (start === null || r.stepHours !== 1 || !Array.isArray(r.accounts)) return null;
  const used: number[] = [];
  const add = (i: number, v: unknown) => {
    const tokens = typeof v === "number" ? num(v) : null;
    used[i] = (used[i] ?? 0) + Math.max(0, tokens ?? 0);
  };
  for (const a of r.accounts as ({ cu?: unknown } | null)[]) {
    if (Array.isArray(a?.cu)) a.cu.forEach((v: unknown, i) => add(i, v));
  }
  if (Array.isArray(r.noAccount)) {
    for (const pair of r.noAccount as unknown[]) {
      if (Array.isArray(pair) && pair[0] in used) add(pair[0], pair[1]);
    }
  }
  return { start, used };
}

/** The report's `usage` → the view's `hereUse`: the same hours by account number. */
function hereUseOf(raw: AllowanceReport["usage"], byId: Numbering): AllowanceView["hereUse"] {
  const start = raw ? time(raw.start) : null;
  if (!raw || start === null || raw.stepHours !== 1) return undefined;
  const tokens = (v: number) => Math.max(0, num(v) ?? 0);
  const noAccount = Array.from({ length: raw.hours }, () => 0);
  for (const [i, v] of raw.noAccount ?? []) if (i in noAccount) noAccount[i] = tokens(v);
  return {
    start,
    accounts: raw.accounts.flatMap(({ accountId, cu }) => {
      const account = byId.get(accountId);
      return account === undefined ? [] : [{ account, used: cu.map(tokens) }];
    }),
    noAccount,
  };
}

/** The report's `usage.unknown` → the view's `unknownUse`; undefined when there is none. */
function unknownUseOf(raw: unknown): AllowanceView["unknownUse"] {
  if (raw === null || typeof raw !== "object") return undefined;
  const r = raw as { start?: unknown; stepHours?: unknown; unknown?: unknown };
  const start = typeof r.start === "string" ? time(r.start) : null;
  if (start === null || r.stepHours !== 1 || !Array.isArray(r.unknown)) return undefined;
  const spans = r.unknown.flatMap((run: unknown) => {
    const [cell, count] = Array.isArray(run) ? run.map((v) => num(v)) : [];
    if (cell === null || cell === undefined || cell < 0) return [];
    if (count === null || count === undefined || count <= 0) return [];
    const from = start + cell * HOUR_MS;
    return [{ from, to: from + count * HOUR_MS }];
  });
  return spans.length > 0 ? spans : undefined;
}

/** The report's account ids in the order `view` lists its accounts (by account number). */
export function viewAccountIds(report: AllowanceReport, view: AllowanceView): string[] {
  const { byId } = numbering(report.accounts);
  const idOf = new Map([...byId].map(([id, n]) => [n, id] as const));
  return view.accounts.flatMap((a) => {
    const id = idOf.get(a.number);
    return id === undefined ? [] : [id];
  });
}

/** The report → the view the panel and the row draw. */
export function viewOfReport(report: AllowanceReport, o: ViewOfReportOptions): AllowanceView {
  const { byLabel, byId } = numbering(report.accounts);
  const burn =
    report.burn.unit === undefined || report.burn.unit === RATE_UNIT ? report.burn : null;
  // The Claude pool's own rates are weighted; the ones shown count every token once.
  const shown = burn?.pool !== undefined && burn.tokens !== undefined ? burn.tokens : burn;
  const trajectory = report.trajectory;
  const view: AllowanceView = {
    generatedAt: time(report.generatedAt) ?? 0,
    status: report.status,
    evidence: report.evidence,
    unit: report.unit,
    vendor: o.vendor,
    rate: {
      short: num(shown?.short),
      long: num(shown?.long),
      week: num(shown?.week),
      weekHours: num((burn as { weekHours?: number | null } | null)?.weekHours),
      safe: num(burn?.sustainable),
    },
    ...(report.burn.pool !== undefined
      ? {
          paceShare: {
            week: num(report.burn.pool.week),
            day: num(report.burn.pool.day),
            safe: num(report.burn.pool.safe),
            hiddenUpTo: num(report.burn.pool.hiddenUpTo),
          },
          percentReadAt: report.burn.reportedTo ? time(report.burn.reportedTo) : null,
        }
      : {}),
    ...(report.burn.readTo !== undefined ? { usageReadTo: time(report.burn.readTo) } : {}),
    ...(report.burn.sized !== undefined ? { usageSized: report.burn.sized } : {}),
    accounts: inPriorityOrder(accountsOf(report.accounts)),
    pool: {
      remaining: num(report.combined.remainingNow),
      capacity: num(report.combined.capacity),
    },
    gaps: gapsOf((trajectory as { gaps?: unknown }).gaps, byId),
    blockedNow: report.blockedNow,
    accountsNeeded: accountsNeededOf((trajectory as { accountsNeeded?: unknown }).accountsNeeded),
    switcher: report.switcher
      ? { ...report.switcher, since: time(report.switcher.since) ?? 0 }
      : null,
    // A retired kind, from an older claudish's state, blocks nothing.
    switchBlocked:
      report.switchBlocked && isBlockingRefusalKind(report.switchBlocked.kind)
        ? {
            at: time(report.switchBlocked.at) ?? 0,
            from: byId.get(report.switchBlocked.from) ?? null,
            to: byId.get(report.switchBlocked.to) ?? null,
            kind: report.switchBlocked.kind as BlockingFollowRefusalKind,
            reason: report.switchBlocked.reason,
          }
        : null,
    // trajectory.blocked[] is not read: the ╳ comes from the trajectory's gaps and blockedNow.
    refills: refillsOf(trajectory.resets, byLabel),
    forecast: forecastOf(trajectory.forecast),
    switches: switchesOf(trajectory.switches, byId),
    nextAccount:
      o.nextAccountId !== undefined && o.nextAccountId !== null
        ? (byId.get(o.nextAccountId) ?? null)
        : null,
  };
  // The full takeover list and the spent intervals, where the report sends them (optional fields).
  const extra = trajectory as {
    takeovers?: { accountId: string; at: string }[];
    startAccountId?: string | null;
    exhaustedByAccount?: { accountId: string; from: string; to: string; usedFraction: number }[];
  };
  if (Array.isArray(extra.takeovers)) {
    view.takeovers = extra.takeovers.flatMap((t) => {
      const account = byId.get(t.accountId);
      const at = time(t.at);
      return account === undefined || at === null ? [] : [{ account, at }];
    });
  }
  if (typeof extra.startAccountId === "string") {
    const start = byId.get(extra.startAccountId);
    if (start !== undefined) view.pathStart = start;
  }
  if (Array.isArray(extra.exhaustedByAccount)) {
    view.exhausted = extra.exhaustedByAccount.flatMap((e) => {
      const account = byId.get(e.accountId);
      const from = time(e.from);
      const to = time(e.to);
      const used = num(e.usedFraction);
      return account === undefined || from === null || to === null || used === null
        ? []
        : [{ account, from, to, used }];
    });
  }
  if (report.accounts.some((a) => (a as { priorityPinned?: unknown }).priorityPinned === true))
    view.priorityPinned = true;
  const series = trajectory as { hourly?: unknown; hourlyFraction?: unknown };
  const hourly = hourlyOf(series.hourly ?? series.hourlyFraction, byId);
  const inTokens = series.hourly !== undefined && series.hourly !== null;
  // Only the Claude pool's past is in tokens beside a forecast in shares: the chart must know.
  if (hourly !== null)
    view.hourly =
      view.paceShare !== undefined && !inTokens ? { ...hourly, inShares: true } : hourly;
  // With a day or more of ledger, a forecast in tokens takes its level from the ledger, not the
  // windows; the Claude pool's past is this machine's tokens whatever its forecast is in.
  const fromLedger = report.evidence === "partial" || report.evidence === "full";
  if (fromLedger && (inTokens || view.paceShare !== undefined))
    view.pastUse = pastUseOf(report.usage);
  const hereUse =
    fromLedger && view.paceShare !== undefined ? hereUseOf(report.usage, byId) : undefined;
  if (hereUse) view.hereUse = hereUse;
  const unknownUse = unknownUseOf(report.usage);
  if (unknownUse) view.unknownUse = unknownUse;
  const horizonHours = num(report.horizonHours);
  if (horizonHours !== null) view.horizonHours = horizonHours;
  const weekUnused = weekUnusedOf((trajectory as { weekUnused?: unknown }).weekUnused);
  if (weekUnused !== null) view.weekUnused = weekUnused;
  const history = historyOf(trajectory.historyByAccount, byId);
  if (history !== null) view.history = history;
  if (o.switchAt !== undefined) {
    const accounts: Record<number, SwitchAtValues> = {};
    for (const [id, values] of Object.entries(o.switchAt.accounts)) {
      const n = byId.get(id);
      const own = switchAtValuesOf(values);
      if (n !== undefined && Object.keys(own).length > 0) accounts[n] = own;
    }
    view.switchAt = { pool: switchAtValuesOf(o.switchAt.pool), accounts };
  }
  return view;
}
