/**
 * What magmux's input gate and Claude Code's session record say about a pane the user types in: who
 * has the input box, and what of theirs keeps a one-shot from ending. Pure.
 */

import type { GateInput } from "./input-gate.js";
import type { RegistryRecord } from "./session-registry.js";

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

export interface GateAndRecord {
  gate: GateInput | null;
  /** Claude Code's own record of the session, read no earlier than a gate that names a question */
  record: RegistryRecord | null;
}

export interface UserAtPane extends GateAndRecord {
  lastKeyAt: number;
  /** their keys are being written, or wait to be */
  keysPending: boolean;
}

/**
 * A panel the user opened covers the box: `/config`, `/model`, `/help`, the list of `/resume`.
 * magmux names it `question`, as it does a question the model asks; Claude Code's record tells them
 * apart: `dialog open` for a panel, `input needed` for a question.
 */
export function panelOpen({ gate, record }: GateAndRecord): boolean {
  if (gate?.dialog === "question")
    return record?.status === "waiting" && record.waitingFor === "dialog open";
  return gate?.reason === "no_input_box" || gate?.dialog === "select";
}

/** The box, or a panel over it, is all that keeps the gate from `ready`: no work, no dialog. */
export function onlyBoxInUse(p: GateAndRecord): boolean {
  return p.gate?.ready === true || p.gate?.reason === "box_not_empty" || panelOpen(p);
}

/** A reading of now, not of the moment before the last key. */
function afterLastKey(u: UserAtPane): boolean {
  return !!u.gate && !u.keysPending && u.gate.receivedAt >= u.lastKeyAt + BOX_READ_AFTER_KEY_MS;
}

/**
 * Whose the input box is. `user`: it holds their text, a panel covers it, or they typed too
 * recently to tell. `unknown`: nothing was read, or something that is not about the box is in the
 * way.
 */
export function boxHolder(u: UserAtPane): "user" | "free" | "unknown" {
  if (u.keysPending) return "user";
  if (!u.gate) return "unknown";
  if (!u.gate.ready) return onlyBoxInUse(u) ? "user" : "unknown";
  return afterLastKey(u) ? "free" : "user";
}

/** Text or a panel seen in the pane now, as `activity` words it; null when neither is. */
export function boxActivity(p: GateAndRecord): string | null {
  if (p.gate?.reason === "box_not_empty") return "draft in the pane";
  return panelOpen(p) ? "panel open in the pane" : null;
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
  if (boxActivity(u) !== null) return "box";
  return u.gate?.ready && u.gate.dialog === null && afterLastKey(u) ? null : "unsure";
}
