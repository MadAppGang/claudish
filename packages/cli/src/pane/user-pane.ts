/**
 * What magmux's input gate says about a pane the user types in: who has the input box, and what of
 * his keeps a one-shot from ending. Pure.
 */

import type { GateInput } from "./input-gate.js";

/**
 * A reading of an empty box counts only this long after the user's last key: Claude Code draws a
 * typed character late, and the first reading after a pause can still describe the time before it.
 */
export const BOX_READ_AFTER_KEY_MS = 1_500;
/**
 * How long Claude Code's queue has to have been empty: the prompt that left it writes its own
 * record up to 0.8 s later.
 */
export const QUEUE_REST_MS = 1_000;

export interface UserAtPane {
  gate: GateInput | null;
  lastKeyAt: number;
  /** his keys are being written, or wait to be */
  keysPending: boolean;
}

const isPanel = (g: GateInput): boolean => g.reason === "no_input_box" || g.dialog === "select";

/** The box, or a panel over it, is all that keeps the gate from `ready`: no work, no dialog. */
export function onlyBoxInUse(g: GateInput): boolean {
  return g.ready || g.reason === "box_not_empty" || isPanel(g);
}

/** A reading of now, not of the moment before the last key. */
function afterLastKey(u: UserAtPane): boolean {
  return !!u.gate && !u.keysPending && u.gate.receivedAt >= u.lastKeyAt + BOX_READ_AFTER_KEY_MS;
}

/**
 * Whose the input box is. `user`: it holds his text, a panel covers it, or he typed too recently to
 * tell. `unknown`: nothing was read, or something that is not about the box is in the way.
 */
export function boxHolder(u: UserAtPane): "user" | "free" | "unknown" {
  if (u.keysPending) return "user";
  if (!u.gate) return "unknown";
  if (!u.gate.ready) return onlyBoxInUse(u.gate) ? "user" : "unknown";
  return afterLastKey(u) ? "free" : "user";
}

/** Text or a panel seen in the pane now, as `activity` words it; null when neither is. */
export function boxActivity(g: GateInput | null): string | null {
  if (!g || g.ready) return null;
  if (g.reason === "box_not_empty") return "draft in the pane";
  return isPanel(g) ? "panel open in the pane" : null;
}

/**
 * Why a one-shot whose turn has ended does not finish yet. `queued` and `unsure` pass by
 * themselves within moments; the others last as long as the user wants.
 */
export type PaneHold = "interrupted" | "queued" | "box" | "unsure";

export function paneHold(
  u: UserAtPane & { interrupted: boolean; queueOpen: boolean }
): PaneHold | null {
  if (u.interrupted) return "interrupted";
  if (u.queueOpen) return "queued";
  if (boxActivity(u.gate) !== null) return "box";
  return u.gate?.ready && u.gate.dialog === null && afterLastKey(u) ? null : "unsure";
}
