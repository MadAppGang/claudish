/**
 * What the accounts' own percentages say was used, on every device. A vendor reports each
 * account's weekly window as the share used, whichever machine used it, while a ledger holds one
 * machine's tokens only. **Pure**.
 *
 * - `reportedUse`: one account's use in a span, from its weekly readings.
 * - `relativeSizes`: how large each plan's weekly allowance is against the largest one, measured.
 * - `reportedRates`: the pool's use per hour over the last week and day, in weekly allowances of
 *   the largest plan.
 * - `reportedDays`: the pool's use of each past day beside what the days before it were like.
 */

import { governingKey, liveTracks } from "./calibrate.js";
import { median } from "./capacity.js";
import { USAGE_READ_FRESH_MS, WEEKLY_ONLY_UNREAD_MS } from "./constants.js";
import type {
  AccountId,
  AccountTrack,
  AccountView,
  AllowanceState,
  Ms,
  ReadingPoint,
} from "./types.js";
import { weeklyAllowance } from "./weekly.js";

const HOUR_MS = 3_600_000;
const WEEK_H = 168;
const DAY_H = 24;
const MINUTE_MS = 60_000;
const WEEK_MINUTES = WEEK_H * 60;
const EPS = 1e-9;

/**
 * Readings whose reset times agree within this are of one window. A vendor's reset time moves by
 * seconds between answers, and a new window's reset is days away from the last one's.
 */
const SAME_WINDOW_MS = 2 * HOUR_MS;

/** Under these covered hours a rate is a few turns' mean: half an hour of work reads as a week's pace. */
const WEEK_MIN_H = 24;
const DAY_MIN_H = 6;

const DAY_MS = DAY_H * HOUR_MS;
/** `reportedDays`: how many days back, and how many days of readings a day is judged by. */
const DAYS_JUDGED = 28;
const DAYS_BEFORE = { min: 2, max: 7 };

export interface ReportedUse {
  /** How much of the account's weekly allowance was used, in accounts: over 1 across a refill. */
  used: number;
  /** The most that was used besides, in time nobody saw. */
  hiddenUpTo: number;
}

/** One weekly window as it was read: the highest value so far, and when it was last read at it. */
interface ReadWindow {
  start: Ms;
  resetAt: Ms;
  high: number;
  highAt: Ms;
  /** The last reading of any value. */
  lastAt: Ms;
}

/** The part of [a, b] inside [from, to], 0..1; a moment counts whole where it lies inside. */
function shareInside(a: Ms, b: Ms, from: Ms, to: Ms): number {
  if (b <= a) return a >= from && a <= to ? 1 : 0;
  return Math.max(0, Math.min(b, to) - Math.max(a, from)) / (b - a);
}

/** The window a reading belongs to; a reading that names no reset is of the window open then. */
function windowOf(
  windows: readonly ReadWindow[],
  r: Pick<ReadingPoint, "at" | "resetAt">
): ReadWindow | undefined {
  const { resetAt } = r;
  return resetAt === null
    ? windows.findLast((w) => w.start <= r.at && r.at < w.resetAt)
    : windows.findLast((w) => Math.abs(w.resetAt - resetAt) <= SAME_WINDOW_MS);
}

/** How long an account may go unread before that time counts as hidden use (`freshFor`). */
interface Fresh {
  /** At the end of a window that is over. */
  ended: Ms;
  /** Since the last reading, up to now: as long as `ended`, or without end for one turned off. */
  open: Ms;
}

/**
 * How much of one account's weekly allowance was used in [from, to], from its weekly window's
 * `readings` (ascending), each window `lengthMs` long. A window starts at its reset time minus
 * its length with nothing used, and ends at its reset, or where the next one starts.
 *
 * - Only a rise above the window's highest value so far is use. A lower later reading is an old
 *   answer, not a refund: it is no use, and the next rise is still spread from the highest value's
 *   own reading. It does say that the window was read then, so the unseen time starts after it.
 * - A rise is spread evenly over the time since the highest value was last read (since the window's
 *   start for its first reading), and only the part inside [from, to] counts.
 * - What was used after the last reading of a window that has ended is not known. It is never in
 *   `used`; `hiddenUpTo` is the most it can be: what was left at that reading, for the part of the
 *   unseen time inside [from, to]. An end unseen for `fresh.ended` or less hides nothing.
 * - So it is with the time since the last reading once that is over `fresh.open` ago (`freshFor`):
 *   what was left in the window open then, and a whole allowance for each window that may have
 *   opened since. A later reading of the open window says what was used, and nothing of it is
 *   hidden any more. A late answer for an earlier window is no reading of the open one.
 */
