import { describe, expect, test } from "bun:test";
import { followTriggerDecision, heldSpentCause } from "./claude-follow-trigger.js";
import { DEFAULT_SWITCH_AT, defaultSwitchAtFor } from "./types.js";
import type { UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-05T10:00:00Z");
const H = "hhhhhhhhhhhh";
const T = "tttttttttttt";

function usage(slot: "5h" | "7d", used: number): UsageSnapshot {
  return {
    observedAt: NOW - 60_000,
    windows: [{ slot, displayId: slot, usedFraction: used, resetAt: NOW + 3_600_000 }],
  };
}

/** A served request of T, signed with claudish's stored token, while Claude Code holds H. */
function served(held: UsageSnapshot, shared: { switchAt?: number } = {}) {
  return followTriggerDecision({
    now: NOW,
    rejected: false,
    storeLease: true,
    held: { id: H, usage: held },
    shared,
    to: T,
    setting: "on",
    accounts: 2,
    state: {},
  });
}

test("the default switch-at is 99 % for every provider (1 − the whole-percent reading quantum)", () => {
  expect(DEFAULT_SWITCH_AT).toBe(0.99);
  expect(defaultSwitchAtFor("native-anthropic")).toBe(0.99);
  expect(defaultSwitchAtFor("openai-codex")).toBe(DEFAULT_SWITCH_AT);
  expect(DEFAULT_SWITCH_AT).toBe(0.99);
});

describe("a window at 99 % with no value set is spent by the switch-at, before the limit", () => {
  for (const [slot, window] of [
    ["7d", "week"],
    ["5h", "session"],
  ] as const) {
    test(`${slot}: 0.99 is the threshold cause; 0.98 is not spent`, () => {
      expect(heldSpentCause({ usage: usage(slot, 0.99) }, NOW)).toEqual({
        why: "threshold",
        window,
      });
      expect(heldSpentCause({ usage: usage(slot, 0.98) }, NOW)).toBeNull();
      // The limit itself still reads as the limit.
      expect(heldSpentCause({ usage: usage(slot, 1) }, NOW)?.why).toBe("limit");
    });

    test(`${slot}: a served request on T starts the switch at 0.99, not at 0.98`, () => {
      expect(served(usage(slot, 0.99))).toBe(true);
      expect(served(usage(slot, 0.98))).toBe(false);
    });
  }

  test("a value the user set wins, an explicit 100 % included", () => {
    expect(heldSpentCause({ usage: usage("7d", 0.99), switchAt: 1 }, NOW)).toBeNull();
    expect(served(usage("7d", 0.99), { switchAt: 1 })).toBe(false);
    expect(heldSpentCause({ usage: usage("7d", 0.95), switchAt: 0.95 }, NOW)?.why).toBe(
      "threshold"
    );
    expect(
      heldSpentCause({ usage: usage("7d", 0.99), maxUsageByWindow: { "7d": 1 } }, NOW)
    ).toBeNull();
  });
});
