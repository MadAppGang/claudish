/**
 * The exhausted reds, relative to the switch-at: the switching rule computes how near each window
 * and each exhausted stretch is to its switch-at (`auth/accounts/switch-at-view.ts`, `nearness`),
 * and the panel only reads it here. LEFT is the real share left of the window (100 − used), never
 * scaled: what is left past the switch-at is the reserve, drawn in the strongest red. A view without
 * the facts draws no near-switch-at red.
 */

import type { AllowanceExhausted, AllowanceWindow } from "./view.js";

/**
 * An exhausted account's bar: `bad` moved toward the page by these, for a window at its switch-at,
 * close to it and near it (the window's `nearness`, 0 to 2).
 */
export const EXHAUSTED_TINTS = [0, 0.35, 0.6] as const;

/** The red's tint for a window or an exhausted stretch; null when it is not near its switch-at. */
export function exhaustedTintOf(
  x: Pick<AllowanceWindow | AllowanceExhausted, "nearness">
): number | null {
  return x.nearness === undefined ? null : EXHAUSTED_TINTS[x.nearness];
}
