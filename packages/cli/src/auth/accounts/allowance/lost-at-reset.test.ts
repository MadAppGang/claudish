/**
 * LOST (`lostAtReset`, the table's LOST column and the week chart's `−N% lost` tag, both from the
 * view's `lostShare`) is the share of the whole weekly window that refills unused, in the same
 * points as 7D LEFT:
 *
 *   LOST = LEFT − (1 − mark) − drain before the refill, floored at 0,
 *
 * where 1 − mark is the reserve kept above the switch-at mark. So LEFT − LOST is the reserve plus
 * the forecast's drain. The numbers are the shape of a real report: an account with 39 % left and
 * a refill in 23 h, one at an 80 % weekly maximum with 81 % left.
 */
import { describe, expect, test } from "bun:test";
import { lostAtResetOf } from "./trajectory.js";
import type { AccountView } from "./types.js";

const NOW = Date.parse("2026-12-09T23:46:52Z");
const REFILL = NOW + 23 * 3_600_000;

function view(id: string, left: number, max?: number): AccountView {
  return {
    account: id,
    governing: "7d",
    windows: [{ key: "7d", slot: "7d", remaining: left, resetAt: REFILL, semantics: "fixed" }],
    ...(max !== undefined ? { maxUsageByWindow: { "7d": max } } : {}),
  } as unknown as AccountView;
}

/** One path that drains `drain` of the window before the refill, recorded as the simulator does. */
function path(v: AccountView, drain: number, mark: number) {
  const left = (v.windows[0]?.remaining ?? 0) - drain;
  return {
    leftoverAtReset: { [v.account]: Math.max(0, left - (1 - mark)) },
    remainingAt: [],
  } as unknown as Parameters<typeof lostAtResetOf>[0][number];
}

const lostOf = (v: AccountView, drain: number, mark: number) =>
  lostAtResetOf([path(v, drain, mark)], [v], { thresholds: {} })[v.account]?.q.p50;

describe("LOST in points of the week, against LEFT and the forecast's drain", () => {
  test("39 % left at the default 99 % mark, untouched: −38 points", () => {
    expect(lostOf(view("acct4", 0.39), 0, 0.99)).toBeCloseTo(0.38, 6);
  });

  test("the same account drained 10 points before its refill: LOST is 10 points lower", () => {
    expect(lostOf(view("acct4", 0.39), 0.1, 0.99)).toBeCloseTo(0.28, 6);
  });

  test("81 % left at an 80 % maximum, untouched: −61 points, the 20-point reserve kept", () => {
    expect(lostOf(view("acct6", 0.81, 0.8), 0, 0.8)).toBeCloseTo(0.61, 6);
  });

  test("drained below the reserve: nothing lost, never negative", () => {
    expect(lostOf(view("acct6", 0.81, 0.8), 0.7, 0.8)).toBe(0);
  });
});
