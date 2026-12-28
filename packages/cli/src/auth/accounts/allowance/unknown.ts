/**
 * Hours whose use is not known, because the transcripts of their day were not all read. The shell
 * decides which they are (`AllowanceState.unknown`); every statistic leaves them out, of the
 * tokens and of the hours alike, as it leaves out an hour the pool was blocked. The tokens that
 * were read stay in the state: a part of an hour's use is no figure for the hour.
 */

import type { Ms } from "./types.js";

/** What names the hours not known: a state, or its token sources added up. */
interface UnknownHours {
  unknown?: readonly { from: Ms; to: Ms }[];
}

/** Is the hour starting at `hour` one whose use is not known? */
export function isUnknownHour(s: UnknownHours, hour: Ms): boolean {
  return (s.unknown ?? []).some((span) => hour >= span.from && hour < span.to);
}

/** The time between `from` and `to` whose use is not known. */
export function unknownMs(s: UnknownHours, from: Ms, to: Ms): number {
  let total = 0;
  for (const span of s.unknown ?? []) {
    total += Math.max(0, Math.min(to, span.to) - Math.max(from, span.from));
  }
  return total;
}
