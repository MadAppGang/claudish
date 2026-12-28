/**
 * One prediction: the safe pace comes from the trajectory's own run. On the drawn path (its
 * capacities and demand draw, common random numbers) the demand is scaled by k; safe is the
 * highest k with no gap through the horizon, times the forecast's demand level (the week rate).
 * So while the drawn path has no gap, safe is at least the rate the forecast expects.
 */

import { describe, expect, test } from "bun:test";
import { buildReport } from "../allowance-service.js";
import * as M from "./index.js";
import { safeMultiplier } from "./trajectory.js";
import type { AllowanceConfig, AllowanceEvent } from "./types.js";

describe("safeMultiplier", () => {
  // A path that gaps once its total demand passes 100.
  const run = (demand: readonly number[]) => ({
    gaps: demand.reduce((a, b) => a + b, 0) > 100 ? [{ start: 0 }] : [],
  });
  const flat = Array.from({ length: 10 }, () => 2); // total 20: clean up to k = 5

  test("a clean path: the highest clean multiplier above 1", () => {
    const k = safeMultiplier(flat, (d) => run(d).gaps.length === 0);
    expect(k).toBeGreaterThanOrEqual(4.8);
    expect(k).toBeLessThanOrEqual(5);
  });

  test("a gapping path: the highest clean multiplier below 1", () => {
    const heavy = Array.from({ length: 10 }, () => 20); // total 200: clean up to k = 0.5
    const k = safeMultiplier(heavy, (d) => run(d).gaps.length === 0);
    expect(k).toBeGreaterThanOrEqual(0.48);
    expect(k).toBeLessThanOrEqual(0.5);
  });

  test("clean at any multiplier tried: capped", () => {
    expect(safeMultiplier(flat, () => true)).toBe(64);
  });
});

describe("the report's safe pace", () => {
  const H = 3_600_000;
  const D = 24 * H;
  const T = Date.parse("2026-10-26T00:00:00Z");
  const IDS = ["111111111111", "222222222222", "333333333333"];
  const cfg: AllowanceConfig = {
    ...M.DEFAULT_ALLOWANCE_CONFIG,
    seed: 7,
    FORECAST_PATHS: 30,
    TRAJ_PATHS: 20,
  };
  const response = (
    at: number,
    account: string,
    tokens: number,
    used?: number
  ): AllowanceEvent => ({
    kind: "response",
    id: `${account}-${at}`,
    at,
    account,
    session: null,
    model: "m",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    outcome: "ok",
    windows:
      used === undefined
        ? []
        : [
            {
              key: "len:10080",
              slot: "secondary",
              lengthMinutes: 10080,
              usedFraction: used,
              resetAt: T + 150 * H,
              quantum: 0.01,
              rejected: false,
            },
          ],
  });

  test("a pool that leaves an account unused all week: safe is at least the current week rate", () => {
    const events: AllowanceEvent[] = [
      {
        kind: "accounts",
        at: T - 20 * D,
        accounts: IDS.map((id, order) => ({ id, order, enabled: true, planClass: null })),
      },
    ];
    for (const id of IDS) {
      const start = T - 18 * D;
      for (const [hours, k, tokens] of [
        [0, 0, 0],
        [1, 1, 12e6],
        [3, 2, 12e6],
        [6, 3, 12e6],
      ] as const)
        events.push(response(start + hours * H, id, tokens, 0.1 + k * 0.12));
    }
    for (let i = 7 * 24; i > 0; i--) events.push(response(T - i * H + H / 2, IDS[0]!, 2e5));
    for (const id of IDS) events.push(response(T - H / 4, id, 0, id === IDS[2] ? 0 : 0.3));
    const s = M.observeAll(M.initialState(), events, cfg);
    const r = buildReport({
      provider: "native-anthropic",
      s,
      now: T,
      horizonMs: 168 * H,
      cfg,
      cal: { offsets: [] },
      fc: null,
      labels: new Map(),
      alerts: { active: [], blockedNow: false, status: "ok" },
      poolActive: IDS[0]!,
    });
    expect(r.trajectory.gaps ?? []).toEqual([]);
    expect(r.burn.week).not.toBeNull();
    expect(r.burn.sized).toBe(true);
    expect(r.burn.sustainable).not.toBeNull();
    expect(r.burn.sustainable!).toBeGreaterThanOrEqual(r.burn.week!);
  });
});

