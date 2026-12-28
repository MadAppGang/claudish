/**
 * Hours whose use is not known (the report's `usage.unknown`, the switch history's `unknown`) on the
 * panel: named under the speed rows, and marked in the chart and the history, never drawn as no use.
 */
import { describe, expect, test } from "bun:test";
import { historyViewOf } from "../accounts-cli/views/history-view.js";
import type { SwitchHistory } from "../auth/accounts/switch-history.js";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { LABEL_CELLS, SPEED_LABELS, speedLines, switchCardLines } from "./forecast.js";
import { HISTORY_TEXT, type HistoryView, historyLines } from "./history.js";
import { NO_DATA_MARK } from "./lines.js";
import { GOLDEN_NOW, eightAccountView, switchChartRows, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const DAY = 24 * H;
/** A local noon, so a day back is a whole local day away in any time zone. */
const NOW = new Date(2026, 11, 28, 12).getTime();

/** The whole local day `back` days before today. */
const day = (back: number) => ({
  from: new Date(2026, 11, 28 - back).getTime(),
  to: new Date(2026, 11, 29 - back).getTime(),
});

function view(unknown?: { from: number; to: number }[], weekHours = 168): AllowanceView {
  const v = eightAccountView();
  v.rate = { short: 97e6, long: 132e6, week: 150e6, safe: 376e6, weekHours };
  return { ...v, ...(unknown ? { unknownUse: unknown } : {}) };
}
const speed = (v: AllowanceView, o: { columns?: number; week?: boolean } = {}) =>
  speedLines(v, NOW, o.columns ?? 160, c, o.week === false ? { week: false } : {});
const said = (v: AllowanceView) =>
  speed(v)
    .map(textOf)
    .filter((l) => l.includes("No data"));

describe("the speed rows", () => {
  test("two missing days are named in local time, dim, under the rows", () => {
    const lines = speed(view([day(5), day(2)], 120));
    expect(textOf(lines.at(-1) ?? [])).toBe(
      "No data for 23 Dec and 26 Dec; the 7-day figure leaves them out."
    );
    expect(lines.at(-1)).toEqual([expect.objectContaining({ color: c.dim })]);
    // The missing hours do not make the row a shorter span.
    expect(textOf(lines.at(-2) ?? [])).toStartWith(SPEED_LABELS.week);
  });

  test("one day, three days, and more than three", () => {
    expect(said(view([day(3)], 144))).toEqual([
      "No data for 25 Dec; the 7-day figure leaves it out.",
    ]);
    expect(said(view([day(5), day(3), day(2)], 96))).toEqual([
      "No data for 23 Dec, 25 Dec and 26 Dec; the 7-day figure leaves them out.",
    ]);
    expect(said(view([day(6), day(5), day(4), day(3), day(2)], 48))).toEqual([
      "No data for 5 of the last 7 days; the 7-day figure leaves them out.",
    ]);
  });

  test("a span over eight local days counts at most seven", () => {
    expect(said(view([{ from: NOW - 9 * DAY, to: NOW - H }], 24))).toEqual([
      "No data for 7 of the last 7 days; the 7-day figure leaves them out.",
    ]);
  });

  test("nothing is said of days before the last 7, with none missing, or without the week row", () => {
    expect(said(view())).toEqual([]);
    expect(said(view([day(9)]))).toEqual([]);
    const lines = speed(view([day(2)], 144), { week: false }).map(textOf);
    expect(lines.filter((l) => l.includes("No data"))).toEqual([]);
  });

  test("a ledger younger than a week still says the span it covers", () => {
    const lines = speed(view([day(2)], 57.6)).map(textOf);
    expect(lines.some((l) => l.startsWith("last 3.4 days"))).toBe(true);
  });

  test("a narrow panel wraps the sentence at a word", () => {
    const lines = speed(view([day(5), day(2)], 120), { columns: 40 }).map(textOf);
    const at = lines.findIndex((l) => l.startsWith("No data"));
    expect(
      lines
        .slice(at)
        .map((l) => l.trim())
        .join(" ")
    ).toBe("No data for 23 Dec and 26 Dec; the 7-day figure leaves them out.");
    expect(lines.slice(at).every((l) => l.length <= 40)).toBe(true);
  });
});

describe("the hourly chart", () => {
  /** A token forecast; the hours are counted back from the report's own hour. */
  function chart(o: { used?: Record<number, number>; unknown?: [number, number][] }) {
    const report = warnReport();
    const [one] = report.accounts.map((a) => a.id) as [string];
    const hour = Math.floor(GOLDEN_NOW / H) * H;
    report.trajectory.hourly = {
      start: new Date(hour).toISOString(),
      stepHours: 1,
      served: Array.from({ length: 144 }, () => [{ accountId: one, tokens: 1e6 }]),
    };
    report.usage = {
      ...report.usage!,
      start: new Date(hour - 335 * H).toISOString(),
      accounts: [
        { accountId: one, cu: Array.from({ length: 336 }, (_, i) => o.used?.[335 - i] ?? 0) },
      ],
      ...(o.unknown ? { unknown: o.unknown } : {}),
    };
    const lines = switchCardLines(viewOfReport(report, { vendor: "Claude" }), GOLDEN_NOW, 120, c);
    const axis = lines.map(textOf).find((l) => /─{4}/u.test(l) && l.includes("now")) ?? "";
    const cellsOf = switchChartRows(lines).map((l) =>
      l.flatMap((p) =>
        typeof p === "string"
          ? [...p].map((glyph) => ({ glyph, color: undefined as string | undefined }))
          : [...p.text].map((glyph) => ({ glyph, color: p.color }))
      )
    );
    const now = axis.indexOf("now");
    return { past: cellsOf.map((r) => r.slice(0, now)), future: cellsOf.map((r) => r.slice(now)) };
  }
  const glyphs = (r: { glyph: string }[] | undefined) => (r ?? []).map((x) => x.glyph).join("");

  test("an unknown past column has a dim mark, neither blank nor a bar", () => {
    // The hours from 8 to 4 back: a part of one was read, which is no figure for it.
    const { past, future } = chart({ used: { 5: 9e6, 2: 1e6 }, unknown: [[327, 4]] });
    const marked = past.at(-1)!.filter((x) => x.glyph === NO_DATA_MARK);
    expect(marked.length).toBeGreaterThanOrEqual(2);
    expect(marked.every((x) => x.color === c.dim)).toBe(true);
    expect(glyphs(past[0])).not.toContain(NO_DATA_MARK);
    expect(glyphs(future.at(-1))).not.toContain(NO_DATA_MARK);
    // The hour that is known sets the scale: its bar, like the forecast's, is full height.
    expect(glyphs(past[0]).match(/[▁-█]/gu)).toEqual(["█"]);
  });

  test("a past with no known use is drawn when hours of it are unknown", () => {
    expect(glyphs(chart({ unknown: [[312, 24]] }).past.at(-1))).toContain(NO_DATA_MARK);
  });

  test("with none unknown there is no mark", () => {
    expect(glyphs(chart({ used: { 5: 9e6 } }).past.at(-1))).not.toContain(NO_DATA_MARK);
  });
});

describe("the history view", () => {
  const START = new Date(2026, 10, 30).getTime();
  const END = START + 6 * DAY + 15 * H;
  // One cell an hour.
  const columns = LABEL_CELLS + 7 * 24;
  const history = (o: Partial<HistoryView> = {}): HistoryView => ({
    start: START,
    end: END,
    days: 7,
    accounts: [
      { number: 1, label: "work" },
      { number: 2, label: "home" },
    ],
    served: [
      { number: 1, hour: START + 2 * H, tokens: 1_500_000 },
      { number: 1, hour: START + 30 * H, tokens: 700_000 },
      { number: 2, hour: START + 50 * H, tokens: 2_000_000 },
    ],
    switches: [{ at: START + 30 * H, to: 2, cause: "limit" }],
    unknown: [{ from: START + 28 * H, to: START + 32 * H }],
    ...o,
  });
  const drawn = (h: HistoryView, at = columns) => historyLines(h, at, c).map(textOf);
  const row = (lines: string[], head: string, nth = 0) =>
    lines.filter((l) => l.trimStart().startsWith(head))[nth] as string;
  const strip = (line: string) => line.slice(LABEL_CELLS);

  test("the cells of an unknown hour have the mark in every lane and in active", () => {
    const lines = drawn(history());
    for (const head of [HISTORY_TEXT.active, "1  work", "2  home"]) {
      expect(strip(row(lines, head)).slice(27, 33)).toBe(`·${NO_DATA_MARK.repeat(4)}·`);
    }
    expect(strip(row(lines, HISTORY_TEXT.switch))[30]).toBe("L");
  });

  test("the token table prints no data for that local day, in every row", () => {
    const lines = drawn(history());
    const cellsOf = (l: string) => strip(l).trim().split(/ {2,}/u);
    const table = lines.findIndex((l) => l.startsWith(HISTORY_TEXT.tokens));
    expect(cellsOf(lines[table] as string)).toHaveLength(7);
    expect(cellsOf(lines[table + 1] as string)).toEqual([
      "1.5M",
      "no data",
      "–",
      "–",
      "–",
      "–",
      "–",
    ]);
    expect(cellsOf(lines[table + 2] as string)).toEqual([
      "–",
      "no data",
      "2.0M",
      "–",
      "–",
      "–",
      "–",
    ]);
  });

  test("the legend explains the mark when it is shown, and only then", () => {
    const legend = `${NO_DATA_MARK} ${HISTORY_TEXT.unknown}`;
    expect(drawn(history()).at(-1)).toContain(legend);
    expect(drawn(history({ unknown: undefined })).join("\n")).not.toContain(NO_DATA_MARK);
  });

  test("a span with unknown hours alone is no empty history", () => {
    const lines = drawn(history({ served: [], switches: [] }));
    expect(lines.join("\n")).not.toContain(HISTORY_TEXT.empty);
    expect(row(lines, HISTORY_TEXT.active)).toContain(NO_DATA_MARK);
  });

  test("nothing is marked after the end", () => {
    const lines = drawn(history({ unknown: [{ from: START + 6 * DAY, to: START + 7 * DAY }] }));
    expect(strip(row(lines, HISTORY_TEXT.active))).toHaveLength(7 * 24);
    expect(
      strip(row(lines, HISTORY_TEXT.active))
        .slice(6 * 24 + 16)
        .trim()
    ).toBe("");
  });

  test("the table's rows fit the terminal", () => {
    for (const width of [70, 90, 120]) {
      expect(drawn(history(), width).every((l) => l.length <= width)).toBe(true);
    }
  });

  test("the switch history's unknown spans reach the view", () => {
    const from = {
      start: START,
      end: END,
      days: 7,
      served: [],
      switches: [],
      unknown: [{ from: START, to: START + H }],
    } as unknown as SwitchHistory;
    expect(historyViewOf(from, eightAccountView(), []).unknown).toEqual([
      { from: START, to: START + H },
    ]);
    const { unknown: _, ...known } = from;
    expect("unknown" in historyViewOf(known as SwitchHistory, eightAccountView(), [])).toBe(false);
  });
});

test("the report's unknown cells become time spans; a malformed or absent list gives none", () => {
  const report = warnReport();
  const start = Date.parse(report.usage!.start);
  const of = (unknown: unknown) =>
    viewOfReport({ ...report, usage: { ...report.usage!, unknown } } as typeof report, {
      vendor: "Claude",
    }).unknownUse;
  expect(of([[2, 3]])).toEqual([{ from: start + 2 * H, to: start + 5 * H }]);
  expect(of(undefined)).toBeUndefined();
  expect(of([])).toBeUndefined();
  expect(of("x")).toBeUndefined();
  expect(of([null, [1], [2, -1], ["a", 2]])).toBeUndefined();
});
