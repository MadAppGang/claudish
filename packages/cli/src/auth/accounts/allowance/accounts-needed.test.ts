import { describe, expect, test } from "bun:test";
import { ACCOUNTS_NEEDED_MAX, accountsNeeded, paceForecast, paceInCuPerHour } from "./alerts.js";
import { accountViews, typicalCapacity } from "./capacity.js";
import { SLOWER_FACTOR } from "./constants.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { burnRates } from "./profile.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

const H = 3_600_000;
const MIN = 60_000;
const T = Date.parse("2026-10-26T00:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const W = "len:10080";
const utc = { offsets: [] };
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "openai-codex" };

function reading(used: number, resetAt: number): WindowReading {
  return {
    key: W,
    slot: "primary",
    lengthMinutes: 10080,
    usedFraction: used,
    resetAt,
    quantum: 0.01,
    rejected: false,
  };
}

let serial = 0;
function response(
  at: number,
  tokens: number,
  account = A,
  windows: WindowReading[] | null = null
): AllowanceEvent {
  return {
    kind: "response",
    id: `${serial++}:0:${account}`,
    at,
    account,
    session: null,
    model: "contract-model",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    windows,
    outcome: "ok",
  };
}

/** β = 1e-8 on both accounts: one account-week is 100M tokens. */
function calibration(account: string): AllowanceEvent[] {
  const start = T - 9 * 24 * H;
  const reset = T - 2 * 24 * H;
  return [
    response(start, 0, account, [reading(0.1, reset)]),
    response(start + H, 12e6, account, [reading(0.22, reset)]),
    response(start + 3 * H, 12e6, account, [reading(0.34, reset)]),
    response(start + 6 * H, 12e6, account, [reading(0.46, reset)]),
  ];
}

/**
 * Two accounts, each half used, both refilling at T + 100 h: 100M tokens left
 * until then. A week of steady demand at `rate` tokens/h before T.
 */
function pool(rate: number): AllowanceEvent[] {
  const steady = Array.from({ length: 7 * 24 }, (_, i) =>
    response(T - (7 * 24 - i) * H + 30 * MIN, rate, i % 2 === 0 ? A : B)
  );
  return [
    {
      kind: "accounts",
      at: T - 10 * 24 * H,
      accounts: [A, B].map((id, order) => ({ id, order, enabled: true, planClass: "pro" })),
    },
    ...calibration(A),
    ...calibration(B),
    ...steady,
    { kind: "snapshot", at: T, account: A, windows: [reading(0.5, T + 100 * H)] },
    { kind: "snapshot", at: T, account: B, windows: [reading(0.5, T + 100 * H)] },
  ];
}

const needed = (events: AllowanceEvent[]) =>
  accountsNeeded(observeAll(initialState(), events, cfg), T, utc, cfg);

describe("accountsNeeded: the fewest extra accounts that close every week gap at the current pace", () => {
  test("a pool that keeps up needs none", () => {
    // 0.5M/h for 100 h is 50M of the 100M left.
    expect(needed(pool(0.5e6))).toEqual({ add: 0, at: "week", pace: "long" });
  });

  test("a pool short by about 1.1 account-weeks needs 2", () => {
    const events = pool(2.1e6);
    // The plain last-day rate (`rateSpans`) is what the simulation spends.
    const long = burnRates(observeAll(initialState(), events, cfg), T, utc, cfg).long;
    // Over the 100 h to the refill that is about 210M against the 100M left: 1.1 account-weeks short.
    expect(long * 100).toBeGreaterThan(205e6);
    expect(long * 100).toBeLessThan(215e6);
    expect(needed(events)).toEqual({ add: 2, at: "week", pace: "long" });
  });

  test("no evidence: null, never a guess", () => {
    expect(accountsNeeded(initialState(), T, utc, cfg)).toBeNull();
  });

  test("past the cap the answer is the cap", () => {
    expect(needed(pool(60e6))?.add).toBe(ACCOUNTS_NEEDED_MAX);
  });
});

describe("paceInCuPerHour in account fractions", () => {
  const pace = {
    key: "k",
    rate: 0.064,
    simLong: 0.08,
    phi: 0.8,
    unit: "account-fraction" as const,
    basis: "cut-scan" as const,
  };

  test("with a learned window capacity: window fractions per hour × tokens per window", () => {
    // 0.064 account-weeks per hour at 2.5G tokens per week; the token long rate is not used.
    expect(paceInCuPerHour(pace, 12.5e6, 2.5e9)).toBeCloseTo(160e6, -3);
  });

  test("with none learned: φ × the token long rate, as before", () => {
    expect(paceInCuPerHour(pace, 12.5e6, null)).toBeCloseTo(10e6, -3);
  });

  test("typicalCapacity is the window tokens of the median learned β, null with none", () => {
    const views = accountViews(observeAll(initialState(), pool(0.5e6), cfg), T, cfg);
    expect(typicalCapacity(views)).toBeCloseTo(1e8, -2);
    expect(typicalCapacity([])).toBeNull();
  });
});

describe("paceForecast: the gaps, the slower gaps and accountsNeeded from one simulation", () => {
  const forecast = (rate: number) =>
    paceForecast(observeAll(initialState(), pool(rate), cfg), T, utc, cfg);

  test("a gap appears exactly when accounts are needed", () => {
    for (const rate of [0.5e6, 1.5e6, 2.1e6, 4e6]) {
      const f = forecast(rate)!;
      expect(f.gaps.length > 0).toBe(f.accountsNeeded.add > 0);
    }
  });

  test("short of capacity: a week gap before the refill, and the slower run is the same simulation at 2/3", () => {
    const f = forecast(2.1e6)!;
    expect(f.accountsNeeded).toEqual({ add: 2, at: "week", pace: "long" });
    const week = f.gaps.filter((g) => g.kind === "7d");
    expect(week.length).toBeGreaterThan(0);
    // Both accounts refill at T + 100 h: the gap ends there.
    expect(week[0]!.end).toBe(T + 100 * H);
    expect(f.slowerFactor).toBe(SLOWER_FACTOR);
    // 2/3 of 250M over 100 h is 167M against 100M left: still short, later.
    expect(f.slowerGaps[0]!.start).toBeGreaterThan(week[0]!.start);
  });

  test("keeping up: no gap, no slower gap, none needed", () => {
    const f = forecast(0.5e6)!;
    expect(f.gaps).toEqual([]);
    expect(f.slowerGaps).toEqual([]);
    expect(f.accountsNeeded.add).toBe(0);
  });

  test("no evidence: null", () => {
    expect(paceForecast(initialState(), T, utc, cfg)).toBeNull();
  });
});
