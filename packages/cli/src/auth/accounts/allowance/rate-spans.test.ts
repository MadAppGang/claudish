import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { demandModel } from "./forecast.js";
import * as M from "./index.js";
import { burnRates, rateSpans } from "./profile.js";
import type { AllowanceConfig, AllowanceEvent } from "./types.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const utc = { offsets: [] };
const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };

function response(at: number, tokens: number, used?: number): AllowanceEvent {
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
