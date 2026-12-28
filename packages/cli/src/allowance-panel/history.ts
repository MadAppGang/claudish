// The switch history (the auto-switch screen's `h` view): the last 7 or 14 days, drawn in the
// relay strip's style. No I/O, no clock, no colour but AllowanceColors.
//
// Rows, on one x scale after the label column:
// - `HISTORY` and the span; the day names at each local midnight;
// - `active`: each cell in the colour of the account that served the most weighted tokens in it;
// - `switch`: each real switch as its cause's letter (HISTORY_CAUSES) in the colour of the account
//   it went to, a refused one as `✕` in `bad`; two causes in one cell show `+`;
// - one lane per account: `█` in its colour where it served in the cell, `·` where it did not;
// - a cell with an hour whose use is not known has NO_DATA_MARK in `active` and in every lane;
// - then each account's weighted tokens per day, a column a day, the oldest days dropped first
//   where they do not all fit, `no data` for a day with an hour not known; and the legend of the
//   letters and marks drawn.

import { truncate } from "../tui/viz/text.js";
import type { AllowanceColors } from "./colors.js";
import { LABEL_CELLS } from "./forecast.js";
import { NO_DATA_MARK, type PaneLine, type PaneSegment, lineCells, padLine } from "./lines.js";
import { profileChip, profileColor, profileNameColor } from "./row.js";

const HOUR_MS = 3_600_000;
/** Fewer cells a day than this and the strip is not drawn. */
const MIN_CELLS_PER_DAY = 3;
/** One cell an hour at most. */
const MAX_CELLS_PER_DAY = 24;
/** A day's column of the token table: `Mon 30` or `12.3M`, and a gap. */
const DAY_COLUMN = 7;
/** The same with a `no data` in the table, two blanks between two of them. */
const NO_DATA_COLUMN = 9;

/** The spans the history view offers, in days. */
export type HistoryDays = 7 | 14;

/** Why a switch happened. */
export type HistoryCauseName =
  | "limit"
  | "maximum"
  | "threshold"
  | "return"
  | "auto"
  | "manual"
  | "claudish"
  | "refused"
  | "outside";

/** Each cause's mark on the `switch` row and its legend words, in legend order. */
export const HISTORY_CAUSES: readonly (readonly [HistoryCauseName, string, string])[] = [
  ["limit", "L", "limit"],
  ["maximum", "M", "maximum"],
  ["threshold", "T", "threshold"],
  ["return", "R", "return"],
  ["auto", "A", "automatic"],
  ["manual", "U", "by hand"],
  ["claudish", "S", "by claudish, cause not recorded"],
  ["outside", "?", "no claudish record"],
  ["refused", "✕", "refused"],
];

/** The history as the panel draws it: accounts by their panel number. */
export interface HistoryView {
  start: number;
  end: number;
  days: number;
  /** The lanes, in the panel's order. */
  accounts: Array<{ number: number; label: string | null }>;
  /** Weighted tokens per account per hour (the hour's start). */
  served: Array<{ number: number; hour: number; tokens: number }>;
  switches: Array<{ at: number; to: number | null; cause: HistoryCauseName }>;
  /** The tokens are said to be this machine's: the accounts' percentages count every device's use. */
  thisMac?: boolean;
  /** The hours whose use is not known, as time spans; `served` has of them what was read. */
  unknown?: ReadonlyArray<{ from: number; to: number }>;
}

export const HISTORY_TEXT = {
  heading: "HISTORY",
  span: (days: number) => `last ${days} days`,
  thisMac: " · tokens of this Mac",
  active: "active",
  switch: "switch",
  tokens: "TOKENS A DAY",
  narrow: "The terminal is too narrow for the history.",
  several: "more than one in the cell",
  empty: "Nothing recorded in this span yet.",
  unknown: "no data",
} as const;

/** The switch row's mark for a cell holding switches of more than one cause. */
const SEVERAL_MARK = "+";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const dayName = (t: number) => DAYS[(new Date(t).getDay() + 6) % 7] as string;

function tokensShort(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}G`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}k`;
  return `${Math.round(v)}`;
}

function name(h: HistoryView, n: number, c: AllowanceColors): PaneLine {
  const chip = profileChip(n, c);
  const label = h.accounts.find((a) => a.number === n)?.label ?? null;
  const room = LABEL_CELLS - lineCells([chip]) - 2;
  if (label === null || room < 2) return [chip];
  const cut = lineCells([label]) <= room ? label : truncate(label, room);
  return [chip, " ", { text: cut, color: profileNameColor(n, c), bold: true }];
}

