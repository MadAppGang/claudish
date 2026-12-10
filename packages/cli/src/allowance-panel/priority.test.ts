/**
 * Priority fill on the panel: the accounts in the order the rule uses them (\`accounts[].priority\`),
 * each with the tokens per week it was measured to give (\`weeklyTokens\`, the WEEKLY column of LEFT
 * NOW), and the run's accounts needed this week carried on the view.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { FORECAST_TEXT, leftNowLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

describe("the view of a priority report", () => {
  test("accounts in priority order, numbers kept; weekly tokens, unused days and the pin carried", () => {
    const report = warnReport();
    const [a, b] = report.accounts;
    Object.assign(a!, { priority: 2, weeklyTokens: 1_200_000_000, unusedDays: 0 });
    Object.assign(b!, {
      priority: 1,
      weeklyTokens: 2_400_000_000,
      unusedDays: 15,
      priorityPinned: true,
    });
    Object.assign(a!, { priorityPinned: true });
    const view = viewOfReport(report, { vendor: "Claude" });
    expect(view.accounts.map((x) => x.number)).toEqual([
      2,
      1,
      ...view.accounts.slice(2).map((x) => x.number),
    ]);
    expect(view.accounts[0]).toMatchObject({
      weeklyTokens: 2_400_000_000,
      unusedDays: 15,
      priority: 1,
    });
    expect(view.priorityPinned).toBe(true);
  });

  test("no priority sent: the report's own order", () => {
    const view = viewOfReport(warnReport(), { vendor: "Claude" });
    const numbers = view.accounts.map((x) => x.number);
    expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
    expect(view.priorityPinned).toBeUndefined();
  });
});

describe("LEFT NOW's USED/WK column", () => {
  test("each account's tokens used in the last 7 days, headed USED/WK, not its allowance", () => {
    const view = eightAccountView();
    view.accounts[0]!.weeklyTokens = 9_000_000_000;
    view.accounts[0]!.usedTokensWeek = 2_400_000_000;
    view.accounts[1]!.usedTokensWeek = 350_000_000;
    view.accounts[2]!.usedTokensWeek = 0;
    const lines = leftNowLines(view, GOLDEN_NOW, c, 220).map(textOf);
    expect(FORECAST_TEXT.usedWeek).toBe("USED/WK");
    expect(lines[0]).toContain(FORECAST_TEXT.usedWeek);
    expect(lines.join("\n")).not.toContain("9.0G");
    expect(lines[1]).toContain("2.4G");
    expect(lines[2]).toContain("350.0M");
  });

  test("no used counts: no column, even with measured allowances", () => {
    const view = eightAccountView();
    view.accounts[0]!.weeklyTokens = 2_400_000_000;
    expect(textOf(leftNowLines(view, GOLDEN_NOW, c, 220)[0]!)).not.toContain(
      FORECAST_TEXT.usedWeek
    );
  });
});
