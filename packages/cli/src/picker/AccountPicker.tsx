/** @jsxImportSource @opentui/react */
/**
 * The account selector: one question ("which account?") as an inline dialog,
 * shaped as `picker.md` requires of every picker here.
 *
 * - One list, one cursor: exactly one `▶`.
 * - No per-row graphics: plain aligned columns, colour only for meaning. A row
 *   the command cannot take is dimmed, says why, and the cursor skips it.
 * - `tokens.*` is read at render time, never captured in a module-level const.
 * - Nothing here writes to a stream; the renderer owns the terminal.
 *
 * `New account…` (when offered) opens a one-line name input. A name another row
 * already carries moves the cursor to that row instead, since signing that
 * account in again is what the name asks for.
 *
 * Opened again after an action chosen in it, the selector shows that action's
 * result line where a copy's notice goes, and starts the cursor on the
 * account the action took. `a` (when offered) asks for a new account.
 *
 * `d` (when offered) asks, in the status area, whether to remove the account
 * under the cursor. Only `y` reports the removal; any other key ends the
 * question and returns to the list with nothing chosen.
 *
 * `m` (when offered) opens a form in place of the list for the focused
 * account's own maximum, one line per window (session, week), prefilled with
 * its current value. Digits and Backspace edit the focused window, `↑`/`↓`
 * move between them, `⏎` checks each value (empty, or 1 to 100) and returns
 * the change, and `esc` returns to the list with nothing chosen.
 *
 * `c` copies the list as a Markdown table, built from the rows' data so every
 * cell is whole however narrow the dialog drew it. It is offered only with a
 * header, since the header names the table's columns. What a copy did shows
 * dim on a line of its own for {@link NOTICE_MS}, or until the next key.
 *
 * A table wider than the dialog drops whole columns, PLAN and then
 * ORGANIZATION ({@link DROPPABLE_COLUMNS}). Only a table still too wide after
 * both is cut from its end.
 *
 * Below the rule under the list, so it never reads as one more row, a status
 * area indented as far as the rows' text: the focused row's dropped values,
 * each with its column's label (`Organization: …   Plan: Ultra`), and its
 * detail; under them, a copy's notice.
 *
 * The claudish wordmark sits above the dialog when the terminal has the rows
 * for both ({@link logoFor}); the list always wins the rows.
 *
 * The text is also selectable with the mouse: OpenTUI's renderer (with its
 * default `useMouse`) starts a selection on a left-button press over a text
 * node and emits `selection` on release. The selected text goes to the same
 * clipboard writer as `c`, and the next key clears the highlight.
 */

