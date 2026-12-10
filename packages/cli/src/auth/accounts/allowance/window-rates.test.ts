import { describe, expect, test } from "bun:test";
import { finishView, windowRates } from "./capacity.js";
import type { AccountView } from "./types.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const WEEK_MS = 168 * H;
const SIZE = 5e9; // tokens in one account's week

/** One account whose 7-day window opened `elapsedH` ago with `used` of it spent. */
function account(id: string, order: number, used: number, elapsedH: number): AccountView {
  return finishView(
    {
      account: id,
      order,
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10080,
          remaining: 1 - used,
          resetAt: NOW - elapsedH * H + WEEK_MS,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { "7d": { value: 1 / SIZE, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: NOW,
    },
    NOW
  );
}

describe("the window pace of a pool whose windows opened at different times", () => {
  test("a window opened 2 hours ago does not add its burst on top of the others' averages", () => {
    // One person, one account at a time: A served 2.5G over 100 h, then B 0.2G in the last 2 h.
    // 2.7G in 100 h is 27M tok/h; adding each window's own average would say 25M + 100M.
    const views = [account("a", 0, 0.5, 100), account("b", 1, 0.04, 2)];
    const rate = windowRates(views, NOW);
    expect(rate.cu).not.toBeNull();
    expect(rate.cu!).toBeCloseTo(2.7e9 / 100, -5);
    expect(rate.frac).toBeCloseTo(0.54 / 100, 8);
  });

  test("at that rate a full-week account serves for at least its share in hours", () => {
    const views = [account("a", 0, 0.5, 100), account("b", 1, 0.04, 2), account("c", 2, 0, 1)];
    const rate = windowRates(views, NOW).cu!;
    // C's whole week at the pool's pace: 5G at 27M tok/h is about 185 h, never a few hours.
    expect(SIZE / rate).toBeGreaterThan(150);
  });

  test("one account: its own used share over its elapsed time, as before", () => {
    const rate = windowRates([account("a", 0, 0.3, 30)], NOW);
    expect(rate.frac).toBeCloseTo(0.01, 8);
    expect(rate.cu!).toBeCloseTo((0.3 * SIZE) / 30, -3);
  });
});
