import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "./colors.js";
import {
  COMPACT_COLUMNS,
  FORECAST_TEXT,
  blockedNowText,
  forecastLines,
  gapLines,
  leftNowLines,
  nextSwitch,
  relayLines,
  untilText,
} from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import {
  GOLDEN_NOW,
  eightAccountView,
  noEvidenceReport,
  textOf,
  textOfAll,
  warnView,
  widthOf,
} from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const c = ALLOWANCE_DARK;

function segments(lines: readonly PaneLine[]): PaneSegment[] {
  return lines.flatMap((l) => l.filter((p): p is PaneSegment => typeof p !== "string"));
}

function noForecast(view: AllowanceView): AllowanceView {
  return {
    ...view,
    switches: null,
    gaps: [],
    rate: { short: null, long: null, safe: null },
  };
}

describe("forecastLines on the golden WARN report", () => {
  test("draws the headline, NEXT SWITCH, the relay strip, next, SPEED and LEFT NOW, and no SESSIONS", () => {
    const text = textOfAll(forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: 120, c }));
    expect(text).toContain("Codex runs out in");
    expect(text).toContain(FORECAST_TEXT.nextSwitch);
    expect(text).toContain("THIS WEEK");
    expect(text).toContain("▶ predicted");
    expect(text).toContain("SPEED");
    expect(text).toContain("ACCOUNT");
    expect(text).not.toContain("SESSIONS");
  });

  test("no line is wider than its columns, at every width from 20 to 220", () => {
    for (const palette of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      for (let columns = 20; columns <= 220; columns += 3) {
        for (const now of [GOLDEN_NOW, GOLDEN_NOW + 30 * H, GOLDEN_NOW + 80 * H]) {
          const lines = forecastLines({ view: warnView(), now, columns, c: palette });
          for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
        }
      }
    }
  });

  test("no line is wider than its columns for the Claude pool, blocked now, with 40-character labels", () => {
    const base = warnView({ vendor: "Claude" });
    const view: AllowanceView = {
      ...base,
      blockedNow: true,
      accounts: base.accounts.map((a, i) => ({ ...a, label: `${"x".repeat(39)}${i}` })),
      switchAt: { pool: { "5h": 0.9, week: 0.95 }, accounts: { 2: { week: 0.6 } } },
    };
    for (let columns = 20; columns <= 220; columns++) {
      const lines = forecastLines({ view, now: GOLDEN_NOW, columns, c });
      for (const line of lines) expect(widthOf(line)).toBeLessThanOrEqual(columns);
    }
  });

  test("below COMPACT_COLUMNS draws no relay strip and no SPEED", () => {
    const text = textOfAll(
      forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: COMPACT_COLUMNS - 1, c })
    );
    expect(text).not.toContain("▶ predicted");
    expect(text).not.toContain("SPEED");
    expect(text).toContain("ACCOUNT");
  });

  test("relay: false leaves the relay strip out and keeps the rest", () => {
    const text = textOfAll(
      forecastLines({ view: warnView(), now: GOLDEN_NOW, columns: 120, c, relay: false })
    );
    expect(text).not.toContain("▶ predicted");
    expect(text).toContain(FORECAST_TEXT.nextSwitch);
    expect(text).toContain("ACCOUNT");
  });

  test("a report that is not ok says only that not enough usage is recorded", () => {
    const view = viewOfReport(noEvidenceReport(), { vendor: "Codex" });
    expect(forecastLines({ view, now: GOLDEN_NOW, columns: 100, c })).toEqual([
      [{ text: FORECAST_TEXT.insufficient, color: c.dim }],
    ]);
  });
});

describe("the vendor's name", () => {
  test("blockedNow names the vendor in the bad colour", () => {
    const view: AllowanceView = { ...warnView({ vendor: "Claude" }), blockedNow: true };
    const lines = gapLines(view, GOLDEN_NOW, c, 100);
    expect(textOf(lines[0]!)).toBe(`╳ ${blockedNowText("Claude")}`);
    expect(blockedNowText("Claude")).toBe("Claude has nothing left now");
    expect(segments([lines[0]!]).every((s) => s.color === c.bad)).toBe(true);
  });

  test("a gap ahead reads `<vendor> runs out in`, and a started one `<vendor> is out now`", () => {
    const view = warnView({ vendor: "Claude" });
    expect(textOfAll(gapLines(view, GOLDEN_NOW, c))).toContain("Claude runs out in");
    const started = gapLines(view, view.gaps[0]!.startAt + H, c);
    expect(textOfAll(started)).toContain("Claude is out now");
    expect(textOfAll(started)).not.toContain("Codex");
  });
});

