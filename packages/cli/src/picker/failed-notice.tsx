/** @jsxImportSource @opentui/react */
/**
 * A failed action's line on the account selector and the auto-switch screen: its
 * whole text, over as many rows as it needs. The dialog counts the rows, so the
 * key hints under them stay on screen; only a terminal without the rows for both
 * cuts the text, at its end.
 */

import type { ReactNode } from "react";
import { displayWidth, truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import { wrapWords } from "./DiscoveryNotice.js";
import { TextRow } from "./chrome.js";

/** The cells `wrapWords` wraps to at the least. */
const MIN_WRAP_CELLS = 8;

/** `word` in pieces of at most `width` cells. */
function pieces(word: string, width: number): string[] {
  if (displayWidth(word) <= width) return [word];
  const out: string[] = [];
  let piece = "";
  for (const ch of word) {
    if (piece !== "" && displayWidth(piece + ch) > width) {
      out.push(piece);
      piece = "";
    }
    piece += ch;
  }
  out.push(piece);
  return out;
}

/** `text` in rows of at most `width` cells; a word longer than a row (a file path) is broken. */
export function failedNoticeLines(text: string, width: number): string[] {
  const w = Math.max(MIN_WRAP_CELLS, Math.floor(width));
  const words = text.split(/\s+/).filter(Boolean);
  return wrapWords(words.flatMap((word) => pieces(word, w)).join(" "), w);
}

/**
 * `lines` in at most `maxRows` rows, never fewer than one. Cut, the last row is filled with the
 * text that follows and ends in `…`, no wider than the widest of `lines`: a dialog sized for them
 * draws it as it is.
 */
export function cutNoticeLines(lines: readonly string[], maxRows: number): readonly string[] {
  const most = Math.max(1, Math.floor(maxRows));
  if (lines.length <= most) return lines;
  const widest = Math.max(...lines.map(displayWidth));
  const rest = `${lines.slice(most - 1).join(" ")}…`;
  return [...lines.slice(0, most - 1), truncate(rest, widest)];
}

/** The rows of {@link failedNoticeLines}, in the error colour. */
export function FailedNotice({ lines }: { lines: readonly string[] }): ReactNode {
  return lines.map((line, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity beyond their place
    <TextRow key={i} text={line} color={tokens.error} />
  ));
}
