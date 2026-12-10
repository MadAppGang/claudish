/**
 * Claude Code's "This session belongs to another account" question, asked when a session started
 * under one login continues under another (Claude Code 2.1.337). Its "don't ask again" is kept in
 * Claude Code's global config file as `approvedAccountMoves[key] = true`, the key naming the two
 * logins: `login:<accountUuid>:<organizationUuid or "">`, `>`, the same for the login now. Claude
 * Code reads it as `approvedAccountMoves?.[key] === true`.
 *
 * claudish lists the ordered pairs of the Claude pool's accounts Claude Code would ask about, and
 * while automatic switching is on approves them all itself (`claude-code-account-moves-sync.ts`,
 * through `addClaudeCodeApprovedAccountMoves`). Claude Code's binary is never read: a Claude Code
 * that does not read the key ignores it, and then asks as before.
 */

/** One login as the key names it: its account, and its organization when it has one. */
export interface MoveLogin {
  accountUuid: string;
  organizationUuid?: string;
}

/** The key Claude Code keeps an approved move under: `login:<a>:<o>>login:<a>:<o>`. */
export function accountMoveKey(from: MoveLogin, to: MoveLogin): string {
  const part = (l: MoveLogin) => `login:${l.accountUuid}:${l.organizationUuid ?? ""}`;
  return `${part(from)}>${part(to)}`;
}

/** An account of the pool as the review shows it. */
export interface MoveAccount extends MoveLogin {
  id: string;
  email?: string;
  orgName?: string;
}

/** A Claude account row as the account list holds it: what a pair is made of. */
export interface MoveRow {
  id: string;
  enabled?: boolean;
  identity?: { accountUuid?: string; organizationUuid?: string };
}

/**
 * The rows a pair is made of: enabled ones (claudish never switches to a disabled row) with an
 * account id, in order.
 */
export function moveAccountsOf(rows: readonly MoveRow[]): MoveAccount[] {
  return rows.flatMap((row) => {
    const id = row.identity ?? {};
    if (row.enabled === false || !id.accountUuid) return [];
    return [
      {
        id: row.id,
        accountUuid: id.accountUuid,
        ...(id.organizationUuid ? { organizationUuid: id.organizationUuid } : {}),
      },
    ];
  });
}

/** One ordered pair Claude Code would ask about: a session started as `from`, continuing as `to`. */
export interface AccountMove {
  key: string;
  from: MoveAccount;
  to: MoveAccount;
}

/**
 * Every ordered pair of distinct accounts (each with an account id; two rows of one login are one
 * login) whose key `approved` does not hold at all, in the accounts' order. A held `false` is a
 * decision too, never proposed again.
 */
export function unapprovedMoves(
  accounts: readonly MoveAccount[],
  approved: Readonly<Record<string, unknown>>
): AccountMove[] {
  // Any value held is decided: `true` approved, anything else the user's own answer to keep.
  const out: AccountMove[] = [];
  const seen = new Set<string>();
  for (const from of accounts) {
    for (const to of accounts) {
      if (from === to || !from.accountUuid || !to.accountUuid) continue;
      const key = accountMoveKey(from, to);
      if (accountMoveKey(from, from) === accountMoveKey(to, to)) continue;
      if (seen.has(key) || Object.hasOwn(approved, key)) continue;
      seen.add(key);
      out.push({ key, from, to });
    }
  }
  return out;
}
