/**
 * Whether Claude Code's usage is read far enough for a forecast (the report's `burn.readTo`), and
 * the view without its forecast while it is not: a rate, a pace or a switch time computed from use
 * that is still to be read is wrong, so none is drawn. **Pure**: no I/O, no clock.
 */

import type { AllowanceView } from "./view.js";

/** Usage read up to a time further back than this is unread. */
export const USAGE_READ_FRESH_MS = 600_000;

/** Is the usage unread at `now`? Never where the view does not say (Codex, an older report). */
export function usageUnread(view: AllowanceView, now: number): boolean {
  const to = view.usageReadTo;
  if (to === undefined) return false;
  return to === null || now - to > USAGE_READ_FRESH_MS;
}

/**
 * The view as it is drawn at `now`: itself, or while the usage is unread, itself with no gap, rate,
 * safe pace, accounts to add, takeover or other forecast. What was read of the accounts stays: their
 * windows, refills and history, `blockedNow` and `switchBlocked`.
 */
export function drawnView(view: AllowanceView, now: number): AllowanceView {
  if (!usageUnread(view, now)) return view;
  return {
    ...view,
    gaps: [],
    rate: { short: null, long: null, week: null, weekHours: null, safe: null },
    accountsNeeded: null,
    switches: null,
    forecast: [],
    takeovers: undefined,
    exhausted: undefined,
    hourly: undefined,
    weekUnused: undefined,
  };
}
