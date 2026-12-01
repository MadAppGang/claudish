/**
 * A Claude plan is shown only by the plan name saved for the account (the
 * organization's plan display name), as Claude Code names it. With none saved
 * the cell is empty: the subscription type is never turned into a name.
 */
import { describe, expect, test } from "bun:test";
import { claudePlanName } from "./claude-plan.js";

describe("claudePlanName", () => {
  test("the saved plan display name, as Claude <name>", () => {
    expect(claudePlanName("Ultra")).toBe("Claude Ultra");
    expect(claudePlanName("Max")).toBe("Claude Max");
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
});
