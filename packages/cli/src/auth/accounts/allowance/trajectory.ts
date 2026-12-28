/**
 * Trajectory (architecture §1.10): what the pool had, and what it will have.
 *
 * - **History** is one point per hour back to `min(the oldest current
 *   governing-epoch start, now − 7 d)`. Each point is `Σ_a deliverable_a` from
 *   each account's latest reading at that time, in the unit (`/β_g` in `cu`, as
 *   is in `account-fraction`); a window whose reset had passed by then counts
 *   as refilled and the point carries `reset-inferred`. The same loop keeps
 *   each account's own term (`historyByAccount`), so the split sums to it.
 * - **The band** runs the alerts' path count — a demand path of the forecast's
 *   own model plus capacity draws (§1.7), seeded from the same `seed` as the
 *   alerts' gap quantiles — through `simulate` with the alerts' strategy
 *   (`alertModelConfig`: `ebr` when `lookahead` is configured, so the graph and
 *   the alert line on one screen come from one model), and takes per-bucket
 *   quantiles of the combined remaining plus `pBlocked`. The band samples the
 *   model, never a memoized forecast.
 * - **Resets** are each `R_w` within the horizon, `projected` after each
 *   window's first; a reset is a step, never interpolated. **Blocked** entries
 *   are the maximal runs where `pBlocked ≥ 0.5`.
 * - **Switches** read the same paths' `decisions`: a takeover is the first
 *   serving decision on an account other than the previous server, starting
 *   from the pool's active account (when the paths simulate it; else the
 *   first server is not a switch). Each account's first takeover per path,
 *   inside the horizon, gives its time quantiles and the share of paths,
 *   plus a likelihood curve on the hourly grid: a Gaussian kernel over those
 *   times (Silverman bandwidth), peak 1. Times too tight to smooth (a takeover
 *   at a fixed reset) give the plain per-hour count, so no likelihood leaks
 *   before the reset.
 * - **Slower** runs every path a second time with its demand × SLOWER_FACTOR
 *   on the same capacity draw (common random numbers, no new rng call), and
 *   reads `switches` and `blocked` from those runs by the same rules.
 * - **Loss at a reset** reads the same paths' `leftoverAtReset`: the share of
 *   each account's governing window still unused at its next governing reset.
 *   The grid always reaches that reset + 24 h, so it does not depend on the
 *   horizon's length (only on the rng draws a longer grid consumes).
 * - **In reported percentages** (`countsPercent`, `percentTrajectory`) the
 *   drawn future is ONE deterministic run at the reported pace, and the pace's
 *   verdict, the safe pace, the gaps, the takeovers and the accounts needed all
 *   come from it; the random paths give only the bands and likelihoods. Every
 *   run starts at the last input, so a clock that moves on changes nothing.
 * - **`sparkline`** is the ONE compact renderer (R21): history then p50, `▒`
 *   where p90 − p10 exceeds 15 % of the scale, `▓` on a projected block, `┊`
 *   at a reset, from a closed glyph set.
 */

import { drawCapacity, inFractions } from "./alerts.js";
import { isStrong } from "./calibrate.js";
import { accountViews, finishView, isRead, strongBetas } from "./capacity.js";
import { MIN_PATH_SHARE, PACE_MAX_MULT, alertModelConfig, trajPaths } from "./constants.js";
import { seedOf } from "./digest.js";
import { demandModel, quantilesOf, sampleDemandPath } from "./forecast.js";
import { countsPercent, lastInputAt, poolPace, shareViews } from "./pool-pace.js";
import { mulberry32 } from "./prng.js";
import { switchAtOf } from "./request.js";
import { type SimResult, gridBuckets, simulate } from "./simulate.js";
import { evidenceOf } from "./state.js";
import { hourStart } from "./step.js";
import { STRATEGIES } from "./strategies/strategy.js";
import type {
  AccountId,
  AccountView,
  AllowanceConfig,
  AllowanceState,
  Calendar,
  ForecastUnit,
  Ms,
  Quantiles,
  Trajectory,
  TrajectoryGap,
  TrajectoryHourly,
  ViewWindow,
  WeekUnused,
} from "./types.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
/** A run is a projected block where at least this share of paths is blocked. */
const BLOCKED_SHARE = 0.5;
/** `▒` where the band is wider than this share of the sparkline's scale. */
const WIDE_BAND = 0.15;
const LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

// ---------------------------------------------------------------------------
// History

/** The newest reading of a window at or before `t`, or null. */
function readingAt(s: AllowanceState, account: string, key: string, t: Ms) {
  const list = s.accounts[account]?.windows[key]?.readings ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r && r.at <= t) return r;
  }
  return null;
}

/** The first reset strictly after `t` of a window that reset at `passed ≤ t`. */
function nextAfter(passed: Ms, lengthMinutes: number | null, t: Ms): Ms | null {
  if (lengthMinutes === null || lengthMinutes <= 0) return null;
  const L = lengthMinutes * MINUTE_MS;
  return passed + L * (Math.floor((t - passed) / L) + 1);
}

/**
 * One account at time `t`, from its latest readings then, with today's
 * estimates. null when its governing window had no reading yet.
 */
function viewAt(
  s: AllowanceState,
  view: AccountView,
  t: Ms
): { view: AccountView; inferred: boolean } | null {
  let inferred = false;
  const windows: ViewWindow[] = [];
  for (const w of view.windows) {
    const r = readingAt(s, view.account, w.key, t);
    if (!r) continue;
    if (w.semantics !== "sliding" && r.resetAt !== null && r.resetAt <= t) {
      inferred = true;
      windows.push({
        ...w,
        remaining: 1,
        resetAt: nextAfter(r.resetAt, w.lengthMinutes, t),
        provenance: "reset-inferred",
        rejected: false,
        releases: [],
      });
    } else {
      windows.push({
        ...w,
        remaining: 1 - r.usedFraction,
        resetAt: r.resetAt,
        provenance: "observed",
        rejected: r.rejected,
        releases: [],
      });
    }
  }
  if (!windows.some((w) => w.key === view.governing)) return null;
  return { view: finishView({ ...view, windows, observedAt: t }, t), inferred };
}