describe("without a measured account size", () => {
  const H = 3_600_000;
  const T = Date.parse("2026-10-26T00:00:00Z");
  const IDS = ["111111111111", "222222222222"];
  const cfg: AllowanceConfig = {
    ...M.DEFAULT_ALLOWANCE_CONFIG,
    seed: 7,
    FORECAST_PATHS: 30,
    TRAJ_PATHS: 20,
  };
  /** A week of 10M tokens an hour, then each account's weekly window at `used`; no size. */
  const report = (used: number, provider?: "native-anthropic") => {
    const events: AllowanceEvent[] = [
      {
        kind: "accounts",
        at: T - 169 * H,
        accounts: IDS.map((id, order) => ({ id, order, enabled: true, planClass: null })),
      },
    ];
    for (let i = 168; i > 0; i--)
      events.push({
        kind: "response",
        id: `r${i}`,
        at: T - i * H,
        account: IDS[0]!,
        session: null,
        model: "m",
        tokens: { input: 1e7, output: 0, cacheRead: 0, cacheWrite: 0 },
        finalInput: 1e7,
        outcome: "ok",
        windows: null,
      });
    for (const account of IDS)
      events.push({
        kind: "snapshot",
        at: T - H / 12,
        account,
        windows: [
          {
            key: "len:10080",
            slot: "secondary",
            lengthMinutes: 10080,
            usedFraction: used,
            resetAt: T + 167 * H,
            quantum: 0.01,
            rejected: false,
          },
        ],
      });
    return buildReport({
      s: M.observeAll(M.initialState(), events, cfg),
      now: T,
      horizonMs: 168 * H,
      cfg,
      cal: { offsets: [] },
      fc: null,
      labels: new Map(),
      alerts: { active: [], blockedNow: false, status: "ok" },
      poolActive: IDS[0]!,
      ...(provider ? { provider } : {}),
    });
  };

  test("no safe pace, whatever share of the windows is used, beside the measured rates", () => {
    for (const used of [0, 0.01, 0.05, 0.3]) {
      const { burn, unit } = report(used, "native-anthropic");
      expect(unit).toBe("account-fraction");
      expect(burn.week).toBeCloseTo(1e7, -5);
      expect(burn.sustainable).toBeNull();
      expect(burn.sized).toBe(false);
    }
  });

  test("a Codex pool has no safe pace either, and does not say whether it is sized", () => {
    const { burn } = report(0.01);
    expect(burn.sustainable).toBeNull();
    expect("sized" in burn).toBe(false);
  });
});

describe("the safe pace over several paths", () => {
  // Each path gaps once its total demand passes its own limit.
  const flat = Array.from({ length: 10 }, () => 2); // total 20, mean 2

  test("the median path decides, so one path that happens to gap early does not", async () => {
    const { safeOverPaths } = await import("./trajectory.js");
    // Limits per path: one outlier at 20 (k = 1), the rest at 100 (k = 5).
    const limits = [20, 100, 100, 100, 100];
    const out = safeOverPaths(
      limits.map(() => ({ demand: flat })),
      (i, scaled) => scaled.reduce((a, b) => a + b, 0) <= limits[i]!
    );
    expect(out).toBeGreaterThanOrEqual(4.8);
    expect(out).toBeLessThanOrEqual(5);
  });

  test("no paths: no safe pace", async () => {
    const { safeOverPaths } = await import("./trajectory.js");
    expect(safeOverPaths([], () => true)).toBeNull();
  });
});
