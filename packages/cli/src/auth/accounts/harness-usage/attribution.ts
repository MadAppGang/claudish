/**
 * Which Claude account a Claude Code transcript record spent. **Pure**.
 *
 * claudish writes an `item-login` ledger row each time it learns which account
 * Claude Code's login item holds: a read of the item (`read`), a completed
 * switch (`switch`, the exact switch time), and a native request whose bearer
 * it attributed (`inbound`). A record at time t is attributed only when it is
 * bracketed by two observations of its item that agree, at most
 * {@link ATTRIBUTION_MAX_GAP_MS} apart. It never guesses: every other case is
 * dropped and counted.
 *
 * The one accepted error: a `/login` to another account and back between two
 * observations of the same account. It is bounded by the gap, and shrinks to
 * the read interval (60 s) while the auto-switch screen is open.
 */

/** Two observations further apart than this bracket nothing. */
export const ATTRIBUTION_MAX_GAP_MS = 7_200_000;

export type ItemObservation = {
  at: number;
  item: string;
  /** null: the item held a login claudish does not know. */
  accountId: string | null;
  cause: "read" | "switch" | "inbound";
};

/**
 * The account behind a record of `item` at `at`, with the observations of
 * that item sorted by time:
 *
 * - `{account: A}` when the last observation at or before `at` names A, the
 *   first one after `at` names A or is a `switch` row (the login was A until
 *   that instant), and the two are at most 2 h apart;
 * - `"wait"` when nothing after `at` is observed yet and the last observation
 *   is at most 2 h old at `now`: the record is read again on the next run;
 * - `"drop"` otherwise: nothing before `at`, a `null` account, ends that
 *   disagree, or a gap over 2 h.
 */
export function attributeAt(
  obs: readonly ItemObservation[],
  item: string,
  at: number,
  now: number
): { account: string } | "wait" | "drop" {
  let before: ItemObservation | undefined;
  let after: ItemObservation | undefined;
  for (const o of obs) {
    if (o.item !== item) continue;
    if (o.at <= at) {
      if (before === undefined || o.at >= before.at) before = o;
    } else if (after === undefined || o.at < after.at) {
      after = o;
    }
  }
  if (before === undefined || before.accountId === null) return "drop";
  if (after === undefined) return now - before.at <= ATTRIBUTION_MAX_GAP_MS ? "wait" : "drop";
  if (after.at - before.at > ATTRIBUTION_MAX_GAP_MS) return "drop";
  if (after.accountId === before.accountId || after.cause === "switch") {
    return { account: before.accountId };
  }
  return "drop";
}