import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AccountMaximum, AccountMaximumChange } from "../auth/accounts/types.js";
import { truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import { Centred, Dialog, Hints, Rule } from "./chrome.js";
import { writeClipboard } from "./clipboard.js";
import { markdownTable, tableCells } from "./copy-table.js";
import { WORDMARK_WIDTH, Wordmark, wordmarkRows } from "./wordmark.js";

/** One cell; a dim cell is drawn in the subtle colour. */
export type PickerCell = string | { text: string; dim: true };

export interface PickerAccountRow {
  /** Returned when the row is chosen. */
  id: string;
  /** Matched by the new-name input, case-insensitively. */
  label: string;
  /**
   * The row's columns, padded to align across rows. A narrow terminal cuts a
   * row from its end, so the first column is the last to go.
   */
  columns: readonly PickerCell[];
  /** The row already aligned (the accounts table); used instead of `columns`. */
  segments?: readonly RowSegment[];
  /** Set when the command cannot take this row: the reason, shown dimmed. */
  disabledReason?: string;
  /** Shown under the list while the row is focused. */
  detail?: string;
  /** How the removal question names the account; the label when absent. */
  name?: string;
  /** The account's own maximum, percent per window; the `maximum` form starts from it. */
  maximum?: AccountMaximum;
}

export type AccountPickerChoice =
  | { kind: "row"; id: string }
  | { kind: "new"; label: string }
  /** The `a` key, offered by {@link AccountPickerProps.add}. */
  | { kind: "add" }
  /** The `d` key confirmed with `y`, offered by {@link AccountPickerProps.remove}. */
  | { kind: "remove"; id: string }
  /** The `m` form saved, offered by {@link AccountPickerProps.maximum}. */
  | { kind: "maximum"; id: string; maximum: AccountMaximumChange }
  | { kind: "cancel" };

export interface AccountPickerProps {
  title: string;
  /** One dim line above the rows, aligned with their `segments`: the table's header. */
  header?: readonly RowSegment[];
  rows: readonly PickerAccountRow[];
  /** Offers `New account…`; `validate` returns the refusal for a bad name, or null. */
  newAccount?: { validate: (label: string) => string | null };
  /** Puts text on the clipboard; false when the terminal did not take it. */
  copy?: (text: string) => boolean;
  /** How long a notice stays, in milliseconds; {@link NOTICE_MS} by default. */
  noticeMs?: number;
  /**
   * A line shown under the list when the selector opens, the way a copy's
   * notice is: the result of the action last chosen in it.
   */
  notice?: string;
  /** The row the cursor starts on, when the command can take it. */
  focusId?: string;
  /** Offers the `a` key, which returns `{ kind: "add" }`. */
  add?: boolean;
  /** Offers the `d` key, which asks first and then returns `{ kind: "remove" }`. */
  remove?: boolean;
  /** Offers the `m` key: the focused account's own maximum, per window. */
  maximum?: boolean;
  onDone: (choice: AccountPickerChoice) => void;
}

/** The windows the `maximum` form edits, in Claude Code's words, in order. */
export const MAXIMUM_WINDOWS = [
  { slot: "5h", name: "session" },
  { slot: "7d", name: "week" },
] as const;

/** The `maximum` form's text per window slot. */
export type MaximumDrafts = Record<(typeof MAXIMUM_WINDOWS)[number]["slot"], string>;

/** The hint under the `maximum` form. */
export const MAXIMUM_HINT = "1-100, empty for none";

/** The form's starting text: each window's current value, empty when it has none. */
export function maximumDrafts(current: AccountMaximum | undefined): MaximumDrafts {
  const text = (value: number | undefined) => (value === undefined ? "" : String(value));
  return { "5h": text(current?.["5h"]), "7d": text(current?.["7d"]) };
}

/**
 * The change the form says, or the refusal for its first bad value. A window
 * left empty is cleared (`null`) when the row had a value for it, and left
 * out when it had none.
 */
export function maximumChange(
  current: AccountMaximum | undefined,
  drafts: MaximumDrafts
): { change: AccountMaximumChange } | { refusal: string } {
  const change: AccountMaximumChange = {};
  for (const { slot, name } of MAXIMUM_WINDOWS) {
    const text = drafts[slot].trim();
    if (text === "") {
      if (current?.[slot] !== undefined) change[slot] = null;
      continue;
    }
    const value = /^\d{1,3}$/.test(text) ? Number(text) : Number.NaN;
    if (!(value >= 1 && value <= 100)) {
      return { refusal: `${name}: ${MAXIMUM_HINT}` };
    }
    change[slot] = value;
  }
  return { change };
}

const NEW_ROW = "New account…";

/** How long a copy's notice stays before it hides by itself. */
export const NOTICE_MS = 2000;

/** A run of a row's text in one style. */
export interface RowSegment {
  text: string;
  dim: boolean;
  /**
   * A status the user must act on (`warn`), or the active account (`ok`); a
   * week's reset drawn as a badge (`badge-ok`, `badge-warn`).
   */
  tone?: "warn" | "ok" | "badge-ok" | "badge-warn";
  /** The table column the run belongs to; absent on the gap between cells. */
  column?: string;
}

/**
 * A run's colour, read at render time. A row the command cannot take is
 * subtle, except its status, which keeps its colour.
 */
export function segmentColor(s: RowSegment, rowDisabled: boolean): string {
  if (s.tone === "badge-ok" || s.tone === "badge-warn") return tokens.ink;
  if (s.tone === "warn") return tokens.warn;
  if (s.tone === "ok") return tokens.success;
  if (rowDisabled || s.dim) return tokens.subtle;
  return tokens.text;
}

/** A badge's background, read at render time; undefined for a run with no badge. */
export function segmentBackground(s: RowSegment): string | undefined {
  if (s.tone === "badge-ok") return tokens.success;
  if (s.tone === "badge-warn") return tokens.warn;
  return undefined;
}

/**
 * The columns a dialog too narrow for the table drops, in the order it drops
 * them: whole columns, the least important first.
 */
export const DROPPABLE_COLUMNS: readonly string[] = ["PLAN", "ORGANIZATION"];

/** The run between two cells, in the accounts table and in {@link alignCells}. */
const CELL_GAP = "  ";

const blank = (s: RowSegment) => s.column === undefined && s.text.trim() === "";

/**
 * The lines without the cells of `columns`, each cell taken out with its gap,
 * so the remaining columns stay aligned. A cell of several runs (`16%`, ` `,
 * `(4h 34m)`) stays whole: a gap goes only where the column changes. A line
 * whose last cell went loses its padding.
 */
export function dropColumns(
  lines: readonly (readonly RowSegment[])[],
  columns: readonly string[]
): RowSegment[][] {
  if (columns.length === 0) return lines.map((line) => [...line]);
  return lines.map((line) => {
    const kept = line.filter(
      (s) => !blank(s) && !(s.column !== undefined && columns.includes(s.column))
    );
    const out = kept.flatMap((s, i) => {
      const before = kept[i - 1];
      const sameCell = before !== undefined && s.column !== undefined && s.column === before.column;
      return i === 0 || sameCell ? [s] : [{ text: CELL_GAP, dim: false }, s];
    });
    while (out.length > 0 && (out[out.length - 1]?.text.trim() ?? "") === "" && out.length > 1)
      out.pop();
    const last = out[out.length - 1];
    if (last) out[out.length - 1] = { ...last, text: last.text.trimEnd() };
    return out;
  });
}

const lineWidth = (line: readonly RowSegment[]) => line.reduce((n, s) => n + s.text.length, 0);

/**
 * The table fitted to `room` columns: {@link DROPPABLE_COLUMNS} dropped one at
 * a time, each only while the widest line (a row with its `extra` reason
 * width) is still too wide. `dropped` lists the dropped columns in the
 * header's order. A table still too wide is left for the caller to cut.
 */
export function fitTable(
  header: readonly RowSegment[] | undefined,
  lines: readonly (readonly RowSegment[])[],
  extra: readonly number[],
  room: number
): { header: RowSegment[] | undefined; lines: RowSegment[][]; dropped: string[] } {
  const widest = (fitted: readonly (readonly RowSegment[])[]) =>
    Math.max(0, ...fitted.map((line, i) => lineWidth(line) + (extra[i] ?? 0)));
  const all = header ? [header, ...lines] : lines;
  const present = new Set(all.flatMap((line) => line.flatMap((s) => (s.column ? [s.column] : []))));
  const dropped: string[] = [];
  let fittedHeader = header ? [...header] : undefined;
  let fitted = lines.map((line) => [...line]);
  for (const column of DROPPABLE_COLUMNS) {
    const tooWide =
      widest(fitted) > room || (fittedHeader ? lineWidth(fittedHeader) > room : false);
    if (!tooWide) break;
    if (!present.has(column)) continue;
    dropped.push(column);
    fitted = dropColumns(lines, dropped);
    fittedHeader = header ? dropColumns([header], dropped)[0] : undefined;
  }
  const order = (header ?? lines[0] ?? []).flatMap((s) =>
    s.column && dropped.includes(s.column) ? [s.column] : []
  );
  return { header: fittedHeader, lines: fitted, dropped: order };
}

/**
 * The line's cells in `columns` as `[column, text]`, in the line's order,
 * padding trimmed, empty ones left out.
 */
function cellsOf(line: readonly RowSegment[], columns: readonly string[]): [string, string][] {
  const cells = new Map<string, string>();
  for (const s of line) {
    if (s.column === undefined || !columns.includes(s.column)) continue;
    cells.set(s.column, (cells.get(s.column) ?? "") + s.text);
  }
  return [...cells.entries()]
    .map(([column, text]): [string, string] => [column, text.trim()])
    .filter(([, text]) => text !== "");
}

/** A column header as a label: `ORGANIZATION` reads `Organization`. */
const labelOf = (column: string): string =>
  column.charAt(0).toUpperCase() + column.slice(1).toLowerCase();

/**
 * The status area for the focused row, one line per item: each value in
 * `dropped` after its label (the label subtle, the value plain), the values
 * aligned after the longest label; then the row's detail.
 */
export function statusLines(
  line: readonly RowSegment[],
  dropped: readonly string[],
  detail: string | undefined
): RowSegment[][] {
  const cells = cellsOf(line, dropped);
  const labelWidth = Math.max(0, ...cells.map(([column]) => labelOf(column).length + 2));
  const lines: RowSegment[][] = cells.map(([column, text]) => [
    { text: `${labelOf(column)}: `.padEnd(labelWidth), dim: true },
    { text, dim: false },
  ]);
  if (detail) lines.push([{ text: detail, dim: true }]);
  return lines;
}

const cellText = (cell: PickerCell): string => (typeof cell === "string" ? cell : cell.text);

/**
 * Each row as styled runs, its cells padded to the widest cell of their column
 * and two spaces apart. A column empty in every row is left out, so it leaves
 * no gap; a row's trailing empty cells add no spaces.
 */
export function alignCells(rows: readonly (readonly PickerCell[])[]): RowSegment[][] {
  const widths: number[] = [];
  for (const cells of rows) {
    cells.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cellText(cell).length);
    });
  }
  return rows.map((cells) => {
    const kept = cells.flatMap((cell, i) => ((widths[i] ?? 0) > 0 ? [{ cell, i }] : []));
    let last = kept.length - 1;
    while (last >= 0 && cellText(kept[last]?.cell ?? "") === "") last--;
    const segments: RowSegment[] = [];
    kept.slice(0, last + 1).forEach(({ cell, i }, j) => {
      if (j > 0) segments.push({ text: "  ", dim: false });
      const text = cellText(cell);
      segments.push({
        text: j === last ? text : text.padEnd(widths[i] ?? 0),
        dim: typeof cell !== "string",
      });
    });
    return segments;
  });
}

