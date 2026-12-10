/** @jsxImportSource @opentui/react */
/**
 * A dialog's field block: `Label:  value` lines, the labels dim and the values starting at one
 * column. The account selector draws it under its table for the row under the cursor (the
 * columns it dropped, then the row's detail), the auto-switch screen under its account list for
 * the selected account; both draw it with {@link FieldRows}. Each screen lists only the fields its
 * table does not already show as columns (`layoutFields`, `picker/field-layout.ts`). A value longer than the room
 * left is cut with `…`, never wrapped.
 */

import type { ReactNode } from "react";
import { displayWidth, padTo, truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";

/** One run of a field line: a label (`dim`) or a value. */
export interface FieldSegment {
  text: string;
  dim: boolean;
}

/**
 * `[label, value]` pairs as lines: `Label: ` padded to the longest label and two cells, dim, then
 * the value, so every value starts at the same column. A pair with an empty value is left out.
 */
export function fieldLines(
  fields: readonly (readonly [label: string, value: string])[]
): FieldSegment[][] {
  const kept = fields.filter(([, value]) => value.trim() !== "");
  const labelWidth = Math.max(0, ...kept.map(([label]) => displayWidth(label) + 2));
  return kept.map(([label, value]) => [
    { text: padTo(`${label}: `, labelWidth), dim: true },
    { text: value, dim: false },
  ]);
}

/** The line within `cells`: the value cut with `…` to the room the label leaves; the label kept. */
export function cutFieldLine(line: readonly FieldSegment[], cells: number): FieldSegment[] {
  let room = Math.max(0, Math.floor(cells));
  return line.map((s) => {
    const w = displayWidth(s.text);
    if (s.dim) {
      room -= w;
      return s;
    }
    const text = w <= room ? s.text : truncate(s.text, Math.max(1, room));
    room -= displayWidth(text);
    return { text, dim: s.dim };
  });
}

/** The colour of a run: labels subtle, values the text colour. Read at render time. */
function runColor(s: FieldSegment): string {
  return s.dim ? tokens.subtle : tokens.text;
}

/**
 * The field block's rows, two cells in from the dialog's edge; `rows` keeps the block that many
 * lines tall (blank ones after the lines), so a block that changes length does not resize the
 * dialog.
 */
export function FieldRows({
  lines,
  rows = lines.length,
}: {
  lines: readonly (readonly FieldSegment[])[];
  rows?: number;
}): ReactNode {
  return (
    <>
      {Array.from({ length: rows }, (_, row) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: field lines have no identity beyond their place
        <box key={row} height={1} flexShrink={0}>
          <text wrapMode="none">
            <span fg={tokens.subtle}>{"  "}</span>
            {(lines[row] ?? []).map((s, k) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity beyond their place
                key={k}
                fg={runColor(s)}
              >
                {s.text}
              </span>
            ))}
          </text>
        </box>
      ))}
    </>
  );
}
