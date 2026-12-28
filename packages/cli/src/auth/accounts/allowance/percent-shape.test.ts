/**
 * What one machine's tokens may say about a Claude pool's forecast: which hours of the day are busy,
 * and neither the weekday nor how much the days differ.
 */

import { describe, expect, test } from "bun:test";
import { gaps } from "./alerts.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { demandModel } from "./forecast.js";
import { DAY, HOUR, MINUTE, T0, UTC, cfg, pool } from "./percent-pool.test-data.js";
import { demandProfile, profileFor } from "./profile.js";
import { observeAll } from "./state.js";
import type { AllowanceEvent, AllowanceState } from "./types.js";

/** A Monday, 00:10 UTC. */
const now = T0 + 20 * DAY + 10 * MINUTE;

/** `s` with this machine's tokens in every hour `busy` names, `days` days back from `now`. */
function withTokens(
  s: AllowanceState,
  days: number,
  busy: (weekday: number, hour: number, day: number) => number
): AllowanceState {
  const events: AllowanceEvent[] = [];
  for (let h = days * 24; h >= 1; h--) {
    const at = now - h * HOUR;
    const date = new Date(at);
    const input = busy(date.getUTCDay(), date.getUTCHours(), Math.floor(at / DAY));
    if (input <= 0) continue;
    events.push({
      kind: "response",
      id: `t${h}`,
      at,
      account: "a",
      session: null,
      model: "m",
      tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
      finalInput: 0,
      windows: null,
      outcome: "ok",
    });
  }
  return observeAll(s, events, cfg);
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const reported = () =>
  pool({ a: { perDay: 0.1, resetH: 40 }, b: { perDay: 0.05, resetH: 100 } }, 15, now);

describe("the hours of the day", () => {
  // Office hours, Monday to Friday.
  const s = withTokens(reported(), 14, (weekday, hour) =>
    weekday >= 1 && weekday <= 5 && hour >= 9 && hour < 17 ? 10e6 : 0
  );
  const model = demandModel(s, now, 9 * DAY, UTC, cfg)!;

  test("any whole day is forecast at the level, whichever weekday it starts on", () => {
    for (let k = 0; k + 24 <= model.hours.length; k++) {
      expect(mean(model.factors.slice(k, k + 24))).toBeCloseTo(1, 9);
      const day = model.hours.slice(k, k + 24).reduce((sum, h) => sum + h.mean, 0);
      expect(day).toBeCloseTo(24 * model.level, 9);
    }
  });

  test("an hour reads the same on every weekday, its chance of use too", () => {
    for (let k = 24; k < model.hours.length; k++) {
      expect(model.factors[k]!).toBeCloseTo(model.factors[k - 24]!, 12);
      expect(model.hours[k]!.pi).toBeCloseTo(model.hours[k - 24]!.pi, 12);
    }
  });

  test("each is the mean of the profile's seven weekdays at that hour", () => {
    const week = demandProfile(s, now, UTC, cfg);
    for (const hour of [3, 12]) {
      const at = Array.from({ length: 7 }, (_, d) => d * 24 + hour);
      expect(model.factors[hour]!).toBeCloseTo(mean(at.map((h) => week.factors[h]!)), 9);
      expect(model.hours[hour]!.pi).toBeCloseTo(mean(at.map((h) => week.active[h]!)), 9);
    }
    expect(model.factors[12]!).toBeGreaterThan(2 * model.factors[3]!);
  });

  test("the alerts simulate the same hours", () => {
    // One pace empties the pool on the same day whichever weekdays this machine worked.
    const weekend = withTokens(reported(), 14, (weekday, hour) =>
      (weekday === 0 || weekday === 6) && hour >= 9 && hour < 17 ? 10e6 : 0
    );
    const first = (x: AllowanceState) => gaps(x, now, 1 / 24, UTC, cfg)[0]!.start;
    expect(Math.abs(first(weekend) - first(s))).toBeLessThan(6 * HOUR);
  });

  test("a pool counted in tokens keeps its hours of the week", () => {
    const codex = { ...DEFAULT_ALLOWANCE_CONFIG };
    const week = demandProfile(s, now, UTC, codex);
    expect(profileFor(s, now, UTC, codex)).toEqual(week);
    expect(week.factors[12]!).toBeGreaterThan(2 * week.factors[5 * 24 + 12]!);
  });
});