/** {@link alignCells} as plain lines. */
export function alignColumns(rows: readonly (readonly PickerCell[])[]): string[] {
  return alignCells(rows).map((segments) => segments.map((s) => s.text).join(""));
}

/** The runs cut to `max` columns from the end, the cut marked with `…`. */
export function clipSegments(segments: readonly RowSegment[], max: number): RowSegment[] {
  const total = segments.reduce((n, s) => n + s.text.length, 0);
  if (total <= max) return [...segments];
  const out: RowSegment[] = [];
  let room = Math.max(0, max - 1);
  for (const s of segments) {
    if (room <= 0) break;
    const text = s.text.slice(0, room);
    out.push({ ...s, text });
    room -= text.length;
  }
  const last = out.at(-1);
  if (max > 0)
    out.push({
      text: "…",
      dim: last?.dim ?? false,
      ...(last?.tone ? { tone: last.tone } : {}),
    });
  return out;
}

/** `1 account`, `3 accounts`. */
export function accountCount(n: number): string {
  return `${n} account${n === 1 ? "" : "s"}`;
}

function printable(raw: string | undefined): boolean {
  return raw !== undefined && raw.length === 1 && raw >= " " && raw !== "\u007f";
}

/** Columns the border and the padding take from the dialog's width. */
const FRAME_COLUMNS = 4;
/** Columns left free on each side once the terminal is wide enough to spare them. */
const SIDE_MARGIN = 2;
const NEW_ACCOUNT_HINT = "a name for the account; an existing name signs it in";

