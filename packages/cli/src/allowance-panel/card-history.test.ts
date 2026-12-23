/**
 * The NEXT SWITCH card's chart reads past → now → future: left of `now`, the allowance used per
 * hour over the recent past (every account's drop in remaining, summed), dim, on the same
 * hours-per-column scale as the future bars, with a `−Nh` tick.
 * No usage in the history: the chart starts at `now`, as without history.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import * as forecast from "./forecast.js";
import { GOLDEN_NOW, switchChartRows, textOf, warnView, widthOf } from "./test-views.js";
import type { AllowanceHistory, AllowanceView } from "./view.js";

const HOUR = 3_600_000;
const now = GOLDEN_NOW;
const c = ALLOWANCE_DARK;
const { forecastLines, pastSpan, switchCardLines } = forecast;

/** Account 1 over the last 6 hours: 0.1 used in the hour to −5h, 0.2 to −3h, 0.1 to −1h. */
const ledger: AllowanceHistory[] = [
  {
    account: 1,
    points: [1, 0.9, 0.9, 0.7, 0.7, 0.6, 0.6].map((remaining, k) => ({
      at: now - (6 - k) * HOUR,
      remaining,
      observed: true,
    })),
  },
];

function expectUsage(actual: number[] | null, expected: number[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((value, i) => expect(actual![i]).toBeCloseTo(value, 10));
}

describe("pastUsageValues", () => {
  test("each column holds its largest hour's use, not the sum of its hours", () => {
    expectUsage(forecast.pastUsageValues(ledger, now, 6, 6), [0.1, 0, 0.2, 0, 0.1, 0]);
    expectUsage(forecast.pastUsageValues(ledger, now, 6, 2), [0.2, 0.1]);
  });

  test("usage of several accounts in one hour is summed; a refill is not usage", () => {
    const two: AllowanceHistory[] = [
      ...ledger,
      {
        account: 2,
        points: [
          { at: now - 2 * HOUR, remaining: 0.5, observed: true },
          { at: now - HOUR, remaining: 0.4, observed: true },
          // refilled: remaining rose, nothing used
          { at: now, remaining: 1, observed: true },
        ],
      },
    ];
    expectUsage(forecast.pastUsageValues(two, now, 6, 6), [0.1, 0, 0.2, 0, 0.2, 0]);
  });

  test("no history, one point, or no drop: nothing to draw", () => {
    expect(forecast.pastUsageValues(undefined, now, 6, 6)).toBeNull();
    expect(forecast.pastUsageValues([], now, 6, 6)).toBeNull();
    const flat = [{ account: 1, points: [{ at: now - HOUR, remaining: 0.5, observed: true }] }];
    expect(forecast.pastUsageValues(flat, now, 6, 6)).toBeNull();
    const idle = [
      {
        account: 1,
        points: [0.5, 0.5, 0.5].map((remaining, k) => ({
          at: now - (2 - k) * HOUR,
          remaining,
          observed: true,
        })),
      },
    ];
    expect(forecast.pastUsageValues(idle, now, 6, 6)).toBeNull();
  });
});

describe("pastSpan", () => {
  test("about a fifth of the chart, at most 24 hours, on the future's scale", () => {
    for (const [axisCells, end] of [
      [70, 60],
      [70, 6],
      [40, 384],
      [100, 12],
    ] as const) {
      const span = pastSpan(axisCells, end)!;
      const perCol = end / (axisCells - span.cells - 1);
      expect(span.hours).toBeCloseTo(span.cells * perCol, 6);
      expect(span.hours).toBeLessThanOrEqual(24 + perCol);
      expect(span.cells).toBeLessThanOrEqual(Math.floor((axisCells * 2) / 5));
    }
    // 60 h ahead on 70 cells: a fifth, 14 columns, is about 15 hours
    expect(pastSpan(70, 60)!.cells).toBe(14);
  });

  test("at least 6 hours where that takes no more than two fifths of the chart", () => {
    // 12 h ahead on 100 cells: a fifth would be under 3 h; 6 h takes about 40 columns
    const span = pastSpan(100, 12)!;
    expect(span.hours).toBeGreaterThanOrEqual(6);
    expect(span.cells).toBeLessThanOrEqual(40);
    // 6 h ahead on 70 cells: 6 h of past would take most of the chart, so a fifth stays
    expect(pastSpan(70, 6)!.cells).toBe(14);
  });

  test("never more than 24 hours, however far the future runs", () => {
    // 16 days ahead on 40 cells: one column is ~12 h, so the past keeps two columns
    const span = pastSpan(40, 384)!;
    expect(span.hours).toBeLessThanOrEqual(24 + 384 / (40 - span.cells - 1));
  });
});

function cardWith(history: AllowanceHistory[] | undefined, columns: number) {
  const view: AllowanceView = { ...warnView(), history: history ?? null };
  return switchCardLines(view, now, columns, c);
}

/** The axis row and the column of `now` in it. */
function axisOf(lines: string[]) {
  const axis = lines.find((l) => l.includes("now") && /─{4}/u.test(l)) ?? "";
  return { axis, at: axis.indexOf("now") };
}

describe("the card's chart", () => {
  test("the past sits left of now, its columns following the ledger, with a −Nh tick", () => {
    const lines = cardWith(ledger, 120);
    const { axis, at } = axisOf(lines.map(textOf));
    expect(at).toBeGreaterThan(4);
    expect(axis.slice(0, at)).toMatch(/−\d+h/u);
    const chart = switchChartRows(lines).map(textOf);
    // The largest hour reaches the top row. Without hourly data, every bar is left of now.
    expect(chart[0]?.slice(0, at)).toMatch(/█/u);
    expect(chart.map((line) => line.slice(at)).join("")).not.toMatch(/[▁-█]/u);
  });

  test("the past is dim", () => {
    const blocks = switchChartRows(cardWith(ledger, 120)).flatMap((l) =>
      l.flatMap((s) =>
        typeof s !== "string" && /^[ █▁-▇]+$/u.test(s.text) && s.text.includes("█") ? [s] : []
      )
    );
    expect(blocks.some((s) => s.color === c.dim)).toBe(true);
  });

  test("an empty ledger draws no past: the axis starts at now", () => {
    for (const h of [undefined, [] as AllowanceHistory[]]) {
      const { axis } = axisOf(cardWith(h, 120).map(textOf));
      expect(axis).not.toMatch(/−\d+h/u);
      expect(axis.replace(/^[┃\s]+/u, "").startsWith("now")).toBe(true);
    }
  });

  test.each([80, 120, 200])("every line fits within %i columns", (columns) => {
    const view: AllowanceView = { ...warnView(), history: ledger };
    for (const l of switchCardLines(view, now, columns, c))
      expect(widthOf(l)).toBeLessThanOrEqual(columns);
    for (const l of forecastLines({ view, now, columns, c }))
      expect(widthOf(l)).toBeLessThanOrEqual(columns);
  });
});
