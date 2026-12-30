/**
 * What claudish asks of the terminal multiplexer it runs in: measure a pane, split it, say whether
 * a pane it opened is still there, close that pane. Nothing here can resize, move, focus or zoom a
 * pane, and `close` takes only a pane this server opened.
 */

import type { PaneSize } from "../pane/pane-size.js";

/** A pane this server opened, with the mark that proves it. */
export interface OwnedPane {
  id: string;
  /** the caller's pane id */
  owner: string;
  /** the session id, or `<run_id>/<slot>` */
  session: string;
  /** herdr: the terminal inside the pane; a pane id alone may come to name another terminal */
  terminalId?: string;
  /** herdr: the file that carries the mark */
  recordPath?: string;
}

export interface SplitRequest {
  target: string;
  direction: "right" | "down";
  /** the new pane's share of the target */
  share: number;
  /** the target's size, as `measure` read it */
  from: PaneSize;
  session: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  /** aborted when the server shuts down: the split ends early and its pane is closed */
  signal: AbortSignal;
}

export interface SplitResult {
  pane: OwnedPane;
  size: PaneSize | null;
}

export interface Mux {
  readonly name: "tmux" | "herdr";
  /** the caller's pane id */
  readonly caller: string;
  measure(pane: string): Promise<PaneSize & { zoomed: boolean }>;
  /** Opens a pane, marks it, then starts the program in it. Throws `NotVisible`. */
  split(r: SplitRequest): Promise<SplitResult>;
  /** The ids among `panes` that are certainly gone; a pane that could not be asked for is not. */
  gone(panes: readonly OwnedPane[]): Promise<Set<string>>;
  /**
   * Closes the pane only when its mark still says it is this one. False when the pane could not be
   * asked for: nothing was closed, and it may still be there.
   */
  close(pane: OwnedPane): Promise<boolean>;
}

/** Why no pane shows the session, as one clause without the closing period. */
export class NotVisible extends Error {}

/** The cells a split of `length` gives the new pane; one goes to the border, an odd one stays. */
export function splitCells(length: number, share: number): { next: number; rest: number } {
  const free = Math.max(0, length - 1);
  const next = Math.ceil(free * share - 0.5);
  return { next, rest: free - next };
}

/** One word of a POSIX shell command line. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}
