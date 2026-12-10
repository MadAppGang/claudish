import { describe, expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import type { SimResult } from "./simulate.js";
import { lostAtResetOf } from "./trajectory.js";
import type { AccountView } from "./types.js";

// The lost share is in points of the whole window, the unit of LEFT, and counts only allowance
// below the switch-at mark: the reserve above it is kept, never lost, so an account nobody touches
// at the default 99 % switch-at loses 99 points.

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";

function view(remaining: number): AccountView {
  return finishView(
    {
      account: A,
      order: 0,
      windows: [
        {
          key: "7d",
          slot: "7d",
          lengthMinutes: 10080,
          remaining,
          resetAt: NOW + 100 * H,
          provenance: "observed",
          semantics: "fixed-start",
          quantum: 0.01,
          rejected: false,
        },
      ],
      beta: { "7d": { value: 1e-9, relSd: 0, quality: "calibrated" } },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: NOW,
    },
    NOW
  );
}

function pathLeaving(left: number): SimResult {
  return {
    start: NOW,
    buckets: 2,
    leftoverAtReset: { [A]: null },
    remainingAt: [{ [A]: { "7d": left } }, { [A]: { "7d": left } }],
  } as unknown as SimResult;
}

const cfg = { thresholds: { switchAt: 0.99 } };

describe("lost at the refill, in points of the week", () => {
  test("an untouched account at the default 99% switch-at loses 99 points", () => {
    const out = lostAtResetOf([pathLeaving(1)], [view(1)], cfg);
    expect(out[A]?.q.p50).toBeCloseTo(0.99, 9);
  });

  test("an account drained to its switch-at loses nothing", () => {
    const out = lostAtResetOf([pathLeaving(0.01)], [view(0.01)], cfg);
    expect(out[A]?.q.p50).toBeCloseTo(0, 9);
  });

  test("half of the drainable allowance left reads half of it in points", () => {
    const left = 0.01 + 0.99 / 2;
    const out = lostAtResetOf([pathLeaving(left)], [view(left)], cfg);
    expect(out[A]?.q.p50).toBeCloseTo(0.495, 9);
  });
});
