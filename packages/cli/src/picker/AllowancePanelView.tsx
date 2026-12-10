/** @jsxImportSource @opentui/react */
/**
 * Draws the allowance panel's lines (`allowance-panel/forecast.ts`) in OpenTUI:
 * one `<text>` per line, one `<span>` per segment with its own colour,
 * background and bold. A plain string segment takes the panel's text colour.
 * The colours come from the lines, which the caller drew with
 * `tokens.allowance` read at render time; nothing here keeps a colour.
 *
 * `gutter` puts two cells before every line, `▶ ` in the accent colour on the
 * line `marked` names, so a row of the panel can carry the selector's cursor.
 */

import type { ReactNode } from "react";
import type { AllowanceColors } from "../allowance-panel/colors.js";
import type { PaneLine } from "../allowance-panel/lines.js";
import { A } from "../tui/theme.js";
import { tokens } from "../tui/viz/tokens.js";

export function AllowancePanelView({
  lines,
  c,
  gutter = false,
  marked,
}: {
  lines: readonly PaneLine[];
  c: AllowanceColors;
  gutter?: boolean;
  /** The index of the line drawn with the cursor. */
  marked?: number;
}): ReactNode {
  return (
    <>
      {lines.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: panel lines have no identity beyond their place
        <box key={i} height={1} flexShrink={0}>
          {/* The panel laid the line out already: never re-wrapped, at worst clipped by a cell. */}
          <text wrapMode="none" flexShrink={0}>
            {gutter ? <span fg={tokens.accent}>{i === marked ? "▶ " : "  "}</span> : null}
            {line.map((part, k) =>
              typeof part === "string" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: segments have no identity beyond their place
                <span key={k} fg={c.text}>
                  {part}
                </span>
              ) : (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: segments have no identity beyond their place
                  key={k}
                  fg={part.color ?? c.text}
                  {...(part.backgroundColor ? { bg: part.backgroundColor } : {})}
                  {...(part.bold ? { attributes: A.bold } : {})}
                >
                  {part.text}
                </span>
              )
            )}
          </text>
        </box>
      ))}
    </>
  );
}
