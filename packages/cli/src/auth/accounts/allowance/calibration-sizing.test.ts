import { describe, expect, test } from "bun:test";
import { calibration } from "./calibrate.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { readingsFromSnapshot } from "./readings.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

/**
 * A Claude account's weekly size (1/β on its 7d window) from the readings and
 * the served tokens claudish saw. Every account here is covered by its login
 * item's observations, and that item's transcripts are read, for the whole
 * test, so coverage never decides a span.
 */

const T = Date.parse("2026-12-02T00:00:00Z");
const M = 60_000;
const H = 60 * M;
const W = "7d";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const RESET = T + 6 * 24 * H;
const CLAUDE: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };
const CODEX: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

function reading(used: number): WindowReading {
  return {
    key: W,
    slot: W,
    lengthMinutes: 10080,
    usedFraction: used,
    resetAt: RESET,
    rejected: false,
    quantum: 0.01,
  };
}

const snapshot = (account: string, at: number, used: number): AllowanceEvent => ({
  kind: "snapshot",
  at,
  account,
  windows: [reading(used)],
});

let serial = 0;
const served = (account: string, at: number, tokens: number): AllowanceEvent => ({
  kind: "response",
  id: `r${serial++}:0:${account}`,
  at,
  account,
  session: null,
  model: "claude-opus-5",
  tokens: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 },
  finalInput: tokens,
  windows: null,
  outcome: "ok",
});

/** Observations of one login item naming `account` every 30 minutes over [from, to]. */
function covered(account: string, from: number, to: number): AllowanceEvent[] {
  const out: AllowanceEvent[] = [];
  for (let at = from; at <= to + 30 * M; at += 30 * M) {
    out.push({ kind: "item-login", at, item: account.slice(0, 8), account, cause: "read" });
  }
  return out;
}

/** Within 0.1 % of `expected`: CAL_FORGET weighs spans hours apart a little differently. */
function expectNear(actual: number | undefined, expected: number): void {
  expect(Math.abs((actual ?? 0) - expected) / expected).toBeLessThan(0.001);
}

function sorted(events: AllowanceEvent[]): AllowanceEvent[] {
  const at = (e: AllowanceEvent) => ("at" in e ? e.at : e.hour);
  return [...events].sort((a, b) => at(a) - at(b));
}

function cal(events: AllowanceEvent[], account: string, cfg: AllowanceConfig = CLAUDE) {
  const state = observeAll(initialState(), sorted(events), cfg);
  state.readIntervals = Object.fromEntries(
    [A, B, C].map((id) => [id.slice(0, 8), { from: T - 24 * H, to: RESET }])
  );
  return calibration(state, account, cfg);
}

/** A climb through closed spans: each entry is (Δu, served tokens, hours). */
function spans(account: string, start: number, used0: number, steps: [number, number, number][]) {
  const events: AllowanceEvent[] = [snapshot(account, start, used0)];
  let at = start;
  let used = used0;
  for (const [du, tokens, hours] of steps) {
    events.push(served(account, at + (hours * H) / 2, tokens));
    at += hours * H;
    used += du;
    events.push(snapshot(account, at, Math.round(used * 100) / 100));
  }
  return { events, end: at };
}

describe("a run of unchanged readings keeps its first and last point", () => {
  test("a climb 20 h before 600 unchanged readings is still calibrated", () => {
    const events: AllowanceEvent[] = [];
    const step = 2 * M;
    // 300 readings climbing 0.10 → 0.40 in whole percents, 100k tokens served between each pair.
    for (let i = 0; i < 300; i++) {
      const at = T + i * step;
      events.push(snapshot(A, at, Math.round(10 + (30 * i) / 299) / 100));
      if (i < 299) events.push(served(A, at + M, 100_000));
    }
    const climbEnd = T + 299 * step;
    // Then 600 readings with nothing new: the account is idle at 0.40.
    for (let i = 1; i <= 600; i++) events.push(snapshot(A, climbEnd + i * step, 0.4));
    const end = climbEnd + 600 * step;
    const c = cal([...events, ...covered(A, T - M, end)], A);
    const beta = c.beta[W];
    expect(beta?.quality).toBe("calibrated");
    // ΣΔu / Σcu: 0.40 is first read at i = 295, so the three spans hold 295 × 100k tokens.
    expectNear(beta?.value, 0.3 / 29_500_000);
  });

  test("the folded list holds the change points, the run's first point and its newest", () => {
    const events: AllowanceEvent[] = [];
    for (let i = 0; i < 10; i++) events.push(snapshot(A, T + i * 2 * M, 0.2));
    events.push(snapshot(A, T + 20 * M, 0.21));
    for (let i = 1; i <= 5; i++) events.push(snapshot(A, T + 20 * M + i * 2 * M, 0.21));
    const s = observeAll(initialState(), events, CLAUDE);
    const list = s.accounts[A]?.windows[W]?.readings ?? [];
    expect(list.map((r) => [r.at - T, r.usedFraction])).toEqual([
      [0, 0.2],
      [18 * M, 0.2],
      [20 * M, 0.21],
      [30 * M, 0.21],
    ]);
  });

  test("a changed reset or a rejection breaks the run", () => {
    const rejected = (at: number): AllowanceEvent => ({
      kind: "snapshot",
      at,
      account: A,
      windows: [{ ...reading(0.2), rejected: true }],
    });
    const moved = (at: number): AllowanceEvent => ({
      kind: "snapshot",
      at,
      account: A,
      windows: [{ ...reading(0.2), resetAt: RESET + H }],
    });
    const events = [
      snapshot(A, T, 0.2),
      snapshot(A, T + M, 0.2),
      rejected(T + 2 * M),
      rejected(T + 3 * M),
      moved(T + 4 * M),
      moved(T + 5 * M),
    ];
    const s = observeAll(initialState(), events, CLAUDE);
    expect(s.accounts[A]?.windows[W]?.readings.length).toBe(6);
  });
});

