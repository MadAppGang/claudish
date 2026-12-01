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
 */

import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useState } from "react";
import { truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import { Dialog, Hints, Rule } from "./chrome.js";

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
  /** Set when the command cannot take this row: the reason, shown dimmed. */
  disabledReason?: string;
  /** Shown under the list while the row is focused. */
  detail?: string;
}

export type AccountPickerChoice =
  | { kind: "row"; id: string }
  | { kind: "new"; label: string }
  | { kind: "cancel" };

export interface AccountPickerProps {
  title: string;
  rows: readonly PickerAccountRow[];
  /** Offers `New account…`; `validate` returns the refusal for a bad name, or null. */
  newAccount?: { validate: (label: string) => string | null };
  onDone: (choice: AccountPickerChoice) => void;
}

const NEW_ROW = "New account…";

/** A run of a row's text in one style. */
export interface RowSegment {
  text: string;
  dim: boolean;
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
    out.push({ text, dim: s.dim });
    room -= text.length;
  }
  if (max > 0) out.push({ text: "…", dim: out.at(-1)?.dim ?? false });
  return out;
}

/** `1 account`, `3 accounts`. */
export function accountCount(n: number): string {
  return `${n} account${n === 1 ? "" : "s"}`;
}

function printable(raw: string | undefined): boolean {
  return raw !== undefined && raw.length === 1 && raw >= " " && raw !== "\u007f";
}

export function AccountPicker({ title, rows, newAccount, onDone }: AccountPickerProps): ReactNode {
  const { width: termWidth } = useTerminalDimensions();
  const width = Math.max(40, Math.min(termWidth - 2, 110));
  const count = rows.length + (newAccount ? 1 : 0);
  const choosable = (index: number) => index >= rows.length || !rows[index]?.disabledReason;
  const firstChoosable = Array.from({ length: count }, (_, i) => i).find(choosable) ?? 0;

  const [cursor, setCursor] = useState(firstChoosable);
  const [view, setView] = useState<"list" | "new">("list");
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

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
    if (name === "escape") {
      onDone({ kind: "cancel" });
      return;
    }
    if (name === "up" || name === "down") {
      setCursor((c) => step(c, name === "up" ? -1 : 1));
      return;
    }
    if (name === "return" || name === "enter") {
      if (!choosable(cursor)) return;
      if (cursor >= rows.length) {
        setView("new");
        setDraft("");
        return;
      }
      const row = rows[cursor];
      if (row) onDone({ kind: "row", id: row.id });
    }
  });

  const lines = alignCells(rows.map((row) => row.columns));
  const inner = width - 4;
  const focused = cursor < rows.length ? rows[cursor] : undefined;

  if (view === "new") {
    return (
      <Dialog title={title} status="new account" width={width} marginLeft={0}>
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
              <span fg={tokens.subtle}>
                {"a name for the account; an existing name signs it in"}
              </span>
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
    );
  }

  return (
    <Dialog title={title} status={accountCount(rows.length)} width={width} marginLeft={0}>
      {rows.map((row, index) => {
        const here = index === cursor;
        const segments = clipSegments(
          [
            ...(lines[index] ?? []),
            ...(row.disabledReason ? [{ text: `  ${row.disabledReason}`, dim: true }] : []),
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
                  fg={row.disabledReason || s.dim ? tokens.subtle : tokens.text}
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
      <box height={1} flexShrink={0}>
        <text>
          <span fg={tokens.subtle}>{truncate(focused?.detail ?? "", inner)}</span>
        </text>
      </box>
      <Rule />
      <Hints
        hints={[
          { key: "↑↓", label: "move" },
          { key: "⏎", label: "choose" },
          { key: "esc", label: "cancel" },
        ]}
      />
    </Dialog>
  );
}
