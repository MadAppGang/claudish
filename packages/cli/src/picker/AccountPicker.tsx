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
 * account the action took. A failed action's line (`noticeFailed`) is whole, in
 * the error colour, above anything the live view says, and stays until the next
 * key. `a` (when offered) asks for a new account.
 *
 * `d` (when offered) asks, in the status area, whether to remove the account
 * under the cursor. Only `y` reports the removal; any other key ends the
 * question and returns to the list with nothing chosen.
 *
 * `c` copies the list as a Markdown table, built from the rows' data so every
 * cell is whole however narrow the dialog drew it. It is offered only with a
 * header, since the header names the table's columns. What a copy did shows
 * dim on a line of its own for {@link NOTICE_MS}, or until the next key.
 *
 * A table wider than the dialog drops whole columns, PLAN and then
 * ORGANIZATION ({@link SELECTOR_FIELDS}, {@link layoutFields}). Only a table still too wide after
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
 *
 * With `live`, the rows and header are replaced by each refreshed frame
 * (`live-refresh.ts`, started in an effect, so no key waits on it); the cursor
 * stays on its account. The status names automatic switching
 * (` · auto-switch on`), `f` returns `{ kind: "auto" }` to open the
 * auto-switch screen (`AutoSwitchScreen.tsx`), a switch the view made stays on
 * the notice line until the next key, and a failed refresh says
 * `Usage not refreshed: …` until a good one. A choice made while a refresh
 * runs waits for it to end (`Finishing the automatic switch…` while a switch
 * runs).
 */

import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { LiveFollowState } from "../accounts-cli/backend.js";
import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import { displayWidth, padTo as padCells, truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import { AlertBanner, alertLayout } from "./alert-banner.js";
import {
  Centred,
  DIALOG_FRAME_COLUMNS,
  DIALOG_SIDE_MARGIN,
  Dialog,
  type Hint,
  Hints,
  LIST_GUTTER,
  Rule,
  TextRow,
  dialogCap,
  hintsWidth,
} from "./chrome.js";
import { writeClipboard } from "./clipboard.js";
import { markdownTable, tableCells } from "./copy-table.js";
import { FailedNotice, cutNoticeLines, failedNoticeLines } from "./failed-notice.js";
import { type FieldSpec, columnLabel, field, layoutFields } from "./field-layout.js";
import { FieldRows, fieldLines } from "./field-lines.js";
import { type LiveSource, startLiveRefresh } from "./live-refresh.js";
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
}

export type AccountPickerChoice =
  | { kind: "row"; id: string }
  | { kind: "new"; label: string }
  /** The `a` key, offered by {@link AccountPickerProps.add}. */
  | { kind: "add" }
  /** The `d` key confirmed with `y`, offered by {@link AccountPickerProps.remove}. */
  | { kind: "remove"; id: string }
  /** The `f` key: open the auto-switch screen, offered with {@link AccountPickerProps.live}. */
  | { kind: "auto" }
  /**
   * `[` / `]`, offered by {@link AccountPickerProps.reorder}: the account under the cursor moved
   * one place up or down the list shown (the priority order); `focus` is that account.
   */
  | { kind: "priority"; order: string[]; focus: string }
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
  /** `notice` is a failure: drawn whole in the error colour, with no timer, until the next key. */
  noticeFailed?: boolean;
  /** The row the cursor starts on, when the command can take it. */
  focusId?: string;
  /** Offers the `a` key, which returns `{ kind: "add" }`. */
  add?: boolean;
  /** Offers the `d` key, which asks first and then returns `{ kind: "remove" }`. */
  remove?: boolean;
  /** Offers `[` / `]`: the rows are the priority order, and these move the one under the cursor. */
  reorder?: boolean;
  /** The live switch view: rows and header replaced by each refreshed frame. */
  live?: LiveSource;
  /** Automatic switching when the view opens; `f` opens the auto-switch screen. */
  follow?: LiveFollowState;
  onDone: (choice: AccountPickerChoice) => void;
}

/** The notice while a choice waits for an automatic switch to end. */
export const LIVE_SETTLING_NOTICE = "Finishing the automatic switch…";

/** The notice while automatic switching is stopped by a switch whose outcome is unknown. */
export const FOLLOW_STOPPED_NOTICE = "Finish the switch: claudish switch claude --resume";

/** The notice after a refresh that could not read the rows. */
export function usageNotRefreshed(reason: string): string {
  return `Usage not refreshed: ${reason}`;
}