describe("the Claude pool fits no drift term", () => {
  // Three covered spans of 0.10 each whose tokens per hour differ: 30.9M/1.7 h, 24.3M/1.5 h, 40.5M/1.0 h.
  const steps: [number, number, number][] = [
    [0.1, 30_900_000, 1.7],
    [0.1, 24_300_000, 1.5],
    [0.1, 40_500_000, 1.0],
  ];

  test("Claude: β is ΣΔu / Σcu, η is not fitted", () => {
    const { events, end } = spans(A, T, 0.1, steps);
    const c = cal([...events, ...covered(A, T - M, end)], A);
    const plain = 95_700_000 / 0.3;
    expect(c.windows[W]?.etaIdentified).toBe(false);
    expect(c.beta[W]?.quality).toBe("calibrated");
    const size = 1 / (c.beta[W]?.value ?? 1);
    expect(Math.abs(size - plain) / plain).toBeLessThan(0.05);
  });

  test("Codex keeps the drift term on the same spans", () => {
    const { events } = spans(A, T, 0.1, steps);
    const c = cal(events, A, CODEX);
    expect(c.windows[W]?.etaIdentified).toBe(true);
  });
});

describe("the open tail counts with the closed spans", () => {
  test("a closed 0.10 over 36.1M and an open 0.08 over 35.0M: β = 0.18 / 71.1M", () => {
    const { events, end } = spans(A, T, 0.1, [
      [0.1, 36_100_000, 1.5],
      [0.08, 35_000_000, 1.5],
    ]);
    const c = cal([...events, ...covered(A, T - M, end)], A);
    expectNear(c.beta[W]?.value, 0.18 / 71_100_000);
  });

  test("an open tail with no served tokens adds nothing", () => {
    const { events, end } = spans(A, T, 0.1, [[0.1, 36_100_000, 1.5]]);
    const tail = [...events, snapshot(A, end + H, 0.25)];
    const c = cal([...tail, ...covered(A, T - M, end + H)], A);
    expectNear(c.beta[W]?.value, 0.1 / 36_100_000);
  });
});

describe("Claude readings are whole percents", () => {
  test("readingsFromSnapshot gives native-anthropic quantum 0.01", () => {
    const readings = readingsFromSnapshot("native-anthropic", {
      observedAt: T,
      windows: [
        { slot: "7d", displayId: "7d", usedFraction: 0.42, resetAt: RESET, lengthMinutes: 10080 },
      ],
    });
    expect(readings?.[0]?.quantum).toBe(0.01);
  });

  test("a ledger reading stored as exact is folded as a whole percent", () => {
    const s = observeAll(
      initialState(),
      [{ kind: "snapshot", at: T, account: A, windows: [{ ...reading(0.42), quantum: 0 }] }],
      CLAUDE
    );
    expect(s.accounts[A]?.windows[W]?.quantum).toBe(0.01);
  });

  test("a 2-point open span of 0.02 does not enter the same-plan peer mean", () => {
    const group: AllowanceEvent = {
      kind: "accounts",
      at: T - H,
      accounts: [A, B, C].map((id, order) => ({
        id,
        order,
        enabled: true,
        planClass: null,
        planGroup: "default_claude_max_20x",
      })),
    };
    const measured = spans(A, T, 0.1, [
      [0.1, 30_000_000, 1],
      [0.1, 30_000_000, 1],
      [0.1, 30_000_000, 1],
    ]);
    // B's only evidence: 0.40 → 0.42 over eight minutes with 1M tokens served.
    const brief = [
      snapshot(B, T, 0.4),
      served(B, T + 4 * M, 1_000_000),
      snapshot(B, T + 8 * M, 0.42),
    ];
    const end = measured.end;
    const events = [
      group,
      ...measured.events,
      ...brief,
      snapshot(C, T, 0.5),
      ...covered(A, T - M, end),
      ...covered(B, T - M, T + 10 * M),
    ];
    const beta0 = cal(events, A).beta[W]?.value ?? 0;
    expectNear(beta0, 0.3 / 90_000_000);
    const peer = cal(events, C).beta[W];
    expect(peer?.quality).toBe("peer");
    expectNear(peer?.value, beta0);
  });
});
