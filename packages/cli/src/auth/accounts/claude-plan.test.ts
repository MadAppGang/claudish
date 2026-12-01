/**
 * A Claude plan as it is shown: by rule from the stored value, never a table
 * of names. The stored value itself stays verbatim.
 */
import { describe, expect, test } from "bun:test";
import { claudePlanName } from "./claude-plan.js";

describe("claudePlanName", () => {
  test("strips claude_, capitalises, and prefixes Claude", () => {
    expect(claudePlanName("claude_max")).toBe("Claude Max");
    expect(claudePlanName("team")).toBe("Claude Team");
    expect(claudePlanName("pro")).toBe("Claude Pro");
    expect(claudePlanName("claude_enterprise")).toBe("Claude Enterprise");
  });

  test("a plan name never seen before follows the same rule", () => {
    expect(claudePlanName("claude_ultra_plus")).toBe("Claude Ultra Plus");
  });

  test("a rate-limit tier with _<n>x adds the multiplier", () => {
    expect(claudePlanName("claude_max", "default_claude_max_20x")).toBe("Claude Max 20x");
    expect(claudePlanName("max", "default_claude_max_5x")).toBe("Claude Max 5x");
    expect(claudePlanName("pro", "default_claude_ai")).toBe("Claude Pro");
    expect(claudePlanName("pro", null)).toBe("Claude Pro");
  });

  test("an already displayed name is not prefixed twice", () => {
    expect(claudePlanName("Claude Max")).toBe("Claude Max");
  });
});