/** What the status says after the account count about automatic switching. */
export function followStatus(state: LiveFollowState | undefined): string {
  if (state === "on") return " · auto-switch on";
  if (state === "off") return " · auto-switch off";
  if (state === "stopped") return " · auto-switch stopped";
  return "";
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

/** A line's cell in `column`, its runs joined and its padding trimmed; "" when it has none. */
function cellOf(line: readonly RowSegment[], column: string): string {
  return line
    .filter((x) => x.column === column)
    .map((x) => x.text)
    .join("")
    .trim();
}

/**
 * The selector's optional columns ({@link layoutFields}): ORGANIZATION and PLAN, each read from a
 * table line's cell of that column. A dialog too narrow for the table drops PLAN, then
 * ORGANIZATION; their values then show in the status area.
 */
export const SELECTOR_FIELDS: readonly FieldSpec<readonly RowSegment[]>[] = [
  field("ORGANIZATION", (line) => cellOf(line, "ORGANIZATION"), { dropOrder: 1, dim: true }),
  field("PLAN", (line) => cellOf(line, "PLAN"), { dropOrder: 0 }),
];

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

const lineWidth = (line: readonly RowSegment[]) =>
  line.reduce((n, s) => n + displayWidth(s.text), 0);

/**
 * The table fitted to `room` columns by {@link layoutFields} over {@link SELECTOR_FIELDS}: the
 * table without them is its widest line (a row with its `extra` reason width, and the header),
 * and each field adds its own width. `dropped` lists the dropped columns in the header's order.
 * A table still too wide is left for the caller to cut.
 */
export function fitTable(
  header: readonly RowSegment[] | undefined,
  lines: readonly (readonly RowSegment[])[],
  extra: readonly number[],
  room: number
): { header: RowSegment[] | undefined; lines: RowSegment[][]; dropped: string[] } {
  const keys = SELECTOR_FIELDS.map((f) => f.key);
  const bare = dropColumns(lines, keys);
  const base = Math.max(
    0,
    ...bare.map((line, i) => lineWidth(line) + (extra[i] ?? 0)),
    ...(header ? dropColumns([header], keys).map(lineWidth) : [])
  );
  // The header names each column it has, so a column the table has counts even with no values.
  const layout = layoutFields(SELECTOR_FIELDS, header ? [header, ...lines] : lines, base, room);
  const dropped = layout.below.map((f) => f.key);
  const fitted = dropColumns(lines, dropped);
  const fittedHeader = header ? dropColumns([header], dropped)[0] : undefined;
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
  const lines: RowSegment[][] = fieldLines(
    cellsOf(line, dropped).map(([column, text]) => [columnLabel(column), text] as const)
  );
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
      widths[i] = Math.max(widths[i] ?? 0, displayWidth(cellText(cell)));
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
        text: j === last ? text : padCells(text, Math.max(widths[i] ?? 0, displayWidth(text))),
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

/** `text`'s longest start within `room` display cells, never splitting a character. */
function startWithin(text: string, room: number): string {
  if (displayWidth(text) <= room) return text;
  // `truncate` keeps `n - 1` cells and adds `…`; drop the `…`.
  return truncate(text, room + 1).slice(0, -1);
}

/** The runs cut to `max` display cells from the end, the cut marked with `…`. */
export function clipSegments(segments: readonly RowSegment[], max: number): RowSegment[] {
  const total = segments.reduce((n, s) => n + displayWidth(s.text), 0);
  if (total <= max) return [...segments];
  const out: RowSegment[] = [];
  let room = Math.max(0, max - 1);
  for (const s of segments) {
    if (room <= 0) break;
    const text = startWithin(s.text, room);
    out.push({ ...s, text });
    room -= displayWidth(text);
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
  status: string,
  /** The hint row's cells (`hintsWidth`), so no hint is cut while the terminal has room. */
  hintCells = 0
): number {
  const cap = dialogCap(termWidth);
  const content = Math.max(
    ...rowWidths.map((w) => w + 2),
    displayWidth(title) + displayWidth(status) + 8,
    displayWidth(NEW_ACCOUNT_HINT),
    displayWidth(NEW_ROW) + 2,
    hintCells,
    36
  );
  return Math.min(cap, content + DIALOG_FRAME_COLUMNS);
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
  const kind = termWidth >= WORDMARK_WIDTH + 2 * DIALOG_SIDE_MARGIN ? "block" : "compact";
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
  header: openingHeader,
  rows: openingRows,
  newAccount,
  copy,
  noticeMs = NOTICE_MS,
  notice: openingNotice,
  noticeFailed = false,
  focusId,
  add,
  remove,
  reorder,
  live,
  follow: openingFollow,
  onDone: done,
}: AccountPickerProps): ReactNode {
  const { width: termWidth, height: fullHeight } = useTerminalDimensions();
  // Switching does not work: the red banner, whose rows come off the terminal's.
  const [alert, setAlert] = useState<SwitchAlert | null>(null);
  const banner = alertLayout(alert, termWidth, fullHeight);
  const termHeight = fullHeight - (banner?.rows ?? 0);
  const renderer = useRenderer();
  // The live view's latest frame; without `live` the rows are the props'.
  const [frame, setFrame] = useState<{
    header: readonly RowSegment[] | undefined;
    rows: readonly PickerAccountRow[];
  } | null>(null);
  const [followState, setFollowState] = useState<LiveFollowState | undefined>(openingFollow);
  // What automatic switching did, until the next key; a refresh that failed, until a good one.
  const [event, setEvent] = useState<string | null>(null);
  const [refreshFailure, setRefreshFailure] = useState<string | null>(null);
  // A choice waiting for the refresh in flight to end; keys are ignored meanwhile.
  const [settling, setSettling] = useState<string | null>(null);
  const settlingRef = useRef(false);
  const rows = live && frame ? frame.rows : openingRows;
  const header = live && frame ? frame.header : openingHeader;
  // Every choice of the live view waits for its refresh in flight: a switch
  // running there finishes before the action chosen here starts.
  const onDone = (choice: AccountPickerChoice) => {
    if (!live?.settle) {
      done(choice);
      return;
    }
    if (settlingRef.current) return;
    settlingRef.current = true;
    if (live.switching?.()) setSettling(LIVE_SETTLING_NOTICE);
    void live.settle().then(
      () => done(choice),
      () => done(choice)
    );
  };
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
  const [view, setView] = useState<"list" | "new">("list");
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  // The row the removal question is about, while it is asked.
  const [confirming, setConfirming] = useState<PickerAccountRow | null>(null);
  const [notice, setNotice] = useState<{ text: string; seq: number; failed?: boolean } | null>(
    openingNotice ? { text: openingNotice, seq: 0, failed: noticeFailed } : null
  );
  // Each copy restarts the notice's timer, even when its text repeats.
  const showNotice = (text: string) => setNotice((n) => ({ text, seq: (n?.seq ?? 0) + 1 }));

  useEffect(() => {
    if (!notice || notice.failed) return;
    const timer = setTimeout(() => setNotice(null), noticeMs);
    return () => clearTimeout(timer);
  }, [notice, noticeMs]);

  // The cursor's row and the rows on screen, for a frame that arrives between renders.
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    if (!live) return;
    return startLiveRefresh(live, (result) => {
      if (result.kind === "failed") {
        setRefreshFailure(usageNotRefreshed(result.reason));
        return;
      }
      const next = result.frame;
      const focusedId = rowsRef.current[cursorRef.current]?.id;
      const at = next.rows.findIndex((row) => row.id === focusedId);
      setFrame({ header: next.header, rows: next.rows });
      setFollowState(next.follow);
      setAlert(next.alert ?? null);
      setRefreshFailure(null);
      if (next.event) setEvent(next.event);
      if (cursorRef.current < rowsRef.current.length) {
        const ok = (i: number) => i >= 0 && i < next.rows.length && !next.rows[i]?.disabledReason;
        const first = next.rows.findIndex((row) => !row.disabledReason);
        setCursor(ok(at) ? at : Math.max(0, first));
      }
    });
  }, [live]);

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
    if (settlingRef.current) return;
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
    setNotice(null);
    setEvent(null);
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
    if (name === "f" && !key.ctrl && !key.meta && !key.shift && live) {
      onDone({ kind: "auto" });
      return;
    }
    const ch = key.raw ?? name;
    if ((ch === "[" || ch === "]") && reorder && !key.ctrl && !key.meta) {
      const to = ch === "[" ? cursor - 1 : cursor + 1;
      if (cursor >= rows.length || to < 0 || to >= rows.length) return;
      const order = rows.map((r) => r.id);
      const moved = order[cursor]!;
      order[cursor] = order[to]!;
      order[to] = moved;
      onDone({ kind: "priority", order, focus: moved });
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
    view === "new"
      ? "new account"
      : `${accountCount(rows.length)}${live ? followStatus(followState) : ""}`;
  // The line under the status area: what waits, an action that failed, what the view
  // did, a refresh that failed, an action's result, then a stopped switch's remedy.
  const failedText =
    settling === null && notice?.failed
      ? failedNoticeLines(notice.text, dialogCap(termWidth) - DIALOG_FRAME_COLUMNS - LIST_GUTTER)
      : null;
  const noticeText =
    settling ??
    event ??
    refreshFailure ??
    notice?.text ??
    (live && followState === "stopped" ? FOLLOW_STOPPED_NOTICE : undefined);
  const segmentsWidth = lineWidth;
  const reasonOf = (row: PickerAccountRow) => (row.disabledReason ? `  ${row.disabledReason}` : "");
  const rowWidths = [
    ...rows.map((row, i) => segmentsWidth(tableLines[i] ?? []) + displayWidth(reasonOf(row))),
    ...(header ? [segmentsWidth(header)] : []),
    ...(failedText ?? []).map(displayWidth),
    ...(banner ? [banner.width - DIALOG_FRAME_COLUMNS - LIST_GUTTER] : []),
  ];
  const listHints: Hint[] = [
    { key: "↑↓", label: "move" },
    { key: "⏎", label: "choose" },
    ...(add ? [{ key: "a", label: "add" }] : []),
    ...(remove && rows.length > 0 ? [{ key: "d", label: "remove" }] : []),
    ...(live ? [{ key: "f", label: "auto-switch" }] : []),
    ...(header ? [{ key: "c", label: "copy table" }] : []),
    { key: "esc", label: "cancel" },
    // Last: a narrow footer cuts it first, never esc.
    ...(reorder && rows.length > 1 ? [{ key: "[ ]", label: "priority" }] : []),
  ];
  const width = accountDialogWidth(termWidth, rowWidths, title, status, hintsWidth(listHints));
  const inner = width - DIALOG_FRAME_COLUMNS;
  const fit = fitTable(
    header,
    tableLines,
    rows.map((row) => displayWidth(reasonOf(row))),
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
  // Border, then the list view's lines and rule, its status area and the hints; a notice
  // row is added below.
  const listRows = 2 + (header ? 1 : 0) + rows.length + (newAccount ? 1 : 0) + 1 + statusRows + 1;
  const failedLines = failedText ? cutNoticeLines(failedText, termHeight - listRows) : null;
  // The name input's dialog: border, its two lines, the rule and the hints.
  const dialogRows =
    view === "new" ? 2 + 2 + 2 + statusRows - 1 : listRows + (failedLines?.length ?? 1);
  const logo = logoFor(termWidth, termHeight, dialogRows);
  const statusArea = focused
    ? statusLines(tableLines[cursor] ?? [], fit.dropped, focused.detail).map((l) =>
        clipSegments(l, inner - 2)
      )
    : [];

  if (view === "new") {
    return (
      <Centred width={termWidth} height={fullHeight}>
        {logo ? <Wordmark compact={logo === "compact"} /> : null}
        <AlertBanner layout={banner} width={width} />
        <Dialog title={title} status={status} width={width} marginLeft={0}>
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.accent}>{"› "}</span>
              <span fg={tokens.text}>{draft}</span>
              <span fg={tokens.accent}>▍</span>
            </text>
          </box>
          {problem ? (
            <TextRow text={problem} color={tokens.warn} indent={0} />
          ) : (
            <TextRow text={NEW_ACCOUNT_HINT} color={tokens.subtle} indent={0} />
          )}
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

  return (
    <Centred width={termWidth} height={fullHeight}>
      {logo ? <Wordmark compact={logo === "compact"} /> : null}
      <AlertBanner layout={banner} width={width} />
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
        <FieldRows lines={statusArea} rows={statusRows} />
        {confirming ? (
          <box height={1} flexShrink={0}>
            <text wrapMode="none">
              {[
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
              ))}
            </text>
          </box>
        ) : failedLines ? (
          <FailedNotice lines={failedLines} />
        ) : (
          <TextRow text={noticeText ?? ""} color={tokens.subtle} />
        )}
        <Hints
          hints={
            confirming
              ? [
                  { key: "y", label: "remove" },
                  { key: "n", label: "keep" },
                ]
              : listHints
          }
        />
      </Dialog>
    </Centred>
  );
}
