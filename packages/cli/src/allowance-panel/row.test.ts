import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, chipInkFor, tint } from "./colors.js";
import { SHOW_CELLS } from "./lines.js";
import {
  MINUS,
  ROW_MIN_COLUMNS,
  allowanceRow,
  gaugeStep,
  profileChip,
  profileColor,
  rateValue,
} from "./row.js";
import { GOLDEN_NOW, noEvidenceReport, warnView } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

const c = ALLOWANCE_DARK;

describe("allowanceRow", () => {
  test("draws a row for the ok WARN report and none for an insufficient one", () => {
    expect(allowanceRow(warnView(), GOLDEN_NOW, 120, c)).not.toBeNull();
    const none = viewOfReport(noEvidenceReport(), { vendor: "Codex" });
    expect(allowanceRow(none, GOLDEN_NOW, 120, c)).toBeNull();
  });

  test("no row below ROW_MIN_COLUMNS", () => {
    expect(allowanceRow(warnView(), GOLDEN_NOW, ROW_MIN_COLUMNS - 1, c)).toBeNull();
    expect(allowanceRow(warnView(), GOLDEN_NOW, ROW_MIN_COLUMNS, c)).not.toBeNull();
  });

  test("with a ruler, the row takes every column but the button's", () => {
    for (const columns of [60, 100, 160, 240]) {
      const row = allowanceRow(warnView(), GOLDEN_NOW, columns, c)!;
      const text = row.segments.map((s) => s.text).join("");
      expect(text).toContain("now");
      expect(text).toEndWith("6d");
      expect(row.cells).toBe(columns - SHOW_CELLS - 1);
      expect([...text].length).toBe(row.cells);
    }
  });

  test("never wider than its room, at every width", () => {
    for (let columns = ROW_MIN_COLUMNS; columns <= 220; columns++) {
      const row = allowanceRow(warnView(), GOLDEN_NOW, columns, ALLOWANCE_LIGHT);
      if (row !== null) expect(row.cells).toBeLessThanOrEqual(columns - SHOW_CELLS - 1);
    }
  });
});

describe("the row's parts", () => {
  test.each([
    [null, 100, null],
    [100, null, null],
    [100, 0, 4],
    [0, 0, null],
    [100, -1, null],
    [0, 100, -4],
    [-1, 100, -4],
    [100, 100, 0],
    [200, 100, 4],
    [1600, 100, 4],
    [50, 100, -4],
    [141.42, 100, 2],
  ] as const)("gaugeStep(%p, %p) is %p", (rate, safe, step) => {
    expect(gaugeStep(rate, safe)).toBe(step);
  });

  test.each([
    [512, "512"],
    [9_400, "9.4k"],
    [124_000, "124k"],
    [1_600_000, "1.6M"],
    [-5, "0"],
  ])("rateValue(%p) is %p", (rate, said) => {
    expect(rateValue(rate)).toBe(said);
  });

  test("profile colours cycle through the twenty: account 21 takes account 1's", () => {
    expect(profileColor(1, c)).toBe(c.profiles[0]);
    expect(profileColor(8, c)).toBe(c.profiles[7]);
    expect(profileColor(20, c)).toBe(c.profiles[19]);
    expect(profileColor(21, c)).toBe(c.profiles[0]);
    expect(profileChip(2, c)).toEqual({
      text: " 2 ",
      color: chipInkFor(c.profiles[1]!),
      backgroundColor: c.profiles[1],
      bold: true,
    });
  });

  test("a lost share badge uses the minus sign U+2212", () => {
    expect(MINUS).toBe("−");
    const view = warnView();
    view.accounts[1]!.lostShare = 0.3;
    const row = allowanceRow(view, GOLDEN_NOW, 200, c)!;
    const text = row.segments.map((s) => s.text).join("");
    expect(text).toContain(`2${MINUS}30%`);
    const badge = row.segments.find((s) => s.text === "%" && s.backgroundColor !== undefined);
    expect(badge?.backgroundColor).toBe(tint(c.profiles[1], c, c.tintBadge));
  });
});
