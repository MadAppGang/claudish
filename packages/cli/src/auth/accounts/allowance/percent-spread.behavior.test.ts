import { expect, test } from "bun:test";
import { accountView } from "./capacity.js";
import { demandModel } from "./forecast.js";
import { DAY, HOUR, UTC, WEEK, cfg } from "./percent-pool.test-data.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceConfig, AllowanceEvent, Calendar } from "./types.js";

// A Monday at midnight UTC. All readings use one epoch unless stated otherwise.
const START = Date.UTC(2026, 10, 30);
const percent: AllowanceConfig = { ...cfg, SIGMA0: 0.5, NU0: 2, CAL_MIN_DELTA: 0.05 };
const codex: AllowanceConfig = { ...percent, provider: "openai-codex" };

function response(
  at: number,
  input: number,
  account: string | null = null
): Extract<AllowanceEvent, { kind: "response" }> {
  return {
    kind: "response",
    id: `${account}:${at}`,
    at,
    account,
    session: null,
    model: "m",
    tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: 0,
    windows: null,
    outcome: "ok",
  };
}

function readings(
  days: Record<string, readonly number[]>,
  local: readonly AllowanceEvent[] = [],
  capacities: Record<string, number> = {},
  config = percent
) {
  const accounts = Object.keys(days);
  const events: AllowanceEvent[] = [
    {
      kind: "accounts",
      at: START,
      accounts: accounts.map((id, order) => ({
        id,
        order,
        enabled: true,
        planClass: null,
        planGroup: id,
      })),
      active: accounts[0],
    },
    ...local,
  ];
  const duration = Object.values(days)[0]!.length;
  const now = START + duration * DAY;
  for (const [account, increments] of Object.entries(days)) {
    let used = 0;
    const capacity = capacities[account];
    for (let day = 0; day <= duration; day++) {
      const at = START + day * DAY;
      events.push({
        kind: "snapshot",
        at,
        account,
        windows: [
          {
            key: "7d",
            slot: "7d",
            lengthMinutes: 10_080,
            usedFraction: used,
            resetAt: START + WEEK,
            rejected: false,
            quantum: 0,
          },
        ],
      });
      if (day < duration) {
        const increase = increments[day]!;
        if (capacity !== undefined) {
          events.push(response(at + 12 * HOUR, increase * capacity, account));
        }
        used += increase;
      }
    }
    if (capacity !== undefined) {
      for (let at = START; at <= now; at += HOUR) {
        events.push({ kind: "item-login", at, item: account, account, cause: "read" });
      }
    }
  }
  events.sort((a, b) => ("at" in a ? a.at : a.hour) - ("at" in b ? b.at : b.hour));
  const state = observeAll(initialState(), events, config);
  state.readIntervals = Object.fromEntries(
    Object.keys(capacities).map((id) => [id, { from: START, to: now }])
  );
  return { state, now };
}

function model(
  input: ReturnType<typeof readings>,
  config = percent,
  horizon = DAY,
  cal: Calendar = UTC
) {
  const result = demandModel(input.state, input.now, horizon, cal, config);
  if (!result) throw new Error("Expected demand with observed weekly usage");
  return result;
}

function localWeek(scale = 1, weekdayShift = 0) {
  const events = [response(START - WEEK, 0)];
  for (const week of [-1, 0]) {
    for (const weekday of [0, 2]) {
      const at = START + week * WEEK + (weekday + weekdayShift) * DAY + 9 * HOUR;
      events.push(response(at, 100_000 * scale));
    }
  }
  return events;
}

function profileWeek(config = percent) {
  return readings({ a: [0.1, 0.1, 0.1, 0.1] }, localWeek(), {}, config);
}

test("S1: every UTC start weekday has 24 hours of expected use at the reported level", () => {
  const result = model(profileWeek(), percent, WEEK);
  // A full profile has mean 1. A weekday-independent 24-hour cycle sums to 24 at any start.
  for (let day = 0; day < 7; day++) {
    const start = day * 24;
    const factors = result.factors.slice(start, start + 24);
    expect(factors).toHaveLength(24);
    expect(factors.reduce((sum, f) => sum + f, 0)).toBeCloseTo(24, 10);
    const use = result.hours.slice(start, start + 24).reduce((sum, h) => sum + h.mean, 0);
    expect(use).toBeCloseTo(24 * result.level, 10);
  }
});

test("S1: averages the seven factors and active probabilities for each local hour", () => {
  const fromWeek = model(profileWeek(codex), codex, WEEK);
  const fromDay = model(profileWeek(), percent, WEEK);
  // Take the arithmetic mean of seven weekday values for each matching local hour.
  for (let hod = 0; hod < 24; hod++) {
    let factor = 0;
    let pi = 0;
    for (let day = 0; day < 7; day++) {
      const index = day * 24 + hod;
      factor += fromWeek.factors[index]!;
      pi += fromWeek.hours[index]!.pi;
    }
    expect(fromDay.factors[hod]).toBeCloseTo(factor / 7, 10);
    expect(fromDay.hours[hod]!.pi).toBeCloseTo(pi / 7, 10);
  }
  expect(fromDay.factors[9]!).toBeGreaterThan(fromDay.factors[8]!);
});

