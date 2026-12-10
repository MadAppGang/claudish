import { describe, expect, test } from "bun:test";
import { warnReport } from "../../allowance-panel/test-views.js";
import { viewOfReport } from "../../allowance-panel/view-of-report.js";
import { allowanceReportSchema } from "./allowance-report-schema.js";
import { claudePlanGroup } from "./claude-plan-group.js";

describe("the plan group of a Claude account", () => {
  test("rateLimitTier first, else planName, as a pattern-checked key", () => {
    expect(claudePlanGroup({ rateLimitTier: "default_claude_max_20x", planName: "Max" })).toBe(
      "default_claude_max_20x"
    );
    expect(claudePlanGroup({ planName: "Team" })).toBe("team");
    expect(claudePlanGroup({ planName: "Claude Ultra" })).toBe("claude-ultra");
    expect(claudePlanGroup({ planName: "<script>" })).toBeNull();
    expect(claudePlanGroup({})).toBeNull();
    expect(claudePlanGroup(undefined)).toBeNull();
  });
});

test("the report names how each account is sized, and the panel view carries it", () => {
  const report = warnReport();
  const [first, ...rest] = report.accounts;
  const sized = { ...report, accounts: [{ ...first!, sizing: "assumed" as const }, ...rest] };
  expect(allowanceReportSchema.safeParse(sized).success).toBe(true);
  const wrong = { ...report, accounts: [{ ...first!, sizing: "guess" }, ...rest] };
  expect(allowanceReportSchema.safeParse(wrong).success).toBe(false);
  const view = viewOfReport(sized, { vendor: "Claude" });
  expect(view.accounts[0]!.sizing).toBe("assumed");
  expect(view.accounts[1]!.sizing).toBeUndefined();
});
