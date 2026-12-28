/**
 * The styled line every allowance-panel renderer returns: plain strings and styled segments, in
 * order. Moved from the magus claudish mod (`hooks/status/layout.ts`), where the colours were
 * Claude Code's `Color`; here they are plain `#RRGGBB` strings, so the same lines reach the mod
 * over MCP and claudish's own screen draws them unchanged.
 */

import { stripVTControlCharacters } from "node:util";
import { displayWidth } from "../tui/viz/text.js";

/** One styled run of a line, its colours spelled as `#RRGGBB`. */
export type PaneSegment = { text: string; color?: string; backgroundColor?: string; bold?: true };

/** One drawn line: plain strings and styled segments, in order. */
export type PaneLine = (string | PaneSegment)[];

/**
 * A line's width in terminal display cells (`displayWidth`, `Bun.stringWidth`): the one measure
 * every allowance-panel layout uses, so a wide label (CJK, emoji) keeps the columns after it.
 */
export function lineCells(line: readonly (string | PaneSegment)[]): number {
  let n = 0;
  for (const part of line) n += displayWidth(typeof part === "string" ? part : part.text);
  return n;
}

/**
 * A cell of a chart or a strip whose hours' use is not known, drawn dim: unlike a blank or `·` (no
 * use) and a block (use).
 */
export const NO_DATA_MARK = "╌";

/** Whether `text` is only drawn marks (box, block and geometric glyphs) and blanks; a `·` is text. */
export function isGraphic(text: string): boolean {
  return /^[\s\u2500-\u25FF]*$/u.test(text);
}

/** The line padded with spaces to `n` display cells (never cut). */
export function padLine(line: PaneLine, n: number): PaneLine {
  const gap = n - lineCells(line);
  return gap > 0 ? [...line, " ".repeat(gap)] : line;
}

/** The `[ Show ]` / `[ Hide ]` button's width, which the allowance row leaves free at its end. */
export const SHOW_CELLS = 8;

/**
 * A line as plain text: its runs' text in order, with no colour and no terminal escape left in
 * it, and no trailing spaces (the panel pads its columns with them).
 */
export function lineText(line: readonly (string | { text: string })[]): string {
  const text = line.map((part) => (typeof part === "string" ? part : part.text)).join("");
  return stripVTControlCharacters(text).trimEnd();
}

/** Lines as plain text, one line of text per line, joined with `\n`. */
export function linesText(lines: readonly (readonly (string | { text: string })[])[]): string {
  return lines.map(lineText).join("\n");
}