/**
 * The dialog's width: what its widest line needs (a row with its cursor and
 * reason, the title and status, the hints), never more than the terminal less
 * a margin on each side. On a terminal too narrow to spare the margin it takes
 * the whole width, and each row is cut from its end.
 */
export function accountDialogWidth(
  termWidth: number,
  rowWidths: readonly number[],
  title: string,
  status: string
): number {
  const term = Number.isFinite(termWidth) ? Math.max(1, Math.floor(termWidth)) : 80;
  const cap = term >= 60 ? term - 2 * SIDE_MARGIN : term;
  const content = Math.max(
    ...rowWidths.map((w) => w + 2),
    title.length + status.length + 8,
    NEW_ACCOUNT_HINT.length,
    NEW_ROW.length + 2,
    36
  );
  return Math.min(cap, content + FRAME_COLUMNS);
}

/**
 * Which wordmark fits above a dialog of `dialogRows` rows: the block letters,
 * the one-line mark on a terminal narrower than them, or none when the
 * terminal lacks the rows for the mark and the whole dialog.
 */
export function logoFor(
  termWidth: number,
  termHeight: number,
  dialogRows: number
): "block" | "compact" | null {
  const kind = termWidth >= WORDMARK_WIDTH + 2 * SIDE_MARGIN ? "block" : "compact";
  return termHeight >= dialogRows + wordmarkRows(kind === "compact") ? kind : null;
}

