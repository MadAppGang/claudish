/**
 * Whether the panel has what a forecast needs: Claude Code's usage read far enough (the report's
 * `burn.readTo`) and the accounts' sizes measured (`burn.sized`). While either is missing, the view
 * without its forecast: a pace or a switch time computed from use still to be read, or from no size,
 * is wrong, so none is drawn. **Pure**: no I/O, no clock.
 */

import { USAGE_READ_FRESH_MS } from "../auth/accounts/harness-usage/read-fresh.js";
import type { AllowanceView } from "./view.js";

export { USAGE_READ_FRESH_MS };

/** Is the usage unread at `now`? Never where the view does not say (Codex, an older report). */
export function usageUnread(view: AllowanceView, now: number): boolean {
  const to = view.usageReadTo;
  if (to === undefined) return false;
  return to === null || now - to > USAGE_READ_FRESH_MS;
}

/** Is there no forecast to draw at `now`: the usage unread, or the accounts' sizes not measured? */
export function forecastHeld(view: AllowanceView, now: number): boolean {
  return usageUnread(view, now) || view.usageSized === false;
}

/**
 * The view as it is drawn at `now`: itself, or while its forecast is held (forecastHeld), itself
 * with no gap, safe pace, accounts to add, takeover or other forecast, and while the usage is unread
 * no rate either. What was read of the accounts stays: their windows, refills and history,
 * `blockedNow`, `switchBlocked` and the switching rule's next account.
 */
export function drawnView(view: AllowanceView, now: number): AllowanceView {
  if (!forecastHeld(view, now)) return view;
  return {
    ...view,
    gaps: [],
    rate: usageUnread(view, now)
      ? { short: null, long: null, week: null, weekHours: null, safe: null }
      : { ...view.rate, safe: null },
    accountsNeeded: null,
    switches: null,
    forecast: [],
    takeovers: undefined,
    exhausted: undefined,
    hourly: undefined,
    weekUnused: undefined,
  };
}
