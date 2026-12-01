/**
 * A Claude plan is shown by the plan name saved for the account (the
 * organization's plan display name). With none saved, a Team or Enterprise
 * subscription is named as Claude Code names it; a Max or Pro subscription,
 * which always carries a display name, shows nothing until one is read.
 */
import { describe, expect, test } from "bun:test";
import { claudePlanName } from "./claude-plan.js";

describe("claudePlanName", () => {
  test("the saved plan display name, as it is (Ultra)", () => {
    expect(claudePlanName("Ultra")).toBe("Ultra");
    expect(claudePlanName("Max")).toBe("Max");
    expect(claudePlanName("Ultra", "claude_team")).toBe("Ultra");
  });

  test("a plan display name Claude Code would reject is not shown", () => {
    expect(claudePlanName(" Ultra")).toBeNull();
    expect(claudePlanName("Ultra\u001b[31m")).toBeNull();
    expect(claudePlanName("x".repeat(41))).toBeNull();
  });

  test("no saved plan name shows nothing", () => {
    expect(claudePlanName(undefined)).toBeNull();
    expect(claudePlanName(null)).toBeNull();
    expect(claudePlanName("")).toBeNull();
  });

  test("no display name: Team and Enterprise are named as Claude Code names them", () => {
    expect(claudePlanName(undefined, "claude_team")).toBe("Team");
    expect(claudePlanName(null, "claude_enterprise")).toBe("Enterprise");
  });

  test("no display name: Max, Pro and unknown subscriptions show nothing", () => {
    expect(claudePlanName(undefined, "claude_max")).toBeNull();
    expect(claudePlanName(undefined, "claude_pro")).toBeNull();
    expect(claudePlanName(undefined, "claude_something_new")).toBeNull();
  });
});
