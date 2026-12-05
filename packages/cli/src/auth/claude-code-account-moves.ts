/**
 * Claude Code's "This session belongs to another account" question, asked when a session started
 * under one login continues under another (Claude Code 2.1.337). Its "don't ask again" is kept in
 * Claude Code's global config file as `approvedAccountMoves[key] = true`, the key naming the two
 * logins: `login:<accountUuid>:<organizationUuid or "">`, `>`, the same for the login now. Claude
 * Code reads it as `approvedAccountMoves?.[key] === true`.
 *
 * claudish lists the ordered pairs of the Claude pool's accounts Claude Code would ask about, and
 * while automatic switching is on approves them all itself (`claude-code-account-moves-sync.ts`,
 * through `addClaudeCodeApprovedAccountMoves`), only while the installed Claude Code still reads
 * that key that way ({@link accountMovesFact}); otherwise nothing is written and Claude Code asks.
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

/** A minified identifier. */
const ID = String.raw`[\w$]+`;

/**
 * The key builder, as one function: both logins must be `via:"login"`, and the key is each side's
 * `via:accountUuid:organizationUuid` (organization `""` when absent) joined with `>`. Group 1 is
 * its name.
 */
const BUILDER = new RegExp(
  String.raw`function (${ID})\((${ID}),(${ID})\)\{if\(\2\?\.via!=="login"\|\|\3\?\.via!=="login"\)return;` +
    String.raw`return\[\2,\3\]\.map\(\((${ID})\)=>` +
    "`" +
    String.raw`\$\{\4\.via\}:\$\{\4\.accountUuid\}:\$\{\4\.organizationUuid\?\?""\}` +
    "`" +
    String.raw`\)\.join\(">"\)\}`,
  "gu"
);

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/**
 * Where the whole lookup function is, nothing before or after its expression: `function L(a,b){let
 * k=<builder>(a,b);return k!==void 0&&<config>().approvedAccountMoves?.[k]===!0}`, the builder
 * handed the lookup's own two arguments in order; -1 when there is none. A key changed between the
 * two (`"v2:"+…`), an extra condition (`&&policyAllowsMove()`) or the arguments swapped do not
 * match.
 */
function lookupAt(builder: string, text: string): number {
  const lookup = new RegExp(
    String.raw`function ${ID}\((${ID}),(${ID})\)\{let (${ID})=${escapeRegExp(builder)}\(\1,\2\);` +
      String.raw`return \3!==void 0&&${ID}\(\)\.approvedAccountMoves\?\.\[\3\]===!0\}`,
    "u"
  );
  return text.search(lookup);
}

/**
 * The lookup's call resolves to the builder at `builderAt`: of every function named `name`, the
 * one nearest the lookup is that builder. Minified names repeat across the separate bundles a
 * binary holds, so the nearest definition stands for the one in the lookup's own scope.
 */
function resolvesTo(name: string, builderAt: number, lookup: number, text: string): boolean {
  let nearest = -1;
  for (const m of text.matchAll(new RegExp(String.raw`function ${escapeRegExp(name)}\(`, "gu"))) {
    const at = m.index ?? -1;
    if (nearest === -1 || Math.abs(at - lookup) < Math.abs(nearest - lookup)) nearest = at;
  }
  return nearest === builderAt;
}

/**
 * Whether the installed Claude Code (its binary's text) still reads the approvals as claudish
 * writes them, as one fact: a builder function that makes the key from both `login` sides'
 * `via:accountUuid:organizationUuid` joined with `>`, and a lookup that tests
 * `approvedAccountMoves?.[key]===true` with that builder's result unchanged. `reason` says what is
 * missing.
 */
export function accountMovesFact(
  binaryText: string | null
): { ok: true } | { ok: false; reason: string } {
  if (binaryText === null)
    return { ok: false, reason: "the installed Claude Code could not be read" };
  if (!binaryText.includes("approvedAccountMoves")) {
    return {
      ok: false,
      reason:
        "the installed Claude Code does not read approvedAccountMoves the way claudish writes it",
    };
  }
  let sawBuilder = false;
  for (const match of binaryText.matchAll(BUILDER)) {
    sawBuilder = true;
    const name = match[1] as string;
    const lookup = lookupAt(name, binaryText);
    if (lookup !== -1 && resolvesTo(name, match.index ?? -1, lookup, binaryText)) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    reason: sawBuilder
      ? "the installed Claude Code does not read approvedAccountMoves the way claudish writes it"
      : "the installed Claude Code does not build its account-move keys the way claudish writes them",
  };
}
