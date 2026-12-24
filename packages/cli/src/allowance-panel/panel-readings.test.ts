/**
 * What the panel's cells and the week chart say, read the way a person reads them:
 * - LEFT NOW's window columns are headed `5H LEFT` / `7D LEFT` (the share left, never the share used);
 * - the week chart's switch bracket is drawn in a neutral colour, never an account's;
 * - the week chart's past is the smaller part, at most a fifth and at most 24 hours; the future the rest;
 * - an exhausted account (a window over 90 % used) has a red bar from now to that window's refill,
 *   strongest at 100 %, medium over 95 %, light over 90 %, with its legend entry;
 * - the share a refill throws away reads as a loss: column `LOST`, `−52% ↻1d23h`, and on the chart
 *   `−52% lost` in the dim reddish `lost` colour with no fill.
 */
import { describe, expect, test } from "bun:test";
import { withSwitchAtScale } from "../auth/accounts/switch-at-view.js";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, type AllowanceColors, tint } from "./colors.js";
import {
  EXHAUSTED_TINTS,
  RELAY_DAYS,
  drawnMarks,
  forecastLines,
  leftNowLines,
  legendLines,
  relayLines,
  weekStart,
} from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, widthOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const HOUR = 3_600_000;
const THEMES: [string, AllowanceColors][] = [
  ["dark", ALLOWANCE_DARK],
  ["light", ALLOWANCE_LIGHT],
];

describe("LEFT NOW says what its window cells are", () => {
  test("the 5H and 7D columns are headed as the share left", () => {
    const head = textOf(leftNowLines(eightAccountView(), GOLDEN_NOW, ALLOWANCE_DARK, 200)[0]!);
    expect(head).toMatch(/\b5H LEFT\b/u);
    expect(head).toMatch(/\b7D LEFT\b/u);
  });
});

describe("the share a refill throws away reads as a loss", () => {
  for (const [name, c] of THEMES) {
    test(`LOST column, −NN% ↻<dur>, in the lost colour (${name})`, () => {
      const lines = leftNowLines(eightAccountView(), GOLDEN_NOW, c, 200);
      const head = textOf(lines[0]!);
      expect(head).toMatch(/\bLOST\b/u);
      expect(head).not.toMatch(/UNUSED/u);
      // Account 1 loses 12 % at its refill in 4d0h, account 2 40 % in 6d0h (eightAccountView).
      expect(textOf(lines[1]!)).toMatch(/−12% ↻4d0h/u);
      // Account 2 is not in use: its row has no tint, so the share keeps the lost colour.
      const row = lines[2]!;
      expect(textOf(row)).toMatch(/−40% ↻6d0h/u);
      const pct = row.find((p) => typeof p !== "string" && p.text === "−40%");
      expect(typeof pct === "object" && pct !== null ? pct.color : undefined).toBe(c.lost);
    });

    test(`on the week chart, −NN% lost in the lost colour, with no fill (${name})`, () => {
      const lines = relayLines(eightAccountView(), GOLDEN_NOW, 200, c);
      const segs = lines.flatMap((l) => l.filter((p) => typeof p !== "string"));
      const tag = segs.filter(
        (p) => typeof p !== "string" && /^[−\-\dlost% ]$/u.test(p.text) && p.color === c.lost
      );
      expect(tag.length).toBeGreaterThan(0);
      // No amber fill any more (an active row keeps only its own row tint).
      for (const p of tag) if (typeof p !== "string") expect(p.backgroundColor).not.toBe(c.warn);
      expect(lines.map(textOf).join("\n")).toMatch(/−\d+% lost|−\d+%/u);
    });
  }

  test("the lost colour is weaker than every exhausted red, in both themes", () => {
    for (const [, c] of THEMES) {
      const reds = EXHAUSTED_TINTS.map((k) => tint(c.bad, c, k));
      expect(reds).not.toContain(c.lost);
      expect(c.lost).not.toBe(c.bad);
      expect(c.lost).not.toBe(c.warn);
    }
  });
});

/** The head row's `┃` (now) and the strip's width, in cells after the label column. */
function nowSplit(lines: ReturnType<typeof relayLines>) {
  const head = lines.find((l) => textOf(l).includes("predicted") || textOf(l).includes("◀"))!;
  const t = textOf(head);
  const nowAt = t.indexOf("┃");
  const daysRow = textOf(lines[1]!);
  const stripStart = daysRow.search(/\S/u);
  const stripEnd = Math.max(...lines.map(widthOf));
  return { past: nowAt - stripStart, future: stripEnd - nowAt - 1 };
}

/** Every time in the view moved by `ms` (epoch milliseconds are the only numbers over 1e12 in it). */
function shifted<T>(value: T, ms: number): T {
  const walk = (v: unknown): unknown =>
    typeof v === "number"
      ? v > 1e12
        ? v + ms
        : v
      : Array.isArray(v)
        ? v.map(walk)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
          : v;
  return walk(value) as T;
}

describe("the week chart gives the future the larger part", () => {
  // A Saturday afternoon, when the calendar week put six days of past on screen: the test view and
  // its clock moved five days on from its Monday.
  const move = weekStart(GOLDEN_NOW) + 5 * 24 * HOUR + 15 * HOUR - GOLDEN_NOW;
  const saturday = GOLDEN_NOW + move;
  const satView = () => shifted(eightAccountView(), move);
  for (const columns of [80, 120, 200]) {
    test(`at ${columns} columns the past is at most a fifth and at most 24 h`, () => {
      const lines = relayLines(satView(), saturday, columns, ALLOWANCE_DARK);
      expect(lines.length).toBeGreaterThan(0);
      const { past, future } = nowSplit(lines);
      const strip = past + future + 1;
      expect(past).toBeLessThanOrEqual(Math.ceil(strip / 5));
      expect(past * ((RELAY_DAYS * 24) / strip)).toBeLessThanOrEqual(
        24 + (RELAY_DAYS * 24) / strip
      );
      expect(future).toBeGreaterThan(past * 3);
      for (const l of lines) expect(widthOf(l)).toBeLessThanOrEqual(columns);
    });
  }

  test("the day row still names today", () => {
    const lines = relayLines(satView(), saturday, 200, ALLOWANCE_DARK);
    expect(textOf(lines[1]!)).toMatch(/\bSat\b/u);
    expect(textOf(lines[0]!)).toMatch(/^\s*THIS WEEK\b/u);
  });
});

