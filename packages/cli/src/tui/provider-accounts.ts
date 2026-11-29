/**
 * The Providers tab's one nested level: a claudish provider whose account list
 * holds two or more accounts gets one child row per account under its own row.
 *
 * A provider with zero or one account renders exactly as before. Selection
 * stays a provider index plus an optional account index, so every key that acts
 * on "the selected provider" keeps working on an account row, and only `l` and
 * the detail panel look at the account.
 */

import {
  type AccountStatus,
  type AccountView,
  accountView,
} from "../auth/accounts/account-view.js";
import { type PoolDescription, getAccountPool } from "../auth/accounts/pool.js";
import {
  type AccountProvider,
  type AccountRef,
  isAccountProvider,
  printable,
} from "../auth/accounts/types.js";
import { type ProviderDef, type ProviderLoginAction, providerHasAccountList } from "./providers.js";
import { C } from "./theme.js";

/** A claudish command: every action but the gcloud login. */
type ClaudishAction = Exclude<ProviderLoginAction, { kind: "gcloud-adc" }>;

/** Account views keyed by `ProviderDef.name`; present only for 2+ accounts. */
export type ProviderAccounts = Readonly<Record<string, readonly AccountView[]>>;

/**
 * Read every account list the Providers tab can show.
 *
 * `describe()` reads configuration and `state.json` only — the same read
 * `claudish account list` makes — so it never touches token material or prompts
 * the Keychain. A list that cannot be read leaves its provider childless: the
 * provider row still shows its own status, and `claudish account status` is
 * where "could not read" is explained.
 */
export function readProviderAccounts(
  providers: readonly ProviderDef[],
  describe: (provider: AccountProvider) => PoolDescription = (provider) =>
    getAccountPool(provider).describe(),
  now: number = Date.now()
): ProviderAccounts {
  const out: Record<string, readonly AccountView[]> = {};
  for (const p of providers) {
    if (!isAccountProvider(p.catalogName)) continue;
    let pool: PoolDescription;
    try {
      pool = describe(p.catalogName);
    } catch {
      continue;
    }
    if (pool.accounts.length < 2) continue;
    out[p.name] = pool.accounts.map((row) => accountView(row, pool, now));
  }
  return out;
}

export type ProviderListRow =
  | { kind: "provider"; providerIndex: number }
  | { kind: "account"; providerIndex: number; accountIndex: number; last: boolean };

/** The flat list the tab renders and the cursor walks. */
export function providerListRows(
  providers: readonly ProviderDef[],
  accounts: ProviderAccounts
): ProviderListRow[] {
  const rows: ProviderListRow[] = [];
  providers.forEach((p, providerIndex) => {
    rows.push({ kind: "provider", providerIndex });
    const children = accounts[p.name] ?? [];
    children.forEach((_, accountIndex) => {
      rows.push({
        kind: "account",
        providerIndex,
        accountIndex,
        last: accountIndex === children.length - 1,
      });
    });
  });
  return rows;
}

export interface ProviderCursor {
  providerIndex: number;
  /** Null on the provider row itself. */
  accountIndex: number | null;
}

/** Index of the cursor's row; an account that is gone resolves to its provider. */
export function cursorRowIndex(rows: readonly ProviderListRow[], cursor: ProviderCursor): number {
  let providerRow = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as ProviderListRow;
    if (row.providerIndex !== cursor.providerIndex) continue;
    if (row.kind === "provider") {
      providerRow = i;
      if (cursor.accountIndex === null) return i;
    } else if (row.accountIndex === cursor.accountIndex) {
      return i;
    }
  }
  return Math.max(0, providerRow);
}

/** Move one row up (-1) or down (+1), clamped at both ends. */
export function moveProviderCursor(
  rows: readonly ProviderListRow[],
  cursor: ProviderCursor,
  delta: -1 | 1
): ProviderCursor {
  if (rows.length === 0) return cursor;
  const at = Math.min(rows.length - 1, Math.max(0, cursorRowIndex(rows, cursor) + delta));
  const row = rows[at] as ProviderListRow;
  return {
    providerIndex: row.providerIndex,
    accountIndex: row.kind === "account" ? row.accountIndex : null,
  };
}

/**
 * How an account's status reads in the STATUS column, in the provider rows'
 * vocabulary, and the tone it is painted in. The account in use is still
 * `ready`; the row's filled bullet is what marks it.
 */
