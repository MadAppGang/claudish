import { expect, test } from "bun:test";
import { USAGE_READ_FRESH_MS } from "../harness-usage/read-fresh.js";
import { HOUR, T0, UTC, WEEK, cfg, pool } from "./percent-pool.test-data.js";
import { poolPace } from "./pool-pace.js";
import { reportedRates, reportedUse } from "./reported-use.js";
import { initialState, observeAll } from "./state.js";
import { trajectory } from "./trajectory.js";
import type { AllowanceEvent, ReadingPoint } from "./types.js";

test.each([
  { age: 30 * USAGE_READ_FRESH_MS + 1, disabled: false, hidden: 0.3, name: "unread over 5 h" },
  { age: 30 * USAGE_READ_FRESH_MS, disabled: false, hidden: 0, name: "unread for 5 h" },
  { age: 30 * USAGE_READ_FRESH_MS + 1, disabled: true, hidden: 0, name: "over 5 h and disabled" },
])("R11 a full unobserved tail for an account that is $name", ({ age, disabled, hidden }) => {
  const last = T0;
  const now = last + age;
  const s = pool({ target: { perDay: 0.1, resetH: 72, disabled } }, 2, last);
  const target = reportedRates(s, now, { target: 0.5 });
  // The target is 4 days into its window: 4 × 0.10 = 0.40 read. Its unused 0.60 × size 0.50 = 0.30.
  expect(target.weekHours).toBeCloseTo(48 + age / HOUR, 8);
  // Only the final 2 days of the measured window contribute: 2 × 0.10 × 0.50 = 0.10.
  expect(target.week! * target.weekHours).toBeCloseTo(0.1, 8);
  expect(target.hiddenUpTo, "unobserved allowance in largest-plan units").toBeCloseTo(hidden, 8);
});

test("R11 an ended window still contributes only the overlapping part of its unseen tail", () => {
  const resetAt = T0 + 12 * HOUR;
  const reading: ReadingPoint = { at: T0, resetAt, usedFraction: 0.4, rejected: false };
  const { used, hiddenUpTo } = reportedUse([reading], WEEK, T0 + 6 * HOUR, resetAt, resetAt + HOUR);
  // The range includes 6 of 12 unseen hours. Half of the 60% remaining is 30%, with no measured rise.
  expect(used).toBe(0);
  expect(hiddenUpTo).toBeCloseTo(0.3, 8);
});

test.each([12, 48])("R12 a pool with %i covered hours weights two measured plans", (hours) => {
  const s = pool(
    {
      large: { perDay: 0.24, resetH: 168 - hours, group: "large", tokensPerWeek: 2_000_000 },
      small: { perDay: 0.48, resetH: 168 - hours, group: "small", tokensPerWeek: 1_000_000 },
    },
    hours / 24,
    T0
  );
  const pace = poolPace(s, T0, cfg);
  // A 0.24 allowance/day draw on the large plan is 0.01/h. A 0.48 draw on the half-size plan
  // is 0.02 × 0.50 = 0.01/h in large-plan units. The pool draws 0.02/h at either duration.
  expect(pace.sizes.large).toBe(1);
  expect(pace.sizes.small).toBeCloseTo(0.5, 8);
  expect(pace.rates.weekHours).toBe(hours);
  if (hours === 12) expect(pace.rates.week).toBeNull();
  else expect(pace.rates.week).toBeCloseTo(0.02, 8);
  expect(pace.level, "forecast level in largest-plan units per hour").toBeCloseTo(0.02, 8);
});

test.each([
  [1, false],
  [6, true],
] as const)("R12 the safe pace agrees with weekly gaps in a %i-hour forecast", (hours, gap) => {
  const s = pool({ only: { perDay: 1.8, resetH: 156 } }, 0.5, T0);
  const t = trajectory(s, T0, hours * HOUR, UTC, { ...cfg, thresholds: { switchAt: 1 } });
  if (!t.pace) throw new Error("Expected a percentage forecast with a safe pace");

  // After 12 hours, 90% is used. At 0.90 / 12 = 0.075 per hour, the last 10% lasts 1 h 20 m.
  // No refill occurs in either horizon. An outage belongs in the 6-hour forecast, not the 1-hour one.
  expect(t.pace.level).toBeCloseTo(0.075, 8);
  expect({
    weeklyGap: t.gaps?.some(({ kind }) => kind === "7d") ?? false,
    fasterThanSafe: t.pace.level > t.pace.safe,
  }).toEqual({ weeklyGap: gap, fasterThanSafe: gap });
});

test("R12 a horizon longer than 7 days cannot make the safe pace disagree with the listed gaps", () => {
  const start = T0 - 24 * HOUR;
  const rules = { ...cfg, thresholds: { switchAt: 1 } };
  const snapshot = (at: number, usedFraction: number): AllowanceEvent => ({
    kind: "snapshot",
    at,
    account: "only",
    windows: [
      {
        key: "7d",
        slot: "7d",
        lengthMinutes: 10_080,
        usedFraction,
        resetAt: T0 + 24 * HOUR,
        rejected: false,
        quantum: 0,
      },
    ],
  });
  const state = observeAll(
    initialState(),
    [
      {
        kind: "accounts",
        at: start,
        active: "only",
        accounts: [{ id: "only", order: 0, enabled: true, planClass: null }],
      },
      snapshot(start, 0),
      snapshot(T0, 0.15),
    ],
    rules
  );

  // 0.15 / 24 h = 0.00625/h. The remaining 0.85 lasts to the refill in 24 h.
  // A full window then lasts 1 / 0.00625 = 160 h, so the first gap is at hour 184, past week one.
  const atSeven = trajectory(state, T0, 168 * HOUR, UTC, rules);
  const atNine = trajectory(state, T0, 216 * HOUR, UTC, rules);
  if (!atSeven.pace || !atNine.pace) throw new Error("Expected a safe pace on both horizons");
  expect(atSeven.pace.level).toBeCloseTo(0.00625, 8);
  expect(atSeven.gaps?.some(({ kind }) => kind === "7d") ?? false).toBe(false);
  expect(atSeven.pace.level).toBeLessThanOrEqual(atSeven.pace.safe);
  const listed = atNine.gaps?.some(({ kind }) => kind === "7d") ?? false;
  expect(
    atNine.pace.level > atNine.pace.safe,
    "safe pace and gaps must stop at the same time"
  ).toBe(listed);
});
