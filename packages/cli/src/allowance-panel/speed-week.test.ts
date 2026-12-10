import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "../auth/accounts/allowance/constants.js";
import { weekRate } from "../auth/accounts/allowance/profile.js";
import { initialState, observeAll } from "../auth/accounts/allowance/state.js";
import type { AllowanceEvent } from "../auth/accounts/allowance/types.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { SPEED_LABELS, forecastPages, speedLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

const H = 3_600_000;
const T = Date.parse("2026-12-04T00:00:00Z");
const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" as const };

function hourly(hours: number, tokens: number, tag = "w"): AllowanceEvent[] {
  return Array.from({ length: hours }, (_, i) => ({
    kind: "response",
    id: `${tag}${i}:0:aaaaaaaaaaaa`,
    at: T - (hours - i) * H + 30 * 60_000,
    account: "aaaaaaaaaaaa",
    session: null,
    model: "m",
    tokens: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 },
    finalInput: tokens,
    windows: null,
    outcome: "ok",
  }));
}

describe("weekRate: plain tokens per hour over the last 7 days", () => {
  test("the mean over the hours the ledger covers in the last 168 h", () => {
    const s = observeAll(initialState(), hourly(72, 1_000_000), cfg);
    expect(weekRate(s, T)).toBeCloseTo(1_000_000, -2);
  });

  test("only the last 168 h count", () => {
    const old = hourly(200, 2_000_000, "old").slice(0, 32);
    const s = observeAll(initialState(), [...old, ...hourly(168, 1_000_000)], cfg);
    expect(weekRate(s, T)).toBeCloseTo(1_000_000, -2);
  });

  test("under a day of ledger: null, as the day's rate is", () => {
    expect(weekRate(observeAll(initialState(), hourly(10, 1_000_000), cfg), T)).toBeNull();
  });
});

describe("the SPEED block's 7-day row", () => {
  const view = () => {
    const v = eightAccountView();
    v.rate = { short: 97e6, long: 132e6, week: 150e6, safe: 376e6 };
    return v;
  };

  test("a third row, last 7 days, with the bar, tok/h, safe and the verdict", () => {
    const lines = speedLines(view(), GOLDEN_NOW, 160, ALLOWANCE_DARK).map(textOf);
    const row = lines.find((l) => l.startsWith(SPEED_LABELS.week));
    expect(row).toBeDefined();
    expect(row).toMatch(/150M tok\/h +safe 376M tok\/h +slow/u);
    const order = lines.map((l) => l.split(/ {2,}/)[0]);
    expect(order.indexOf(SPEED_LABELS.long)).toBeLessThan(order.indexOf(SPEED_LABELS.week));
  });

  test("the report carries it as burn.week and the view as rate.week", () => {
    const report = warnReport();
    const v = viewOfReport(
      { ...report, burn: { ...report.burn, week: 123 } },
      { vendor: "Claude" }
    );
    expect(v.rate.week).toBe(123);
  });

  test("on a short terminal the 7-day row is the first speed row dropped", () => {
    const { pages } = forecastPages({
      view: view(),
      now: GOLDEN_NOW,
      columns: 160,
      c: ALLOWANCE_DARK,
    });
    const speed = pages.find((p) => p.id === "speed")!;
    expect(speed.lines.map(textOf).some((l) => l.startsWith(SPEED_LABELS.week))).toBe(true);
    const short = speed.short!.map(textOf);
    expect(short.some((l) => l.startsWith(SPEED_LABELS.week))).toBe(false);
    expect(short.some((l) => l.startsWith(SPEED_LABELS.long))).toBe(true);
  });
});

describe("the week row says the span it really covers (burn.weekHours)", () => {
  test("under 168 hours: `last 3.4 days`; a full week: `last 7 days`", () => {
    const view = eightAccountView();
    view.rate = { ...view.rate, week: 1_000_000, weekHours: 81.6 };
    const short = speedLines(view, GOLDEN_NOW, 200, ALLOWANCE_DARK).map(textOf).join("\n");
    expect(short).toContain("last 3.4 days");
    expect(short).not.toContain("last 7 days");
    view.rate = { ...view.rate, weekHours: 168 };
    expect(speedLines(view, GOLDEN_NOW, 200, ALLOWANCE_DARK).map(textOf).join("\n")).toContain(
      "last 7 days"
    );
  });

  test("view-of-report carries burn.weekHours", () => {
    const report = warnReport();
    (report.burn as { week?: number | null }).week = 2_000_000;
    (report.burn as { weekHours?: number | null }).weekHours = 40;
    expect(viewOfReport(report, { vendor: "Claude" }).rate.weekHours).toBe(40);
  });
});