/** A view's deliverable in the unit: governing fraction (times its size in shares), or cu through β_g. */
function deliverableIn(view: AccountView, unit: ForecastUnit): number {
  const d = view.deliverable ?? 0;
  if (unit === "account-fraction") return d * (view.share ?? 1);
  const beta = view.governing === null ? undefined : view.beta[view.governing];
  return isStrong(beta) && beta.value > 0 ? d / beta.value : d;
}

/** History's first hour: `min(the oldest current governing-epoch start, now − 7 d)`. */
function historyFrom(views: readonly AccountView[], now: Ms): Ms {
  let from = now - WEEK_MS;
  for (const v of views) {
    const g = v.windows.find((w) => w.key === v.governing);
    if (g?.resetAt == null || g.lengthMinutes === null) continue;
    from = Math.min(from, g.resetAt - g.lengthMinutes * MINUTE_MS);
  }
  return from;
}

type HistoryPoint = Trajectory["history"][number];

const provenanceOf = (inferred: boolean): HistoryPoint["provenance"] =>
  inferred ? "reset-inferred" : "observed";

/** The combined point at `t`, each account's own term appended to `byAccount`; null when none was read then. */
function historyAt(
  s: AllowanceState,
  views: readonly AccountView[],
  t: Ms,
  unit: ForecastUnit,
  byAccount: Trajectory["historyByAccount"]
): HistoryPoint | null {
  let remaining = 0;
  let any = false;
  let inferred = false;
  for (const v of views) {
    const at = viewAt(s, v, t);
    if (!at) continue;
    any = true;
    inferred ||= at.inferred;
    const own = deliverableIn(at.view, unit);
    remaining += own;
    byAccount[v.account]?.push({ at: t, remaining: own, provenance: provenanceOf(at.inferred) });
  }
  return any ? { at: t, remaining, provenance: provenanceOf(inferred) } : null;
}

function historyOf(
  s: AllowanceState,
  views: readonly AccountView[],
  now: Ms,
  unit: ForecastUnit
): { history: Trajectory["history"]; byAccount: Trajectory["historyByAccount"] } {
  const from = historyFrom(views, now);
  const out: Trajectory["history"] = [];
  const byAccount: Trajectory["historyByAccount"] = {};
  for (const v of views) byAccount[v.account] = [];
  for (let t = now; t >= from; t -= HOUR_MS) {
    const point = historyAt(s, views, t, unit, byAccount);
    if (point) out.push(point);
  }
  for (const list of Object.values(byAccount)) list.reverse();
  return { history: out.reverse(), byAccount };
}

// ---------------------------------------------------------------------------
// Resets, band, blocked runs

function resetsOf(views: readonly AccountView[], now: Ms, end: Ms): Trajectory["resets"] {
  const out: Trajectory["resets"] = [];
  for (const v of views) {
    for (const w of v.windows) {
      if (w.remaining === null || w.semantics === "sliding" || w.resetAt === null) continue;
      const L = w.lengthMinutes === null ? null : w.lengthMinutes * MINUTE_MS;
      let projected = false;
      for (let at = w.resetAt; at > now && at <= end; at += L ?? Number.POSITIVE_INFINITY) {
        out.push({ at, account: v.account, window: w.key, projected });
        projected = true;
        if (L === null || L <= 0) break;
      }
    }
  }
  return out.sort(
    (a, b) => a.at - b.at || (a.account < b.account ? -1 : a.account > b.account ? 1 : 0)
  );
}

/** Each path's gap overlapping [from, to), if any. */
function overlapping(r: SimResult, from: Ms, to: Ms) {
  return r.gaps.find((g) => g.start < to && g.end > from) ?? null;
}

function blockedRuns(
  results: readonly SimResult[],
  forecast: Trajectory["forecast"]
): Trajectory["blocked"] {
  const out: Trajectory["blocked"] = [];
  let k = 0;
  while (k < forecast.length) {
    if ((forecast[k]?.pBlocked ?? 0) < BLOCKED_SHARE) {
      k++;
      continue;
    }
    const first = k;
    while (k < forecast.length && (forecast[k]?.pBlocked ?? 0) >= BLOCKED_SHARE) k++;
    const from = forecast[first]?.at ?? 0;
    const to = from + (k - first) * HOUR_MS;
    const gaps = results.map((r) => overlapping(r, from, to)).filter((g) => g !== null);
    if (gaps.length === 0) continue;
    const long = gaps.filter((g) => g.kind === "7d").length;
    out.push({
      from: quantilesOf(gaps.map((g) => g.start)),
      to: quantilesOf(gaps.map((g) => g.end)),
      kind: long * 2 >= gaps.length ? "7d" : "5h",
      probability: gaps.length / results.length,
    });
  }
  return out;
}

/**
 * One path's first takeover per account inside [now, end]: a serving decision
 * (`cu > 0`) on an account other than the previous server. With `from` null
 * the first server sets the previous one without counting.
 */
function firstTakeovers(
  r: SimResult,
  from: AccountId | null,
  now: Ms,
  end: Ms
): Map<AccountId, Ms> {
  const taken = new Map<AccountId, Ms>();
  for (const [account, t] of allTakeovers(r, from, now, end)) {
    if (!taken.has(account)) taken.set(account, t);
  }
  return taken;
}

/**
 * Every takeover of one path inside [now, end], returns included, in order:
 * `firstTakeovers`' timing (a takeover inside its hour at the share of that
 * hour's served cu before it) without its first-per-account filter.
 */
