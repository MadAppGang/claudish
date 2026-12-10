import { describe, expect, test } from "bun:test";
import { finishView } from "./capacity.js";
import { createWorld, stepBucket } from "./step.js";
import type { AccountView, ViewWindow } from "./types.js";

const H = 3_600_000;
const T = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";
const FIVE = "len:300";
const WEEK = "len:10080";

/** An account whose 5-hour window is not open yet (no reset time, nothing used) and whose week is full. */
function unopened(): AccountView {
  const w = (
    key: string,
    slot: string,
    lengthMinutes: number,
    resetAt: number | null
  ): ViewWindow => ({
    key,
    slot,
    lengthMinutes,
    remaining: 1,
    resetAt,
    provenance: "observed",
    semantics: "fixed-start",
    quantum: 0.01,
    rejected: false,
  });
  return finishView(
    {
      account: A,
      order: 0,
      windows: [w(FIVE, "5h", 300, null), w(WEEK, "7d", 10080, T + 150 * H)],
      // 1M tokens fill the 5-hour window, 50M the week.
      beta: {
        [FIVE]: { value: 1e-6, relSd: 0, quality: "calibrated" },
        [WEEK]: { value: 2e-8, relSd: 0, quality: "calibrated" },
      },
      kappa: {},
      externalPerHour: { value: 0, relSd: 0, quality: "calibrated" },
      observedAt: T,
    },
    T
  );
}

describe("an unopened fixed window opens at its first use and resets one length later", () => {
  test("drained in the first hour, the account serves again once its 5-hour window refills", () => {
    const world = createWorld([unopened()], T);
    const decide = () => A;
    const cfg = { SHORT_WINDOW_MAX_MIN: 360 };
    const served: number[] = [];
    for (let k = 0; k < 7; k++) served.push(stepBucket(world, k, 2_000_000, decide, cfg).served);
    // Hour 0 takes the 5-hour window's 1M; hours 1 to 4 are blocked by it.
    expect(served[0]).toBeCloseTo(1_000_000, -2);
    expect(served.slice(1, 5)).toEqual([0, 0, 0, 0]);
    // It opened at hour 0, so it resets at hour 5 and serves again.
    expect(served[5]).toBeCloseTo(1_000_000, -2);
    const five = world.views[0]!.windows.find((x) => x.key === FIVE)!;
    expect(five.resetAt).toBe(T + 10 * H);
  });
});
