/**
 * Each Claude account's `oauthAccount` block: the object Claude Code keeps in
 * its config file for the account it is logged in to, and shows as the
 * account (`claude auth status`'s `email`, `orgId`, `orgName`).
 *
 * claudish keeps one copy per account, beside the accounts' stored logins:
 * `<accounts dir>/claude-config-account/<id>.json`, mode 0600. A switch writes
 * T's copy into Claude Code's config file in place of H's. A copy is taken from
 * the config file while the file names that account (at add, at login, and from
 * H when switching away from it), or built from one profile read of the
 * account's own token. The block holds ids, names and plan flags, never a
 * token.
 */

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { log } from "../../logger.js";
import {
  type ConfigAccountBlock,
  configAccountIds,
  readClaudeCodeConfig,
} from "../claude-code-config-file.js";
import { claudeCodeGlobalConfigPath } from "../claude-code-facts.js";
import type { ClaudeProfile } from "../claude-oauth.js";
import { atomicWriteFileSync } from "./atomic-write.js";
import { accountsDir } from "./paths.js";
import { ACCOUNT_ID_PATTERN } from "./types.js";

/** The ids a block is compared on. */
export interface ConfigAccountIdentity {
  accountUuid?: string;
  organizationUuid?: string;
}

function blockPath(env: NodeJS.ProcessEnv, id: string): string {
  if (!ACCOUNT_ID_PATTERN.test(id)) throw new Error("not an account id");
  return join(accountsDir(env), "claude-config-account", `${id}.json`);
}

/** Does `block` name this account: the same account, and the same organization when both are known? */
export function blockNamesAccount(
  block: ConfigAccountBlock | null | undefined,
  identity: ConfigAccountIdentity
): boolean {
  const ids = configAccountIds(block);
  if (!ids.accountUuid || ids.accountUuid !== identity.accountUuid) return false;
  return (
    !ids.organizationUuid ||
    !identity.organizationUuid ||
    ids.organizationUuid === identity.organizationUuid
  );
}

/** The copy claudish keeps for `id`, or null when it has none it can read. */
export function readSavedConfigAccount(
  env: NodeJS.ProcessEnv,
  id: string
): ConfigAccountBlock | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(blockPath(env, id), "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as ConfigAccountBlock)
      : null;
  } catch {
    return null;
  }
}

export function saveConfigAccount(
  env: NodeJS.ProcessEnv,
  id: string,
  block: ConfigAccountBlock
): void {
  atomicWriteFileSync(blockPath(env, id), `${JSON.stringify(block, null, 2)}\n`, { mode: 0o600 });
}

/** Deletes the copy claudish keeps for `id`; a copy that is not there is not an error. */
export function deleteSavedConfigAccount(env: NodeJS.ProcessEnv, id: string): void {
  rmSync(blockPath(env, id), { force: true });
}

/** The block Claude Code would write for `profile`, read now. Null when the profile names no organization. */
export function configAccountFromProfile(
  profile: ClaudeProfile,
  now: number
): ConfigAccountBlock | null {
  return profile.configAccount ? { ...profile.configAccount, profileFetchedAt: now } : null;
}

/**
 * Keep the account's block: Claude Code's config file's, when it names this
 * account, else `fallback` (one built from a profile read). Never throws: a
 * copy that cannot be kept is logged, and a later switch builds one.
 */
export function captureConfigAccount(
  env: NodeJS.ProcessEnv,
  id: string,
  identity: ConfigAccountIdentity,
  fallback: ConfigAccountBlock | null = null
): void {
  try {
    const read = readClaudeCodeConfig(claudeCodeGlobalConfigPath(env));
    const fromFile = read.kind === "ok" && blockNamesAccount(read.account, identity);
    const block = fromFile && read.kind === "ok" ? read.account : fallback;
    if (block && blockNamesAccount(block, identity)) saveConfigAccount(env, id, block);
  } catch (err) {
    log(
      `[accounts] could not keep the Claude Code account details of ${id}: ${(err as Error).message}`
    );
  }
}
