import { describe, expect, test } from "bun:test";
import { viewOfReport } from "../../../allowance-panel/view-of-report.js";
import { allowanceReportSchema } from "../allowance-report-schema.js";
import { buildReport } from "../allowance-service.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { demandModel } from "./forecast.js";
import * as M from "./index.js";
import { burnRates, plainRateSpans, rateSpans } from "./profile.js";
import type { AllowanceConfig, AllowanceEvent } from "./types.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const utc = { offsets: [] };
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };

function response(
  at: number,
  tokens: number,
  used?: number
): Extract<AllowanceEvent, { kind: "response" }> {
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
    windows:
      used === undefined
        ? []
        : [
            {
              key: "len:10080",
              slot: "secondary",
              lengthMinutes: 10080,
              usedFraction: used,
              resetAt: NOW + 100 * H,
              quantum: 0.01,
              rejected: false,
            },
          ],
  };
}

/** A ledger from 30 h ago: one empty row then, and 100M tokens in each of the last 3 hours. */
function state() {
  return M.observeAll(
    M.initialState(),
    [
      response(NOW - 30 * H + 60_000, 0),
      response(NOW - 3 * H + 60_000, 100e6),
      response(NOW - 2 * H + 60_000, 100e6),
      response(NOW - H + 60_000, 100e6),
    ],
    cfg
  );
}

describe("plain tokens beside weighted ones", () => {
  const weights = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, output: 5 };
  const claude: AllowanceConfig = { ...cfg, provider: "anthropic", tokenWeights: weights };
  // 1 input, 90 cache read and 4 output tokens: 95 plain, 1 + 9 + 20 = 30 weighted.
  const tokens = { input: 1e6, cacheRead: 90e6, cacheWrite: 0, output: 4e6 };
  const rows = [30, 3, 2, 1].map((h) => ({ ...response(NOW - h * H + 60_000, 0), tokens }));

  test("each rate counts every token once, over the same hours", () => {
    const s = M.observeAll(M.initialState(), rows, claude);
    const [plain, weighted] = [plainRateSpans(s, NOW), rateSpans(s, NOW)];
    expect(weighted.short).toBeCloseTo(30e6, -3);
    expect(plain.short).toBeCloseTo(95e6, -3);
    expect((plain.long ?? 0) / (weighted.long ?? 1)).toBeCloseTo(95 / 30, 6);
    expect((plain.week ?? 0) / (weighted.week ?? 1)).toBeCloseTo(95 / 30, 6);
    expect(plain.weekHours).toBe(weighted.weekHours);
  });

  test("without weights the two are the same", () => {
    const s = M.observeAll(M.initialState(), rows, { ...claude, tokenWeights: undefined });
    expect(plainRateSpans(s, NOW)).toEqual(rateSpans(s, NOW));
  });
});

describe("the chart's past hours count what the rate counts", () => {
  // A calibrated account, as below, beside 30M tokens an hour no account is known to have served.
  const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, FORECAST_PATHS: 30, TRAJ_PATHS: 20 };
  const start = NOW - 40 * H;
  const unknown = (hour: number): AllowanceEvent[] => [
    { ...response(NOW - hour * H + 120_000, 20e6), id: `u${hour}`, account: null, windows: null },
    {
      kind: "rollup",
      id: `v${hour}`,
      hour: NOW - hour * H,
      account: null,
      session: null,
      model: "m",
      n: 1,
      tokens: { input: 10e6, output: 0, cacheRead: 0, cacheWrite: 0 },
      first: null,
      last: null,
      censoredMinutes: 0,
    },
  ];
  const report = (extra: AllowanceEvent[]) => {
    const s = M.observeAll(
      state(),
      [
        {
          kind: "accounts",
          at: start - H,
          accounts: [{ id: "aaaaaaaaaaaa", order: 0, enabled: true, planClass: null }],
        },
        response(start, 0, 0.1),
        response(start + H, 120e6, 0.22),
        response(start + 3 * H, 120e6, 0.34),
        response(start + 6 * H, 120e6, 0.46),
        response(NOW - 30 * 60_000, 0, 0.76),
        ...extra,
      ],
      cfg
    );
    return allowanceReportSchema.parse(
      buildReport({
        provider: "native-anthropic",
        s,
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
  };
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

  test("use of no known account is in the chart's hours and in no account's", () => {
    const without = report([]);
    const r = report([...unknown(1), ...unknown(5)]);
    expect(r.usage!.accounts).toEqual(without.usage!.accounts);
    expect(r.usage!.noAccount).toEqual([
      [330, 30e6],
      [334, 30e6],
    ]);
    const used = viewOfReport(r, { vendor: "Claude" }).pastUse!.used;
    expect(sum(used)).toBeCloseTo(r.burn.week! * r.burn.weekHours!, -2);
    expect(sum(used.slice(-3))).toBeCloseTo(r.burn.short! * 2, -2);
  });

  test("with none, the report does not send the field", () => {
    expect("noAccount" in report([]).usage!).toBe(false);
  });
});

describe("one rate computation: plain tokens per hour over named spans", () => {
  test("the last 2 hours, the last day and the last 7 days (here the 30 h since the ledger began)", () => {
    const r = rateSpans(state(), NOW);
    expect(r.short).toBeCloseTo(100e6, -3);
    expect(r.long).toBeCloseTo(300e6 / 24, -3);
    expect(r.week).toBeCloseTo(300e6 / 30, -3);
  });

  test("the burn the card and SPEED show is those plain spans, not a seasonally adjusted mean", () => {
    const s = state();
    const r = rateSpans(s, NOW);
    const b = burnRates(s, NOW, utc, cfg);
    expect(b.short).toBe(r.short ?? 0);
    expect(b.long).toBe(r.long ?? 0);
  });

  test("the simulator's demand averages the 7-day span", () => {
    // A calibrated account (120M tokens move its week by 12 points), so the model counts tokens.
    // Codex-shaped: a Claude account calibrates only inside an observed login-item run.
    const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG };
    const start = NOW - 40 * H;
    const s = M.observeAll(
      state(),
      [
        response(start, 0, 0.1),
        response(start + H, 120e6, 0.22),
        response(start + 3 * H, 120e6, 0.34),
        response(start + 6 * H, 120e6, 0.46),
        response(NOW - 30 * 60_000, 0, 0.76),
      ],
      cfg
    );
    const model = demandModel(s, NOW, 7 * 24 * H, utc, cfg)!;
    const mean = model.hours.reduce((a, h) => a + h.mean, 0) / model.hours.length;
    expect(mean).toBeCloseTo(rateSpans(s, NOW).week!, -4);
  });

  test("an hour only partly inside a span counts for the part inside it", () => {
    // 52 minutes past the hour: the last 2 hours start 8 minutes before the end of the hour two
    // hours back, so 8/60 of that hour's 100M counts, then the whole last hour.
    const at = NOW + 52 * 60_000;
    const r = rateSpans(state(), at);
    expect(r.short).toBeCloseTo((100e6 * (8 / 60) + 100e6) / 2, -3);
  });

  test("a minute's step never moves the 2-hour rate by a whole hour's tokens", () => {
    const before = rateSpans(state(), NOW + 59 * 60_000).short!;
    const after = rateSpans(state(), NOW + 60 * 60_000).short!;
    expect(Math.abs(after - before)).toBeLessThan(100e6 / 60);
  });
});