export function allTakeovers(
  r: SimResult,
  from: AccountId | null,
  now: Ms,
  end: Ms
): [AccountId, Ms][] {
  const taken: [AccountId, Ms][] = [];
  // A bucket serves its decisions in order: a takeover's time inside the bucket is
  // the share of its served cu before it, so a burst of small accounts drained
  // within one hour keeps its order and spacing. The first bucket spans only what
  // is left of the hour, so its takeovers fall between now and the hour's end.
  const totals = new Map<number, number>();
  for (const d of r.decisions) if (d.cu > 0) totals.set(d.k, (totals.get(d.k) ?? 0) + d.cu);
  const served = new Map<number, number>();
  let prev = from;
  for (const d of r.decisions) {
    const before = served.get(d.k) ?? 0;
    if (d.cu > 0) served.set(d.k, before + d.cu);
    if (d.account === null || d.cu <= 0 || d.account === prev) continue;
    const switched = prev !== null;
    prev = d.account;
    if (!switched) continue;
    const share = before / (totals.get(d.k) ?? 1);
    // The bucket's span: the first one is what is left of the hour (now → its end).
    const bucketStart = Math.max(now, r.start + d.k * HOUR_MS);
    const bucketEnd = r.start + (d.k + 1) * HOUR_MS;
    const t = Math.max(now, bucketStart + share * Math.max(0, bucketEnd - bucketStart));
    if (t > end) break;
    taken.push([d.account, t]);
  }
  return taken;
}

/**
 * Where one path has each account out of service after it stops serving:
 * from the end of each stretch it served (the next takeover) to the refill of
 * its most-spent window then (the first bucket that window's remaining rises),
 * else the horizon's end. `usedFraction`: that window's simulated used share
 * when it stopped. Only a stop where that window is `spent` (at its switch-at:
 * the account cannot serve) counts; one left healthy (another account came
 * back) does not. The last stretch, still serving at the end, has none.
 */
export function exhaustedOn(
  r: SimResult,
  from: AccountId | null,
  now: Ms,
  end: Ms,
  spent: (account: AccountId, key: string, usedFraction: number) => boolean
): { account: AccountId; from: Ms; to: Ms; usedFraction: number }[] {
  const legs = allTakeovers(r, from, now, end);
  const stretches: { account: AccountId; to: Ms }[] = [];
  let who = from;
  for (const [account, t] of legs) {
    if (who !== null) stretches.push({ account: who, to: t });
    who = account;
  }
  const out: { account: AccountId; from: Ms; to: Ms; usedFraction: number }[] = [];
  for (const { account, to } of stretches) {
    const k = Math.floor((to - r.start) / HOUR_MS) + 1;
    const at = r.remainingAt[k]?.[account];
    if (!at) continue;
    const before = k > 0 ? r.remainingAt[k - 1]?.[account] : undefined;
    // The window that stopped the account: one spent at the stop, the most spent of those. A
    // window whose reading rose at this bucket just refilled: its reading says nothing about the stop.
    const worst = Object.entries(at)
      .filter(([key, remaining]) => {
        const prior = before?.[key];
        if (prior !== undefined && remaining > prior + 1e-9) return false;
        return spent(account, key, 1 - remaining);
      })
      .sort((a, b) => a[1] - b[1])[0];
    if (!worst) continue;
    const [key, remaining] = worst;
    let refill = end;
    for (let j = k + 1; j < r.remainingAt.length; j++) {
      const later = r.remainingAt[j]?.[account]?.[key];
      if (later !== undefined && later > remaining + 1e-9) {
        refill = Math.min(end, r.start + j * HOUR_MS);
        break;
      }
    }
    if (refill > to) out.push({ account, from: to, to: refill, usedFraction: 1 - remaining });
  }
  return out;
}

/**
 * Below this kernel bandwidth, in hours, smoothing would spread one hour's
 * takeovers into its neighbours: the curve is then the per-hour count.
 */
const MIN_BANDWIDTH_H = 0.5;

/**
 * The relative likelihood of a takeover in each hour [h0 + i h, h0 + (i+1) h),
 * i < hours, from the paths' takeover times (see the header). Peak 1; all zero
 * only for an empty list.
 */
