/**
 * The account the switching rule is sticky on, one function for the proxy, the
 * screen's follow and the forecast's start:
 *
 * - `state.json`'s active account while it served a claudish request within the
 *   last {@link STICKY_FRESH_MS} (`activeAt`);
 * - with an older `activeAt` (stale: Claude Code served on its own login with no
 *   claudish request), the account being spent now, else the account Claude Code
 *   holds, else the active one;
 * - with no `activeAt` (a file from before it was kept: its age is unknown, not
 *   old), the account being spent now when there is evidence, else the active one;
 * - with no active account at all, the account being spent now, else none (the
 *   rule then takes the first account under its switch-at).
 *
 * "Being spent now" is the ledger's evidence where there is a ledger
 * (`spendingNow`: the most tokens served in the last hour). The proxy has no
 * ledger on its request path and passes none; the request in hand is its
 * evidence that the held account is being spent (`held`).
 */

/** How recent `activeAt` must be for the active account to keep its place. */
export const STICKY_FRESH_MS = 60 * 60 * 1000;

export function stickyAccountOf(o: {
  active: string | null;
  activeAt: number | null;
  spending: string | null;
  held: string | null;
  now: number;
}): string | null {
  // No active account recorded: only evidence makes one sticky; without it the rule takes the
  // first account under its switch-at, as it always has.
  if (o.active === null) return o.spending;
  if (o.activeAt === null) return o.spending ?? o.active;
  if (o.now - o.activeAt <= STICKY_FRESH_MS) return o.active;
  return o.spending ?? o.held ?? o.active;
}
