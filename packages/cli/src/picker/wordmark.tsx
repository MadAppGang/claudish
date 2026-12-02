/** @jsxImportSource @opentui/react */
/**
 * The claudish wordmark from `branding.ts`, drawn by the renderer above a
 * dialog: the block letters in the accent colour and their shadow glyphs in
 * the subtle one, the same split `printLogo` paints with ANSI. Colours come
 * from `tokens.*` at render time.
 */

import type { ReactNode } from "react";
import { TAGLINE, WORDMARK } from "../branding.js";
import { tokens } from "../tui/viz/tokens.js";

/** The block letters' width; a narrower space gets the one-line mark. */
export const WORDMARK_WIDTH = Math.max(...WORDMARK.map((line) => line.length));

/** The one-line mark for a space narrower than the block letters. */
export const COMPACT_MARK = `claudish · ${TAGLINE}`;

/** Rows the mark takes, with the blank row under it. */
export function wordmarkRows(compact: boolean): number {
  return (compact ? 1 : WORDMARK.length) + 1;
}

/** A wordmark row as runs: block letters, shadow glyphs, and spaces. */
function runsOf(line: string): { text: string; shadow: boolean }[] {
  return (line.match(/[╗╝║═╔╚]+|[^╗╝║═╔╚]+/g) ?? []).map((text) => ({
    text,
    shadow: /^[╗╝║═╔╚]/.test(text),
  }));
}

export function Wordmark({ compact }: { compact: boolean }): ReactNode {
  if (compact) {
    return (
      <box height={2} flexShrink={0}>
        <text>
          <span fg={tokens.accent}>claudish</span>
          <span fg={tokens.subtle}>{` · ${TAGLINE}`}</span>
        </text>
      </box>
    );
  }
  return (
    <box flexDirection="column" height={WORDMARK.length + 1} flexShrink={0}>
      {WORDMARK.map((line) => (
        <box key={line} height={1} flexShrink={0}>
          <text>
            {runsOf(line).map((run, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity beyond their place
                key={i}
                fg={run.shadow ? tokens.subtle : tokens.accent}
              >
                {run.text}
              </span>
            ))}
          </text>
        </box>
      ))}
    </box>
  );
}