export function reportedUse(
  readings: readonly ReadingPoint[],
  lengthMs: Ms,
  from: Ms,
  to: Ms,
  now: Ms,
  fresh: Fresh = { ended: 0, open: Number.POSITIVE_INFINITY }
): ReportedUse {
  const windows: ReadWindow[] = [];
  let used = 0;
  /** When the window open then was last read. */
  let readAt: Ms | null = null;
  for (const r of readings) {
    if (r.at > now || !Number.isFinite(r.usedFraction)) continue;
    let w = windowOf(windows, r);
    if (!w) {
      if (r.resetAt === null) {
        readAt = r.at;
        continue;
      }
      const start = r.resetAt - lengthMs;
      w = { start, resetAt: r.resetAt, high: 0, highAt: start, lastAt: start };
      windows.push(w);
    }
    // An answer for a window that had reset, or before the newest one known, says nothing of the
    // window open then.
    const newest = Math.max(...windows.map(({ resetAt }) => resetAt));
    if (r.resetAt === null || (r.resetAt > r.at && w.resetAt === newest)) readAt = r.at;
    // An answer read just after the reset, or before the start, is of the window all the same.
    const at = Math.min(w.resetAt, Math.max(w.start, r.at));
    w.lastAt = Math.max(w.lastAt, at);
    const rise = r.usedFraction - w.high;
    if (rise < 0) continue;
    if (rise > 0) used += rise * shareInside(w.highAt, at, from, to);
    w.high = r.usedFraction;
    w.highAt = Math.max(w.highAt, at);
  }

  let hiddenUpTo = 0;
  windows.sort((a, b) => a.resetAt - b.resetAt);
  windows.forEach((w, i) => {
    const end = Math.max(w.lastAt, Math.min(w.resetAt, windows[i + 1]?.start ?? w.resetAt));
    if (end > now || end - w.lastAt <= fresh.ended) return;
    hiddenUpTo += Math.max(0, 1 - w.high) * shareInside(w.lastAt, end, from, to);
  });
  const last = windows.at(-1);
  readAt ??= last?.lastAt ?? now;
  if (now - readAt > fresh.open) {
    if (last && last.resetAt > now)
      hiddenUpTo += Math.max(0, 1 - last.high) * shareInside(last.lastAt, now, from, to);
    let start = Math.max(readAt, last?.resetAt ?? readAt);
    for (; start < now; start += lengthMs)
      hiddenUpTo += shareInside(start, Math.min(start + lengthMs, now), from, to);
  }
  return { used, hiddenUpTo };
}

/** An account's own measured weekly size, in tokens; null when borrowed, assumed or not known. */
function measuredWeekly(view: AccountView): number | null {
  if (view.sizing === "peer" || view.sizing === "assumed") return null;
  const quality = view.governing === null ? undefined : view.beta[view.governing]?.quality;
  if (quality !== "calibrated" && quality !== "coarse") return null;
  return weeklyAllowance(view)?.weekly ?? null;
}

/**
 * Each account's weekly allowance against the largest plan's, 0..1, by plan group: the accounts of
 * one group share a size, the median of their own measured ones. No size ratio is ever written
 * down: a group nobody measured, a plan not known, and every account while fewer than two groups
 * are measured are 1.
 */
export function relativeSizes(
  views: readonly AccountView[],
  groups: Readonly<Record<AccountId, string | null>>
): Record<AccountId, number> {
  const measured = new Map<string, number[]>();
  for (const v of views) {
    const group = groups[v.account] ?? null;
    const weekly = measuredWeekly(v);
    if (group === null || weekly === null) continue;
    measured.set(group, [...(measured.get(group) ?? []), weekly]);
  }
  const sizes = new Map([...measured].map(([group, all]) => [group, median(all) ?? 0]));
  const largest = Math.max(0, ...sizes.values());
  const sizeOf = (group: string | null) => {
    const own = group === null ? undefined : sizes.get(group);
    if (own === undefined || sizes.size < 2 || !(largest > 0)) return 1;
    return Math.min(1, own / largest);
  };
  return Object.fromEntries(views.map((v) => [v.account, sizeOf(groups[v.account] ?? null)]));
}

export interface ReportedRates {
  /**
   * The pool's use per hour over the last 168 and 24 hours, in weekly allowances of the largest
   * plan; null while too few hours are covered.
   */
  week: number | null;
  day: number | null;
  /** The covered hours of each span: from the first weekly reading of any account, or its start. */
  weekHours: number;
  dayHours: number;
  /** The most the week may have used besides (`reportedUse`), in the same allowances. */
  hiddenUpTo: number;
}

/** An account's weekly readings, oldest first; none while its longest window is another length. */
function weeklyReadings(s: AllowanceState, account: AccountId): readonly ReadingPoint[] {
  const track = s.accounts[account];
  const key = track ? governingKey(track) : null;
  const window = key === null ? undefined : track?.windows[key];
  return window?.lengthMinutes === WEEK_MINUTES ? window.readings : [];
}

