/**
 * A Claude plan is named as Claude Code names it: the organization's plan
 * display name first, else the subscription type's name, else nothing.
 */
import { describe, expect, test } from "bun:test";
import { claudePlanName } from "./claude-plan.js";

describe("claudePlanName", () => {
  test("the organization's plan display name wins, as Claude <name>", () => {
    expect(claudePlanName("claude_max", "Ultra")).toBe("Claude Ultra");
    expect(claudePlanName(undefined, "Max")).toBe("Claude Max");
  });

  test("a plan display name Claude Code would reject is not shown", () => {
    expect(claudePlanName("claude_max", " Ultra")).toBe("Claude Max");
    expect(claudePlanName("claude_max", "Ultra\u001b[31m")).toBe("Claude Max");
    expect(claudePlanName("claude_max", "x".repeat(41))).toBe("Claude Max");
  });

  test("without one, the profile's organization type or the item's subscription type", () => {
    expect(claudePlanName("claude_max")).toBe("Claude Max");
    expect(claudePlanName("max")).toBe("Claude Max");
    expect(claudePlanName("claude_pro")).toBe("Claude Pro");
    expect(claudePlanName("team")).toBe("Claude Team");
    expect(claudePlanName("claude_enterprise")).toBe("Claude Enterprise");
  });

  test("no name is made up: not from a rate-limit tier, not for an unknown type", () => {
    expect(claudePlanName("default_claude_max_20x")).toBeNull();
    expect(claudePlanName("claude_ultra_plus")).toBeNull();
    expect(claudePlanName(undefined)).toBeNull();
  });
});