export function likelihoodOf(times: readonly Ms[], q: Quantiles, h0: Ms, hours: number): number[] {
  const x = times.map((t) => (t - h0) / HOUR_MS);
  const n = x.length;
  const mean = x.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const sd = Math.sqrt(x.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const iqr = (q.p75 - q.p25) / HOUR_MS / 1.34;
  // A zero IQR is a point mass (most paths in one hour) plus stragglers: their
  // sd would smooth the point into the hours before it, so count instead.
  const spread = iqr > 0 ? Math.min(sd, iqr) : 0;
  const bandwidth = 0.9 * spread * n ** -0.2;
  const p = new Array<number>(Math.max(0, hours)).fill(0);
  if (bandwidth < MIN_BANDWIDTH_H) {
    for (const xi of x) {
      const i = Math.floor(xi);
      if (i >= 0 && i < p.length) p[i] = (p[i] ?? 0) + 1;
    }
  } else {
    for (let i = 0; i < p.length; i++) {
      let f = 0;
      for (const xi of x) f += Math.exp(-0.5 * ((i + 0.5 - xi) / bandwidth) ** 2);
      p[i] = f;
    }
  }
  const peak = Math.max(0, ...p);
  return peak > 0 ? p.map((v) => v / peak) : p;
}

/**
 * The takeovers ahead as ONE future that really happens: the representative path's own first
 * takeovers inside [now, end] (see the header), in its order and at its times, so every leg (one
 * takeover to the next) is a span some path has. The representative path is the one whose
 * takeover times lie nearest each account's median over all paths (hours apart, summed), an
 * account the path lacks counting its probability times the horizon; ties go to the earlier path.
 * Chaining each account's own median instead mixes futures: accounts that take over in the same
 * hour on different paths read as legs of under a minute that no path has, and an account
 * refilled on its own path showed a leg from another.
 *
 * Each entry keeps what still holds over all paths: how likely that account takes over at all
 * (probability), and its spread and likelihood curve; its usual time (p50) is the path's, with the
 * other quantiles kept on either side of it. Each quantile is then made non-decreasing along the
 * sequence, so a reader that sorts by time keeps it. No simulation: the paths are reused.
 */
export function switchesOf(
  results: readonly SimResult[],
  views: readonly AccountView[],
  poolActive: AccountId | null,
  now: Ms,
  end: Ms
): Trajectory["switches"] {
  const order = new Map(views.map((v, i) => [v.account, i]));
  // An active account the paths do not simulate (unread) has no decision to switch from.
  const from = poolActive !== null && order.has(poolActive) ? poolActive : null;
  const perPath = results.map((r) => [...firstTakeovers(r, from, now, end)]);
  const times = new Map<AccountId, number[]>();
  for (const legs of perPath) {
    for (const [account, t] of legs) {
      const list = times.get(account) ?? [];
      list.push(t);
      times.set(account, list);
    }
  }
  const paths = Math.max(1, results.length);
  const h0 = hourStart(now);
  const hours = Math.floor((end - h0) / HOUR_MS) + 1;
  const best = representativeIndex(perPath, times, paths, end);
  if (best < 0) return [];
  return switchesOfPath(perPath[best] ?? [], times, paths, h0, hours);
}

/**
 * The typical path: the one nearest every likely account's median takeover,
 * where a path on which an account never takes over counts as taking over at
 * the horizon's end, so the median is over ALL paths. An account that takes
 * over on fewer than half the paths then has "never" as its median, and the path
 * drawn does not use it. Medians over only the paths that use an account chose
 * the heaviest paths (a measured pool drew one above the 90th percentile of
 * demand, every account emptied within days). -1 with no path.
 */
function representativeIndex(
  perPath: readonly [AccountId, Ms][][],
  times: ReadonlyMap<AccountId, number[]>,
  paths: number,
  end: Ms
): number {
  const likely = [...times.keys()].filter(
    (account) => (times.get(account)?.length ?? 0) / paths >= MIN_PATH_SHARE
  );
  const at = perPath.map((legs) => new Map(legs));
  const median = new Map(
    likely.map((account) => [account, quantilesOf(at.map((legs) => legs.get(account) ?? end)).p50])
  );
  let best = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  at.forEach((legs, i) => {
    let score = 0;
    for (const account of likely) {
      score += Math.abs((legs.get(account) ?? end) - (median.get(account) ?? end)) / HOUR_MS;
    }
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

/** One path's first takeovers as switches, with the all-path spread and likelihood. */
function switchesOfPath(
  legs: readonly [AccountId, Ms][],
  times: ReadonlyMap<AccountId, number[]>,
  paths: number,
  h0: Ms,
  hours: number
): Trajectory["switches"] {
  const out: Trajectory["switches"] = legs.map(([account, t]) => {
    const list = times.get(account) ?? [t];
    const q = quantilesOf(list);
    return {
      account,
      q: {
        p10: Math.min(q.p10, t),
        p25: Math.min(q.p25, t),
        p50: t,
        p75: Math.max(q.p75, t),
        p90: Math.max(q.p90, t),
      },
      probability: Math.min(1, list.length / paths),
      likelihood: { start: h0, p: likelihoodOf(list, q, h0, hours) },
    };
  });
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1]!.q;
    const q = out[i]!.q;
    out[i]!.q = {
      p10: Math.max(q.p10, prev.p10),
      p25: Math.max(q.p25, prev.p25),
      p50: Math.max(q.p50, prev.p50),
      p75: Math.max(q.p75, prev.p75),
      p90: Math.max(q.p90, prev.p90),
    };
  }
  return out;
}

/** The highest demand multiplier `safeMultiplier` tries. */
export const SAFE_K_MAX = 64;

/**
 * The highest multiplier k of `demand` that `clean` accepts: from 1, doubling up to
 * {@link SAFE_K_MAX} while clean, else down from 1; then 6 halvings of the bracket. Every tested
 * clean k stays below every tested gapping one; a clean band above a gapping point can be missed,
 * which under-reports (the safe direction).
 */
export function safeMultiplier(
  demand: readonly number[],
  clean: (scaled: number[]) => boolean
): number {
  const ok = (k: number) => clean(demand.map((d) => d * k));
  let lo = 0;
  let hi = 1;
  if (ok(1)) {
    lo = 1;
    let gapping: number | null = null;
    for (let k = 2; k <= SAFE_K_MAX; k *= 2) {
      if (!ok(k)) {
        gapping = k;
        break;
      }
      lo = k;
    }
    if (gapping === null) return lo;
    hi = gapping;
  }
  for (let i = 0; i < 6; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** How many paths the safe pace is measured on: the first this many of the run. */
export const SAFE_PATHS = 16;

/**
 * The safe multiplier over several paths of one run: on each, the highest multiple k of its own
 * demand draw that `clean` accepts (`safeMultiplier`); the median of those. One path alone flips
 * between runs: whether a gap starts inside the horizon is a yes or no, and one draw decides it.
 * The first SAFE_PATHS paths are used (the run's paths are already random). The safe rate is
 * that k times the forecast's own demand level, never a draw's mean: draws differ by orders of
 * magnitude, so a rate from one draw's mean moves with whichever path came first.
 */
export function safeOverPaths(
  draws: readonly { demand: readonly number[] }[],
  clean: (index: number, scaled: number[]) => boolean
): number | null {
  const ks: number[] = [];
  for (let i = 0; i < Math.min(SAFE_PATHS, draws.length); i++) {
    const demand = draws[i]!.demand;
    if (demand.length === 0) continue;
    ks.push(safeMultiplier(demand, (scaled) => clean(i, scaled)));
  }
  if (ks.length === 0) return null;
  const sorted = ks.sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[m]! : (sorted[m - 1]! + sorted[m]!) / 2;
}

/** The representative path of `results` (the one `switchesOf` draws), or null. */
export function representativeResult(
  results: readonly SimResult[],
  views: readonly AccountView[],
  poolActive: AccountId | null,
  now: Ms,
  end: Ms
): { result: SimResult; from: AccountId | null } | null {
  const order = new Set(views.map((v) => v.account));
  const from = poolActive !== null && order.has(poolActive) ? poolActive : null;
  const perPath = results.map((r) => [...firstTakeovers(r, from, now, end)]);
  const times = new Map<AccountId, number[]>();
  for (const legs of perPath) {
    for (const [account, t] of legs) times.set(account, [...(times.get(account) ?? []), t]);
  }
  const best = representativeIndex(perPath, times, Math.max(1, results.length), end);
  const result = best < 0 ? undefined : results[best];
  return result ? { result, from } : null;
}

/**
 * Each read account's governing-window share left unused at its next fixed
 * governing reset, over the paths (see the header): points of the whole window,
 * the unit of LEFT, so LEFT − LOST is the reserve above the switch-at mark plus
 * the drain before the reset. An account whose governing window is sliding or
 * has no reset time, or whose reset lies past the grid on too many paths, has
 * no entry. No simulation: the paths are reused.
 */
export function lostAtResetOf(
  results: readonly SimResult[],
  views: readonly AccountView[],
  cfg: Pick<AllowanceConfig, "thresholds">
): Trajectory["lostAtReset"] {
  const out: Trajectory["lostAtReset"] = {};
  const paths = Math.max(1, results.length);
  for (const v of views) {
    const g = v.windows.find((w) => w.key === v.governing);
    if (!g || g.remaining === null || g.resetAt === null || g.semantics === "sliding") continue;
    // What refills unused, in points of the whole window: the leftover below the switch-at
    // mark (the reserve above it is kept on purpose, never lost).
    const values: number[] = [];
    for (const r of results) {
      // A refill past the horizon: what is left at the path's end, kept idle to that refill.
      const left = r.leftoverAtReset[v.account] ?? lostAtEnd(r, v, cfg);
      if (left !== null && left !== undefined && Number.isFinite(left)) {
        values.push(Math.min(1, Math.max(0, left)));
      }
    }
    if (values.length === 0 || values.length < MIN_PATH_SHARE * paths) continue;
    out[v.account] = { at: g.resetAt, q: quantilesOf(values) };
  }
  return out;
}

/** Halvings of the safe pace's bracket: from a factor of 2 they leave it under half a percent wide. */
const PERCENT_SAFE_STEPS = 8;

/**
 * The highest pace `clean` accepts, where the run at `level` itself decides which side of it the
 * level is on: over it exactly when that run is not clean. A clean level is doubled, from at least
 * `refill` (the pace that empties the pool once a week), until a pace is not clean.
 */
function safePaceFrom(level: number, refill: number, clean: (pace: number) => boolean): number {
  let lo = 0;
  let hi = level;
  if (!(level > 0) || clean(level)) {
    lo = level;
    const from = Math.max(level, refill);
    let mult = from > level ? 1 : 2;
    while (mult <= PACE_MAX_MULT && clean(mult * from)) {
      lo = mult * from;
      mult *= 2;
    }
    if (mult > PACE_MAX_MULT) return lo;
    hi = mult * from;
  }
  for (let i = 0; i < PERCENT_SAFE_STEPS; i++) {
    const mid = (lo + hi) / 2;
    if (clean(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The trajectory of a pool counted in reported percentages (see the header). */
function percentTrajectory(
  s: AllowanceState,
  now: Ms,
  horizonMs: Ms,
  cal: Calendar,
  cfg: AllowanceConfig
): Trajectory {
  const unit: ForecastUnit = "account-fraction";
  const current = shareViews(s, now, cfg).views.filter(isRead);
  const { history, byAccount: historyByAccount } = historyOf(
    s,
    current.filter((v) => !v.unread),
    now,
    unit
  );
  const span = Math.max(0, horizonMs);
  const end = now + span;
  const empty: Trajectory = {
    unit,
    history,
    forecast: [],
    resets: resetsOf(current, now, end),
    blocked: [],
    switches: [],
    lostAtReset: {},
    historyByAccount,
  };
  if (evidenceOf(s, now) === "none" || current.length === 0) return empty;

  // The runs start at the last input, or as far back as still leaves the horizon on the grid.
  const earliest = Math.min(now, end - cfg.SIM_MAX_STEPS * HOUR_MS);
  const from = Math.max(lastInputAt(s, now), earliest);
  const views = shareViews(s, from, cfg).views.filter(isRead);
  const buckets = gridBuckets(views, from, end - from, cfg);
  const model = demandModel(s, from, buckets * HOUR_MS, cal, cfg);
  if (model === null || buckets === 0) return empty;
  const poolActive = s.poolActive ?? null;
  const run = (demand: number[]) =>
    simulate(views, demand, cfg, {
      now: from,
      strategy: STRATEGIES[alertModelConfig(cfg).strategy],
      thread: { account: null, lastSwitchAt: null, contextTokens: null },
      poolActive,
      horizonMs: end - from,
    });

  // The verdict's horizon ends as far after the last input as the drawn one after `now`, and it is
  // judged by the outages the panel lists: one over before `now` counts in neither.
  const until = from + span;
  const at = (pace: number) => run(model.factors.map((f) => pace * f));
  const weekly = (r: SimResult) =>
    r.gaps.some((g) => g.kind === "7d" && g.start < until && g.end > now);
  const drawn = at(model.level);
  const safe = safePaceFrom(
    model.level,
    poolPace(s, from, cfg).total / (WEEK_MS / HOUR_MS),
    (pace) => !weekly(pace === model.level ? drawn : at(pace))
  );

  const rng = mulberry32(seedOf(s, from, cfg));
  const paths = trajPaths(alertModelConfig(cfg));
  const results: SimResult[] = [];
  for (let p = 0; p < paths; p++) results.push(run(sampleDemandPath(model, rng)));

  const first = Math.round((hourStart(now) - drawn.start) / HOUR_MS);
  const forecast: Trajectory["forecast"] = [];
  for (let k = first; k < buckets && drawn.start + k * HOUR_MS <= end; k++) {
    forecast.push({
      at: drawn.start + k * HOUR_MS,
      q: quantilesOf(results.map((r) => r.remainingCombined[k] ?? 0)),
      pBlocked: results.filter((r) => r.blocked[k]?.blocked).length / paths,
    });
  }

  // A takeover the run has before `now` and no reading has shown yet is due now.
  const start = views.some((v) => v.account === poolActive) ? poolActive : null;
  const due = (t: Ms) => Math.max(now, t);
  const takeovers = allTakeovers(drawn, start, from, end).map(([account, t]) => ({
    account,
    at: due(t),
  }));
  const exhausted = exhaustedOn(drawn, start, from, end, spentBy(views, cfg))
    .filter((e) => e.to > now)
    .map((e) => ({ ...e, from: due(e.from) }));
  const times = new Map<AccountId, number[]>();
  for (const r of results) {
    for (const [account, t] of firstTakeovers(r, start, from, end)) {
      times.set(account, [...(times.get(account) ?? []), due(t)]);
    }
  }
  const legs = [...firstTakeovers(drawn, start, from, end)].map(([account, t]): [AccountId, Ms] => [
    account,
    due(t),
  ]);
  const h0 = hourStart(now);
  const sizes = weekTokensOf(accountViews(s, now, cfg));
  const outlook = pathOutlook(drawn, results, views, cfg, now, end, unit, until, sizes);
  return {
    ...empty,
    forecast,
    ...(model.level > 0 ? { safeK: safe / model.level } : {}),
    pace: { level: model.level, safe },
    blocked: blockedRuns(results, forecast),
    ...(takeovers.length > 0 ? { takeovers } : {}),
    ...(exhausted.length > 0 ? { exhaustedByAccount: exhausted } : {}),
    switches: switchesOfPath(legs, times, paths, h0, Math.floor((end - h0) / HOUR_MS) + 1),
    lostAtReset: lostAtResetOf(
      results,
      views.filter((v) => !v.unread),
      cfg
    ),
    ...(outlook.gaps.length > 0 ? { gaps: outlook.gaps } : {}),
    weekUnused: outlook.weekUnused,
    accountsNeeded: outlook.accountsNeeded,
    hourly: outlook.hourly,
  };
}

/** Each account's governing window in tokens; null while some window's size is not measured. */
function weekTokensOf(views: readonly AccountView[]): Map<AccountId, number> | null {
  if (!strongBetas(views)) return null;
  return new Map(
    views.map((v) => [
      v.account,
      1 / (v.beta[v.governing ?? ""]?.value ?? Number.POSITIVE_INFINITY),
    ])
  );
}

/** Is a window at or past its account's switch-at, as the real rule reads it? */
function spentBy(views: readonly AccountView[], cfg: Pick<AllowanceConfig, "thresholds">) {
  const byAccount = new Map(views.map((v) => [v.account, v]));
  return (account: AccountId, key: string, used: number): boolean => {
    const v = byAccount.get(account);
    const slot = v?.windows.find((w) => w.key === key)?.slot;
    return (
      v !== undefined && slot !== undefined && used >= switchAtOf(v, slot, cfg.thresholds) - 1e-9
    );
  };
}

export function trajectory(
  s: AllowanceState,
  now: Ms,
  horizonMs: Ms,
  cal: Calendar,
  cfg: AllowanceConfig
): Trajectory {
  if (countsPercent(cfg)) return percentTrajectory(s, now, horizonMs, cal, cfg);
  const all = accountViews(s, now, cfg).filter(isRead);
  const unit: ForecastUnit = strongBetas(all) ? "cu" : "account-fraction";
  const { history, byAccount: historyByAccount } = historyOf(
    s,
    all.filter((v) => !v.unread),
    now,
    unit
  );
  const end = now + Math.max(0, horizonMs);
  const resets = resetsOf(all, now, end);
  const empty: Trajectory = {
    unit,
    history,
    forecast: [],
    resets,
    blocked: [],
    switches: [],
    lostAtReset: {},
    historyByAccount,
  };
  if (evidenceOf(s, now) === "none" || all.length === 0) return empty;

  const views = unit === "cu" ? all : all.map(inFractions);
  const buckets = gridBuckets(views, now, horizonMs, cfg);
  const model = demandModel(s, now, buckets * HOUR_MS, cal, cfg);
  if (model === null || model.unit !== unit || buckets === 0) return empty;

  const rng = mulberry32(seedOf(s, now, cfg));
  const alertCfg = alertModelConfig(cfg);
  const paths = trajPaths(alertCfg);
  const results: SimResult[] = [];
  // Each path's draws, kept for the safe pace: it reruns the drawn path on its own draws.
  const draws: { drawn: AccountView[]; demand: number[] }[] = [];
  const run = (drawn: AccountView[], demand: number[]) =>
    simulate(drawn, demand, cfg, {
      now,
      strategy: STRATEGIES[alertCfg.strategy],
      thread: { account: null, lastSwitchAt: null, contextTokens: null },
      poolActive: s.poolActive ?? null,
      horizonMs,
    });
  for (let p = 0; p < paths; p++) {
    const demand = sampleDemandPath(model, rng);
    const drawn = views.map((v) => drawCapacity(v, rng));
    results.push(run(drawn, demand));
    draws.push({ drawn, demand });
  }

  const h0 = hourStart(now);
  const forecast: Trajectory["forecast"] = [];
  for (let k = 0; k < buckets; k++) {
    const at = h0 + k * HOUR_MS;
    if (at > end) break;
    let blocked = 0;
    const values: number[] = [];
    for (const r of results) {
      values.push(r.remainingCombined[k] ?? 0);
      if (r.blocked[k]?.blocked) blocked++;
    }
    forecast.push({ at, q: quantilesOf(values), pBlocked: blocked / paths });
  }
  // The one future the panel draws: the representative path's every takeover,
  // and where it has each account out of service.
  const rep = representativeResult(results, views, s.poolActive ?? null, now, end);
  const takeovers = rep
    ? allTakeovers(rep.result, rep.from, now, end).map(([account, at]) => ({ account, at }))
    : [];
  const exhaustedByAccount = rep
    ? exhaustedOn(rep.result, rep.from, now, end, spentBy(views, cfg))
    : [];
  // The safe pace: on each of the run's first paths, the highest multiple of its own demand draw
  // with no gap starting inside the horizon (the gaps `pathOutlook` lists), on the same capacity
  // draws; the median over them (`safeOverPaths`). In cu, the rate is that multiple of the
  // forecast's demand level, the model's mean per hour.
  const safeK = rep
    ? (safeOverPaths(draws, (i, scaled) =>
        run(draws[i]!.drawn, scaled).gaps.every((g) => g.start >= end)
      ) ?? undefined)
    : undefined;
  const level =
    model.hours.length > 0 ? model.hours.reduce((a, h) => a + h.mean, 0) / model.hours.length : 0;
  const safeRate = unit === "cu" && safeK !== undefined && level > 0 ? safeK * level : undefined;
  const outlook = rep ? pathOutlook(rep.result, results, views, cfg, now, end, unit) : null;
  return {
    unit,
    history,
    forecast,
    resets,
    ...(safeK !== undefined ? { safeK } : {}),
    ...(safeRate !== undefined ? { safeRate } : {}),
    blocked: blockedRuns(results, forecast),
    ...(takeovers.length > 0 ? { takeovers } : {}),
    ...(exhaustedByAccount.length > 0 ? { exhaustedByAccount } : {}),
    switches: switchesOf(results, views, s.poolActive ?? null, now, end),
    lostAtReset: lostAtResetOf(
      results,
      views.filter((v) => !v.unread),
      cfg
    ),
    historyByAccount,
    ...(outlook && outlook.gaps.length > 0 ? { gaps: outlook.gaps } : {}),
    ...(outlook ? { weekUnused: outlook.weekUnused, accountsNeeded: outlook.accountsNeeded } : {}),
    ...(outlook ? { hourly: outlook.hourly } : {}),
  };
}

/** The governing window's lost share at the path's end: what is left below its switch-at mark. */
function lostAtEnd(
  r: SimResult,
  v: AccountView,
  cfg: Pick<AllowanceConfig, "thresholds">
): number | null {
  const g = v.windows.find((w) => w.key === v.governing);
  if (!g) return null;
  const last = r.remainingAt[r.remainingAt.length - 1]?.[v.account]?.[g.key];
  if (last === undefined) return null;
  return Math.max(0, last - (1 - switchAtOf(v, g.slot, cfg.thresholds)));
}

/**
 * What the panel shows besides the switches, all from the drawn path `rep` of the one run
 * (`results`), so the chart, the card and the week line read the same future:
 *
 * - `gaps`: the path's own blocked runs (`rep.gaps`), each with the share of all paths blocked
 *   over it, the accounts whose windows block it, and a level (24 h or more: critical);
 * - `weekUnused`: the accounts the path serves from in the coming week, and the allowance left
 *   unused at each account's next refill, to its switch-at mark: the path's lost share at a
 *   refill inside the horizon, else what is left at the path's end (an idle account keeps it
 *   to its refill);
 * - `accountsNeeded`: how many accounts like the pool's typical one would serve the path's
 *   unserved demand.
 *
 * `until` ends the gaps and the unserved demand (`end` when absent). A path that starts before
 * `now` is read from `now` on, but for its unserved demand. `weekTokens` puts what is left unused
 * into tokens where the unit is not: each account's weekly allowance, or null when not all known.
 */
export function pathOutlook(
  rep: SimResult,
  results: readonly SimResult[],
  views: readonly AccountView[],
  cfg: Pick<AllowanceConfig, "thresholds">,
  now: Ms,
  end: Ms,
  unit: ForecastUnit,
  until: Ms = end,
  weekTokens: ReadonlyMap<AccountId, number> | null = null
): {
  gaps: TrajectoryGap[];
  weekUnused: WeekUnused;
  accountsNeeded: { add: number; at: "week" | "5h"; pace: "long" };
  hourly: TrajectoryHourly;
} {
  const bucketOf = (at: Ms) => Math.floor((at - rep.start) / HOUR_MS);
  const gaps: TrajectoryGap[] = [];
  for (const g of rep.gaps) {
    if (g.start >= until || g.end <= now) continue;
    const from = Math.max(now, g.start);
    const open = g.end >= rep.start + rep.buckets * HOUR_MS || g.end > end;
    const to = open ? null : g.end;
    const k0 = Math.max(0, bucketOf(g.start));
    const k1 = Math.min(rep.buckets, bucketOf(open ? end : g.end));
    let hit = 0;
    for (const r of results) {
      for (let k = k0; k < Math.max(k0 + 1, k1); k++) {
        if (r.blocked[k]?.blocked) {
          hit++;
          break;
        }
      }
    }
    const hours = ((to ?? end) - from) / HOUR_MS;
    gaps.push({
      kind: g.kind,
      start: from,
      end: to,
      hours,
      probability: results.length > 0 ? hit / results.length : 0,
      level: hours >= 24 ? "critical" : "warn",
      accounts: [...new Set(g.binding.map((b) => b.account))],
    });
  }

  const weekEnd = Math.min(end, now + 168 * HOUR_MS);
  const used = new Set<AccountId>();
  for (const d of rep.decisions) {
    if (d.account !== null && d.cu > 0 && rep.start + d.k * HOUR_MS < weekEnd) used.add(d.account);
  }
  // An unread account's one window is the simulator's assumption, not allowance anyone read.
  const read = views.filter((v) => isRead(v) && !v.unread);
  let unused = 0;
  let unusedTokens = 0;
  let full = 0;
  const sizes: number[] = [];
  for (const v of read) {
    const g = v.windows.find((w) => w.key === v.governing);
    if (!g) continue;
    const size = unit === "cu" ? 1 / (v.beta[g.key]?.value ?? 1) : (v.share ?? 1);
    const mark = switchAtOf(v, g.slot, cfg.thresholds);
    const left = rep.leftoverAtReset[v.account] ?? lostAtEnd(rep, v, cfg) ?? 0;
    unused += left * size;
    unusedTokens += left * (unit === "cu" ? size : (weekTokens?.get(v.account) ?? 0));
    full += mark * size;
    sizes.push(mark * size);
  }
  sizes.sort((a, b) => a - b);
  const typical = sizes.length > 0 ? (sizes[Math.floor(sizes.length / 2)] ?? 0) : 0;
  let deficit = 0;
  for (let k = 0; k < rep.buckets && rep.start + k * HOUR_MS < until; k++)
    deficit += rep.unserved[k] ?? 0;
  const add = deficit > 0 && typical > 0 ? Math.min(20, Math.ceil(deficit / typical)) : 0;
  // Counted in shares, the pace is judged by the week: any weekly gap makes the need the week's.
  const shares = views.some((v) => v.share !== undefined);
  const weekGap = shares && rep.gaps.some((g) => g.kind === "7d" && g.start < until);
  const at = rep.gaps[0]?.kind === "5h" && !weekGap ? "5h" : "week";
  // Per hour of the horizon (at most a week): the drawn path's own decisions, and every path's
  // demand (what it served plus what it could not).
  const first = Math.max(0, bucketOf(hourStart(now)));
  const start = rep.start + first * HOUR_MS;
  const hours = Math.max(0, Math.min(rep.buckets - first, 168, Math.ceil((end - start) / HOUR_MS)));
  const served: TrajectoryHourly["served"] = Array.from({ length: hours }, () => []);
  for (const d of rep.decisions) {
    const k = d.k - first;
    if (d.account === null || d.cu <= 0 || k < 0 || k >= hours) continue;
    const parts = served[k] as { account: AccountId; amount: number }[];
    const prior = parts.find((p) => p.account === d.account);
    if (prior) prior.amount += d.cu;
    else parts.push({ account: d.account, amount: d.cu });
  }
  const demand: TrajectoryHourly["demand"] = { p10: [], p50: [], p90: [] };
  for (let k = 0; k < hours; k++) {
    const q = quantilesOf(
      results.map((r) => (r.served[first + k] ?? 0) + (r.unserved[first + k] ?? 0))
    );
    demand.p10.push(q.p10);
    demand.p50.push(q.p50);
    demand.p90.push(q.p90);
  }
  return {
    hourly: { start, served, demand },
    gaps,
    weekUnused: {
      accountsInUse: used.size,
      accounts: read.length,
      unusedShare: full > 0 ? Math.min(1, unused / full) : 0,
      unusedTokens: unit === "cu" || weekTokens !== null ? unusedTokens : null,
    },
    accountsNeeded: { add, at, pace: "long" },
  };
}

// ---------------------------------------------------------------------------
// sparkline

interface Cell {
  value: number | null;
  wide: boolean;
  block: boolean;
  reset: boolean;
}

/**
 * The trajectory in `cells` characters from the closed set `▁▂▃▄▅▆▇█▒▓┊` and
 * space: history then the forecast p50, each cell the latest point inside its
 * time slot, scaled to the largest value shown. Precedence per cell: `┊` at a
 * reset, `▓` on a projected block, `▒` on a wide band, else the level; a cell
 * with no point, or a zero value, is a space.
 */
export function sparkline(t: Trajectory, cells: number): string {
  const n = Math.max(0, Math.floor(cells));
  if (n === 0) return "";
  const points: {
    at: Ms;
    value: number;
    lo: number | null;
    hi: number | null;
    forecast: boolean;
  }[] = [
    ...t.history.map((h) => ({
      at: h.at,
      value: h.remaining,
      lo: null,
      hi: null,
      forecast: false,
    })),
    ...t.forecast
      .filter((f) => t.history.length === 0 || f.at > (t.history.at(-1)?.at ?? 0))
      .map((f) => ({ at: f.at, value: f.q.p50, lo: f.q.p10, hi: f.q.p90, forecast: true })),
  ];
  if (points.length === 0) return " ".repeat(n);
  const start = points[0]?.at ?? 0;
  const last = points[points.length - 1]?.at ?? start;
  const span = Math.max(HOUR_MS, last - start + HOUR_MS);
  const slot = (at: Ms) => Math.min(n - 1, Math.max(0, Math.floor(((at - start) / span) * n)));
  const scale = Math.max(...points.map((p) => Math.max(p.value, p.hi ?? 0)), 0);

  const grid: Cell[] = Array.from({ length: n }, () => ({
    value: null,
    wide: false,
    block: false,
    reset: false,
  }));
  for (const p of points) {
    const cell = grid[slot(p.at)];
    if (!cell) continue;
    cell.value = p.value;
    cell.wide = p.lo !== null && p.hi !== null && scale > 0 && p.hi - p.lo > WIDE_BAND * scale;
  }
  for (const b of t.blocked) {
    for (let i = slot(b.from.p50); i <= slot(Math.max(b.from.p50, b.to.p50 - 1)); i++) {
      const cell = grid[i];
      if (cell) cell.block = true;
    }
  }
  for (const r of t.resets) {
    if (r.at < start || r.at > start + span) continue;
    const cell = grid[slot(r.at)];
    if (cell) cell.reset = true;
  }

  return grid
    .map((c) => {
      if (c.reset) return "┊";
      if (c.block) return "▓";
      if (c.wide) return "▒";
      if (c.value === null || !(scale > 0) || c.value <= 0) return " ";
      const level = Math.min(LEVELS.length - 1, Math.floor((c.value / scale) * LEVELS.length));
      return LEVELS[Math.max(0, level)] ?? " ";
    })
    .join("");
}
