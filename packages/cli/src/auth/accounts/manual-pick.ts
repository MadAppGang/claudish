/**
 * The Claude account the user chose by hand (`state.json`, `manualPick` on the Claude provider
 * node): a switch made in the selector, `switch claude <account>` or the auto-switch screen's
 * `use now`, or a login Claude Code got by itself (its own `/login`) that the follow adopted.
 *
 * While Claude Code holds the pick, no switch returns to a higher account in the priority order:
 * the user moved there on purpose. A spent pick is still left (its limit, its maximum or the
 * switch-at), and any switch claudish makes on its own clears it.
 */

import { log } from "../../logger.js";
import type { StateStore } from "./state-store.js";

export interface ManualPick {
  id: string;
  /** When the user made it (ms). */
  at: number;
}

/** Does the pick keep Claude Code's login on `heldId` against a return? */
export function pickHolds(
  pick: ManualPick | string | null | undefined,
  heldId: string | null | undefined
): boolean {
  const id = typeof pick === "string" ? pick : pick?.id;
  return id !== undefined && heldId !== undefined && heldId !== null && id === heldId;
}

/**
 * Records `id` as the user's pick at `at`, under `state.lock` (`commitFollow`). Never throws: a
 * failed write is logged, and the follow then decides as if no pick was made.
 */
export async function recordManualPick(state: StateStore, id: string, at: number): Promise<void> {
  try {
    await state.commitFollow((current) => ({ ...current, manualPick: { id, at } }));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`[accounts] native-anthropic: the account chosen by hand was not recorded: ${detail}`);
  }
}