export function accountStatusLabel(status: AccountStatus): {
  text: string;
  tone: "good" | "warn" | "bad" | "muted";
} {
  switch (status) {
    case "active":
    case "ready":
      return { text: "ready", tone: "good" };
    case "disabled":
      return { text: "disabled", tone: "muted" };
    case "exhausted":
      return { text: "exhausted", tone: "warn" };
    case "needs-login":
      return { text: "re-login", tone: "bad" };
    case "unavailable":
      return { text: "n/a", tone: "warn" };
  }
}

/** The theme colour of a status tone, read at render time. */
export function accountToneFg(tone: ReturnType<typeof accountStatusLabel>["tone"]): string {
  if (tone === "good") return C.green;
  if (tone === "warn") return C.yellow;
  if (tone === "bad") return C.red;
  return C.dim;
}

/** What `a` (add an account) or `d` (delete an account) does on the Providers tab. */
export type AccountKeyOutcome =
  | { kind: "run"; action: ClaudishAction }
  /** Ask `question` first; run `action` only on `y`. */
  | { kind: "confirm"; question: string; action: ClaudishAction }
  | { kind: "status"; text: string };

/**
 * `a` adds an account from the provider row or any of its account rows; `d`
 * removes the selected account row's account, after a question. Both run the
 * CLI verbs (`claudish account add|remove codex`), never logic of their own.
 * The removal is confirmed here, so the CLI is told `--yes` and asks nothing.
 * Null for a provider without an account list: the key does nothing there.
 */
export function accountKeyAction(
  key: "a" | "d" | "p",
  provider: ProviderDef,
  account: AccountView | null
): AccountKeyOutcome | null {
  if (!providerHasAccountList(provider)) return null;
  if (key === "a")
    return { kind: "run", action: { kind: "claudish-account-add", vendor: "codex" } };
  if (key === "p") {
    if (!account) {
      return {
        kind: "status",
        text: `Select an account row under ${provider.displayName} to use it first.`,
      };
    }
    if (account.preferred) {
      return { kind: "status", text: `${printable(account.label)} is already used first.` };
    }
    if (!account.enabled) {
      return {
        kind: "status",
        text: `${printable(account.label)} is disabled; enable it before using it first.`,
      };
    }
    return {
      kind: "run",
      action: { kind: "claudish-account-use", vendor: "codex", label: account.label },
    };
  }
  if (!account) {
    return {
      kind: "status",
      text: `Select an account row under ${provider.displayName} to remove it.`,
    };
  }
  const label = printable(account.label);
  const who = account.identity ? ` (${account.identity})` : "";
  return {
    kind: "confirm",
    question: `Remove Codex account ${label}${who}? Its login is deleted. y/N`,
    action: {
      kind: "claudish-account-remove",
      vendor: "codex",
      label: account.label,
      deleteFile: account.legacyFile,
    },
  };
}

/**
 * Read every account's usage from the vendor's read-only usage endpoint and
 * record it, for each provider with an account list. Runs off the render path;
 * resolves once every read is over. Never throws.
 */
export async function refreshProviderUsage(
  providers: readonly ProviderDef[],
  refresh: (account: AccountRef) => Promise<unknown> = async (account) =>
    (await import("../auth/accounts/usage/codex-wham.js")).refreshCodexAccountUsage(account),
  accountsOf: (provider: AccountProvider) => AccountRef[] = (provider) =>
    getAccountPool(provider)
      .accounts()
      .map((r) => ({ provider, id: r.id, label: r.label }))
): Promise<number> {
  let read = 0;
  for (const p of providers) {
    if (!providerHasAccountList(p) || !isAccountProvider(p.catalogName)) continue;
    let accounts: AccountRef[];
    try {
      accounts = accountsOf(p.catalogName);
    } catch {
      continue;
    }
    for (const account of accounts) {
      try {
        await refresh(account);
        read++;
      } catch {
        // One account's failure leaves the others' readings.
      }
    }
  }
  return read;
}

/** Only `y` confirms a removal; every other key, Enter included, keeps the account. */
export function confirmsAccountRemoval(keyName: string | undefined): boolean {
  return keyName === "y";
}

/** The account under the cursor, or null on a provider row. */
export function selectedAccountOf(
  provider: ProviderDef,
  accountIndex: number | null,
  accounts: ProviderAccounts
): AccountView | null {
  if (accountIndex === null) return null;
  return accounts[provider.name]?.[accountIndex] ?? null;
}
