/**
 * The Claude pool's forecast, counted in the accounts' reported percentages: the level comes from
 * them, tokens give only the shape, sizes come from the plans, and one run gives the pace's verdict,
 * the safe pace, the outages and the switches.
 */

import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { demandModel, forecast } from "./forecast.js";
import { poolPace, shareViews } from "./pool-pace.js";
import { reportedRates } from "./reported-use.js";
import { initialState, observeAll } from "./state.js";
import { simBeta } from "./step.js";
import { trajectory } from "./trajectory.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState, Calendar } from "./types.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const T0 = Date.UTC(2026, 11, 1);
const UTC: Calendar = { offsets: [{ from: 0, offsetMinutes: 0 }] };

const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic", TRAJ_PATHS: 24 };
const WEEK_H = 168 * HOUR;

interface Spec {
  /** Weekly share used per day. */
  perDay: number;
  /** Hours after T0 the first weekly window resets. */
  resetH: number;
  group?: string;
  /** Tokens this machine served per 1.0 of the week; 0: none. */
  tokensPerWeek?: number;
  /** Turned off, its use still the pool's. */
  disabled?: boolean;
  /** 5-hour share used per 1.0 of the week; absent: no 5-hour window read. */
  kappa?: number;
}

/** `days` days of readings every 2 hours up to `now`, each account used evenly around the clock. */
function pool(specs: Record<string, Spec>, days: number, now: number): AllowanceState {
  const events: AllowanceEvent[] = [];
  const ids = Object.keys(specs);
  for (const id of ids) {
    const spec = specs[id]!;
    const first = T0 + spec.resetH * HOUR;
    for (let at = now - days * DAY; at <= now; at += 2 * HOUR) {
      const resetAt = first + Math.ceil(Math.max(0, at + 1 - first) / WEEK) * WEEK;
      const used = Math.min(1, ((at - (resetAt - WEEK)) / DAY) * spec.perDay);
      const windows = [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10_080,
          usedFraction: used,
          quantum: 0.01,
          resetAt,
          rejected: false,
        },
      ];
      if (spec.kappa !== undefined) {
        const reset5 = Math.floor(at / (5 * HOUR) + 1) * 5 * HOUR;
        const since = (at - (reset5 - 5 * HOUR)) / DAY;
        windows.push({
          key: "5h",
          slot: "5h",
          lengthMinutes: 300,
          usedFraction: Math.min(1, since * spec.perDay * spec.kappa),
          quantum: 0.01,
          resetAt: reset5,
          rejected: false,
        });
      }
      events.push({ kind: "snapshot", at, account: id, windows });
      const cu = ((spec.tokensPerWeek ?? 0) * spec.perDay) / 12;
      if (cu > 0)
        events.push({
          kind: "response",
          id: `${id}:${at}`,
          at: at + MINUTE,
          account: id,
          session: null,
          model: "m",
          tokens: { input: cu, output: 0, cacheRead: 0, cacheWrite: 0 },
          finalInput: 0,
          windows: null,
          outcome: "ok",
        });
      events.push({ kind: "item-login", at, item: id, account: id, cause: "read" });
    }
  }
  events.push({
    kind: "accounts",
    at: now,
    accounts: ids.map((id, order) => ({
      id,
      order,
      enabled: specs[id]?.disabled !== true,
      planClass: null,
      ...(specs[id]?.group ? { planGroup: specs[id]!.group } : {}),
    })),
    active: ids[0],
  });
  events.sort((a, b) => ("at" in a ? a.at : 0) - ("at" in b ? b.at : 0));
  const s = observeAll(initialState(), events, cfg);
  s.readIntervals = Object.fromEntries(ids.map((id) => [id, { from: 0, to: now + DAY }]));
  return s;
}

const now = T0 + 20 * DAY + 10 * MINUTE;

describe("the unit and the level", () => {
  const measured = pool(
    {
      a: { perDay: 0.1, resetH: 40, group: "max", tokensPerWeek: 1e9 },
      b: { perDay: 0.05, resetH: 100, group: "max", tokensPerWeek: 1e9 },
    },
    15,
    now
  );
  const noTokens = pool(
    { a: { perDay: 0.1, resetH: 40 }, b: { perDay: 0.05, resetH: 100 } },
    15,
    now
  );

  test("the simulation counts account shares whether or not the sizes are measured", () => {
    expect(shareViews(measured, now, cfg).views.length).toBe(2);
    expect(trajectory(measured, now, WEEK_H, UTC, cfg).unit).toBe("account-fraction");
    expect(trajectory(noTokens, now, WEEK_H, UTC, cfg).unit).toBe("account-fraction");
    expect(forecast(measured, now, WEEK_H, UTC, cfg).unit).toBe("account-fraction");
  });

  test("the level is the reported week, with a machine's tokens or with none", () => {
    for (const s of [measured, noTokens]) {
      const pace = poolPace(s, now, cfg);
      // Within the 2 hours of each refill the readings, 2 hours apart, do not show.
      expect(Math.abs(pace.level / (0.15 / 24) - 1)).toBeLessThan(0.02);
      expect(pace.level).toBe(reportedRates(s, pace.at, pace.sizes).week as number);
      const model = demandModel(s, now, WEEK_H, UTC, cfg)!;
      const mean = model.hours.reduce((a, h) => a + h.mean, 0) / model.hours.length;
      expect(mean).toBeCloseTo(pace.level, 6);
    }
  });

  test("under a day of readings the window rate stands in for it", () => {
    const s = pool({ a: { perDay: 0.1, resetH: 460 } }, 0.5, now);
    const pace = poolPace(s, now, cfg);
    expect(pace.rates.week).toBeNull();
    expect(pace.level).toBeGreaterThan(0);
  });

  test("the forecast's key moves with the reported level", () => {
    const more = pool(
      { a: { perDay: 0.12, resetH: 40 }, b: { perDay: 0.05, resetH: 100 } },
      15,
      now
    );
    const key = (s: AllowanceState) => forecast(s, now, WEEK_H, UTC, cfg).key;
    expect(key(more)).not.toBe(key(noTokens));
  });
});