describe("with no forecast (switches null)", () => {
  test("the relay strip draws no `active` row and no predicted use ahead", () => {
    const lines = relayLines(noForecast(warnView()), GOLDEN_NOW, 120, c);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((l) => textOf(l).trimStart().startsWith("active"))).toBe(false);
    expect(textOfAll(lines)).not.toContain("▓");
  });

  test("the relay strip with a forecast still draws `active`", () => {
    const lines = relayLines(warnView(), GOLDEN_NOW, 120, c);
    expect(lines.some((l) => textOf(l).startsWith("active"))).toBe(true);
  });

  test("forecastLines leaves out NEXT SWITCH, next and SPEED", () => {
    const text = textOfAll(
      forecastLines({ view: noForecast(warnView()), now: GOLDEN_NOW, columns: 120, c })
    );
    expect(text).not.toContain(FORECAST_TEXT.nextSwitch);
    expect(text).not.toContain("SPEED");
    expect(text).toContain("ACCOUNT");
  });

  test("LEFT NOW marks the switching rule's pick as `next`", () => {
    const view = { ...noForecast(warnView()), nextAccount: 2 };
    const rows = leftNowLines(view, GOLDEN_NOW, c, 120).map(textOf);
    expect(rows[2]).toContain("next");
    expect(rows[1]).toContain("active");
  });

  test("LEFT NOW draws no `next` without a pick", () => {
    const rows = leftNowLines(noForecast(warnView()), GOLDEN_NOW, c, 120).map(textOf);
    expect(rows.slice(1).some((r) => / next /.test(r))).toBe(false);
  });
});

describe("LEFT NOW's `next` with a forecast", () => {
  test("the forecast's next switch and the switching rule's pick agree on the golden report", () => {
    const view = warnView({ nextAccountId: "bbbbbbbbbbbb" });
    expect(view.nextAccount).toBe(2);
    expect(nextSwitch(view, GOLDEN_NOW)?.account).toBe(view.nextAccount!);
  });

  test("the forecast's next switch wins over the pick", () => {
    const view = { ...warnView(), nextAccount: 1 };
    const rows = leftNowLines(view, GOLDEN_NOW, c, 120).map(textOf);
    expect(rows[2]).toContain("next");
  });
});

describe("the threshold column", () => {
  // Each account with a 5-hour window open too: one without reads `--` for 5H.
  const withSwitchAt = (accounts: Record<number, { "5h"?: number; week?: number }> = {}) => {
    const view = warnView();
    for (const a of view.accounts)
      if (!a.windows.some((w) => w.span === "5h"))
        a.windows.push({
          span: "5h",
          usedFraction: 0.1,
          resetAt: GOLDEN_NOW + 3_600_000,
          observed: true,
        });
    return { ...view, switchAt: { pool: { "5h": 0.9 }, accounts } };
  };

  test("no switch-at values: no THRESHOLD column", () => {
    expect(textOfAll(leftNowLines(warnView(), GOLDEN_NOW, c, 200))).not.toContain("THRESHOLD");
  });

  test("an account with no 5-hour window open reads -- for 5H, even with its own value", () => {
    // Account 3: a week reading only, and its own 5-hour value of 60 (eightAccountView).
    const lines = leftNowLines(eightAccountView(), GOLDEN_NOW, c, 200);
    const row = textOf(lines[3]!);
    expect(row).toContain("--·100");
    expect(row).not.toContain("60·100");
    // An account with a 5-hour window keeps its value.
    expect(textOf(lines[1]!)).toContain("90·100");
  });

  test("an account's own value bold in the text colour, one from the pool dim", () => {
    const lines = leftNowLines(withSwitchAt({ 2: { week: 0.6 } }), GOLDEN_NOW, c, 200);
    const header = textOf(lines[0]!);
    expect(header).toContain(FORECAST_TEXT.switchAt);
    expect(header.indexOf(FORECAST_TEXT.switchAt)).toBeLessThan(
      header.indexOf(FORECAST_TEXT.lostHead)
    );
    expect(textOf(lines[1]!)).toContain("90·100");
    expect(textOf(lines[2]!)).toContain("90·60");
    const own = segments([lines[2]!]).find((s) => s.text.trim() === "60");
    expect(own).toEqual({ text: "60 ", color: c.text, bold: true });
    const pooled = segments([lines[2]!]).find((s) => s.text.trim() === "90");
    expect(pooled?.color).toBe(c.dim);
    expect(pooled?.bold).toBeUndefined();
  });

  test("narrowing, the THRESHOLD column goes before the UNUSED column", () => {
    const view = withSwitchAt();
    const wide = textOf(leftNowLines(view, GOLDEN_NOW, c, 200)[0]!);
    let columns = [...wide].length;
    while (textOf(leftNowLines(view, GOLDEN_NOW, c, columns)[0]!).includes("THRESHOLD")) columns--;
    const narrow = textOf(leftNowLines(view, GOLDEN_NOW, c, columns)[0]!);
    expect(narrow).toContain(FORECAST_TEXT.lostHead);
  });

  test("forecastLines draws no pool threshold line above LEFT NOW", () => {
    const lines = forecastLines({ view: withSwitchAt(), now: GOLDEN_NOW, columns: 160, c }).map(
      textOf
    );
    const at = lines.findIndex((l) => l.startsWith("ACCOUNT"));
    expect(lines[at - 1]).toBe("");
    expect(lines.join("\n")).not.toMatch(/default threshold|SWITCH AT|all accounts/u);
  });
});

describe("untilText", () => {
  test.each([
    [0, "now"],
    [-5, "now"],
    [Number.NaN, "now"],
    [59_000, "<1m"],
    [52 * 60_000, "52m"],
    [(7 * 60 + 52) * 60_000, "7h 52m"],
    [(28 * 60 + 5) * 60_000, "1d 4h"],
  ])("%p → %p", (ms, said) => {
    expect(untilText(ms)).toBe(said);
  });
});
