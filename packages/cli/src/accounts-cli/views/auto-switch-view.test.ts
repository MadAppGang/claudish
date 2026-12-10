import { expect, test } from "bun:test";
import { warnReport } from "../../allowance-panel/test-views.js";
import { switchAtOptionsOf } from "../../auth/accounts/switch-at-view.js";
import { autoSwitchViewOf, viewAccountIds } from "./auto-switch-view.js";

test("the pool's values in force and each account's own values only reach the view", () => {
  const report = warnReport();
  const [first, second] = report.accounts.map((a) => a.id);
  const view = autoSwitchViewOf(report, {
    nextAccountId: second ?? null,
    switchAt: switchAtOptionsOf({ switchAt: 0.9, switchAtByWindow: { "5h": 0.7 } }, [
      { id: first as string },
      { id: second as string, maxUsageByWindow: { "7d": 0.6 } },
    ]),
  });
  expect(view.vendor).toBe("Claude");
  expect(view.nextAccount).toBe(2);
  // The view names windows as the panel does: 5h and week.
  expect(view.switchAt?.pool).toEqual({ "5h": 0.7, week: 0.9 });
  // Accounts are keyed by their panel number, not their id.
  expect(view.switchAt?.accounts).toEqual({ 2: { week: 0.6 } });
});

test("no pool value gives the default switch-at of 99% for both windows", () => {
  const view = autoSwitchViewOf(warnReport(), {
    nextAccountId: null,
    switchAt: switchAtOptionsOf({}, []),
  });
  expect(view.switchAt?.pool).toEqual({ "5h": 0.99, week: 0.99 });
  expect(view.nextAccount).toBeNull();
});

test("the view's account ids follow its priority order", () => {
  const report = warnReport();
  const [a, b] = report.accounts;
  Object.assign(a!, { priority: 2 });
  Object.assign(b!, { priority: 1 });
  const view = autoSwitchViewOf(report, {
    nextAccountId: null,
    switchAt: switchAtOptionsOf({}, []),
  });
  expect(viewAccountIds(report, view)).toEqual([b!.id, a!.id]);
});
