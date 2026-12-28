import { describe, expect, test } from "bun:test";
import { historyViewOf } from "../accounts-cli/views/history-view.js";
import type { SwitchHistory } from "../auth/accounts/switch-history.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { LABEL_CELLS } from "./forecast.js";
import { HISTORY_CAUSES, HISTORY_TEXT, type HistoryView, historyLines } from "./history.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { profileColor } from "./row.js";
import { eightAccountView, textOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const c = ALLOWANCE_DARK;
const HOUR = 3_600_000;
const START = new Date(2026, 10, 30).getTime(); // a Monday, local midnight
const END = START + 6 * 24 * HOUR + 15 * HOUR;

function view(o: Partial<HistoryView> = {}): HistoryView {
  return {
    start: START,
    end: END,
    days: 7,
    accounts: [
      { number: 1, label: "work" },
      { number: 2, label: "home" },
    ],
    served: [
      { number: 1, hour: START + 2 * HOUR, tokens: 1_500_000 },
      { number: 1, hour: START + 3 * HOUR, tokens: 500_000 },
      { number: 2, hour: START + 26 * HOUR, tokens: 2_000_000 },
    ],
    switches: [
      { at: START + 25 * HOUR, to: 2, cause: "limit" },
      { at: START + 50 * HOUR, to: 1, cause: "outside" },
      { at: START + 80 * HOUR, to: 2, cause: "refused" },
    ],
    ...o,
  };
}

const seg = (line: PaneLine, at: number): PaneSegment | string | undefined => {
  let x = 0;
  for (const part of line) {
    const t = typeof part === "string" ? part : part.text;
    if (at < x + t.length) return part;
    x += t.length;
  }
  return undefined;
};
const rowOf = (lines: PaneLine[], head: string) =>
  lines.find((l) => textOf(l).trimStart().startsWith(head)) as PaneLine;

describe("the history view", () => {
  // 7 days of 24 cells: one cell an hour.
  const columns = LABEL_CELLS + 7 * 24;
  const lines = historyLines(view(), columns, c);
  const text = lines.map(textOf);

  test("the heading, the span and the day names at local midnight", () => {
    expect(text[0]).toBe(`${HISTORY_TEXT.heading}  ${HISTORY_TEXT.span(7)}`);
    const days = text[2] as string;
    expect(days.indexOf("Mon")).toBe(LABEL_CELLS);
    expect(days.indexOf("Tue")).toBe(LABEL_CELLS + 24);
    expect(days.indexOf("Sun")).toBe(LABEL_CELLS + 6 * 24);
  });

  test("each lane marks the hours its account served, in its colour; idle hours are dots", () => {
    const work = rowOf(lines, "1  work");
    expect(seg(work, LABEL_CELLS + 2)).toEqual({ text: "█", color: profileColor(1, c) });
    expect(seg(work, LABEL_CELLS + 3)).toEqual({ text: "█", color: profileColor(1, c) });
    expect(seg(work, LABEL_CELLS + 4)).toMatchObject({ text: "·" });
    const home = rowOf(lines, "2  home");
    expect(seg(home, LABEL_CELLS + 26)).toEqual({ text: "█", color: profileColor(2, c) });
    // Past the end nothing is drawn.
    expect(seg(home, LABEL_CELLS + 7 * 24 - 1)).toMatchObject({ text: " " });
  });

  test("the active row takes the colour of the account that served the most in each cell", () => {
    const active = rowOf(lines, HISTORY_TEXT.active);
    expect(seg(active, LABEL_CELLS + 2)).toMatchObject({ color: profileColor(1, c) });
    expect(seg(active, LABEL_CELLS + 26)).toMatchObject({ color: profileColor(2, c) });
  });

  test("each switch is its cause's letter in the colour of the account it went to; refused in bad", () => {
    const sw = rowOf(lines, HISTORY_TEXT.switch);
    expect(seg(sw, LABEL_CELLS + 25)).toMatchObject({ text: "L", color: profileColor(2, c) });
    expect(seg(sw, LABEL_CELLS + 50)).toMatchObject({ text: "?", color: profileColor(1, c) });
    expect(seg(sw, LABEL_CELLS + 80)).toMatchObject({ text: "✕", color: c.bad });
  });

  test("the legend explains only the causes drawn", () => {
    const legend = text.at(-1) as string;
    expect(legend).toContain("L limit");
    expect(legend).toContain("? no claudish record");
    expect(legend).toContain("✕ refused");
    expect(legend).not.toContain("threshold");
  });

  test("every mark the switch row draws is in the legend, for every cause and two in one cell", () => {
    const switches = HISTORY_CAUSES.map(([cause], i) => ({
      at: START + (10 + 5 * i) * HOUR,
      to: 1,
      cause,
    }));
    // Two causes in one hour share a cell.
    switches.push({ at: START + 100 * HOUR, to: 1, cause: "limit" });
    switches.push({ at: START + 100 * HOUR + 60_000, to: 2, cause: "return" });
    const drawn = historyLines(view({ switches }), columns, c);
    const marks = new Set(
      [...textOf(rowOf(drawn, HISTORY_TEXT.switch)).slice(LABEL_CELLS)].filter((ch) => ch !== " ")
    );
    expect(marks.has("+")).toBe(true);
    const legend = drawn
      .slice(drawn.findLastIndex((l) => l.length === 0) + 1)
      .map(textOf)
      .join(" ");
    for (const mark of marks) expect(legend).toContain(`${mark} `);
  });

  test("each account's weighted tokens per day", () => {
    const at = text.findIndex((t) => t.startsWith(HISTORY_TEXT.tokens));
    expect(text[at]).toContain("Mon 30");
    expect(text[at]).toContain("Sun 6");
    expect(text[at + 1]).toMatch(/1 {2}work\s+2\.0M\s+–/);
    expect(text[at + 2]).toMatch(/2 {2}home\s+–\s+2\.0M/);
  });

  test("14 days on a narrower terminal: coarser cells, the newest days in the table", () => {
    const wide = historyLines(
      view({ days: 14, start: START - 7 * 24 * HOUR }),
      LABEL_CELLS + 14 * 6,
      c
    ).map(textOf);
    const at = wide.findIndex((t) => t.startsWith(HISTORY_TEXT.tokens));
    // 84 cells leave room for 12 day columns: the two oldest are dropped.
    expect(wide[at]).not.toContain("Mon 23");
    expect(wide[at]).toContain("Sun 6");
    for (const line of wide) expect(line.length).toBeLessThanOrEqual(LABEL_CELLS + 14 * 6);
  });

  test("too narrow, or nothing recorded: says so", () => {
    expect(historyLines(view(), LABEL_CELLS + 10, c).map(textOf)).toContain(HISTORY_TEXT.narrow);
    expect(historyLines(view({ served: [], switches: [] }), 200, c).map(textOf)).toContain(
      HISTORY_TEXT.empty
    );
  });
});

test("beside the pool's percentages the heading says whose tokens these are", () => {
  const history = { start: 0, end: 7 * 86_400_000, days: 7, served: [], switches: [] };
  const headingOf = (view: AllowanceView) =>
    textOf(
      historyLines(historyViewOf(history as unknown as SwitchHistory, view, []), 120, c)[0] ?? []
    );
  const view = eightAccountView();
  const paceShare = { week: 0.67, day: 0.58, safe: 0.84, hiddenUpTo: 0 };
  expect(headingOf({ ...view, paceShare })).toBe("HISTORY  last 7 days · tokens of this Mac");
  expect(headingOf(view)).toBe("HISTORY  last 7 days");
});
