/**
 * One switching rule: for the same state, the proxy's selection, the screen's
 * next account (`nextFollowTarget`) and the simulator's first decision
 * (`sticky`) name the same account. The rule is the proxy's priority fill: the
 * highest account in the priority order (config order without one) under its
 * switch-at, a return to a higher account included; with every account over its
 * switch-at, stay (the follow does not move).
 */

import { describe, expect, test } from "bun:test";
import { finishView } from "./allowance/capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./allowance/constants.js";
import { sticky } from "./allowance/strategies/sticky.js";
import type { AccountView, AllowanceConfig } from "./allowance/types.js";
import { type FollowCandidate, liveFollowStep, nextFollowTarget } from "./claude-follow.js";
import { type AccountCandidate, selectAccount } from "./policy.js";
import type { UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const H = 3_600_000;
const A = "aaaaaaaaaaaa"; // held by Claude Code
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const ORDER = [A, B, C];
const WEEK = "len:10080";

interface State {
  name: string;
  used: Record<string, number>;
  /** The pinned priority order; absent: config order. */
  priority?: string[];
  /** state.json `active`, which may name another account than the held one. */
  active?: string;
  /** Every account's own 7-day maximum. */
  max?: number;
}

const STATES: State[] = [
  { name: "held under its switch-at stays", used: { [A]: 0.5, [B]: 0.1, [C]: 0.1 } },
  {
    name: "held spent goes to the next usable account in config order",
    used: { [A]: 0.99, [B]: 0.2, [C]: 0.1 },
  },
  {
    name: "held spent goes to the first usable account of the pinned order",
    used: { [A]: 0.995, [B]: 0.2, [C]: 0.1 },
    priority: [C, B, A],
  },
  {
    name: "an account of the order over its switch-at is passed",
    used: { [A]: 1, [B]: 0.2, [C]: 0.99 },
    priority: [C, B, A],
  },
  {
    name: "state.json's active differs from the held account",
    used: { [A]: 0.5, [B]: 0.1, [C]: 0.1 },
    active: B,
  },
  {
    name: "a higher account in the order can serve: back to it while the held one still serves",
    used: { [A]: 0.5, [B]: 0.1, [C]: 0.1 },
    priority: [B, A, C],
  },
  {
    // Away from the simulator's one-quantum floor: under 1 % left reads as empty there.
    name: "every account over its switch-at: stay on the held one",
    used: { [A]: 0.85, [B]: 0.9, [C]: 0.95 },
    max: 0.8,
  },
];

const usage = (used: number): UsageSnapshot => ({
  observedAt: NOW - 60_000,
  windows: [{ slot: "7d", displayId: "7d", usedFraction: used, resetAt: NOW + 50 * H }],
});

function proxyPick(s: State): string | null {
  const candidates: AccountCandidate[] = ORDER.map((id, order) => ({
    ref: { provider: "native-anthropic", id, label: id },
    order,
    enabled: true,
    usage: usage(s.used[id] ?? 0),
    usageFailed: false,
    ...(s.max !== undefined ? { maxUsageByWindow: { "7d": s.max } } : {}),
    // The proxy is sticky on the account Claude Code holds (the request's own login).
    isActive: id === A,
    ...(id === A ? { heldByClaudeCode: true, servableByInbound: true } : {}),
  }));
  const r = selectAccount(candidates, {
    now: NOW,
    switchAt: 0.99,
    ...(s.priority ? { priority: s.priority } : {}),
    stayWhenAllOver: true,
  });
  return r.kind === "selected" ? r.candidate.ref.id : null;
}

function screenPick(s: State): string | null {
  const rows: FollowCandidate[] = ORDER.map((id) => ({
    id,
    holder: id === A ? "claude-code" : "claudish",
    enabled: true,
    needsReauth: false,
    usage: usage(s.used[id] ?? 0),
    ...(s.max !== undefined ? { maxUsageByWindow: { "7d": s.max } } : {}),
  }));
  // The screen's decision: off a spent held account to the rule's target, or back to a higher
  // account the rule wants (`liveFollowStep` over `nextFollowTarget`).
  const step = liveFollowStep({
    now: NOW,
    setting: "on",
    accounts: ORDER.length,
    suspended: false,
    held: {
      id: A,
      usage: usage(s.used[A] ?? 0),
      ...(s.max !== undefined ? { maxUsageByWindow: { "7d": s.max } } : {}),
    },
    shared: {},
    target: nextFollowTarget(rows, A, NOW, {}, s.priority),
    wanted: nextFollowTarget(rows, A, NOW, {}, s.priority, A, undefined, true),
  });
  return step.kind === "switch" ? step.to : A;
}

function view(id: string, order: number, used: number, max?: number): AccountView {
  return finishView(
    {
      account: id,
      order,
      windows: [
        {
          key: WEEK,
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 1 - used,
          resetAt: NOW + 50 * H,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { [WEEK]: { value: 1e-8, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: NOW,
      ...(max !== undefined ? { maxUsageByWindow: { "7d": max } } : {}),
    },
    NOW
  );
}

function simulatorPick(s: State): string | null {
  const cfg: AllowanceConfig = {
    ...DEFAULT_ALLOWANCE_CONFIG,
    provider: "anthropic",
    thresholds: { switchAt: 0.99 },
    ...(s.priority ? { priority: s.priority } : {}),
  };
  const decision = sticky.decide(
    {
      now: NOW,
      views: ORDER.map((id, i) => view(id, i, s.used[id] ?? 0, s.max)),
      thread: { account: null, lastSwitchAt: null, contextTokens: null },
      // The Claude pool's active account is the one Claude Code holds (`accountsEvent`).
      poolActive: A,
      eligible: [],
    },
    null,
    cfg
  );
  return decision.account;
}

describe("the proxy, the screen and the simulator pick the same account", () => {
  for (const s of STATES) {
    test(s.name, () => {
      const proxy = proxyPick(s);
      expect(screenPick(s)).toBe(proxy);
      expect(simulatorPick(s)).toBe(proxy);
    });
  }

  test("the picks are the rule's", () => {
    expect(STATES.map(proxyPick)).toEqual([A, B, C, B, A, B, A]);
  });
});
