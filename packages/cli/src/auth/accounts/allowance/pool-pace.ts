/**
 * The pool counted in the percentages its accounts report. **Pure**.
 *
 * A pool whose accounts are also used on other machines has no token count of all its use, but
 * every account reports what share of its weekly window is used, whoever used it. So the level of
 * the pool's use, and every size in its forecast, is counted in weekly allowances of its largest
 * plan (`AccountView.share`), and so is how much its days differ (`poolSpread`). One machine's
 * tokens give the forecast only its shape over the hours of the day.
 *
 * Everything is measured at the time of the last input (`lastInputAt`), never at the time asked:
 * a clock that moves on with no new reading then changes no figure.
 */

import { governingKey, liveTracks } from "./calibrate.js";
import { accountView, finishView, isRead, windowRates } from "./capacity.js";
import { type ReportedRates, relativeSizes, reportedDays, reportedRates } from "./reported-use.js";
import { hourOf } from "./state.js";
import type {
  AccountId,
  AccountView,
  AllowanceConfig,
  AllowanceState,
  Estimate,
  Ms,
  ViewWindow,
} from "./types.js";

const MINUTE_MS = 60_000;
/** A day's use and its expectation are compared with this part of the level's day added to each. */
const IDLE_DAY_SHARE = 0.05;
const NO_DRIFT: Estimate = { value: 0, relSd: 0, quality: "prior" };

/** Is this pool counted in reported percentages? The Claude pool's accounts serve other devices too. */
export function countsPercent(cfg: Pick<AllowanceConfig, "provider">): boolean {
  return cfg.provider === "anthropic";
}

/**
 * When the pool's readings last changed what is known, at or before `now`: the newest reading of
 * any window of an account in use, or a refill since (each length after a passed reset, too). An
 * account turned off or removed has no allowance to refill. `now` with no reading.
 */
export function lastInputAt(s: AllowanceState, now: Ms): Ms {
  let last = Number.NEGATIVE_INFINITY;
  for (const track of Object.values(s.accounts)) {
    if (!track.enabled) continue;
    for (const w of liveTracks(track)) {
      const r = w.readings.findLast((x) => x.at <= now);
      if (!r) continue;
      last = Math.max(last, r.at);
      if (r.resetAt === null || r.resetAt > now) continue;
      const length = (w.lengthMinutes ?? 0) * MINUTE_MS;
      const refills = length > 0 ? Math.floor((now - r.resetAt) / length) : 0;
      last = Math.max(last, r.resetAt + refills * length);
    }
  }
  return Number.isFinite(last) ? last : now;
}

/**
 * `view` counted in shares: its weekly allowance is `share` of the largest plan's, its shorter
 * windows take their share of it by the measured κ (`simBeta`), and no size in tokens is left. The
 * readings hold every device's use, so there is no drift to add to them.
 */
export function inShares(view: AccountView, share: number, now: Ms): AccountView {
  return finishView({ ...view, beta: {}, externalPerHour: NO_DRIFT, share }, now);
}

/** The window an account nobody has read yet is given: the pool's weekly one, full, not open. */
function unreadWindow(template: ViewWindow): ViewWindow {
  return {
    key: template.key,
    slot: template.slot,
    lengthMinutes: template.lengthMinutes,
    remaining: 1,
    resetAt: null,
    provenance: "unknown",
    semantics: "fixed-start",
    quantum: template.quantum,
    rejected: false,
  };
}

/**
 * The enabled accounts at `now` counted in shares, in config order, and every account's size. An
 * account never read is given a full weekly window that opens at its first use: the switching rule
 * takes it as eligible.
 */
export function shareViews(
  s: AllowanceState,
  now: Ms,
  cfg: AllowanceConfig
): { views: AccountView[]; sizes: Record<AccountId, number> } {
  const tracks = Object.values(s.accounts).sort(
    (a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)
  );
  const own = new Map(tracks.map((a) => [a.id, accountView(s, a.id, now, cfg)]));
  const sizes = relativeSizes(
    [...own.values()],
    Object.fromEntries(tracks.map((a) => [a.id, a.planGroup ?? null]))
  );
  const read = [...own.values()].find((v) => isRead(v) && v.governing !== null);
  const template = read?.windows.find((w) => w.key === read.governing);
  const views = tracks.flatMap((a) => {
    const v = own.get(a.id);
    if (!a.enabled || !v) return [];
    const share = sizes[a.id] ?? 1;
    if (v.windows.length > 0 || !template) return [inShares(v, share, now)];
    const unread = { ...v, windows: [unreadWindow(template)], unread: true as const };
    return [inShares(unread, share, now)];
  });
  return { views, sizes };
}

export interface PoolPace {
  /** The last input: everything below is measured there. */
  at: Ms;
  /** The reported use per hour (`reportedRates`). */
  rates: ReportedRates;
  /**
   * The pace the forecast runs at, per hour: the reported week's, or while too few hours are
   * covered the present windows' own rate.
   */
  level: number;
  sizes: Record<AccountId, number>;
  /** The enabled accounts' weekly allowances added up. */
  total: number;
}

/** The pool's reported pace at `now`, in weekly allowances of its largest plan. */
export function poolPace(s: AllowanceState, now: Ms, cfg: AllowanceConfig): PoolPace {
  const at = lastInputAt(s, now);
  const { views, sizes } = shareViews(s, at, cfg);
  const rates = reportedRates(s, at, sizes);
  return {
    at,
    rates,
    level: rates.week ?? windowRates(views, at).frac,
    sizes,
    total: views.reduce((sum, v) => sum + (isRead(v) ? (v.share ?? 1) : 0), 0),
  };
}

/**
 * The log-variances of the pool's demand, from the reported use alone: σ² of a day against the days
 * before it (`reportedDays`), shrunk to the prior σ0² worth ν0 days, and the level's own, σ² over
 * the days the reported week covers. The prior stands with no day to judge, or no use.
 */
export function poolSpread(
  s: AllowanceState,
  pace: PoolPace,
  cfg: Pick<AllowanceConfig, "NU0" | "SIGMA0">
): { dayVariance: number; levelVariance: number } {
  const prior = cfg.SIGMA0 ** 2;
  const c = IDLE_DAY_SHARE * 24 * pace.level;
  const days = c > 0 ? reportedDays(s, hourOf(pace.at), pace.at, pace.sizes) : [];
  let dayVariance = prior;
  if (days.length > 0) {
    const sum = days.reduce((a, d) => a + Math.log((d.used + c) / (d.before + c)) ** 2, 0);
    dayVariance = (cfg.NU0 * prior + sum) / (cfg.NU0 + days.length);
  }
  const covered = Math.min(7, Math.max(1, pace.rates.weekHours / 24));
  return { dayVariance, levelVariance: dayVariance / covered };
}

/** The newest weekly reading of any enabled account at or before `now`; null with none. */
export function percentagesReadAt(s: AllowanceState, now: Ms): Ms | null {
  let last: Ms | null = null;
  for (const track of Object.values(s.accounts)) {
    const key = track.enabled ? governingKey(track) : null;
    const r = key === null ? undefined : track.windows[key]?.readings.findLast((x) => x.at <= now);
    if (r) last = Math.max(last ?? r.at, r.at);
  }
  return last;
}