test("S1: a forward clock change skips the corresponding local factor and active probability", () => {
  const input = profileWeek();
  const flatClock = model(input, percent, 2 * DAY);
  const changedClock = model(input, percent, DAY, {
    offsets: [
      { from: START - WEEK, offsetMinutes: 0 },
      { from: input.now + 8 * HOUR, offsetMinutes: 60 },
    ],
  });
  // UTC 08:00 becomes local 09:00. Hours 00:00–07:00 keep their indices.
  for (let hour = 0; hour < 24; hour++) {
    const local = hour < 8 ? hour : hour + 1;
    expect(changedClock.factors[hour]).toBeCloseTo(flatClock.factors[local]!, 10);
    expect(changedClock.hours[hour]!.pi).toBeCloseTo(flatClock.hours[local]!.pi, 10);
  }
});

test("S1: Codex retains a stronger Monday 09:00 than Tuesday 09:00", () => {
  const result = model(profileWeek(codex), codex, WEEK);
  // Start is Friday. Monday is three days later and Tuesday is four days later.
  const monday = 3 * 24 + 9;
  const tuesday = 4 * 24 + 9;
  expect(result.factors[monday]!).toBeGreaterThan(result.factors[tuesday]!);
  expect(result.hours[monday]!.pi).toBeGreaterThan(result.hours[tuesday]!.pi);
});

test("S2: no tokens, ten times the tokens and different token days give the same spread", () => {
  const days = { a: [0.1, 0.1, 0.2, 0.4] };
  const base = model(readings(days, localWeek()));
  const alternatives = [
    model(readings(days)),
    model(readings(days, localWeek(10))),
    model(readings(days, localWeek(1, 1))),
  ];
  // All four inputs report the same four days, so both log-variances are identical.
  for (const result of alternatives) {
    expect(Number.isFinite(result.dayVariance)).toBe(true);
    expect(Number.isFinite(result.levelVariance)).toBe(true);
    expect(result.dayVariance).toBeCloseTo(base.dayVariance, 12);
    expect(result.levelVariance).toBeCloseTo(base.levelVariance, 12);
  }
});

test("S2: uses the last two eligible daily log errors and four covered days", () => {
  const result = model(readings({ a: [0.1, 0.1, 0.2, 0.4] }, localWeek()));
  // c = .05 × (.8/4) = .01. Only days three and four have two earlier days.
  // Their ratios are .21/.11 = 21/11 and .41/(.4/3 + .01) = 123/43.
  const variance = (0.5 + Math.log(21 / 11) ** 2 + Math.log(123 / 43) ** 2) / 4;
  expect(result.dayVariance).toBeCloseTo(variance, 10);
  expect(result.levelVariance).toBeCloseTo(variance / 4, 10);
});

test("S2: no eligible block leaves the prior spread, even with uneven local tokens", () => {
  const result = model(readings({ a: [0.1, 0.3] }, localWeek()));
  // Neither of two days has two preceding days. The prior is .5² = .25; .25/2 = .125.
  expect(result.dayVariance).toBeCloseTo(0.25, 10);
  expect(result.levelVariance).toBeCloseTo(0.125, 10);
});

test("S2: zero reported use leaves a finite prior spread", () => {
  const result = model(readings({ a: [0, 0, 0, 0] }, localWeek()));
  // Four days of zero use give level 0, day variance .5² = .25 and level variance .25/4.
  expect(result.level).toBe(0);
  expect(result.dayVariance).toBeCloseTo(0.25, 10);
  expect(result.levelVariance).toBeCloseTo(0.0625, 10);
});

test("S2: steady reported use has less spread than uneven use at the same level", () => {
  const steady = model(readings({ a: [0.2, 0.2, 0.2, 0.2] }, localWeek()));
  const uneven = model(readings({ a: [0.1, 0.1, 0.2, 0.4] }, localWeek()));
  // Both report .8/96 per hour. Steady use gives two log(1) errors: .5/4 = .125.
  expect(steady.level).toBeCloseTo(0.8 / 96, 12);
  expect(uneven.level).toBeCloseTo(steady.level, 12);
  expect(steady.dayVariance).toBeCloseTo(0.125, 10);
  expect(steady.dayVariance).toBeLessThan(uneven.dayVariance);
  expect(steady.levelVariance).toBeLessThan(uneven.levelVariance);
});

test("S2: weights each day's reported use by the measured plan sizes", () => {
  const input = readings({ large: [0.1, 0.1, 0.2, 0.4], small: [0.2, 0.2, 0.1, 0.1] }, [], {
    large: 20_000,
    small: 10_000,
  });
  // Own measurements are 1/20,000 and 1/10,000 fraction per token, so sizes are 1 and .5.
  expect(accountView(input.state, "large", input.now, percent).beta["7d"]?.value).toBeCloseTo(
    1 / 20_000,
    12
  );
  expect(accountView(input.state, "small", input.now, percent).beta["7d"]?.value).toBeCloseTo(
    1 / 10_000,
    12
  );
  const result = model(input);
  // Weighted days: .20, .20, .25, .45. Mean .275; c = .01375.
  // Ratios: .26375/.21375 = 211/171 and .46375/(.65/3 + .01375) = 1113/553.
  const variance = (0.5 + Math.log(211 / 171) ** 2 + Math.log(1113 / 553) ** 2) / 4;
  expect(result.level).toBeCloseTo(1.1 / 96, 12);
  expect(result.dayVariance).toBeCloseTo(variance, 10);
  expect(result.levelVariance).toBeCloseTo(variance / 4, 10);
});
