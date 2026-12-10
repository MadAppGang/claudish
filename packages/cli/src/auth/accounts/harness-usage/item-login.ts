/**
 * `item-login` ledger rows: which account Claude Code's login item held, and
 * when. The transcript feeder's attribution reads them (`attribution.ts`).
 *
 * Written at three points: a read of the item (`read`, the account selector
 * and the auto-switch screen), a completed switch (`switch`, from
 * `claude-handoff.ts`), and a native request whose bearer the pool attributed
 * (`inbound`, from `pool.ts`, at most once a minute per item and account).
 * A row names the item by a hash of its binding, never its path.
 */

import type { ItemBinding } from "../../claude-code-facts.js";
import { fnvHex } from "../allowance/prng.js";
import { itemBindingKey } from "../claude-follow-trigger.js";
import { type ItemLoginCause, buildItemLoginRow } from "../ledger/ledger-row.js";
import { appendUsageRow } from "../ledger/ledger-writer.js";

/** The ledger's name for one login item: `fnvHex` of its `--item` key. */
export function itemKeyOf(binding: ItemBinding): string {
  return fnvHex(itemBindingKey(binding));
}

/** An `inbound` row is written at most this often for one item holding one account. */
export const INBOUND_ROW_SPACING_MS = 60_000;

const lastInbound = new Map<string, { accountId: string; at: number }>();

/**
 * Append one `item-login` row. Synchronous, never throws: a row that fails its
 * guards, or a ledger that cannot be written, loses one observation, and the
 * feeder then drops the records it would have bracketed.
 */
export function recordItemLogin(o: {
  binding: ItemBinding;
  accountId: string | null;
  cause: ItemLoginCause;
  at?: number;
  env?: NodeJS.ProcessEnv;
}): void {
  try {
    const at = o.at ?? Date.now();
    const item = itemKeyOf(o.binding);
    if (o.cause === "inbound" && o.accountId !== null) {
      const last = lastInbound.get(item);
      if (last && last.accountId === o.accountId && at - last.at < INBOUND_ROW_SPACING_MS) return;
      lastInbound.set(item, { accountId: o.accountId, at });
    }
    const row = buildItemLoginRow({ at, item, accountId: o.accountId, cause: o.cause });
    if (row) appendUsageRow(row, o.env ?? process.env);
  } catch {
    // The observation is advisory.
  }
}

/** Test seam: forget the `inbound` spacing. */
export function _resetItemLoginForTests(): void {
  lastInbound.clear();
}
