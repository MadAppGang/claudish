/**
 * After claudish changes Claude Code's login (a login through Claude Code, a
 * switch), it reads both places Claude Code takes its account from once more:
 * the login item, and `oauthAccount` in its config file (the account Claude
 * Code shows). Both must still name the account it recorded as active. Another program that rewrites Claude Code's
 * login can change it back right after: claude-swap was seen doing that just
 * after a claudish login, and claudish then reported a success that was gone.
 *
 * On a mismatch nothing more is committed for the change. When the item holds
 * another login, the owner rule is restored from what it really holds (the
 * `add claude --from-claude-code` adoption), so claudish never refreshes the
 * login Claude Code really uses. The command then fails with one sentence.
 *
 * The check runs once, about 2 s after the change. A later rewrite is caught by
 * the next switch's own profile check (`refuseOtherAccount`).
 */

import { log } from "../../logger.js";
import { findGenericPasswordPresence } from "../../providers/keychain.js";
import { readClaudeCodeConfig } from "../claude-code-config-file.js";
import {
  type ClaudeCodeItemGrant,
  accountOfItem,
  readClaudeCodeItem,
} from "../claude-code-credentials.js";
import { claudeCodeGlobalConfigPath } from "../claude-code-facts.js";
import type { ClaudeProfile } from "../claude-oauth.js";
import { blockNamesAccount } from "./claude-config-account.js";
import { sameClaudeAccount } from "./claude-identity.js";
import { saveProfileIdentity } from "./claude-import.js";
import { claudeOwnership, sameItemBinding } from "./claude-ownership.js";
import { withRawConfigTransaction } from "./config-lock.js";
import { type StateStore, getStateStore } from "./state-store.js";
import type { AccountRecord, SubscriptionAccountsEntry } from "./types.js";

const PROVIDER = "native-anthropic" as const;

/** How long after a change the login is read again. */
export const CHANGE_SETTLE_MS = 2_000;

/** How long the second read may take. */
const CHECK_READ_TIMEOUT_MS = 10_000;

export const CHANGED_BACK = "Another program changed Claude Code's login back. Run this again.";
export const CHANGED_BACK_BY_SWAP =
  "Another program changed Claude Code's login back. Quit it (claude-swap?) and run this again.";

/**
 * Printed by `switch`, `add` and `login claude` when claude-swap's Keychain
 * item exists: both keep copies of the same logins, and renewing a login in
 * one leaves the other's copy with a refresh token that no longer works.
 */
export const CLAUDE_SWAP_SHARED =
  "claude-swap also keeps these logins. When one tool renews a login, the other's saved copy stops working.";

/** The Keychain service claude-swap keeps its accounts under. */
const CLAUDE_SWAP_SERVICE = "claude-swap";

/** Claude Code's login no longer holds the account claudish just made active. */
export class ClaudeLoginChangedBackError extends Error {
  readonly exitCode = 1;
  constructor(message: string) {
    super(message);
    this.name = "ClaudeLoginChangedBackError";
  }
}

export interface ClaudeChangeCheckDeps {
  /** The grant the change was made under; the read uses it again. */
  grant: ClaudeCodeItemGrant;
  configPath: () => string;
  state?: StateStore;
  profile?: (accessToken: string) => Promise<ClaudeProfile>;
  /** Records the account Claude Code's login really holds, as `--from-claude-code` does. */
  adoptItem: () => Promise<unknown>;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether a claude-swap Keychain item exists, by its attributes only. */
  claudeSwapPresent?: () => Promise<boolean>;
  /** Where Claude Code's config file is found. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Whether a Keychain item with service `claude-swap` exists: an attribute
 * lookup (`find-generic-password -s claude-swap`, no `-w`), never its value.
 */
export async function claudeSwapPresent(): Promise<boolean> {
  try {
    return (await findGenericPasswordPresence({ service: CLAUDE_SWAP_SERVICE })).kind === "found";
  } catch {
    return false;
  }
}

function rowsOf(configPath: string): AccountRecord[] {
  const entry = withRawConfigTransaction(configPath, (raw) => {
    const block = raw.subscriptionAccounts as Record<string, unknown> | undefined;
    const found = block?.[PROVIDER] as SubscriptionAccountsEntry | undefined;
    return { config: raw, result: found && Array.isArray(found.accounts) ? found.accounts : [] };
  });
  return entry.map((row) => ({
    ...row,
    provider: PROVIDER,
    identity: row.identity ?? {},
    enabled: row.enabled !== false,
    legacy: false,
  }));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Throws {@link ClaudeLoginChangedBackError} when Claude Code's login, read
 * again after the change, is not the account recorded as active for the
 * grant's binding. A second read that fails proves nothing either way and is
 * only logged.
 */
export async function confirmClaudeCodeAccount(deps: ClaudeChangeCheckDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  await sleep(deps.settleMs ?? CHANGE_SETTLE_MS);
  const state = deps.state ?? getStateStore();
  const binding = deps.grant.binding;
  let rows: AccountRecord[];
  let matches: boolean;
  let shown = true;
  try {
    rows = rowsOf(deps.configPath());
    const snapshot = state.ownershipSnapshot({ force: true });
    if (!snapshot.readable) return;
    const active = rows.find((row) => {
      const holder = claudeOwnership(snapshot, row);
      return holder.kind === "claude-code" && sameItemBinding(holder.item, binding);
    });
    if (!active) return;
    const item = await readClaudeCodeItem(deps.grant, binding, CHECK_READ_TIMEOUT_MS);
    const key = await accountOfItem(item, snapshot, {
      rows,
      ...(deps.profile ? { profile: deps.profile } : {}),
      onProfile: (profile) => saveProfileIdentity(deps.configPath(), rows, profile, item),
    });
    matches = key !== null && sameClaudeAccount(key, active.identity);
    const config = readClaudeCodeConfig(claudeCodeGlobalConfigPath(deps.env ?? process.env));
    shown =
      config.kind === "ok" &&
      blockNamesAccount(config.account, {
        accountUuid: active.identity.accountUuid,
        organizationUuid: active.identity.organizationUuid,
      });
  } catch (err) {
    log(`[accounts] native-anthropic: the check after the change could not run: ${errorText(err)}`);
    return;
  }
  if (matches && shown) return;

  // The item holds another login: claudish records it, so it never refreshes
  // the login Claude Code really uses. Only the config file changed: the item
  // and its owner are right, and Claude Code just shows another account.
  if (!matches) {
    try {
      await deps.adoptItem();
    } catch (err) {
      log(
        `[accounts] native-anthropic: recording Claude Code's login after it changed back failed: ${errorText(err)}`
      );
    }
  }
  const swap = await (deps.claudeSwapPresent ?? claudeSwapPresent)();
  throw new ClaudeLoginChangedBackError(swap ? CHANGED_BACK_BY_SWAP : CHANGED_BACK);
}
