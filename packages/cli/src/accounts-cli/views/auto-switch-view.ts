/**
 * The auto-switch screen's allowance view: the Claude pool's report as the
 * forecast panel reads it (`viewOfReport`), with the follow's next account and
 * the switch-at values the screen edits. Pure.
 *
 * The switch-at values arrive as data, resolved by the switching rule in the
 * backend: the pool's values in force for each window, and an account's own
 * values only, so the panel draws a value that follows all accounts dim and an
 * account's own value bold. This file imports no switching module.
 */

import { viewAccountIds, viewOfReport } from "../../allowance-panel/view-of-report.js";

export { viewAccountIds };
import type { AllowanceView } from "../../allowance-panel/view.js";
import type { AllowanceReport } from "../../auth/accounts/allowance-report-schema.js";

export function autoSwitchViewOf(
  report: AllowanceReport,
  o: {
    /** The account the follow would switch to next; null when there is none. */
    nextAccountId: string | null;
    /**
     * The switch-at values by window key (`5h`, `7d`): the pool's in force, and each account's
     * own values only, by account id.
     */
    switchAt: { pool: Record<string, number>; accounts: Record<string, Record<string, number>> };
  }
): AllowanceView {
  return viewOfReport(report, {
    vendor: "Claude",
    nextAccountId: o.nextAccountId,
    switchAt: o.switchAt,
  });
}
