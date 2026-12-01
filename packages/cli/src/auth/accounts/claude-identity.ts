/**
 * Which Claude login a row is. A login is an account in an organization: one
 * person in a personal organization and in a Team organization has one
 * `accountUuid` and two `organizationUuid`s, and those are two subscriptions.
 *
 * Every place that asks "is this the same Claude account" asks here, so the
 * duplicate check of `add`, the item's account, the switch's refusal, recovery
 * and inbound attribution cannot disagree.
 */

/** The part of a row's identity that names its login. */
export interface ClaudeAccountKey {
  accountUuid?: string;
  organizationUuid?: string;
}

function sameId(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * The same login: the same account, and the same organization whenever both
 * name one. A side naming no organization (a row registered before rows kept
 * it) matches on the account alone; {@link findClaudeRow} adds the rule that
 * makes that safe when choosing among rows.
 */
export function sameClaudeAccount(
  a: ClaudeAccountKey | undefined | null,
  b: ClaudeAccountKey | undefined | null
): boolean {
  if (!a || !b || !sameId(a.accountUuid, b.accountUuid)) return false;
  if (a.organizationUuid === undefined || b.organizationUuid === undefined) return true;
  return sameId(a.organizationUuid, b.organizationUuid);
}

/**
 * The row of `rows` that is the login `key`: the row of that account and
 * organization; else a row of that account naming no organization, only when
 * it is the account's one row (with two, which organization it was is unknown).
 */
export function findClaudeRow<T extends { identity?: ClaudeAccountKey }>(
  rows: readonly T[],
  key: ClaudeAccountKey | undefined | null
): T | undefined {
  if (!key?.accountUuid) return undefined;
  const ofAccount = rows.filter((row) => sameId(row.identity?.accountUuid, key.accountUuid));
  const exact = ofAccount.find((row) =>
    sameId(row.identity?.organizationUuid, key.organizationUuid)
  );
  if (exact) return exact;
  if (ofAccount.length !== 1) return undefined;
  const [only] = ofAccount;
  return sameClaudeAccount(only.identity, key) ? only : undefined;
}

/** The key of an identity, with the organization only when it names one. */
export function claudeKeyOf(identity: ClaudeAccountKey | undefined): ClaudeAccountKey {
  return {
    ...(identity?.accountUuid ? { accountUuid: identity.accountUuid } : {}),
    ...(identity?.organizationUuid ? { organizationUuid: identity.organizationUuid } : {}),
  };
}