describe("sizes", () => {
  const s = pool(
    {
      big: { perDay: 0.05, resetH: 40, group: "max", tokensPerWeek: 2e9 },
      small: { perDay: 0.05, resetH: 100, group: "pro", tokensPerWeek: 1e9 },
    },
    15,
    now
  );

  test("the same demand empties an account of size r 1/r times as fast", () => {
    const { views, sizes } = shareViews(s, now, cfg);
    expect(sizes.big).toBe(1);
    expect(sizes.small).toBeCloseTo(0.5, 1);
    const [big, small] = views;
    expect(simBeta(big!, "7d")).toBe(1);
    expect(simBeta(small!, "7d")).toBeCloseTo(1 / sizes.small!, 9);
  });

  test("the pool's whole allowance and its use count the sizes", () => {
    const pace = poolPace(s, now, cfg);
    expect(pace.total).toBeCloseTo(1 + pace.sizes.small!, 9);
    expect(pace.level).toBeCloseTo((0.05 * (1 + pace.sizes.small!)) / 24, 4);
  });
});

describe("the 5-hour window", () => {
  test("its share per weekly share comes from the two percentages, not from tokens", () => {
    const s = pool({ a: { perDay: 0.1, resetH: 40, kappa: 8 } }, 15, now);
    const [view] = shareViews(s, now, cfg).views;
    expect(simBeta(view!, "5h")).toBeCloseTo(8, 0);
  });

  test("not measured, it takes the demand as its own share", () => {
    const s = pool({ a: { perDay: 0, resetH: 40, kappa: 8 } }, 1.2, now);
    const [view] = shareViews(s, now, cfg).views;
    expect(simBeta(view!, "5h")).toBe(1);
  });

  test("it still blocks", () => {
    const s = pool({ a: { perDay: 0.14, resetH: 40, kappa: 40 } }, 15, now);
    const t = trajectory(s, now, WEEK_H, UTC, cfg);
    expect((t.gaps ?? []).some((g) => g.kind === "5h")).toBe(true);
  });
});

describe("one prediction", () => {
  const at = (perDay: number, when = now) => {
    const s = pool(
      {
        a: { perDay, resetH: 40, group: "max", kappa: 8 },
        b: { perDay: perDay / 2, resetH: 100, group: "max", kappa: 8 },
        c: { perDay: perDay / 4, resetH: 130, group: "max", kappa: 8 },
        off: { perDay: perDay / 2, resetH: 70, group: "max", disabled: true },
      },
      15,
      now
    );
    return trajectory(s, when, WEEK_H, UTC, cfg);
  };

  test("the pace is over the safe one exactly when the drawn run has a weekly outage", () => {
    const seen = new Set<boolean>();
    for (let perDay = 0.05; perDay <= 0.6; perDay += 0.05) {
      const t = at(perDay);
      const over = t.pace!.level > t.pace!.safe!;
      const out = (t.gaps ?? []).some((g) => g.kind === "7d");
      expect([perDay, over]).toEqual([perDay, out]);
      expect((t.accountsNeeded?.add ?? 0) > 0 || !out).toBe(true);
      seen.add(over);
    }
    expect([...seen].sort()).toEqual([false, true]);
  });

  test("a pool nobody used still has a safe pace, about its whole allowance a week or more", () => {
    const s = pool({ a: { perDay: 0, resetH: 40 }, b: { perDay: 0, resetH: 100 } }, 15, now);
    const { pace } = trajectory(s, now, WEEK_H, UTC, cfg);
    expect(pace!.level).toBe(0);
    expect(pace!.safe).toBeGreaterThan((2 / 168) * 0.9);
  });

  test("the switches' usual times are the drawn run's takeovers", () => {
    const t = at(0.4);
    const first = new Map<string, number>();
    for (const k of t.takeovers ?? []) if (!first.has(k.account)) first.set(k.account, k.at);
    expect(t.switches.length).toBeGreaterThan(0);
    for (const s of t.switches) expect(s.q.p50).toBe(first.get(s.account)!);
  });

  test("time alone changes neither the level, the safe pace nor the outages", () => {
    for (const perDay of [0.1, 0.3, 0.35, 0.4, 0.5]) {
      const one = at(perDay);
      // Across the next hour, with no new reading and no refill.
      const two = at(perDay, now + 55 * MINUTE);
      expect(two.pace).toEqual(one.pace);
      expect((two.gaps ?? []).map((g) => [g.kind, g.start])).toEqual(
        (one.gaps ?? []).map((g) => [g.kind, g.start])
      );
      expect(two.accountsNeeded).toEqual(one.accountsNeeded);
    }
  });
});
