/**
 * The by-hour index `contributions` reads instead of scanning. **Pure**.
 *
 * Built once per call from the model's state (it does not care where the
 * ledger was read from):
 *
 * - per account, the cumulative cu of its `served` list (ascending `at`), so
 *   the cu served in (t0, t1] is two binary searches and a subtraction;
 * - per account, the session cells (`SessionTrack.hours`) on it, sorted by
 *   hour, so a span visits only the cells whose hour overlaps it.
 *
 * Each answer is the one the direct scans gave, to float rounding.
 */

import { tokenUse } from "./token-sources.js";
import type { AccountId, AllowanceState, Ms, SessionKey } from "./types.js";

const HOUR_MS = 3_600_000;
const EPS = 1e-12;

interface Served {
  times: Ms[];
  /** cum[i] = Σ cu of the first i entries. */
  cum: number[];
}

interface Cell {
  hour: Ms;
  session: SessionKey;
  cu: number;
}

export interface ServedIndex {
  /** cu the account served in (t0, t1]. */
  servedIn(account: AccountId, t0: Ms, t1: Ms): number;
  /**
   * Each session's cu on `account` in (t0, t1]: a session's share of each hour (its cell over
   * the hour's served cu) applied to the hour's served cu inside the span.
   */
  sessionsIn(account: AccountId, t0: Ms, t1: Ms): Map<SessionKey, number>;
}

/** Entries with `at ≤ t`: the first index whose time is greater than `t`. */
function upTo(times: readonly Ms[], t: Ms): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((times[mid] ?? 0) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The first cell whose hour is at least `hour`. */
function firstCellFrom(cells: readonly Cell[], hour: Ms): number {
  let lo = 0;
  let hi = cells.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((cells[mid]?.hour ?? 0) < hour) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function servedIndexOf(s: AllowanceState): ServedIndex {
  const served = new Map<AccountId, Served>();
  for (const [id, list] of Object.entries(tokenUse(s).served)) {
    const times: Ms[] = [];
    const cum: number[] = [0];
    for (const x of list) {
      times.push(x.at);
      cum.push((cum[cum.length - 1] ?? 0) + x.cu);
    }
    served.set(id, { times, cum });
  }
  const cells = new Map<AccountId, Cell[]>();
  for (const [session, track] of Object.entries(s.sessions)) {
    for (const cell of track.hours) {
      let list = cells.get(cell.account);
      if (!list) {
        list = [];
        cells.set(cell.account, list);
      }
      list.push({ hour: cell.hour, session, cu: cell.cu });
    }
  }
  for (const list of cells.values()) list.sort((a, b) => a.hour - b.hour);

  const servedIn = (account: AccountId, t0: Ms, t1: Ms): number => {
    const x = served.get(account);
    if (!x || t1 <= t0) return 0;
    return (x.cum[upTo(x.times, t1)] ?? 0) - (x.cum[upTo(x.times, t0)] ?? 0);
  };

  return {
    servedIn,
    sessionsIn(account, t0, t1) {
      const out = new Map<SessionKey, number>();
      const list = cells.get(account);
      if (!list) return out;
      const totals = new Map<Ms, number>();
      // A cell overlaps (t0, t1] when hour + 1h > t0 and hour ≤ t1.
      for (let i = firstCellFrom(list, t0 - HOUR_MS + 1); i < list.length; i++) {
        const cell = list[i] as Cell;
        if (cell.hour > t1) break;
        let total = totals.get(cell.hour);
        if (total === undefined) {
          total = servedIn(account, cell.hour - 1, cell.hour + HOUR_MS - 1);
          totals.set(cell.hour, total);
        }
        if (!(total > 0)) continue;
        const inside = servedIn(
          account,
          Math.max(t0, cell.hour - 1),
          Math.min(t1, cell.hour + HOUR_MS - 1)
        );
        const cu = (cell.cu / total) * inside;
        if (cu > EPS) out.set(cell.session, (out.get(cell.session) ?? 0) + cu);
      }
      return out;
    },
  };
}