/** The local midnights after `start` and before `end`. */
function midnights(start: number, end: number): number[] {
  const out: number[] = [];
  for (const d = new Date(start); ; ) {
    d.setHours(24, 0, 0, 0);
    if (d.getTime() >= end) return out;
    out.push(d.getTime());
  }
}

export function historyLines(h: HistoryView, columns: number, c: AllowanceColors): PaneLine[] {
  const heading: PaneLine = [
    { text: HISTORY_TEXT.heading, color: c.text, bold: true },
    "  ",
    { text: `${HISTORY_TEXT.span(h.days)}${h.thisMac ? HISTORY_TEXT.thisMac : ""}`, color: c.dim },
  ];
  const perDay = Math.min(MAX_CELLS_PER_DAY, Math.floor((columns - LABEL_CELLS) / h.days));
  if (perDay < MIN_CELLS_PER_DAY) return [heading, [{ text: HISTORY_TEXT.narrow, color: c.dim }]];
  const spans = (h.unknown ?? [])
    .map(({ from, to }) => ({ from: Math.max(from, h.start), to: Math.min(to, h.end) }))
    .filter(({ from, to }) => to > from);
  const nothing = h.served.length === 0 && h.switches.length === 0 && spans.length === 0;
  if (h.accounts.length === 0 || nothing) {
    return [heading, [], [{ text: HISTORY_TEXT.empty, color: c.dim }]];
  }
  // Days are whole local days from `start`; a cell is a fixed share of 24 hours.
  const n = h.days * perDay;
  const cellMs = (24 * HOUR_MS) / perDay;
  const end = h.start + h.days * 24 * HOUR_MS;
  const cellOf = (t: number) => Math.floor((t - h.start) / cellMs);
  const label = (l: PaneLine) => padLine(l, LABEL_CELLS);

  const out: PaneLine[] = [heading, []];
  const dayRow = Array.from({ length: n }, () => " ");
  const marks = [h.start, ...midnights(h.start, end)];
  marks.forEach((m, k) => {
    const at = cellOf(m);
    const room = (k + 1 < marks.length ? cellOf(marks[k + 1] as number) : n) - at;
    const word = room > 3 ? dayName(m) : room > 1 ? dayName(m).slice(0, 1) : "";
    [...word].forEach((ch, i) => {
      if (at + i >= 0 && at + i < n) dayRow[at + i] = ch;
    });
  });
  out.push([...label([]), { text: dayRow.join("").trimEnd(), color: c.text }]);

  // Tokens per account per cell.
  const perCell = new Map<number, Float64Array>();
  for (const a of h.accounts) perCell.set(a.number, new Float64Array(n));
  for (const s of h.served) {
    const lane = perCell.get(s.number);
    if (!lane) continue;
    // An hour wider than a cell spreads over the cells it covers; narrower, it lands in one.
    const first = cellOf(s.hour);
    const last = cellOf(s.hour + HOUR_MS - 1);
    const span = last - first + 1;
    for (let i = first; i <= last; i++) if (i >= 0 && i < n) lane[i] += s.tokens / span;
  }
  const lastCell = Math.min(n - 1, cellOf(h.end));
  const unknownCells = new Set<number>();
  for (const { from, to } of spans) {
    for (let i = cellOf(from); i <= cellOf(to - 1); i++) unknownCells.add(i);
  }
  const noData: PaneSegment = { text: NO_DATA_MARK, color: c.dim };

  const active: PaneLine = [...label([{ text: HISTORY_TEXT.active, color: c.text }])];
  for (let i = 0; i < n; i++) {
    let best: number | null = null;
    let most = 0;
    for (const [num, lane] of perCell) {
      if ((lane[i] as number) > most) {
        most = lane[i] as number;
        best = num;
      }
    }
    if (unknownCells.has(i)) active.push(noData);
    else if (best === null) active.push({ text: i > lastCell ? " " : "·", color: c.dim });
    else active.push({ text: "█", color: profileColor(best, c) });
  }
  out.push(active);

  const switchCells: (PaneSegment | null)[] = Array.from({ length: n }, () => null);
  const causeIn: (HistoryCauseName | null)[] = Array.from({ length: n }, () => null);
  for (const s of h.switches) {
    const i = cellOf(s.at);
    if (i < 0 || i >= n) continue;
    const mark = HISTORY_CAUSES.find(([k]) => k === s.cause)?.[1] ?? "?";
    const color = s.cause === "refused" ? c.bad : s.to === null ? c.dim : profileColor(s.to, c);
    const before = causeIn[i];
    causeIn[i] = s.cause;
    switchCells[i] =
      before !== null && before !== s.cause
        ? { text: SEVERAL_MARK, color: c.text }
        : { text: mark, color, bold: true };
  }
  out.push([
    ...label([{ text: HISTORY_TEXT.switch, color: c.text }]),
    ...switchCells.map((seg) => seg ?? " "),
  ]);
  out.push([]);

  for (const a of h.accounts) {
    const lane = perCell.get(a.number) as Float64Array;
    const row: PaneLine = [...label(name(h, a.number, c))];
    for (let i = 0; i < n; i++) {
      if (unknownCells.has(i)) row.push(noData);
      else if ((lane[i] as number) > 0) row.push({ text: "█", color: profileColor(a.number, c) });
      else row.push({ text: i > lastCell ? " " : "·", color: c.dim });
    }
    out.push(row);
  }

  // Each account's tokens per day: the newest days, as many as fit.
  const dayColumn = spans.length > 0 ? NO_DATA_COLUMN : DAY_COLUMN;
  const fit = Math.max(1, Math.floor((columns - LABEL_CELLS) / dayColumn));
  const shown = Math.min(h.days, fit);
  const firstDay = h.days - shown;
  const dayStarts = marks.slice(firstDay, h.days);
  const dayOf = (t: number) => {
    let k = -1;
    for (let d = 0; d < marks.length; d++) if (t >= (marks[d] as number)) k = d;
    return k;
  };
  const totals = new Map<number, number[]>();
  for (const a of h.accounts)
    totals.set(
      a.number,
      Array.from({ length: h.days }, () => 0)
    );
  for (const s of h.served) {
    const row = totals.get(s.number);
    const d = dayOf(s.hour);
    if (row && d >= 0 && d < h.days) row[d] = (row[d] as number) + s.tokens;
  }
  const unknownDays = new Set<number>();
  for (const { from, to } of spans) {
    for (let d = dayOf(from); d <= dayOf(to - 1); d++) unknownDays.add(d);
  }
  const cellText = (v: number, d: number) =>
    unknownDays.has(d) ? HISTORY_TEXT.unknown : v > 0 ? tokensShort(v) : "–";
  const col = (t: string) => t.padStart(dayColumn - 1).padEnd(dayColumn);
  out.push([]);
  out.push([
    ...label([{ text: HISTORY_TEXT.tokens, color: c.text, bold: true }]),
    {
      text: dayStarts
        .map((t) => col(`${dayName(t)} ${new Date(t).getDate()}`))
        .join("")
        .trimEnd(),
      color: c.dim,
    },
  ]);
  for (const a of h.accounts) {
    const row = totals.get(a.number) as number[];
    out.push([
      ...label(name(h, a.number, c)),
      {
        text: row
          .slice(firstDay)
          .map((v, i) => col(cellText(v, firstDay + i)))
          .join("")
          .trimEnd(),
        color: c.text,
      },
    ]);
  }

  // The legend explains exactly the marks the switch row and the lanes show, wrapped to the strip's width.
  const shownMarks = new Set(switchCells.flatMap((seg) => (seg ? [seg.text] : [])));
  const items: PaneLine[] = [
    ...HISTORY_CAUSES.filter(([, mark]) => shownMarks.has(mark)).map(
      ([cause, mark, words]): PaneLine => [
        { text: mark, color: cause === "refused" ? c.bad : c.text, bold: true },
        { text: ` ${words}`, color: c.dim },
      ]
    ),
    ...(shownMarks.has(SEVERAL_MARK)
      ? [
          [
            { text: SEVERAL_MARK, color: c.text, bold: true },
            { text: ` ${HISTORY_TEXT.several}`, color: c.dim },
          ] as PaneLine,
        ]
      : []),
    ...(unknownCells.size > 0
      ? [[noData, { text: ` ${HISTORY_TEXT.unknown}`, color: c.dim }] as PaneLine]
      : []),
  ];
  if (items.length > 0) {
    out.push([]);
    const room = Math.max(1, columns - LABEL_CELLS);
    let line: PaneLine = [];
    for (const item of items) {
      const gap = line.length > 0 ? "   " : "";
      if (line.length > 0 && lineCells([...line, gap, ...item]) > room) {
        out.push([...label([]), ...line]);
        line = [];
      }
      line.push(...(line.length > 0 ? ["   "] : []), ...item);
    }
    out.push([...label([]), ...line]);
  }
  return out.map((l) => fitLine(l, columns));
}

/** A line cut at `columns` display cells (the legend on a narrow terminal). */
function fitLine(line: PaneLine, columns: number): PaneLine {
  if (lineCells(line) <= columns) return line;
  const out: PaneLine = [];
  let used = 0;
  for (const part of line) {
    const t = typeof part === "string" ? part : part.text;
    const w = lineCells([t]);
    if (used + w > columns) break;
    out.push(part);
    used += w;
  }
  return out;
}
