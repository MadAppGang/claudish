/**
 * The switching order, one rule for the proxy, the follow (screen and child), the proxy's trigger
 * and the forecast: among the accounts that can serve, the one whose weekly window refills soonest
 * first; refills within REFILL_TIE_MS of each other are a tie, broken by the pinned or measured
 * priority order. An account with no weekly reset known goes after every one with one. An account
 * that cannot serve is skipped as before, and a return to another account happens only to one
 * ahead in this same order, never away from the user's pick.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, describe, expect, test } = await import("bun:test");
const { REFILL_TIE_MS, ranksAhead, selectAccount } = await import("./policy.js");
const { followDecision, nextFollowTarget } = await import("./claude-follow.js");
const { followTriggerDecision } = await import("./claude-follow-trigger.js");
const { sticky } = await import("./allowance/strategies/sticky.js");
type AccountCandidate = import("./policy.js").AccountCandidate;
type UsageSnapshot = import("./types.js").UsageSnapshot;
type FollowFacts = import("./claude-follow.js").FollowFacts;

afterAll(() => setKeychainTestDeps(null));

const NOW = Date.parse("2026-12-09T23:46:52Z");
const HOUR = 3_600_000;
const H = "hhhhhhhhhhhh";
const T = "tttttttttttt";
const L = "llllllllllll";

/** A weekly window `used` full that refills `inHours` from now; null: no weekly reading. */
const week = (used: number, inHours: number | null): UsageSnapshot => ({
  observedAt: NOW,
  windows:
    inHours === null
      ? []
      : [
          {
            slot: "7d",
            displayId: "7d",
            usedFraction: used,
            resetAt: NOW + inHours * HOUR,
            lengthMinutes: 7 * 1440,
          },
        ],
});

function candidate(
  id: string,
  order: number,
  usage: UsageSnapshot,
  active = false
): AccountCandidate {
  return {
    ref: { provider: "native-anthropic", id, label: id },
    order,
    enabled: true,
    usage,
    usageFailed: false,
    isActive: active,
  };
}

const pick = (candidates: AccountCandidate[], priority: string[]) => {
  const result = selectAccount(candidates, { now: NOW, priority, stayWhenAllOver: true });
  return result.kind === "selected" ? result.candidate.ref.id : null;
};

describe("the order among accounts that can serve", () => {
  test("the account that refills soonest goes first, ahead of the pinned order", () => {
    // H first in the order, 97 % left until a refill in 4.5 days; T 39 % left, refills in 23 h.
    const candidates = [candidate(H, 0, week(0.03, 110), true), candidate(T, 1, week(0.61, 23))];
    expect(pick(candidates, [H, T])).toBe(T);
  });

  test("refills within the tie are a tie: the priority order decides, both ways", () => {
    expect(REFILL_TIE_MS).toBe(HOUR);
    // Readings of the same hourly refill differ by milliseconds: never a reason to switch.
    const a = week(0.5, 23);
    const b = {
      ...week(0.5, 23),
      windows: [{ ...(week(0.5, 23).windows[0] as object), resetAt: NOW + 23 * HOUR - 200 }],
    } as UsageSnapshot;
    expect(pick([candidate(H, 0, a), candidate(T, 1, b)], [H, T])).toBe(H);
    expect(pick([candidate(H, 0, a), candidate(T, 1, b)], [T, H])).toBe(T);
  });

  test("an account spent at its threshold is skipped, however soon it refills", () => {
    const candidates = [candidate(T, 0, week(0.995, 2)), candidate(H, 1, week(0.2, 100))];
    expect(pick(candidates, [T, H])).toBe(H);
  });

  test("no weekly reading goes after every account with a refill time", () => {
    const candidates = [candidate(L, 0, week(0, null)), candidate(H, 1, week(0.2, 150))];
    expect(pick(candidates, [L, H])).toBe(H);
  });

  test("ranksAhead is the same order", () => {
    const soon = { id: T, usage: week(0.6, 23) };
    const late = { id: H, usage: week(0.1, 110) };
    expect(ranksAhead(soon, late, [H, T], NOW)).toBe(true);
    expect(ranksAhead(late, soon, [H, T], NOW)).toBe(false);
    expect(
      ranksAhead({ id: T, usage: week(0.5, 23) }, { id: H, usage: week(0.5, 23) }, [T, H], NOW)
    ).toBe(true);
  });
});

describe("the follow, the child, the trigger and the forecast use it", () => {
  const rows = [
    {
      id: H,
      holder: "claude-code" as const,
      enabled: true,
      needsReauth: false,
      usage: week(0.03, 110),
    },
    {
      id: T,
      holder: "claudish" as const,
      enabled: true,
      needsReauth: false,
      usage: week(0.61, 23),
    },
  ];

  test("where the rule wants the login: the sooner refill, the held account kept a candidate", () => {
    expect(nextFollowTarget(rows, H, NOW, {}, [H, T], H, undefined, true)).toBe(T);
  });

  const facts = (
    priority: string[],
    heldUsage: UsageSnapshot,
    targetUsage: UsageSnapshot
  ): FollowFacts => ({
    now: NOW,
    follow: undefined,
    accounts: 2,
    noticeAccepted: true,
    item: { expected: "key", actual: "key" },
    state: { readable: true, handoffOpen: false },
    from: H,
    held: { id: H, usage: heldUsage },
    target: {
      id: T,
      holder: "claudish",
      enabled: true,
      needsReauth: false,
      overThreshold: false,
      usage: targetUsage,
    },
    claimLive: false,
    priority,
  });

  test("the child returns to a sooner refill below the held one in the pinned order", () => {
    expect(followDecision(facts([H, T], week(0.03, 110), week(0.61, 23)))).toEqual({
      kind: "follow",
    });
  });

  test("the child never returns to a later refill, even one above the held one in the order", () => {
    expect(followDecision(facts([T, H], week(0.61, 23), week(0.03, 110))).kind).toBe("skip");
  });

  test("the proxy's trigger follows the same order", () => {
    const trigger = (held: UsageSnapshot, to: UsageSnapshot, priority: string[]) =>
      followTriggerDecision({
        now: NOW,
        rejected: false,
        storeLease: true,
        held: { id: H, usage: held },
        to: T,
        toUsage: to,
        setting: "on",
        accounts: 2,
        state: {},
        priority,
      });
    expect(trigger(week(0.03, 110), week(0.61, 23), [H, T])).toBe(true);
    expect(trigger(week(0.61, 23), week(0.03, 110), [T, H])).toBe(false);
  });

  test("the forecast's fill picks the sooner refill too", () => {
    const view = (account: string, order: number, used: number, inHours: number) => ({
      account,
      order,
      governing: "7d",
      enabled: true,
      windows: [
        {
          key: "7d",
          slot: "7d",
          remaining: 1 - used,
          resetAt: NOW + inHours * HOUR,
          lengthMinutes: 7 * 1440,
          semantics: "fixed",
        },
      ],
    });
    const decision = sticky.decide(
      {
        now: NOW,
        views: [view(H, 0, 0.03, 110), view(T, 1, 0.61, 23)],
        thread: { account: null },
        poolActive: H,
        eligible: [],
      } as never,
      null,
      { thresholds: {}, priority: [H, T], provider: "anthropic" } as never
    );
    expect(decision.account).toBe(T);
  });
});
