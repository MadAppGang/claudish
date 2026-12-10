/**
 * The switching order's one preemption, on Claude Code's login: while the held account still
 * serves, the follow moves back to an account ahead of it in the order (the soonest weekly refill,
 * the priority order breaking ties) that can serve again; never to one behind it, and never while
 * that one is over its switch-at.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, describe, expect, test } = await import("bun:test");
const { followDecision, liveFollowStep, nextFollowTarget } = await import("./claude-follow.js");
type FollowFacts = import("./claude-follow.js").FollowFacts;
type FollowCandidate = import("./claude-follow.js").FollowCandidate;

afterAll(() => setKeychainTestDeps(null));

const NOW = 1_800_000_000_000;
const H = "hhhhhhhhhhhh";
const T = "tttttttttttt";
const L = "llllllllllll";

function facts(change: Partial<FollowFacts> = {}): FollowFacts {
  return {
    now: NOW,
    follow: undefined,
    accounts: 2,
    noticeAccepted: true,
    item: { expected: "key", actual: "key" },
    state: { readable: true, handoffOpen: false },
    from: H,
    // H still serves: half its week used.
    held: {
      id: H,
      usage: {
        observedAt: NOW,
        windows: [{ slot: "7d", displayId: "7d", usedFraction: 0.5, resetAt: NOW + 3_600_000 }],
      },
    },
    // T's week refills in the same hour as H's: the priority order decides between them.
    target: {
      id: T,
      holder: "claudish",
      enabled: true,
      needsReauth: false,
      overThreshold: false,
      usage: {
        observedAt: NOW,
        windows: [{ slot: "7d", displayId: "7d", usedFraction: 0.2, resetAt: NOW + 3_600_000 }],
      },
    },
    claimLive: false,
    ...change,
  };
}

describe("the follow child's decision", () => {
  test("a held account that still serves: follow only to an account before it in the order", () => {
    expect(followDecision(facts({ priority: [T, H] }))).toEqual({ kind: "follow" });
    expect(followDecision(facts({ priority: [H, T] })).kind).toBe("skip");
    expect(followDecision(facts()).kind).toBe("skip");
  });

  test("a higher account over its switch-at is not a return", () => {
    const over = facts({
      priority: [T, H],
      target: { id: T, holder: "claudish", enabled: true, needsReauth: false, overThreshold: true },
    });
    expect(followDecision(over).kind).toBe("skip");
  });
});

describe("the live view's step", () => {
  const live = (wanted: string | null) =>
    liveFollowStep({
      now: NOW,
      setting: "on",
      accounts: 3,
      suspended: false,
      held: facts().held as NonNullable<FollowFacts["held"]>,
      target: L,
      wanted,
    });

  test("the rule wants a higher account while the held one serves: switch back", () => {
    expect(live(T)).toEqual({ kind: "switch", from: H, to: T, why: "return" });
  });

  test("the rule wants the held account: wait", () => {
    expect(live(H).kind).toBe("wait");
    expect(live(null).kind).toBe("wait");
  });

  test("where the rule wants the login: the highest usable account, the held one kept", () => {
    const row = (id: string, used: number): FollowCandidate => ({
      id,
      holder: id === H ? "claude-code" : "claudish",
      enabled: true,
      needsReauth: false,
      usage: {
        observedAt: NOW,
        windows: [{ slot: "5h", displayId: "5h", usedFraction: used, resetAt: NOW + 3_600_000 }],
      },
    });
    const rows = [row(H, 0.4), row(T, 0.2), row(L, 0.1)];
    expect(nextFollowTarget(rows, H, NOW, {}, [T, H, L], H, undefined, true)).toBe(T);
    expect(nextFollowTarget(rows, H, NOW, {}, [H, T, L], H, undefined, true)).toBe(H);
    // T's short window spent: H stays where the rule wants it.
    const spent = [row(H, 0.4), row(T, 0.995), row(L, 0.1)];
    expect(nextFollowTarget(spent, H, NOW, {}, [T, H, L], H, undefined, true)).toBe(H);
  });
});
