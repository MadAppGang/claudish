/**
 * How much of a 5-hour window one unit of the weekly window takes, measured from readings of the
 * two taken together, although a run of unchanged weekly readings keeps only its first and newest.
 */

import { describe, expect, test } from "bun:test";
import { calibration } from "./calibrate.js";
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { HOUR, MINUTE, T0, WEEK, cfg } from "./percent-pool.test-data.js";
import { initialState, observeAll } from "./state.js";
import type { AllowanceEvent, WindowReading } from "./types.js";

const codex = { ...DEFAULT_ALLOWANCE_CONFIG };

/** One snapshot: the 5-hour share, and the weekly one unless the answer left it out. */
function read(at: number, five: number, week: number | null, resetAt = T0 + 5 * HOUR) {
  const window = (key: string, lengthMinutes: number, used: number, reset: number) =>
    ({
      key,
      slot: key,
      lengthMinutes,
      usedFraction: used,
      quantum: 0.01,
      resetAt: reset,
      rejected: false,
    }) satisfies WindowReading;
  const windows = [window("5h", 300, five, resetAt)];
  if (week !== null) windows.push(window("7d", 10_080, week, T0 + WEEK));
  return { kind: "snapshot", at, account: "a", windows } satisfies AllowanceEvent;
}

const ratio = (events: AllowanceEvent[], config = cfg) => {
  const s = observeAll(initialState(), events, config);
  return calibration(s, "a", config).kappa["5h"]?.value;
};

describe("the 5-hour share one weekly share takes", () => {
  // The 5-hour window rises by 0.01 every 4 minutes; the weekly one stands still, then shows it all.
  const still = Array.from({ length: 66 }, (_, k) =>
    read(T0 + k * 4 * MINUTE, k / 100, k < 65 ? 0.1 : 0.2)
  );

  test("a rise beside an unchanged weekly reading counts, however long it stands still", () => {
    expect(ratio(still)).toBeCloseTo(6.5, 9);
    expect(ratio(still, codex)).toBeCloseTo(6.5, 9);
  });

  test("steady use read every 5 minutes in whole percents gives its ratio", () => {
    // 0.05 of a 5-hour window an hour: a weekly percent takes 78 minutes to show.
    const events: AllowanceEvent[] = [];
    const percent = (x: number) => Math.floor(x * 100 + 1e-9) / 100;
    for (let at = T0; at < T0 + 100 * HOUR; at += 5 * MINUTE) {
      const reset = T0 + (Math.floor((at - T0) / (5 * HOUR)) + 1) * 5 * HOUR;
      const five = 0.05 * ((at - (reset - 5 * HOUR)) / HOUR);
      events.push(read(at, percent(five), percent((0.05 * (at - T0)) / HOUR / 6.5), reset));
    }
    // The one 5-minute step a refill of the 5-hour window falls in is lost: 1 of 60.
    expect(Math.abs(ratio(events)! / 6.5 - 1)).toBeLessThan(1 / 30);
  });

  test("between two weekly readings that differ the value is not known, and the pair is skipped", () => {
    const events = [
      read(T0, 0, 0.1),
      read(T0 + HOUR, 0.3, null),
      read(T0 + 2 * HOUR, 0.5, 0.2),
      read(T0 + 3 * HOUR, 0.6, 0.22),
    ];
    expect(ratio(events)).toBeCloseTo(0.1 / 0.02, 9);
  });
});