/** Every account's weekly readings and size, and the time of the first reading (Infinity: none). */
interface PoolReadings {
  accounts: { size: number; fresh: Fresh; readings: readonly ReadingPoint[] }[];
  first: Ms;
}

/**
 * How long an account may go unread before that time counts as hidden use: the length of its
 * shortest live window under a week, which limits what a pause that short can hide, and at least
 * USAGE_READ_FRESH_MS; WEEKLY_ONLY_UNREAD_MS for one with no such window. An account turned off is
 * not read any more: its silence since the last reading says nothing about its use.
 */
function freshFor(track: AccountTrack | undefined): Fresh {
  const shorter = (track ? liveTracks(track) : []).flatMap(({ lengthMinutes }) =>
    lengthMinutes !== null && lengthMinutes < WEEK_MINUTES ? [lengthMinutes * MINUTE_MS] : []
  );
  const ended =
    shorter.length === 0
      ? WEEKLY_ONLY_UNREAD_MS
      : Math.max(USAGE_READ_FRESH_MS, Math.min(...shorter));
  return { ended, open: track?.enabled ? ended : Number.POSITIVE_INFINITY };
}

function poolReadings(s: AllowanceState, sizes: Readonly<Record<AccountId, number>>): PoolReadings {
  const accounts = Object.keys(s.accounts).map((id) => ({
    size: sizes[id] ?? 1,
    fresh: freshFor(s.accounts[id]),
    readings: weeklyReadings(s, id),
  }));
  let first = Number.POSITIVE_INFINITY;
  for (const { readings } of accounts) first = Math.min(first, readings[0]?.at ?? first);
  return { accounts, first };
}

/** The pool's `reportedUse` in [from, to], each account's share times its size. */
function poolUse(pool: PoolReadings, from: Ms, to: Ms, now: Ms): ReportedUse {
  let used = 0;
  let hiddenUpTo = 0;
  for (const { size, fresh, readings } of pool.accounts) {
    const u = reportedUse(readings, WEEK_MINUTES * MINUTE_MS, from, to, now, fresh);
    used += size * u.used;
    hiddenUpTo += size * u.hiddenUpTo;
  }
  return { used, hiddenUpTo };
}

/**
 * The pool's use per hour as its accounts' percentages report it, every device's use in it. Each
 * account's share counts times its size (`relativeSizes`; 1 where `sizes` names none). A disabled
 * account of the state counts too: what it used was used. Hours whose transcripts were not read
 * change nothing here.
 */
export function reportedRates(
  s: AllowanceState,
  now: Ms,
  sizes: Readonly<Record<AccountId, number>>
): ReportedRates {
  const pool = poolReadings(s, sizes);
  const over = (spanH: number) => {
    const from = Math.max(pool.first, now - spanH * HOUR_MS);
    const hours = Math.max(0, (now - from) / HOUR_MS);
    return { ...poolUse(pool, from, now, now), hours };
  };
  if (!(pool.first <= now))
    return { week: null, day: null, weekHours: 0, dayHours: 0, hiddenUpTo: 0 };
  const week = over(WEEK_H);
  const day = over(DAY_H);
  return {
    week: week.hours >= WEEK_MIN_H - EPS ? week.used / week.hours : null,
    day: day.hours >= DAY_MIN_H - EPS ? day.used / day.hours : null,
    weekHours: week.hours,
    dayHours: day.hours,
    hiddenUpTo: week.hiddenUpTo,
  };
}

export interface ReportedDay {
  /** The pool's use in the 24 hours, in weekly allowances of the largest plan. */
  used: number;
  /** Its mean use per day over the up to 7 days just before them. */
  before: number;
}

/**
 * The whole days (24 h each) going back from `to`, newest first: what each used, and what the days
 * before it used. At most 28, ending at the first with under 2 days of readings before it: a level
 * read over less is no forecast to judge a day by.
 */
export function reportedDays(
  s: AllowanceState,
  to: Ms,
  now: Ms,
  sizes: Readonly<Record<AccountId, number>>
): ReportedDay[] {
  const pool = poolReadings(s, sizes);
  const days: ReportedDay[] = [];
  for (let start = to - DAY_MS; days.length < DAYS_JUDGED; start -= DAY_MS) {
    const from = Math.max(pool.first, start - DAYS_BEFORE.max * DAY_MS);
    const known = (start - from) / DAY_MS;
    if (!(known >= DAYS_BEFORE.min - EPS)) break;
    days.push({
      used: poolUse(pool, start, start + DAY_MS, now).used,
      before: poolUse(pool, from, start, now).used / known,
    });
  }
  return days;
}
