/**
 * An account Claude Code holds is capacity: Claude Code spends it, and a switch moves Claude
 * Code's login, not claudish's token. So the forecast counts it as a candidate, whichever login
 * item holds it, as it counts an account claudish holds. Only an account that needs a new login,
 * or whose holder is not known, stays out. Signing is a separate restriction (`pool.ts`).
 */

import { describe, expect, test } from "bun:test";
import { claudeForecastTargets } from "./allowance-service.js";

const [MINE, OTHER, CLAUDISH, LOGIN, UNKNOWN] = [
  "aaaaaaaaaaaa",
  "bbbbbbbbbbbb",
  "cccccccccccc",
  "dddddddddddd",
  "eeeeeeeeeeee",
];
const holders: Record<
  string,
  "claude-code-here" | "claude-code-elsewhere" | "claudish" | "unknown"
> = {
  [MINE]: "claude-code-here",
  [OTHER]: "claude-code-elsewhere",
  [CLAUDISH]: "claudish",
  [LOGIN]: "claudish",
  [UNKNOWN]: "unknown",
};

describe("the Claude accounts the forecast may serve from", () => {
  const r = claudeForecastTargets(Object.keys(holders), {
    holder: (id) => {
      const h = holders[id];
      return h === "claude-code-here" || h === "claude-code-elsewhere"
        ? { kind: "claude-code", here: h === "claude-code-here" }
        : { kind: h as "claudish" | "unknown" };
    },
    needsLogin: (id) => id === LOGIN,
  });

  test("Claude Code's accounts, in this item or another, and claudish's that need no login", () => {
    expect([...r.targets].sort()).toEqual([CLAUDISH, MINE, OTHER].sort());
  });

  test("the account held in this process's item is the active one", () => {
    expect(r.held).toBe(MINE);
  });

  test("one that needs a login, or whose holder is unknown, is not a candidate", () => {
    expect(r.targets.has(LOGIN)).toBe(false);
    expect(r.targets.has(UNKNOWN)).toBe(false);
  });
});
