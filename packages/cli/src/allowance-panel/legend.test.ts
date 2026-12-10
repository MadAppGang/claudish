/**
 * The week chart's legend: set apart from the chart by a blank line and a dim `key` label, its
 * entries grouped by meaning (the lane's state, refills, switching) with wide gaps between groups
 * and narrower ones between entries, each sample drawn exactly as the chart draws that mark, and
 * every line within the panel's width, wrapping at an entry and never inside a label.
 */
import { describe, expect, test } from "bun:test";
import { withSwitchAtScale } from "../auth/accounts/switch-at-view.js";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, tint } from "./colors.js";
import {
  FORECAST_TEXT,
  LEGEND,
  type LegendMark,
  activeRowColor,
  drawnMarks,
  forecastLines,
  legendLines,
  relayLines,
} from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { GOLDEN_NOW, eightAccountView, textOf, widthOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const HOUR = 3_600_000;

/**
 * Eight accounts whose week chart draws every mark the legend explains: account 4 exhausted (a red
 * bar until its refill), account 2's lost share refilled past the strip (`↻ in 9d`), and the last
 * takeover's likely range wide enough to draw its dashes (`├──┼──┤`).
 */
function everyMarkView(): AllowanceView {
  const view = eightAccountView();
  const four = view.accounts.find((a) => a.number === 4)!;
  delete four.relogin;
  four.windows = [
    { span: "week", usedFraction: 1, resetAt: GOLDEN_NOW + 30 * HOUR, observed: true },
  ];
  const two = view.accounts.find((a) => a.number === 2)!;
  two.lostAt = GOLDEN_NOW + 9 * 24 * HOUR;
  const last = view.switches![view.switches!.length - 1]!;
  last.soonest = last.at - 12 * HOUR;
  last.latest = last.at + 12 * HOUR;
  return withSwitchAtScale(view);
}

const RELAY_MARKS = ["▓", "░", "╳", "━", "┃", "◆", "↻", "┼"] as const satisfies LegendMark[];
const GROUPS: readonly (readonly string[])[] = [
  ["predicted", "no data", "nothing left", FORECAST_TEXT.exhausted],
  ["weekly refill", "5-hour refill", "refills in"],
  ["will switch, likely between"],
];

const seg = (p: PaneLine[number]): PaneSegment => (typeof p === "string" ? { text: p } : p);

/** Each segment of a line with the cell it starts at. */
function placed(line: PaneLine): { at: number; part: PaneSegment }[] {
  let at = 0;
  return line.map((p) => {
    const part = seg(p);
    const out = { at, part };
    at += [...part.text].length;
    return out;
  });
}

/** The legend's entries on one line: each label with the sample drawn before it and its cell. */
function entriesOf(line: PaneLine): { label: string; sample: PaneSegment[]; at: number }[] {
  const labels = new Set(LEGEND.map(([, said]) => said));
  const parts = placed(line);
  const out: { label: string; sample: PaneSegment[]; at: number }[] = [];
  parts.forEach(({ part }, i) => {
    if (!labels.has(part.text)) return;
    // The sample: the styled segments right before the single space before the label.
    const sample: PaneSegment[] = [];
    for (let k = i - 2; k >= 0 && typeof line[k] !== "string"; k--) sample.unshift(parts[k]!.part);
    out.push({ label: part.text, sample, at: parts[i - 1 - sample.length]!.at });
  });
  return out;
}

describe("the legend under the week chart", () => {
  const view = everyMarkView();

  test("the test view draws every mark the week chart's legend explains", () => {
    const drawn = drawnMarks(relayLines(view, GOLDEN_NOW, 200, ALLOWANCE_DARK));
    for (const mark of RELAY_MARKS) expect(drawn.has(mark)).toBe(true);
  });

  for (const columns of [80, 120, 200]) {
    test(`one blank line between the last lane and the legend, which starts with a dim key label (${columns})`, () => {
      const lines = forecastLines({ view, now: GOLDEN_NOW, columns, c: ALLOWANCE_DARK });
      const lastLane = lines.findIndex((l) => /^ 8 {2}night/u.test(textOf(l)));
      expect(lastLane).toBeGreaterThan(0);
      expect(textOf(lines[lastLane + 1]!)).toBe("");
      const head = lines[lastLane + 2]!;
      expect(textOf(head).startsWith(FORECAST_TEXT.legendHead)).toBe(true);
      expect(seg(head[0]!)).toEqual({ text: FORECAST_TEXT.legendHead, color: ALLOWANCE_DARK.dim });
    });

    test(`every line fits ${columns} columns`, () => {
      const legend = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, columns);
      expect(legend.length).toBeGreaterThan(0);
      for (const line of legend) expect(widthOf(line)).toBeLessThanOrEqual(columns);
      const panel = forecastLines({ view, now: GOLDEN_NOW, columns, c: ALLOWANCE_DARK });
      for (const line of panel) expect(widthOf(line)).toBeLessThanOrEqual(columns);
    });

    test(`the groups in order: the lane's state, refills, switching (${columns})`, () => {
      const labels = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, columns)
        .flatMap(entriesOf)
        .map((e) => e.label);
      expect(labels).toEqual(GROUPS.flat());
    });

    test(`3 spaces between entries of a group, at least 6 between groups (${columns})`, () => {
      const legend = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, columns);
      const groupOf = (label: string) => GROUPS.findIndex((g) => g.includes(label));
      for (const line of legend) {
        const entries = entriesOf(line);
        for (let i = 1; i < entries.length; i++) {
          const prev = entries[i - 1]!;
          const prevEnd = prev.at + [...prev.label].length + 1 + cellsOf(prev.sample);
          const gap = entries[i]!.at - prevEnd;
          if (groupOf(prev.label) === groupOf(entries[i]!.label)) expect(gap).toBe(3);
          else expect(gap).toBeGreaterThanOrEqual(6);
        }
        // symbol, one space, label: tight
        for (const e of entries) {
          const parts = placed(line);
          const at = parts.findIndex((p) => p.part.text === e.label);
          expect(parts[at - 1]!.part.text).toBe(" ");
        }
      }
    });
  }

  test("at 200 columns the three groups sit on one line; at 120 the lane's state has its own", () => {
    const wide = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, 200);
    expect(wide).toHaveLength(1);
    const mid = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, 120);
    expect(entriesOf(mid[0]!).map((e) => e.label)).toEqual([...GROUPS[0]!]);
  });

  test("a narrow terminal wraps at an entry: every label whole, once, and no group shares a wrapped line", () => {
    for (const columns of [40, 50, 60]) {
      const legend = legendLines(new Set(RELAY_MARKS), ALLOWANCE_DARK, columns);
      for (const line of legend) expect(widthOf(line)).toBeLessThanOrEqual(columns);
      const labels = legend.flatMap(entriesOf).map((e) => e.label);
      expect(labels).toEqual(GROUPS.flat());
      expect(legend.length).toBeGreaterThan(3);
      const text = legend.map(textOf).join("\n");
      for (const label of GROUPS.flat()) expect(text.split(label).length).toBe(2);
    }
  });

  for (const [name, c] of [
    ["dark", ALLOWANCE_DARK],
    ["light", ALLOWANCE_LIGHT],
  ] as const) {
    test(`each sample is the chart's own segment: glyph, colour and bold (${name})`, () => {
      const chart = relayLines(view, GOLDEN_NOW, 200, c);
      // The active account's lane lies on its row's tint: that background is the row's, not the mark's.
      const rowTint = activeRowColor(1, c);
      const drawn = chart.flatMap((l) =>
        l.map((p) => {
          const { backgroundColor, ...rest } = seg(p);
          return backgroundColor === rowTint ? rest : seg(p);
        })
      );
      const samples = new Map(
        legendLines(new Set(RELAY_MARKS), c, 200)
          .flatMap(entriesOf)
          .map((e) => [e.label, e.sample] as const)
      );
      const sampleOf = (label: string) => samples.get(label)!;
      // Marks in one colour wherever the chart draws them: the very segment.
      for (const label of ["no data", "nothing left", FORECAST_TEXT.exhausted, "5-hour refill"])
        expect(drawn).toContainEqual(sampleOf(label)[0]!);
      expect(sampleOf("refills in")).toEqual([{ text: "↻", color: c.lost }]);
      expect(drawn).toContainEqual({ text: "↻", color: c.lost });
      // The switch window, cell by cell, exactly as the switch row draws it.
      const switchRow = chart.find((l) => textOf(l).startsWith("switch"))!.map(seg);
      const window = sampleOf("will switch, likely between");
      expect(window.map((s) => s.text).join("")).toBe("├─┼─┤");
      for (const cell of window) expect(switchRow).toContainEqual(cell);
      expect(window.every((s) => s.color === c.dim)).toBe(true);
      expect(window.some((s) => s.backgroundColor !== undefined)).toBe(false);
      // Marks in each account's own colour: the chart's rule on the neutral text colour.
      expect(sampleOf("predicted")).toEqual([{ text: "▓", color: tint(c.text, c, c.tintFaded) }]);
      expect(drawn.some((s) => s.text === "▓" && s.bold === undefined)).toBe(true);
      expect(sampleOf("weekly refill")).toEqual([{ text: "┃", color: c.text, bold: true }]);
      // No sample carries a background: the chart's marks carry none.
      for (const s of samples.values())
        expect(s.some((p) => p.backgroundColor !== undefined)).toBe(false);
    });
  }
});

function cellsOf(segs: readonly PaneSegment[]): number {
  return segs.reduce((n, s) => n + [...s.text].length, 0);
}
