import { describe, expect, test } from "bun:test";
import { allowanceReportSchema } from "../allowance-report-schema.js";
import { buildReport } from "../allowance-service.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import * as M from "./index.js";
import { closedHours, demandDigest, demandProfile, rateSpans } from "./profile.js";
import type { AllowanceConfig, AllowanceEvent, AllowanceState } from "./types.js";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse("2026-12-26T12:00:00Z");
const utc = { offsets: [] };
const cfg: AllowanceConfig = {
  ...DEFAULT_ALLOWANCE_CONFIG,
  provider: "anthropic",
  FORECAST_PATHS: 30,
  TRAJ_PATHS: 20,
};
const midnight = (day: string) => Date.parse(`${day}T00:00:00Z`);

function response(at: number, tokens: number): AllowanceEvent {
  return {
    kind: "response",
    id: String(at),
    at,
    account: "aaaaaaaaaaaa",
    session: null,
    model: "m",
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
    finalInput: tokens,
    outcome: "ok",
    windows: null,
  };
}

/** 10M tokens in every hour of the last 10 days, but 1M an hour on 23 Dec: a day read only in part. */
function state(unknown?: AllowanceState["unknown"]): AllowanceState {
  const low = midnight("2026-12-23");
  const events = Array.from({ length: 240 }, (_, i) => {
    const hour = NOW - (240 - i) * H;
    return response(hour + 60_000, hour >= low && hour < low + D ? 1e6 : 10e6);
  });
  const s = M.observeAll(M.initialState(), events, cfg);
  return unknown ? { ...s, unknown } : s;
}

const day23 = [{ from: midnight("2026-12-23"), to: midnight("2026-12-24") }];

describe("an unknown hour is no zero: it is out of the tokens and out of the hours", () => {
  test("the 7-day rate is that of the known hours, and weekHours counts only those", () => {
    expect(rateSpans(state(), NOW).week).toBeCloseTo((144 * 10e6 + 24e6) / 168, -2);
    const r = rateSpans(state(day23), NOW);
    expect(r.week).toBeCloseTo(10e6, -2);
    expect(r.weekHours).toBe(144);
  });

  test("a rate with under its minimum of known hours is null, and the others stay", () => {
    const r = rateSpans(state([{ from: NOW - 23 * H, to: NOW - H }]), NOW);
    expect(r.short).toBeCloseTo(10e6, -2);
    expect(r.long).toBeCloseTo(10e6, -2);
    const none = rateSpans(state([{ from: NOW - 23 * H, to: NOW }]), NOW);
    expect(none.short).toBeNull();
    expect(none.long).toBeNull();
    expect(none.week).toBeCloseTo((121 * 10e6 + 24e6) / 145, -2);
  });

  test("an unknown hour only partly inside a span leaves out the part inside it", () => {
    const at = NOW + 30 * 60_000;
    // The 2 hours before 12:30 hold half of 10:00, 11:00 and half of 12:00 (no tokens yet).
    const r = rateSpans(state([{ from: NOW - 2 * H, to: NOW - H }]), at);
    expect(r.short).toBeCloseTo(10e6 / 1.5, -2);
  });

  test("the profile, the level and the day variance read it as a censored hour", () => {
    const s = state(day23);
    const points = closedHours(s, NOW, utc);
    const inside = points.filter((p) => p.hour >= day23[0]!.from && p.hour < day23[0]!.to);
    expect(inside.map((p) => p.weight)).toEqual(new Array(24).fill(0));
    expect(points.filter((p) => p.weight === 1)).toHaveLength(points.length - 24);
    const known = demandProfile(s, NOW, utc, cfg);
    const low = demandProfile(state(), NOW, utc, cfg);
    expect(known.level).toBeCloseTo(240e6, -4);
    expect(low.level!).toBeLessThan(230e6);
    expect(known.dayVariance).toBeLessThan(low.dayVariance);
  });

  test("the memo keys change when an hour becomes known", () => {
    expect(M.closedHourDemandDigest(state(day23), NOW)).not.toBe(
      M.closedHourDemandDigest(state(), NOW)
    );
    expect(M.closedHourDemandDigest(state([]), NOW)).toBe(M.closedHourDemandDigest(state(), NOW));
    const hour = [{ from: NOW - 5 * H, to: NOW - 4 * H }];
    expect(demandDigest(state(hour), NOW).long).toBeCloseTo(23 * 10e6, -2);
  });
});

describe("the report says which hours are unknown", () => {
  const report = (s: AllowanceState) =>
    allowanceReportSchema.parse(
      buildReport({
        provider: "native-anthropic",
        s: M.observeAll(
          s,
          [
            {
              kind: "accounts",
              at: NOW - D,
              accounts: [{ id: "aaaaaaaaaaaa", order: 0, enabled: true, planClass: null }],
            },
            {
              kind: "snapshot",
              at: NOW - H,
              account: "aaaaaaaaaaaa",
              windows: [
                {
                  key: "len:10080",
                  slot: "7d",
                  lengthMinutes: 10080,
                  usedFraction: 0.3,
                  resetAt: NOW + 100 * H,
                  rejected: false,
                  quantum: 0.01,
                },
              ],
            },
          ],
          cfg
        ),
        now: NOW,
        horizonMs: 168 * H,
        cfg,
        cal: utc,
        fc: null,
        labels: new Map(),
        alerts: { active: [], blockedNow: false, status: "ok" },
        poolActive: "aaaaaaaaaaaa",
      })
    );

  test("runs of its grid's cells; the cells keep what was read", () => {
    const r = report(state(day23));
    // The grid's last cell, 335, is 12:00 on 26 Dec.
    expect(r.usage!.unknown).toEqual([[335 - 84, 24]]);
    expect(r.usage!.accounts[0]!.cu[335 - 84]).toBe(1e6);
    expect(r.burn.weekHours).toBe(144);
    const known = r.usage!.accounts[0]!.cu.filter((_, i) => i < 251 || i >= 275).slice(-145);
    expect(known.reduce((a, b) => a + b, 0)).toBeCloseTo(r.burn.week! * r.burn.weekHours!, -2);
  });

  test("a run that starts before the grid is cut to it", () => {
    const r = report(state([{ from: NOW - 400 * H, to: NOW - 330 * H }]));
    expect(r.usage!.unknown).toEqual([[0, 5]]);
  });

  test("with no unknown hour the field is not sent", () => {
    expect("unknown" in report(state()).usage!).toBe(false);
    expect("unknown" in report(state([])).usage!).toBe(false);
  });

  test("a last day that is not known has no rate, not a zero", () => {
    const r = report(state([{ from: NOW - 30 * H, to: NOW }]));
    expect(r.burn.long).toBeNull();
    expect(r.burn.short).toBeNull();
  });
});

test("an unknown last day does not silence the gap alerts: they read the known week", () => {
  const events = (used: number): AllowanceEvent[] => [
    {
      kind: "accounts",
      at: NOW - D,
      accounts: [{ id: "aaaaaaaaaaaa", order: 0, enabled: true, planClass: null }],
    },
    {
      kind: "snapshot",
      at: NOW - H / 2,
      account: "aaaaaaaaaaaa",
      windows: [
        {
          key: "len:10080",
          slot: "7d",
          lengthMinutes: 10080,
          usedFraction: used,
          resetAt: NOW + 100 * H,
          rejected: false,
          quantum: 0.01,
        },
      ],
    },
  ];
  const s = M.observeAll(state([{ from: NOW - 30 * H, to: NOW }]), events(0.9), cfg);
  expect(M.burnRates(s, NOW, utc, cfg).long).toBeGreaterThan(0);
});
