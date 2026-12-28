/**
 * Whether the panel has what a forecast needs. The Claude pool's comes from the percentages its
 * accounts report (the view's `paceShare`), so it needs those read lately (`burn.reportedTo`). A
 * report without them forecasts from tokens: Claude Code's usage read far enough (`burn.readTo`) and
 * the accounts' sizes measured (`burn.sized`). While that is missing, the view without its forecast:
 * a pace or a switch time computed from use still to be read, or from no size, is wrong, so none is
 * drawn. **Pure**: no I/O, no clock.
 */

import { USAGE_READ_FRESH_MS } from "../auth/accounts/harness-usage/read-fresh.js";
import type { AllowanceView } from "./view.js";

export { USAGE_READ_FRESH_MS };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const old = (at: number | null, now: number) => at === null || now - at > USAGE_READ_FRESH_MS;

/** Is Claude Code's usage unread at `now`? Never where the view does not say (Codex, an older report). */
export function usageUnread(view: AllowanceView, now: number): boolean {
  return view.usageReadTo !== undefined && old(view.usageReadTo, now);
}

/** Are the accounts' percentages, which the forecast comes from, missing or old at `now`? */
export function percentagesUnread(view: AllowanceView, now: number): boolean {
  return view.paceShare !== undefined && old(view.percentReadAt ?? null, now);
}

/** Is there no forecast to draw at `now`? */
export function forecastHeld(view: AllowanceView, now: number): boolean {
  if (view.paceShare !== undefined) return percentagesUnread(view, now);
  return usageUnread(view, now) || view.usageSized === false;
}

/**
 * The view as it is drawn at `now`. While the usage is unread it has no rate in tokens, and beside a
 * forecast from percentages the hours since the last read are hours with no data. While its forecast
 * is held (forecastHeld) it has no gap, safe pace, pace in percent, accounts to add, takeover or
 * other forecast; held by old percentages, no share an account loses at its refill either. What was read of the accounts stays: their windows, refills and history,
 * `blockedNow`, `switchBlocked` and the switching rule's next account.
 */
export function drawnView(given: AllowanceView, now: number): AllowanceView {
  const unread = usageUnread(given, now);
  const view = unread ? withoutTokenRates(given, now) : given;
  if (!forecastHeld(given, now)) return view;
  return {
    ...view,
    gaps: [],
    rate: { ...view.rate, safe: null },
    ...(view.paceShare !== undefined
      ? { paceShare: { week: null, day: null, safe: null, hiddenUpTo: null } }
      : {}),
    ...(percentagesUnread(given, now)
      ? { accounts: view.accounts.map((a) => ({ ...a, lostShare: null, lostAt: null })) }
      : {}),
    accountsNeeded: null,
    switches: null,
    forecast: [],
    takeovers: undefined,
    exhausted: undefined,
    hourly: undefined,
    weekUnused: undefined,
  };
}

function withoutTokenRates(view: AllowanceView, now: number): AllowanceView {
  const rate = { short: null, long: null, week: null, weekHours: null, safe: null };
  if (view.paceShare === undefined) return { ...view, rate };
  const to = view.usageReadTo ?? view.pastUse?.start ?? now - 7 * DAY_MS;
  const unread = { from: Math.floor(to / HOUR_MS) * HOUR_MS, to: now };
  return { ...view, rate, unknownUse: [...(view.unknownUse ?? []), unread] };
}
