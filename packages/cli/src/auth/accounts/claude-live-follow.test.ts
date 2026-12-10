import { afterAll, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../../providers/keychain.js";
import type { FollowCandidate, LiveFollowFacts } from "./claude-follow.js";
import type { UsageSnapshot } from "./types.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { liveFollowStep, nextFollowTarget } = await import("./claude-follow.js");
afterAll(() => setKeychainTestDeps(null));

const NOW = 1_800_000_000_000;
const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";

function week(usedFraction: number, resetAt = NOW + 86_400_000): UsageSnapshot {
  return {
    windows: [{ slot: "7d", displayId: "7d", usedFraction, resetAt }],
    observedAt: NOW,
  };
}

function candidate(id: string, change: Partial<FollowCandidate> = {}): FollowCandidate {
  return {
    id,
    holder: "claudish",
    enabled: true,
    needsReauth: false,
    usage: week(0.35),
    ...change,
  };
}

test("REQ-3: next skips ineligible accounts and names the eligible row whose week resets first", () => {
  const blocked = [
    candidate(H, { holder: "claude-code" }),
    candidate("unknown", { holder: "unknown" }),
    candidate("disabled", { enabled: false }),
    candidate("relogin", { needsReauth: true }),
    candidate("exhausted", { exhaustedUntil: NOW + 1 }),
    candidate("own-limit", { usage: week(0.6), maxUsageByWindow: { "7d": 0.6 } }),
    candidate("shared-limit", { usage: week(0.8) }),
  ];
  const shared = { switchAt: 0.9, switchAtByWindow: { "7d": 0.8 } };
  expect(
    nextFollowTarget(
      // T's week resets in 12 hours, before `lower`'s, though `lower` has more left.
      [
        ...blocked,
        candidate(T, { usage: week(0.35, NOW + 12 * 3_600_000) }),
        candidate("lower", { usage: week(0.1) }),
      ],
      H,
      NOW,
      shared
    )
  ).toBe(T);
  expect(nextFollowTarget(blocked, H, NOW, shared)).toBeNull();
});

function followFacts(change: Partial<LiveFollowFacts> = {}): LiveFollowFacts {
  return {
    now: NOW,
    setting: "on",
    accounts: 2,
    suspended: false,
    held: { id: H, usage: week(0.6), maxUsageByWindow: { "7d": 0.6 } },
    target: T,
    ...change,
  };
}

test("REQ-4: the live decision switches at the held account's week maximum", () => {
  expect(liveFollowStep(followFacts())).toEqual({
    kind: "switch",
    from: H,
    to: T,
    why: "maximum",
    window: "week",
  });
});

test("REQ-4: an exhausted held account can switch even without a maximum", () => {
  for (const held of [
    { id: H, exhaustedUntil: NOW + 1 },
    { id: H, usage: week(1) },
  ]) {
    expect(liveFollowStep(followFacts({ held, setting: undefined }))).toMatchObject({
      kind: "switch",
      from: H,
      to: T,
      why: "limit",
    });
  }
});

const waits: [string, Partial<LiveFollowFacts>][] = [
  ["follow is off", { setting: "off" }],
  ["follow is suspended", { suspended: true }],
  ["a switch occurred less than a minute ago", { lastFollowAt: NOW - 59_000 }],
  ["only one account is configured", { accounts: 1 }],
  ["there is no unambiguously held account", { held: null }],
  ["there is no next account", { target: null }],
  [
    "the held account is below its maximum",
    { held: { id: H, usage: week(0.59), maxUsageByWindow: { "7d": 0.6 } } },
  ],
];
for (const [condition, change] of waits) {
  test(`REQ-4: the live decision waits when ${condition}`, () => {
    expect(liveFollowStep(followFacts(change))).toMatchObject({ kind: "wait" });
  });
}