describe("the switch bracket is no account's colour", () => {
  for (const [name, c] of THEMES) {
    test(`├─┼─┤ is drawn neutral (${name})`, () => {
      const view = eightAccountView();
      const lines = relayLines(view, GOLDEN_NOW, 200, c);
      const row = lines.find((l) => textOf(l).trimStart().startsWith("switch"))!;
      const marks = row.filter((p) => typeof p !== "string" && /^[├┼┤─]$/u.test(p.text));
      expect(marks.length).toBeGreaterThan(0);
      for (const m of marks) {
        if (typeof m === "string") continue;
        expect(c.profiles).not.toContain(m.color);
        expect(m.color).toBe(c.dim);
      }
    });
  }
});

/** eightAccountView with account `n`'s week used at `used`, refilling 30 h from now (4: no takeover has it). */
function exhaustedAt(used: number, n = 4): AllowanceView {
  const view = eightAccountView();
  const a = view.accounts.find((x) => x.number === n)!;
  a.windows = [
    { span: "week", usedFraction: used, resetAt: GOLDEN_NOW + 30 * HOUR, observed: true },
  ];
  // The reds are the switching rule's facts, as the screen and the MCP render fill them.
  return withSwitchAtScale(view);
}

describe("an exhausted account has a red bar until its refill", () => {
  for (const [name, c] of THEMES) {
    test(`strongest at 100 %, medium over 95 %, light over 90 %, none at 90 % (${name})`, () => {
      const colorsOf = (used: number) => {
        const lines = relayLines(exhaustedAt(used), GOLDEN_NOW, 200, c);
        const lane = lines.find((l) => /^\s*4\s/u.test(textOf(l)))!;
        return lane.flatMap((p) => (typeof p !== "string" && p.text === "━" ? [p.color] : []));
      };
      const full = colorsOf(1);
      expect(full.length).toBeGreaterThan(0);
      expect(new Set(full)).toEqual(new Set([tint(c.bad, c, EXHAUSTED_TINTS[0])]));
      expect(new Set(colorsOf(0.97))).toEqual(new Set([tint(c.bad, c, EXHAUSTED_TINTS[1])]));
      expect(new Set(colorsOf(0.92))).toEqual(new Set([tint(c.bad, c, EXHAUSTED_TINTS[2])]));
      expect(colorsOf(0.9)).toEqual([]);
    });
  }

  test("the bar runs from now to the refill, and the legend explains it", () => {
    const view = exhaustedAt(1);
    const lines = relayLines(view, GOLDEN_NOW, 200, ALLOWANCE_DARK);
    const lane = lines.find((l) => /^\s*4\s/u.test(textOf(l)))!;
    const t = textOf(lane);
    const head = textOf(lines.find((l) => textOf(l).includes("◀") || textOf(l).includes("▶"))!);
    const nowAt = head.indexOf("┃");
    expect(t.indexOf("━")).toBe(nowAt + 1);
    // 30 h at the 200-column scale ends well before the strip's end.
    expect(t.lastIndexOf("━")).toBeLessThan(t.length - 5);
    expect(drawnMarks(lines).has("━")).toBe(true);
    const legend = legendLines(drawnMarks(lines), ALLOWANCE_DARK, 200).map(textOf).join("\n");
    expect(legend).toMatch(/exhausted until refill/u);
    // The mod's lines (forecastLines) carry the same bar and legend.
    const all = forecastLines({ view, now: GOLDEN_NOW, columns: 200, c: ALLOWANCE_DARK }).map(
      textOf
    );
    expect(all.join("\n")).toMatch(/exhausted until refill/u);
  });
});

describe("small values and overlaps", () => {
  test("a lost share that rounds to nothing is the dim –, never −0.0%", () => {
    const view = eightAccountView();
    view.accounts[0]!.lostShare = 0.0004;
    const row = textOf(leftNowLines(view, GOLDEN_NOW, ALLOWANCE_DARK, 200)[1]!);
    expect(row).not.toMatch(/−0(\.0)?%/u);
    expect(row).toMatch(/– *$/u);
  });

  test("where the takeovers have an exhausted account in use, its lane shows use, not the red bar", () => {
    const view = exhaustedAt(0.97, 2);
    // Account 2 takes over 10 h from now and serves until the next takeover 20 h from now.
    view.switches = [
      { ...view.switches![0]!, account: 2, at: GOLDEN_NOW + 10 * HOUR },
      { ...view.switches![0]!, account: 3, at: GOLDEN_NOW + 20 * HOUR },
    ];
    const lines = relayLines(view, GOLDEN_NOW, 200, ALLOWANCE_DARK);
    const lane = lines.find((l) => /^\s*2\s/u.test(textOf(l)))!;
    const t = textOf(lane);
    expect(t).toContain("▓");
    expect(t).toContain("━");
    // No cell is both: the in-use run has no bar inside it.
    expect(t.slice(t.indexOf("▓"), t.lastIndexOf("▓") + 1)).not.toContain("━");
  });
});
