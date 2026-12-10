/**
 * A manual switch to an account that is not the switching rule's first choice holds: the rule
 * keeps the account in use until it reaches its own threshold (5 hours or 7 days), and only then
 * moves on. Claude (the follow trigger and the live view) and Codex (the pool's selection) alike.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../../providers/keychain.js";
import type { FollowCandidate, LiveFollowFacts } from "./claude-follow.js";
import type { AccountCandidate } from "./policy.js";
import type { UsageSnapshot } from "./types.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { liveFollowStep, nextFollowTarget } = await import("./claude-follow.js");
const { followTriggerDecision } = await import("./claude-follow-trigger.js");
const { selectAccount } = await import("./policy.js");
afterAll(() => setKeychainTestDeps(null));

const NOW = 1_800_000_000_000;
/** First in config order: the rule's own first choice. */
const FIRST = "aaaaaaaaaaaa";
/** Chosen by hand: second in config order. */
const CHOSEN = "bbbbbbbbbbbb";

function windows(fiveHours: number, sevenDays: number): UsageSnapshot {
  return {
    windows: [
      { slot: "5h", displayId: "5h", usedFraction: fiveHours, resetAt: NOW + 3_600_000 },
      { slot: "7d", displayId: "7d", usedFraction: sevenDays, resetAt: NOW + 86_400_000 },
    ],
    observedAt: NOW,
  };
}

const shared = { switchAtByWindow: { "5h": 0.8, "7d": 0.9 } };

describe("Claude: after ⏎ on an account that is not the rule's first choice", () => {
  const rows = (chosen: UsageSnapshot): FollowCandidate[] => [
    { id: FIRST, holder: "claudish", enabled: true, needsReauth: false, usage: windows(0.1, 0.1) },
    { id: CHOSEN, holder: "claude-code", enabled: true, needsReauth: false, usage: chosen },
  ];
  const live = (chosen: UsageSnapshot): LiveFollowFacts => ({
    now: NOW,
    setting: "on",
    accounts: 2,
    suspended: false,
    held: { id: CHOSEN, usage: chosen },
    shared,
    target: nextFollowTarget(rows(chosen), CHOSEN, NOW, shared),
  });
  const trigger = (chosen: UsageSnapshot) =>
    followTriggerDecision({
      now: NOW,
      rejected: false,
      storeLease: true,
      held: { id: CHOSEN, usage: chosen },
      shared,
      to: FIRST,
      setting: "on",
      accounts: 2,
      state: {},
    });

  test("the rule's first choice is the other account, so a re-pick would move straight back", () => {
    expect(nextFollowTarget(rows(windows(0.3, 0.3)), CHOSEN, NOW, shared)).toBe(FIRST);
  });

  test("under its threshold neither the live view nor the follow trigger moves away from it", () => {
    for (const usage of [windows(0, 0), windows(0.79, 0.5), windows(0.5, 0.89)]) {
      expect(liveFollowStep(live(usage)).kind).toBe("wait");
      expect(trigger(usage)).toBe(false);
    }
  });

  test("at its 5-hour or 7-day threshold both move on to the next account", () => {
    for (const [usage, window] of [
      [windows(0.8, 0.5), "session"],
      [windows(0.5, 0.9), "week"],
    ] as const) {
      expect(liveFollowStep(live(usage))).toEqual({
        kind: "switch",
        from: CHOSEN,
        to: FIRST,
        why: "threshold",
        window,
      });
      expect(trigger(usage)).toBe(true);
    }
  });

  test("its own usage threshold is the one it is kept to", () => {
    const own = {
      ...live(windows(0.65, 0.2)),
      held: { id: CHOSEN, usage: windows(0.65, 0.2), maxUsageByWindow: { "5h": 0.7 } },
    };
    expect(liveFollowStep(own).kind).toBe("wait");
    const crossed = { ...own, held: { ...own.held, usage: windows(0.7, 0.2) } };
    expect(liveFollowStep(crossed)).toMatchObject({ kind: "switch", why: "maximum" });
  });
});

describe("Codex: after `switch` moved an account to the head of the priority order", () => {
  const candidate = (
    id: string,
    order: number,
    usage: UsageSnapshot,
    isActive: boolean
  ): AccountCandidate => ({
    ref: { provider: "openai-codex", id, label: id },
    order,
    enabled: true,
    usage,
    usageFailed: false,
    isActive,
  });
  const pick = (chosen: UsageSnapshot) =>
    selectAccount(
      [candidate(FIRST, 0, windows(0.1, 0.1), false), candidate(CHOSEN, 1, chosen, true)],
      { now: NOW, ...shared, priority: [CHOSEN, FIRST] }
    );

  test("the account in use is kept while it is under its threshold", () => {
    for (const usage of [windows(0, 0), windows(0.79, 0.89)]) {
      const r = pick(usage);
      expect(r.kind === "selected" && r.candidate.ref.id).toBe(CHOSEN);
      expect(r.kind === "selected" && r.reason).toBe("sticky");
    }
  });

  test("at its threshold the first account under its own takes over", () => {
    for (const usage of [windows(0.8, 0.1), windows(0.1, 0.9)]) {
      const r = pick(usage);
      expect(r.kind === "selected" && r.candidate.ref.id).toBe(FIRST);
    }
  });
});
