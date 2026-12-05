/**
 * The Claude Code facts check on npm's `latest`: which mismatches alert, the exit code they map
 * to, and the report the nightly part reads. No network, no Claude Code binary.
 */
import { describe, expect, test } from "bun:test";
import type { ClaudeCodeFactMismatch } from "../packages/cli/src/auth/claude-code-facts-check.js";
import {
  ALERTING_GROUPS,
  alertingMismatches,
  factsExitCode,
  factsReport,
  mismatchLine,
} from "./claude-facts-latest.ts";

const of = (group: ClaudeCodeFactMismatch["group"], name = `${group} fact`) => ({
  group,
  name,
  expected: `${name} text`,
});

describe("alertingMismatches", () => {
  test("keeps login, item, locks and account; drops usage", () => {
    const all = [of("login"), of("usage"), of("item"), of("locks"), of("account")];
    expect(alertingMismatches(all).map((m) => m.group)).toEqual([
      "login",
      "item",
      "locks",
      "account",
    ]);
    expect([...ALERTING_GROUPS].sort()).toEqual(["account", "item", "locks", "login"]);
  });

  test("usage alone alerts on nothing", () => {
    expect(alertingMismatches([of("usage"), of("usage", "another")])).toEqual([]);
  });
});

describe("factsExitCode", () => {
  test("0 with no mismatch", () => {
    expect(factsExitCode([])).toBe(0);
  });

  test("0 when every mismatch is usage", () => {
    expect(factsExitCode([of("usage"), of("usage", "b")])).toBe(0);
  });

  test("1 when any mismatch is in an alerting group", () => {
    for (const group of ["login", "item", "locks", "account"] as const) {
      expect(factsExitCode([of("usage"), of(group)])).toBe(1);
    }
  });
});

describe("the report", () => {
  test("each mismatch line is the one recheck-claude-facts prints", () => {
    expect(mismatchLine({ group: "item", name: "service name", expected: "Claude Code" })).toBe(
      "MISMATCH item: service name (expected Claude Code)"
    );
  });

  test("names the version, the exit code and only the alerting lines", () => {
    const mismatches = [of("usage"), of("locks")];
    expect(factsReport("2.1.400", mismatches)).toEqual({
      version: "2.1.400",
      code: 1,
      mismatches,
      alerting: ["MISMATCH locks: locks fact (expected locks fact text)"],
    });
    expect(factsReport("2.1.337", [of("usage")])).toMatchObject({ code: 0, alerting: [] });
  });
});