/** The removal question for `row`: its name plain, the rest dim. */
export function removalQuestion(row: PickerAccountRow): RowSegment[] {
  return [
    { text: "Remove ", dim: true },
    { text: row.name ?? row.label, dim: false },
    { text: " from claudish? y yes · n no", dim: true },
  ];
}

export function AccountPicker({
  title,
  header,
  rows,
  newAccount,
  copy,
  noticeMs = NOTICE_MS,
  notice: openingNotice,
  focusId,
  add,
  remove,
  maximum,
  onDone,
}: AccountPickerProps): ReactNode {
  const { width: termWidth, height: termHeight } = useTerminalDimensions();
  const renderer = useRenderer();
  const writeText = copy ?? ((text: string) => writeClipboard(renderer, text));
  // The listener is registered once; the ref keeps it on the latest writer.
  const writeRef = useRef(writeText);
  writeRef.current = writeText;
  const count = rows.length + (newAccount ? 1 : 0);
  const choosable = (index: number) => index >= rows.length || !rows[index]?.disabledReason;
  const firstChoosable = Array.from({ length: count }, (_, i) => i).find(choosable) ?? 0;

  const focused0 = rows.findIndex((row) => row.id === focusId);
  const [cursor, setCursor] = useState(
    focused0 >= 0 && choosable(focused0) ? focused0 : firstChoosable
  );
  const [view, setView] = useState<"list" | "new" | "maximum">("list");
  const [draft, setDraft] = useState("");
  // The row the `maximum` form edits, its text per window, and the focused window.
  const [maxRow, setMaxRow] = useState<PickerAccountRow | null>(null);
  const [maxDrafts, setMaxDrafts] = useState<MaximumDrafts>(maximumDrafts(undefined));
  const [maxFocus, setMaxFocus] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  // The row the removal question is about, while it is asked.
  const [confirming, setConfirming] = useState<PickerAccountRow | null>(null);
  const [notice, setNotice] = useState<{ text: string; seq: number } | null>(
    openingNotice ? { text: openingNotice, seq: 0 } : null
  );
  // Each copy restarts the notice's timer, even when its text repeats.
  const showNotice = (text: string) => setNotice((n) => ({ text, seq: (n?.seq ?? 0) + 1 }));

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), noticeMs);
    return () => clearTimeout(timer);
  }, [notice, noticeMs]);

  useEffect(() => {
    const onSelection = (selection: { getSelectedText(): string } | null) => {
      const text = selection?.getSelectedText() ?? "";
      if (text.trim() === "") return;
      const copied = writeRef.current(text);
      setNotice((n) => ({
        text: copied
          ? "Copied the selection."
          : "Could not copy: the terminal did not take the clipboard write.",
        seq: (n?.seq ?? 0) + 1,
      }));
    };
    renderer.on("selection", onSelection);
    return () => {
      renderer.off("selection", onSelection);
    };
  }, [renderer]);

  const copyTable = () => {
    if (!header) return;
    const text = markdownTable(
      tableCells(header, header),
      rows.map((row) => tableCells(header, row.segments ?? []))
    );
    showNotice(
      writeText(text)
        ? `Copied ${accountCount(rows.length)} as a Markdown table.`
        : "Could not copy: the terminal did not take the clipboard write."
    );
  };

  const step = (from: number, delta: number): number => {
    for (let i = from + delta; i >= 0 && i < count; i += delta) if (choosable(i)) return i;
    return from;
  };

  useKeyboard((key) => {
    const name = key.name;
    if (key.ctrl && name === "c") {
      onDone({ kind: "cancel" });
      return;
    }
    if (view === "new") {
      if (name === "escape") {
        setView("list");
        setProblem(null);
        return;
      }
      if (name === "return" || name === "enter") {
        const label = draft.trim();
        const taken = rows.findIndex((row) => row.label.toLowerCase() === label.toLowerCase());
        if (taken >= 0 && label !== "") {
          setCursor(choosable(taken) ? taken : cursor);
          setView("list");
          setProblem(null);
          return;
        }
        const refusal = newAccount?.validate(label) ?? null;
        if (refusal) {
          setProblem(refusal);
          return;
        }
        onDone({ kind: "new", label });
        return;
      }
      if (name === "backspace") {
        setDraft((v) => v.slice(0, -1));
        setProblem(null);
        return;
      }
      if (printable(key.raw)) {
        setDraft((v) => v + key.raw);
        setProblem(null);
      }
      return;
    }
    if (view === "maximum") {
      const slot = MAXIMUM_WINDOWS[maxFocus]?.slot ?? "5h";
      if (name === "escape") {
        setView("list");
        setProblem(null);
        return;
      }
      if (name === "return" || name === "enter") {
        if (!maxRow) return;
        const decided = maximumChange(maxRow.maximum, maxDrafts);
        if ("refusal" in decided) {
          setProblem(decided.refusal);
          return;
        }
        onDone({ kind: "maximum", id: maxRow.id, maximum: decided.change });
        return;
      }
      if (name === "up" || name === "down") {
        setMaxFocus((f) =>
          Math.min(MAXIMUM_WINDOWS.length - 1, Math.max(0, f + (name === "up" ? -1 : 1)))
        );
        return;
      }
      if (name === "backspace") {
        setMaxDrafts((d) => ({ ...d, [slot]: d[slot].slice(0, -1) }));
        setProblem(null);
        return;
      }
      const raw = key.raw;
      if (raw !== undefined && /^[0-9]$/.test(raw)) {
        setMaxDrafts((d) => (d[slot].length >= 3 ? d : { ...d, [slot]: d[slot] + raw }));
        setProblem(null);
      }
      return;
    }
    setNotice(null);
    if (renderer.hasSelection) renderer.clearSelection();
    if (confirming) {
      setConfirming(null);
      if (name === "y" && !key.ctrl && !key.meta && !key.shift) {
        onDone({ kind: "remove", id: confirming.id });
      }
      return;
    }
    if (name === "escape") {
      onDone({ kind: "cancel" });
      return;
    }
    if (name === "c" && !key.ctrl && !key.meta && !key.shift && header) {
      copyTable();
      return;
    }
    if (name === "a" && !key.ctrl && !key.meta && !key.shift && add) {
      onDone({ kind: "add" });
      return;
    }
    if (name === "d" && !key.ctrl && !key.meta && !key.shift && remove) {
      const row = rows[cursor];
      if (row && choosable(cursor)) setConfirming(row);
      return;
    }
    if (name === "m" && !key.ctrl && !key.meta && !key.shift && maximum) {
      const row = rows[cursor];
      if (!row || !choosable(cursor)) return;
      setMaxRow(row);
      setMaxDrafts(maximumDrafts(row.maximum));
      setMaxFocus(0);
      setProblem(null);
      setView("maximum");
      return;
    }
    if (name === "up" || name === "down") {
      setCursor((c) => step(c, name === "up" ? -1 : 1));
      return;
    }
    if (name === "return" || name === "enter") {
      if (cursor >= count || !choosable(cursor)) return;
      if (cursor >= rows.length) {
        setView("new");
        setDraft("");
        return;
      }
      const row = rows[cursor];
      if (row) onDone({ kind: "row", id: row.id });
    }
  });

  const aligned = alignCells(rows.map((row) => row.columns));
  const tableLines = rows.map((row, i) => row.segments ?? aligned[i] ?? []);
  const status =
    view === "new" ? "new account" : view === "maximum" ? "maximum" : accountCount(rows.length);
  const segmentsWidth = (segments: readonly RowSegment[]) =>
    segments.reduce((n, s) => n + s.text.length, 0);
  const reasonOf = (row: PickerAccountRow) => (row.disabledReason ? `  ${row.disabledReason}` : "");
  const rowWidths = [
    ...rows.map((row, i) => segmentsWidth(tableLines[i] ?? []) + reasonOf(row).length),
    ...(header ? [segmentsWidth(header)] : []),
  ];
  const width = accountDialogWidth(termWidth, rowWidths, title, status);
  const inner = width - FRAME_COLUMNS;
  const fit = fitTable(
    header,
    tableLines,
    rows.map((row) => reasonOf(row).length),
    inner - 2
  );
  const fittedHeader = fit.header;
  const lines = fit.lines;
  const focused = cursor < rows.length ? rows[cursor] : undefined;
  // The status area keeps the height of the row with the most lines, so the
  // dialog does not change size as the cursor moves.
  const statusRows = Math.max(
    1,
    ...rows.map((row, i) => statusLines(tableLines[i] ?? [], fit.dropped, row.detail).length)
  );
  // Border, then the list view's lines and rule, its status area's two lines and
  // the hints; or the name input's two lines, the rule and the hints.
  const dialogRows =
    view === "new"
      ? 2 + 2 + 2
      : view === "maximum"
        ? 2 + 1 + MAXIMUM_WINDOWS.length + 1 + 1 + 1
        : 2 + (header ? 1 : 0) + rows.length + (newAccount ? 1 : 0) + 1 + 2 + 1;
  const logo = logoFor(termWidth, termHeight, dialogRows + statusRows - 1);
  const statusArea = focused
    ? statusLines(tableLines[cursor] ?? [], fit.dropped, focused.detail).map((l) =>
        clipSegments(l, inner - 2)
      )
    : [];

  if (view === "new") {
    return (
      <Centred width={termWidth} height={termHeight}>
        {logo ? <Wordmark compact={logo === "compact"} /> : null}
        <Dialog title={title} status={status} width={width} marginLeft={0}>
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.accent}>{"› "}</span>
              <span fg={tokens.text}>{draft}</span>
              <span fg={tokens.accent}>▍</span>
            </text>
          </box>
          <box height={1} flexShrink={0}>
            <text>
              {problem ? (
                <span fg={tokens.warn}>{truncate(problem, inner)}</span>
              ) : (
                <span fg={tokens.subtle}>{NEW_ACCOUNT_HINT}</span>
              )}
            </text>
          </box>
          <Rule />
          <Hints
            hints={[
              { key: "⏎", label: "add" },
              { key: "esc", label: "back" },
            ]}
          />
        </Dialog>
      </Centred>
    );
  }

  if (view === "maximum" && maxRow) {
    return (
      <Centred width={termWidth} height={termHeight}>
        {logo ? <Wordmark compact={logo === "compact"} /> : null}
        <Dialog title={title} status={status} width={width} marginLeft={0}>
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.subtle}>{"Maximum for "}</span>
              <span fg={tokens.text}>
                {truncate(maxRow.name ?? maxRow.label, Math.max(1, inner - 12))}
              </span>
            </text>
          </box>
          {MAXIMUM_WINDOWS.map(({ slot, name }, i) => (
            <box key={slot} height={1} flexShrink={0}>
              <text>
                <span fg={tokens.accent}>{i === maxFocus ? "▶ " : "  "}</span>
                <span fg={tokens.subtle}>{name.padEnd(9)}</span>
                <span fg={tokens.text}>{maxDrafts[slot].padStart(3)}</span>
                <span fg={tokens.subtle}>{" %"}</span>
                {i === maxFocus ? <span fg={tokens.accent}>▍</span> : null}
              </text>
            </box>
          ))}
          <Rule />
          <box height={1} flexShrink={0}>
            <text>
              {problem ? (
                <span fg={tokens.warn}>{truncate(problem, inner)}</span>
              ) : (
                <span fg={tokens.subtle}>{MAXIMUM_HINT}</span>
              )}
            </text>
          </box>
          <Hints
            hints={[
              { key: "↑↓", label: "window" },
              { key: "⏎", label: "save" },
              { key: "esc", label: "back" },
            ]}
          />
        </Dialog>
      </Centred>
    );
  }

  return (
    <Centred width={termWidth} height={termHeight}>
      {logo ? <Wordmark compact={logo === "compact"} /> : null}
      <Dialog title={title} status={status} width={width} marginLeft={0}>
        {header ? (
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.subtle}>
                {`  ${clipSegments(fittedHeader ?? header, inner - 2)
                  .map((s) => s.text)
                  .join("")}`}
              </span>
            </text>
          </box>
        ) : null}
        {rows.map((row, index) => {
          const here = index === cursor;
          const segments = clipSegments(
            [
              ...(lines[index] ?? []),
              ...(reasonOf(row) ? [{ text: reasonOf(row), dim: true }] : []),
            ],
            inner - 2
          );
          return (
            <box key={row.id} height={1} flexShrink={0}>
              <text>
                <span fg={tokens.accent}>{here ? "▶ " : "  "}</span>
                {segments.map((s, i) => (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity beyond their place
                    key={i}
                    fg={segmentColor(s, row.disabledReason !== undefined)}
                    bg={segmentBackground(s)}
                  >
                    {s.text}
                  </span>
                ))}
              </text>
            </box>
          );
        })}
        {newAccount ? (
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.accent}>{cursor === rows.length ? "▶ " : "  "}</span>
              <span fg={tokens.text}>{NEW_ROW}</span>
            </text>
          </box>
        ) : null}
        <Rule />
        {Array.from({ length: statusRows }, (_, row) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: status lines have no identity beyond their place
          <box key={row} height={1} flexShrink={0}>
            <text>
              <span fg={tokens.subtle}>{"  "}</span>
              {(statusArea[row] ?? []).map((s, k) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity beyond their place
                  key={k}
                  fg={s.dim ? tokens.subtle : tokens.text}
                >
                  {s.text}
                </span>
              ))}
            </text>
          </box>
        ))}
        <box height={1} flexShrink={0}>
          <text>
            {confirming ? (
              [
                { text: "  ", dim: true },
                ...clipSegments(removalQuestion(confirming), inner - 2),
              ].map((s, k) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity beyond their place
                  key={k}
                  fg={s.dim ? tokens.subtle : tokens.text}
                >
                  {s.text}
                </span>
              ))
            ) : (
              <span fg={tokens.subtle}>
                {notice ? `  ${truncate(notice.text, inner - 2)}` : ""}
              </span>
            )}
          </text>
        </box>
        <Hints
          hints={
            confirming
              ? [
                  { key: "y", label: "remove" },
                  { key: "n", label: "keep" },
                ]
              : [
                  { key: "↑↓", label: "move" },
                  { key: "⏎", label: "choose" },
                  ...(add ? [{ key: "a", label: "add" }] : []),
                  ...(remove && rows.length > 0 ? [{ key: "d", label: "remove" }] : []),
                  ...(maximum && rows.length > 0 ? [{ key: "m", label: "maximum" }] : []),
                  ...(header ? [{ key: "c", label: "copy table" }] : []),
                  { key: "esc", label: "cancel" },
                ]
          }
        />
      </Dialog>
    </Centred>
  );
}
