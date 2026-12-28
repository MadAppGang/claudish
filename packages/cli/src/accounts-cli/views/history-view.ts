/**
 * The switch history (`auth/accounts/switch-history.ts`) as the panel's history view: accounts by
 * the panel's numbers, in the panel's order. An account the panel does not show (removed since)
 * has no lane; a switch to it has no colour.
 */

import type { HistoryView } from "../../allowance-panel/history.js";
import type { AllowanceView } from "../../allowance-panel/view.js";
import type { SwitchHistory } from "../../auth/accounts/switch-history.js";

/** `ids` are the panel's account ids in `view.accounts` order (`viewAccountIds`). */
export function historyViewOf(
  history: SwitchHistory,
  view: AllowanceView,
  ids: readonly string[]
): HistoryView {
  const numberOf = new Map<string, number>();
  view.accounts.forEach((a, i) => {
    const id = ids[i];
    if (id !== undefined) numberOf.set(id, a.number);
  });
  return {
    start: history.start,
    end: history.end,
    days: history.days,
    accounts: view.accounts.map((a) => ({ number: a.number, label: a.label ?? null })),
    served: history.served.flatMap((s) => {
      const number = numberOf.get(s.accountId);
      return number === undefined ? [] : [{ number, hour: s.hour, tokens: s.tokens }];
    }),
    switches: history.switches.map((s) => ({
      at: s.at,
      to: s.to === null ? null : (numberOf.get(s.to) ?? null),
      cause: s.cause,
    })),
    ...(view.paceShare !== undefined ? { thisMac: true } : {}),
    ...(history.unknown ? { unknown: history.unknown } : {}),
  };
}
