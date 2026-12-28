/**
 * What one machine's tokens may say about a Claude pool's forecast: which hours of the day are busy,
 * and neither the weekday nor how much the days differ.
 */

import { describe, expect, test } from "bun:test";
import { gaps } from "./alerts.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { demandModel, forecast } from "./forecast.js";
import { DAY, HOUR, MINUTE, T0, UTC, cfg, pool } from "./percent-pool.test-data.js";
import { demandProfile, profileFor } from "./profile.js";
import { initialState, observeAll } from "./state.js";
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

/**
 * One account whose weekly window rose by `uses[d]` on day d, read at every midnight and a minute
 * before each refill, so each day's use is known exactly. The last reading is at `T0` + its days.
 */
function daily(uses: readonly number[]): { s: AllowanceState; end: number } {
  const events: AllowanceEvent[] = [];
  const read = (at: number, week: number, usedFraction: number) =>
    events.push({
      kind: "snapshot",
      at,
      account: "a",
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10_080,
          usedFraction,
          quantum: 0.01,
          resetAt: T0 + (week + 1) * 7 * DAY,
          rejected: false,
        },
      ],
    });
  read(T0, 0, 0);
  let used = 0;
  uses.forEach((use, d) => {
    used += use;
    const last = d % 7 === 6;
    read(T0 + (d + 1) * DAY - (last ? MINUTE : 0), Math.floor(d / 7), used);
    if (!last) return;
    used = 0;
    read(T0 + (d + 1) * DAY, Math.floor(d / 7) + 1, 0);
  });
  const end = T0 + uses.length * DAY;
  events.push({
    kind: "accounts",
    at: end,
    accounts: [{ id: "a", order: 0, enabled: true, planClass: null }],
  });
  return { s: observeAll(initialState(), events, cfg), end };
}

describe("the spread between days", () => {
  const prior = cfg.SIGMA0 ** 2;
  const spreadOf = (s: AllowanceState, at: number) => {
    const { dayVariance, levelVariance } = demandModel(s, at, 7 * DAY, UTC, cfg)!;
    return { dayVariance, levelVariance };
  };

  test("this machine's tokens change neither variance", () => {
    const none = spreadOf(reported(), now);
    const steady = withTokens(reported(), 14, () => 1e6);
    const wild = withTokens(reported(), 14, (_w, _h, day) => (day % 3 === 0 ? 100e6 : 1e4));
    const fewHours = withTokens(reported(), 0.5, () => 1e6);
    for (const s of [steady, wild, fewHours]) expect(spreadOf(s, now)).toEqual(none);
  });

  test("each day is judged by the days before it, from the third on", () => {
    const { s, end } = daily([0.05, 0.05, 0.05, 0.2, 0, 0.1]);
    // The week's use a day is 0.45 / 6; a twentieth of it keeps an idle day finite.
    const c = 0.05 * (0.45 / 6);
    const off = (r: number, e: number) => Math.log((r + c) / (e + c)) ** 2;
    const sum = off(0.05, 0.05) + off(0.2, 0.05) + off(0, 0.35 / 4) + off(0.1, 0.35 / 5);
    const { dayVariance, levelVariance } = spreadOf(s, end);
    expect(dayVariance).toBeCloseTo((cfg.NU0 * prior + sum) / (cfg.NU0 + 4), 9);
    expect(levelVariance).toBeCloseTo(dayVariance / 6, 9);
  });

  test("at most 28 days are judged, and a level read for a week divides by 7", () => {
    // Two wild weeks, then even use: the days before the last 28, and the 7 they are judged by, are out.
    const wild = [0.3, 0, 0, 0.4, 0, 0.1, 0, 0.5, 0, 0, 0, 0.3, 0, 0];
    const { s, end } = daily([...wild, ...new Array<number>(36).fill(0.1)]);
    const { dayVariance, levelVariance } = spreadOf(s, end);
    expect(dayVariance).toBeCloseTo((cfg.NU0 * prior) / (cfg.NU0 + 28), 9);
    expect(levelVariance).toBeCloseTo(dayVariance / 7, 9);
  });

  test("with too few days, or no use, the prior stands", () => {
    const short = daily([0.1, 0.3]);
    expect(spreadOf(short.s, short.end)).toEqual({ dayVariance: prior, levelVariance: prior / 2 });
    const idle = daily(new Array<number>(10).fill(0));
    expect(spreadOf(idle.s, idle.end)).toEqual({ dayVariance: prior, levelVariance: prior / 7 });
  });

  test("the forecast's key moves with the spread alone", () => {
    const week = new Array<number>(7).fill(0.1);
    const even = daily([...week, ...week]);
    const uneven = daily([0.4, 0, 0, 0.3, 0, 0, 0, ...week]);
    const of = ({ s, end }: { s: AllowanceState; end: number }) => forecast(s, end, DAY, UTC, cfg);
    expect(of(uneven).buckets).toEqual(of(even).buckets);
    expect(of(uneven).key).not.toBe(of(even).key);
  });
});
