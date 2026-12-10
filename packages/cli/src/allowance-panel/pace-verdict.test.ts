import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import { SPEED_LABELS, speedLines } from "./forecast.js";
import { SPEED_SLOW_SHARE, gaugeStep, paceVerdict, rateCells, verdictColor } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";

// One rule says whether the rate is fast: the speedometer's number, its gauge and the SPEED
// rows all read it, so 37M against a safe 30M never shows as safe in one place and too fast in
// another.

const c = ALLOWANCE_DARK;

describe("one pace verdict", () => {
  test("under 0.6× safe slow, up to safe fine, over it a bit fast, over 1.2× safe too fast", () => {
    expect(SPEED_SLOW_SHARE).toBe(0.6);
    expect(paceVerdict(30e6, 30e6)).toBe("fine");
    expect(paceVerdict(18e6, 30e6)).toBe("fine");
    expect(paceVerdict(17.9e6, 30e6)).toBe("slow");
    expect(paceVerdict(10e6, 30e6)).toBe("slow");
    expect(paceVerdict(0, 30e6)).toBe("slow");
    expect(paceVerdict(33e6, 30e6)).toBe("a bit fast");
    expect(paceVerdict(37e6, 30e6)).toBe("too fast");
  });

  test("the rate's colour follows the verdict: 37M against 30M is the bad colour", () => {
    expect(rateCells(37e6, 30e6, c)[0]?.color).toBe(c.bad);
    expect(rateCells(33e6, 30e6, c)[0]?.color).toBe(c.warn);
  });

  test("slow is drawn in the warn colour: allowance left unused is a loss too", () => {
    expect(verdictColor("slow", c)).toBe(c.warn);
    expect(verdictColor("fine", c)).toBe(c.ok);
  });

  test("the gauge's under side and the rate's colour do not change for a slow verdict", () => {
    expect(gaugeStep(10e6, 30e6)).toBe(-4);
    expect(gaugeStep(17e6, 30e6)).toBe(-3);
    expect(rateCells(10e6, 30e6, c)[0]?.color).toBe(c.under[2]);
  });

  test("SPEED says slow where the bar is in its blue slow zone: last day 10M against a safe 31M", () => {
    const view = eightAccountView();
    view.rate = { short: 25e6, long: 10e6, safe: 31e6 };
    const lines = speedLines(view, GOLDEN_NOW, 160, c);
    const day = lines.find((l) => textOf(l).startsWith(SPEED_LABELS.long))!;
    expect(textOf(day)).toMatch(/10M tok\/h +safe 31M tok\/h +slow$/u);
    const word = day.find((p) => typeof p !== "string" && p.text === "slow");
    expect(typeof word !== "string" && word?.color).toBe(c.warn);
    const short = lines.find((l) => textOf(l).startsWith(SPEED_LABELS.short))!;
    expect(textOf(short)).toMatch(/safe 31M tok\/h +fine/u);
  });

  test("the gauge leaves the safe middle once the rate is over safe", () => {
    expect(gaugeStep(37e6, 30e6)).toBeGreaterThanOrEqual(2);
    expect(gaugeStep(33e6, 30e6)).toBe(1);
    expect(gaugeStep(30e6, 30e6)).toBe(0);
  });
});
