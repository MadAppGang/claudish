/**
 * `claudish switch claude <label|email>`: hand Claude Code's login to
 * another Claude account claudish holds, and the recovery of a switch that did
 * not finish.
 *
 * Two programs must never refresh one login: the vendor rotates the refresh
 * token, and the second to present it loses the login. So the switch moves
 * ownership with the item. Before Claude Code's locks, the account Claude Code
 * holds now (H) is saved to claudish's store from the item. T's stored login
 * is written as it is, never refreshed: a refresh rotates its refresh token
 * and every other saved copy of that login stops working; Claude Code
 * refreshes it once it holds it. Under Claude Code's locks, the item is proven unchanged, a
 * journal names the one process that can write it, that process writes T's
 * login, the item is read back, and one commit makes T Claude Code's and H
 * claudish's. Every step there has a cap; the hold ends before the 7.0 s
 * deadline, below the time Claude Code waits on its locks.
 *
 * The item gives Claude Code its token; the `oauthAccount` block in its config
 * file gives the account it shows and the organization it sends with
 * cloud-session requests. Once the item reads back as T's, T's block replaces
 * H's there, under Claude Code's config lock taken last. The switch succeeds
 * only when both name T.
 *
 * While the journal is open both accounts are `unknown` to every reader, so
 * neither is refreshed by anyone. Recovery settles it only from evidence: the
 * writer has stopped, and the item is exactly the login before or the login
 * after. Anything else is left to `claudish add claude --from-claude-code`.
 */

import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { confirm } from "@inquirer/prompts";
import { log } from "../../logger.js";
import { type HandoffFault, handoffFaultArmed } from "../../test-upstream.js";
import {
  ClaudeCodeConfigChangedError,
  type ConfigAccountBlock,
  configAccountIds,
  readClaudeCodeConfig,
  writeClaudeCodeOauthAccount,
} from "../claude-code-config-file.js";
import {
  CLAUDE_CODE_FIRST_LOCK_WAIT_MS,
  CLAUDE_CODE_LATER_LOCK_WAIT_MS,
  type ClaudeCodeItem,
  type ClaudeCodeItemGrant,
  ClaudeCodeItemTargetRefusedError,
  ClaudeCodeLockHeldError,
  type ClaudeCodeLockHold,
  type ClaudeCodeLockLedger,
  ITEM_READ_TIMEOUT_MS,
  type ItemWriter,
  accountOfItem,
  announceItemChange,
  fileLockLedger,
  itemHasCreationDate,
  itemTokens,
  readClaudeCodeItem,
  readClaudeCodeItemCreated,
  removeLeftLockDirs,
  startItemWriter,
  withClaudeCodeLocks,
  writerRunning,
} from "../claude-code-credentials.js";
import {
  CLAUDE_ACCOUNT_BOUND_KEYS,
  CLAUDE_CODE_OAUTH_FIELDS,
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  type ItemBinding,
  claudeCodeGlobalConfigPath,
} from "../claude-code-facts.js";
import { type ClaudeProfile, fetchClaudeProfile } from "../claude-oauth.js";
import { emailMatches, shellWord } from "./account-label.js";
import {
  blockNamesAccount,
  captureConfigAccount,
  configAccountFromProfile,
  readSavedConfigAccount,
  saveConfigAccount,
} from "./claude-config-account.js";
import { findClaudeRow, sameClaudeAccount } from "./claude-identity.js";
import { saveProfileIdentity } from "./claude-import.js";
import { CLAUDE_NOTICE_DECLINED, CLAUDE_OWNED_ACCOUNTS_NOTICE } from "./claude-management.js";
import {
  type HandoffJournal,
  type OwnershipSnapshot,
  claudeOwnership,
  parseItemBinding,
  sameItemBinding,
} from "./claude-ownership.js";
import { mutateAccountsConfig, withRawConfigTransaction } from "./config-lock.js";
import { NeedsReauthError } from "./errors.js";
import { claudeTokenExchange } from "./exchange.js";
import { recordItemLogin } from "./harness-usage/item-login.js";
import { recordManualPick } from "./manual-pick.js";
import { accountRefreshLockPath } from "./paths.js";
import { type AcquireGateOptions, withRefreshGate } from "./refresh-lock.js";
import { getAccountRegistry } from "./registry.js";
import {
  OwnershipConflictError,
  type StateDoc,
  type StateStore,
  claudeAccountNode,
  getStateStore,
  withSwitchCompleted,
} from "./state-store.js";
import { type TokenExchange, TokenManager } from "./token-manager.js";
import {
  type StoredTokenRecord,
  type TokenStore,
  TokenStoreAmbiguousWriteError,
  fingerprintOf,
  storeFor,
} from "./token-store.js";
import {
  ACCOUNT_ID_PATTERN,
  type AccountRecord,
  type AccountStoreKind,
  type SubscriptionAccountsEntry,
  printable,
} from "./types.js";

const PROVIDER = "native-anthropic";
type ConfigRow = SubscriptionAccountsEntry["accounts"][number];

/** Claude Code's refresh lock, then each later lock, is waited for this long, before the clock starts. */
const FIRST_LOCK_WAIT_MS = CLAUDE_CODE_FIRST_LOCK_WAIT_MS;
const LATER_LOCK_WAIT_MS = CLAUDE_CODE_LATER_LOCK_WAIT_MS;
/** Every step under the locks ends by these times, in ms since all three were held. */
const LOCKS_BY_MS = 1_000;
const VERIFIED_BY_MS = 2_000;
const JOURNAL_BY_MS = 3_000;
const WRITTEN_BY_MS = 4_500;
const READ_BACK_BY_MS = 5_500;
/** The owners' commit is refused after this; the hold's steps end 0.5 s before it. */
const HOLD_DEADLINE_MS = 7_000;
/** A switch stopped before its write ends its hold by this time. */
const ABORT_DEADLINE_MS = 4_000;
/** One read of the item under the locks. */
const LOCKED_READ_MS = 1_000;
/** Claude Code's config lock, taken last, is waited for at most this long. */
const CONFIG_LOCK_WAIT_MS = 500;
/** The `oauthAccount` write ends by this time since all three locks were held, before the owners' commit. */
const CONFIG_BY_MS = 6_000;
/** A config write that found the file changed before its rename is made again, this many times in all. */
const CONFIG_WRITE_ATTEMPTS = 3;
/** An armed fault exits with this code, as a crash would leave things. */
const FAULT_EXIT_CODE = 70;

/** A refusal while a switch is open, or when one stopped halfway (exit 3). */
export const STOPPED_HALFWAY =
  "The switch stopped halfway. Finish it: claudish switch claude --resume";

const GATE_LOST = "Another claudish was saving the same account. Nothing changed. Run this again.";

/** An account as messages name it: its email, else its name. */
function who(row: { label: string; identity?: { email?: string } }): string {
  return row.identity?.email ? printable(row.identity.email) : row.label;
}

const RESUME = "claudish switch claude --resume";
const IMPORT = "claudish add claude --from-claude-code";

/**
 * A refusal or a failure of the switch. `exitCode` 3: the outcome is unknown and a journal may be
 * open. `refusal` names a refusal whose remedy is known: the target needs a new login, or Claude
 * Code held its lock for the whole wait.
 */
export class ClaudeHandoffError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 3 = 1,
    readonly refusal?: "relogin-required" | "locked"
  ) {
    super(message);
    this.name = "ClaudeHandoffError";
  }
}

/**
 * Claude Code's item holds T, but its config file still shows another account (the config write
 * after the item write failed). Not a blocked switch: the next switch to T is the already-active
 * repair, which writes the file.
 */
export class ClaudeConfigBehindItemError extends ClaudeHandoffError {
  constructor(message: string) {
    super(message, 1);
    this.name = "ClaudeConfigBehindItemError";
  }
}

/** A switch with a `recheck` stopped because a condition no longer holds; nothing was changed. */
export class ClaudeHandoffSkipped extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ClaudeHandoffSkipped";
  }
}

export type RecoveryOutcome =
  | "none"
  | "cleared"
  | "completed"
  | "other-item-state"
  | "writer-running"
  | "locks-held"
  | "different-item";

export interface ClaudeHandoffDeps {
  configPath: () => string;
  env?: NodeJS.ProcessEnv;
  state?: StateStore;
  /** The token store of one kind; the account's own by default. */
  store?: (kind: AccountStoreKind) => TokenStore;
  /** The profile read that names the account in the item. */
  profile?: (accessToken: string) => Promise<ClaudeProfile>;
  confirm?: (message: string) => Promise<boolean>;
  /** The state store's clock, for `commitOwnership`'s deadline. */
  now?: () => number;
  gateOptions?: Pick<AcquireGateOptions, "deps">;
  /** An armed fault ends the process here. Default: `process.exit`, no cleanup. */
  crash?: (code: number) => Promise<never>;
  /** The token exchange that verifies a stored login not known to be current. */
  exchange?: TokenExchange;
}

// ---------------------------------------------------------------------------
// The item before and after: pure
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Fingerprints of every key of the item except its login. Never values. */
export function otherKeysOf(item: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(item)) {
    if (key !== CLAUDE_CODE_OAUTH_ITEM_KEY) out[key] = fingerprintOf(JSON.stringify(value));
  }
  return out;
}

function withoutBoundKeys(keys: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(keys)) {
    if (!CLAUDE_ACCOUNT_BOUND_KEYS.includes(key)) out[key] = value;
  }
  return out;
}

function sameKeys(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function tokenFingerprints(
  item: Record<string, unknown>
): { access: string; refresh: string } | null {
  const oauth = item[CLAUDE_CODE_OAUTH_ITEM_KEY];
  if (!isRecord(oauth)) return null;
  const { accessToken, refreshToken } = oauth;
  return typeof accessToken === "string" &&
    accessToken &&
    typeof refreshToken === "string" &&
    refreshToken
    ? { access: fingerprintOf(accessToken), refresh: fingerprintOf(refreshToken) }
    : null;
}

/**
 * The one test of what the item holds against a journal. `after`: T's tokens,
 * no account-bound key, every other key as before without the account-bound
 * ones. `before`: everything as before. Anything else, no item included: `other`.
 */
export function acceptItem(
  item: Record<string, unknown> | null,
  journal: HandoffJournal
): "before" | "after" | "other" {
  if (item === null) return "other";
  const tokens = tokenFingerprints(item);
  if (tokens === null) return "other";
  const others = otherKeysOf(item);
  if (
    tokens.access === journal.toAfter.access &&
    tokens.refresh === journal.toAfter.refresh &&
    !CLAUDE_ACCOUNT_BOUND_KEYS.some((key) => key in item) &&
    sameKeys(others, withoutBoundKeys(journal.itemBefore.otherKeys))
  ) {
    return "after";
  }
  if (
    tokens.access === journal.itemBefore.access &&
    tokens.refresh === journal.itemBefore.refresh &&
    sameKeys(others, journal.itemBefore.otherKeys)
  ) {
    return "before";
  }
  return "other";
}

/** The harness fields every login writes; an account missing one cannot be handed over. */
const REQUIRED_HARNESS = CLAUDE_CODE_OAUTH_FIELDS.filter(
  (field) => !field.optional && !["accessToken", "refreshToken", "expiresAt"].includes(field.name)
).map((field) => field.name);

export function completeHarness(harness: Record<string, unknown> | undefined): boolean {
  return harness !== undefined && REQUIRED_HARNESS.every((name) => name in harness);
}

/** T's `claudeAiOauth` from its record, in Claude Code's field order. */
export function oauthFromRecord(record: StoredTokenRecord): Record<string, unknown> {
  const harness = record.harness ?? {};
  const out: Record<string, unknown> = {
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresAt: record.expiresAt,
  };
  for (const { name } of CLAUDE_CODE_OAUTH_FIELDS) {
    if (!(name in out) && name in harness) out[name] = harness[name];
  }
  for (const [key, value] of Object.entries(harness)) {
    if (!(key in out)) out[key] = value;
  }
  return out;
}

/** The item with `oauth` as its login and no account-bound key; every other key kept in place. */
export function nextItemOf(
  item: Record<string, unknown>,
  oauth: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (CLAUDE_ACCOUNT_BOUND_KEYS.includes(key)) continue;
    out[key] = key === CLAUDE_CODE_OAUTH_ITEM_KEY ? oauth : value;
  }
  if (!(CLAUDE_CODE_OAUTH_ITEM_KEY in out)) out[CLAUDE_CODE_OAUTH_ITEM_KEY] = oauth;
  return out;
}

function harnessOf(oauth: Record<string, unknown>): Record<string, unknown> {
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = oauth;
  return rest;
}

/** The journal as stored, or null when any field is missing or has another type. */
export function parseJournal(raw: unknown): HandoffJournal | null {
  if (!isRecord(raw)) return null;
  const { writer, target, itemBefore, toAfter } = raw;
  const binding = parseItemBinding(target);
  const strings = (value: unknown): value is Record<string, string> =>
    isRecord(value) && Object.values(value).every((v) => typeof v === "string");
  if (
    raw.version !== 1 ||
    typeof raw.id !== "string" ||
    raw.provider !== PROVIDER ||
    typeof raw.from !== "string" ||
    typeof raw.to !== "string" ||
    !isRecord(writer) ||
    typeof writer.pid !== "number" ||
    typeof writer.started !== "string" ||
    !binding ||
    !isRecord(itemBefore) ||
    typeof itemBefore.refresh !== "string" ||
    typeof itemBefore.access !== "string" ||
    !strings(itemBefore.otherKeys) ||
    !isRecord(toAfter) ||
    typeof toAfter.refresh !== "string" ||
    typeof toAfter.access !== "string" ||
    (raw.itemCreated !== undefined && typeof raw.itemCreated !== "string") ||
    (raw.configFile !== undefined && typeof raw.configFile !== "string") ||
    (raw.fromGeneration !== undefined &&
      !(Number.isSafeInteger(raw.fromGeneration) && (raw.fromGeneration as number) > 0))
  ) {
    return null;
  }
  return {
    version: 1,
    id: raw.id,
    provider: PROVIDER,
    from: raw.from,
    to: raw.to,
    writer: { pid: writer.pid, started: writer.started },
    target: binding,
    itemBefore: {
      refresh: itemBefore.refresh,
      access: itemBefore.access,
      otherKeys: { ...itemBefore.otherKeys },
    },
    toAfter: { refresh: toAfter.refresh, access: toAfter.access },
    ...(typeof raw.itemCreated === "string" ? { itemCreated: raw.itemCreated } : {}),
    ...(typeof raw.configFile === "string" ? { configFile: raw.configFile } : {}),
    ...(typeof raw.fromGeneration === "number" ? { fromGeneration: raw.fromGeneration } : {}),
  };
}

// ---------------------------------------------------------------------------
// Claude Code's config file
// ---------------------------------------------------------------------------

/** The ids a block is compared on, from a row. */
function idsOf(row: { identity?: { accountUuid?: string; organizationUuid?: string } }) {
  return {
    accountUuid: row.identity?.accountUuid,
    organizationUuid: row.identity?.organizationUuid,
  };
}

/** Does Claude Code's config file show `row`'s account? */
function configShows(file: string, row: AccountRecord): boolean {
  const read = readClaudeCodeConfig(file);
  return read.kind === "ok" && blockNamesAccount(read.account, idsOf(row));
}

/** The account Claude Code's config file shows, as a message names it. */
function shownByConfig(file: string): string {
  const read = readClaudeCodeConfig(file);
  const email = read.kind === "ok" ? configAccountIds(read.account).emailAddress : undefined;
  return email ? printable(email) : "another account";
}

/** Replace `oauthAccount` with `block`; a failure is the reason, never a throw. */
async function writeConfigAccount(
  file: string,
  block: ConfigAccountBlock,
  waitMs: number
): Promise<{ ok: true; salvagedTo?: string } | { ok: false; reason: string }> {
  if (waitMs <= 0) return { ok: false, reason: "no time was left" };
  let reason = "no time was left";
  // Claude Code saves this file often: a save between the read and the rename is read again.
  for (let attempt = 0; attempt < CONFIG_WRITE_ATTEMPTS; attempt++) {
    try {
      return { ok: true, ...(await writeClaudeCodeOauthAccount(file, block, waitMs)) };
    } catch (err) {
      reason = errorText(err);
      if (!(err instanceof ClaudeCodeConfigChangedError)) break;
    }
  }
  return { ok: false, reason };
}

function salvageLine(path: string | undefined): string[] {
  return path
    ? [`Claude Code's settings file couldn't be read; it was saved as ${printable(path)}.`]
    : [];
}

/**
 * Is the item still the one the journal's locked read found? Only a Keychain
 * item carries a creation date; a journal without one has nothing to compare.
 * A read that fails counts as another item.
 */
async function sameItemCreated(
  grant: ClaudeCodeItemGrant,
  journal: HandoffJournal,
  timeoutMs: number
): Promise<boolean> {
  if (journal.itemCreated === undefined) return true;
  try {
    return (
      (await readClaudeCodeItemCreated(grant, grant.binding, timeoutMs)) === journal.itemCreated
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The two commits that close a journal
// ---------------------------------------------------------------------------

function openJournalId(doc: StateDoc): string | undefined {
  return isRecord(doc.handoff) && typeof doc.handoff.id === "string" ? doc.handoff.id : undefined;
}

function providerNode(doc: StateDoc): Record<string, unknown> {
  if (!isRecord(doc.providers)) doc.providers = {};
  const providers = doc.providers as Record<string, unknown>;
  if (!isRecord(providers[PROVIDER])) providers[PROVIDER] = { accounts: {} };
  return providers[PROVIDER] as Record<string, unknown>;
}

/**
 * Step 11's check on the document read under `state.lock`: T is claudish's,
 * and the record the switch writes is the one recorded as T's current login.
 */
function requireVerifiedTarget(doc: StateDoc, pair: Pick<Pair, "t" | "targetGeneration">): void {
  const node = claudeAccountNode(doc, pair.t.id);
  const verified = node.storedLoginVerified;
  if (
    node.owner !== "claudish" ||
    !isRecord(verified) ||
    pair.targetGeneration === undefined ||
    verified.generation !== pair.targetGeneration
  ) {
    throw new OwnershipConflictError(`${pair.t.id}'s saved login is not recorded as current`);
  }
}

/**
 * A refusal or skip after step 5a renewed T's saved login: claudish's copy of
 * T's login changed, and the old copies stopped working, so "Nothing changed"
 * is no longer true. What claudish wrote is said; nothing is claimed about
 * Claude Code's login beyond what the original message says.
 */
function renewedStop(err: unknown, t: AccountRecord): unknown {
  if (!(err instanceof ClaudeHandoffError || err instanceof ClaudeHandoffSkipped)) return err;
  const renewed = `${who(t)}'s saved login in claudish was renewed.`;
  const text = err instanceof ClaudeHandoffSkipped ? err.reason : err.message;
  const message = text.includes("Nothing changed.")
    ? text.replace("Nothing changed.", renewed)
    : `${text} ${renewed}`;
  // The class is kept: the follow tells a config file behind the item from a refusal by it.
  if (err instanceof ClaudeHandoffSkipped) return new ClaudeHandoffSkipped(message);
  if (err instanceof ClaudeConfigBehindItemError) return new ClaudeConfigBehindItemError(message);
  return new ClaudeHandoffError(message, err.exitCode, err.refusal);
}

/** T's kept `oauthAccount` block, when it names T. */
function keptBlock(env: NodeJS.ProcessEnv, t: AccountRecord): ConfigAccountBlock | undefined {
  const saved = readSavedConfigAccount(env, t.id);
  return saved && blockNamesAccount(saved, idsOf(t)) ? saved : undefined;
}

/** Commit 2: T is Claude Code's, H claudish's, `active` is T, the journal is gone. */
async function finishHandoff(
  state: StateStore,
  journal: HandoffJournal,
  deadline: number,
  wroteHere: boolean,
  o: { env: NodeJS.ProcessEnv; at: number }
): Promise<void> {
  await state.commitOwnership(
    (doc) => {
      if (openJournalId(doc) !== journal.id) {
        throw new OwnershipConflictError("the switch's journal is no longer the open one");
      }
      const to = claudeAccountNode(doc, journal.to);
      to.owner = "claude-code";
      to.heldItem = { ...journal.target };
      to.boundAccess = journal.toAfter.access;
      delete to.needsReauth;
      delete to.storedLoginVerified;
      const from = claudeAccountNode(doc, journal.from);
      from.owner = "claudish";
      delete from.heldItem;
      from.boundAccess = journal.itemBefore.access;
      // The switch that wrote the item: step 8 saved H's login, step 10 proved
      // the item still held it under Claude Code's locks, and the read-back
      // proved the write. Recovery proves none of that about H's saved copy
      // (Claude Code may have refreshed H after a crash), so it records nothing.
      if (wroteHere && journal.fromGeneration !== undefined) {
        from.storedLoginVerified = { generation: journal.fromGeneration };
      } else {
        delete from.storedLoginVerified;
      }
      // The new active account, stamped as just used (`stickyAccountOf` reads `activeAt`).
      providerNode(doc).active = journal.to;
      providerNode(doc).activeAt = o.at;
      delete doc.handoff;
    },
    { deadline }
  );
  // The exact moment the item changed hands, for the transcript feeder's attribution.
  recordItemLogin({
    binding: journal.target,
    accountId: journal.to,
    cause: "switch",
    at: o.at,
    env: o.env,
  });
}

/** The switch did not write: the journal is gone and both owners are as they were. */
async function clearHandoff(
  state: StateStore,
  journal: HandoffJournal,
  deadline: number
): Promise<void> {
  await state.commitOwnership(
    (doc) => {
      if (openJournalId(doc) !== journal.id) {
        throw new OwnershipConflictError("the switch's journal is no longer the open one");
      }
      delete doc.handoff;
    },
    { deadline }
  );
}

// ---------------------------------------------------------------------------
// Shared: rows, gates, waiting
// ---------------------------------------------------------------------------

function entryOf(raw: Record<string, unknown>): SubscriptionAccountsEntry {
  const block = isRecord(raw.subscriptionAccounts) ? raw.subscriptionAccounts : {};
  const entry = block[PROVIDER];
  return isRecord(entry) && Array.isArray(entry.accounts)
    ? (entry as unknown as SubscriptionAccountsEntry)
    : { generation: 0, accounts: [] };
}

function asRecord(row: ConfigRow): AccountRecord {
  return {
    ...row,
    provider: PROVIDER,
    identity: row.identity ?? {},
    enabled: row.enabled !== false,
    legacy: false,
  };
}

function liveEntry(configPath: string): SubscriptionAccountsEntry {
  return withRawConfigTransaction(configPath, (raw) => ({ config: raw, result: entryOf(raw) }));
}

/** Same id, store and login as the row the command decided on. */
function sameRow(current: AccountRecord | undefined, expected: AccountRecord): boolean {
  return (
    current !== undefined &&
    current.id === expected.id &&
    current.store === expected.store &&
    sameClaudeAccount(current.identity, expected.identity)
  );
}

/** Take the refresh gates of `ids`, sorted by id, then run `work`. */
async function underGates<T>(
  ids: readonly string[],
  rows: readonly AccountRecord[],
  env: NodeJS.ProcessEnv,
  gateOptions: Pick<AcquireGateOptions, "deps"> | undefined,
  work: (holds: () => boolean) => Promise<T>
): Promise<T> {
  const sorted = [...new Set(ids)].sort();
  const held: (() => boolean)[] = [];
  const take = async (i: number): Promise<T> => {
    if (i === sorted.length) return work(() => held.every((holds) => holds()));
    const id = sorted[i];
    const row = rows.find((r) => r.id === id);
    const path = accountRefreshLockPath(
      { provider: PROVIDER, id, store: row?.store ?? "file" },
      env
    );
    return withRefreshGate(
      PROVIDER,
      id,
      (handle) => {
        held.push(() => handle.holdsLock());
        return take(i + 1);
      },
      { ...gateOptions, path }
    );
  };
  return take(0);
}

/**
 * How `work` settled by `endMs` since all three locks were held, or null when it has not. Nothing
 * is stopped at the deadline: the caller only stops waiting.
 */
async function settleBy<T>(
  grant: ClaudeCodeItemGrant,
  hold: ClaudeCodeLockHold,
  work: Promise<T>,
  endMs: number
): Promise<{ ok: true; value: T } | { ok: false; error: unknown } | null> {
  let settled: { ok: true; value: T } | { ok: false; error: unknown } | null = null;
  void work.then(
    (value) => {
      settled = { ok: true, value };
    },
    (error: unknown) => {
      settled = { ok: false, error };
    }
  );
  await Promise.resolve();
  while (settled === null && hold.elapsed() < endMs) {
    await grant.deps.sleep(Math.max(1, Math.min(25, endMs - hold.elapsed())));
  }
  return settled;
}

/** The exit code, or null when `exited` has not settled by `endMs` since all three locks were held. */
async function exitBy(
  grant: ClaudeCodeItemGrant,
  hold: ClaudeCodeLockHold,
  exited: Promise<number>,
  endMs: number
): Promise<number | null> {
  const settled = await settleBy(grant, hold, exited, endMs);
  return settled?.ok ? settled.value : null;
}

/** The read cap that still ends by `endMs` since all three locks were held; at most {@link LOCKED_READ_MS}. */
function capUntil(hold: ClaudeCodeLockHold, endMs: number): number {
  return Math.min(LOCKED_READ_MS, endMs - hold.elapsed());
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

/**
 * Where claudish records the lock directories of Claude Code's it made: the
 * `claude-code-locks` directory beside `state.json`, one file per hold.
 */
export function claudeCodeLockLedger(state: StateStore): ClaudeCodeLockLedger {
  return fileLockLedger(join(dirname(state.path()), "claude-code-locks"));
}

/** The open journal, as stored. Throws when the state cannot be read or the journal is malformed. */
function readJournal(state: StateStore): HandoffJournal | null {
  const snapshot = state.ownershipSnapshot({ force: true });
  if (!snapshot.readable) {
    throw new ClaudeHandoffError(
      `claudish couldn't read its account file (${state.path()}). Nothing changed.`,
      3
    );
  }
  if (!snapshot.handoff) return null;
  const journal = parseJournal(state.read(true).state.handoff);
  if (journal === null) {
    throw new ClaudeHandoffError(
      "A switch stopped halfway, and claudish can't tell whether it is still running. " +
        "Nothing changed.",
      3
    );
  }
  return journal;
}

/**
 * Recovery's read under the locks: {@link acceptItem} of the item now, and
 * `other` for the same login in an item created since the switch's locked
 * read. A failed read counts as no item.
 */
async function itemAgainstJournal(
  grant: ClaudeCodeItemGrant,
  journal: HandoffJournal
): Promise<"before" | "after" | "other"> {
  let item: ClaudeCodeItem | null;
  try {
    item = await readClaudeCodeItem(grant, grant.binding, LOCKED_READ_MS);
  } catch {
    item = null;
  }
  const answer = acceptItem(item?.item ?? null, journal);
  if (answer === "other") return "other";
  return (await sameItemCreated(grant, journal, LOCKED_READ_MS)) ? answer : "other";
}

/** How often recovery starts over when the journal it read was replaced before its gates. */
const RECOVERY_ATTEMPTS = 3;

/**
 * Settle an open switch, if there is one: `completed` when the item holds T's
 * login, `cleared` when it holds the login from before. Waits for nothing: a
 * writer that may still run, a lock that is taken, or another item stop it.
 *
 * The journal is read again under the gates, and recovery acts only on the one
 * it read first: a later switch may have replaced it in between, and that
 * switch's lock directories and writer are not this journal's. A replaced
 * journal starts recovery over, for the journal open now; one replaced on every
 * attempt is a switch still running (`writer-running`).
 */
export async function recoverClaudeHandoff(input: {
  grant: ClaudeCodeItemGrant;
  deps: ClaudeHandoffDeps;
}): Promise<RecoveryOutcome> {
  for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
    const outcome = await recoverOnce(input);
    if (outcome !== "journal-replaced") return outcome;
    log("[handoff] recovery: the open switch was replaced before its gates; reading it again");
  }
  return "writer-running";
}

async function recoverOnce(input: {
  grant: ClaudeCodeItemGrant;
  deps: ClaudeHandoffDeps;
}): Promise<RecoveryOutcome | "journal-replaced"> {
  const { grant, deps } = input;
  const state = deps.state ?? getStateStore();
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const journal = readJournal(state);
  if (journal === null) return "none";
  if (!sameItemBinding(grant.binding, journal.target)) return "different-item";
  const rows = liveEntry(deps.configPath()).accounts.map(asRecord);
  return underGates([journal.from, journal.to], rows, env, deps.gateOptions, async () => {
    if (readJournal(state)?.id !== journal.id) return "journal-replaced";
    if (writerRunning(grant, journal.writer)) return "writer-running";
    // No writer can still write, so lock directories a claudish that has ended
    // left behind are removed, by the identity they were made with.
    const ledger = claudeCodeLockLedger(state);
    removeLeftLockDirs(grant, grant.binding, ledger);
    let bothShowTarget = false;
    try {
      const outcome = await withClaudeCodeLocks(
        grant,
        grant.binding,
        { firstWaitMs: FIRST_LOCK_WAIT_MS, laterWaitMs: LATER_LOCK_WAIT_MS, ledger },
        async (hold): Promise<RecoveryOutcome> => {
          const deadline = now() - hold.elapsed() + HOLD_DEADLINE_MS;
          const answer = await itemAgainstJournal(grant, journal);
          if (answer === "other") return "other-item-state";
          announceItemChange(grant, grant.binding);
          try {
            if (answer === "after")
              await finishHandoff(state, journal, deadline, false, { env, at: now() });
            else await clearHandoff(state, journal, deadline);
          } catch (err) {
            throw new ClaudeHandoffError(
              `The open switch could not be settled: ${errorText(err)}. Run \`${RESUME}\` again.`,
              3
            );
          }
          if (answer === "after")
            bothShowTarget = await finishConfig(journal, rows, env, hold.elapsed());
          getAccountRegistry().invalidate();
          return answer === "after" ? "completed" : "cleared";
        }
      );
      // A switch finished here completes only once both records (the item and the config file)
      // name T: refusals before it no longer hold. One undone (`cleared`), or whose config write
      // failed, keeps them.
      if (outcome === "completed" && bothShowTarget) await completeSwitch(state, now());
      return outcome;
    } catch (err) {
      if (err instanceof ClaudeCodeLockHeldError) {
        log(`[handoff] recovery: ${err.message}`);
        return "locks-held";
      }
      throw err;
    }
  });
}

/**
 * Recovery's half of the config write: the item holds T's login, so T's kept
 * block goes into the config file when the file does not show T already. A
 * failure is logged; `switch claude <T>` writes it again.
 */
async function finishConfig(
  journal: HandoffJournal,
  rows: readonly AccountRecord[],
  env: NodeJS.ProcessEnv,
  elapsed: number
): Promise<boolean> {
  const t = rows.find((row) => row.id === journal.to);
  if (!t) return false;
  // A journal from before claudish wrote the config file names none: the item is the one record.
  if (!journal.configFile) return true;
  if (configShows(journal.configFile, t)) return true;
  const block = readSavedConfigAccount(env, t.id);
  if (!block || !blockNamesAccount(block, idsOf(t))) {
    log("[handoff] recovery: no kept Claude Code account details for the target");
    return false;
  }
  const written = await writeConfigAccount(
    journal.configFile,
    block,
    Math.min(CONFIG_LOCK_WAIT_MS, HOLD_DEADLINE_MS - elapsed)
  );
  if (!written.ok) log(`[handoff] recovery: the config file was not written: ${written.reason}`);
  return configShows(journal.configFile, t);
}

/** What an unsettled recovery tells the user, for exit 3. */
export function recoveryRefusal(
  outcome: RecoveryOutcome,
  journal: Pick<HandoffJournal, "writer" | "target"> | null
): string {
  switch (outcome) {
    case "writer-running":
      return (
        `A write of Claude Code's login is still pending (pid ${journal?.writer.pid ?? "?"}); ` +
        "wait until it ends, or restart the Mac, then run " +
        `\`${RESUME}\`.`
      );
    case "locks-held":
      return (
        "Claude Code's locks are taken, so the open switch of its login cannot be settled now. " +
        `Run \`${RESUME}\` once Claude Code has finished with them.`
      );
    case "different-item":
      return (
        "The open switch of Claude Code's login is for the login in " +
        `${printable(journal?.target.configDir ?? "another config directory")}; run ` +
        `\`${RESUME}\` with CLAUDE_CONFIG_DIR set to it.`
      );
    case "other-item-state":
      return (
        "Claude Code's login is neither the one from before the switch nor the one it wrote; " +
        `run \`${IMPORT}\` to adopt the login Claude Code holds now.`
      );
    default:
      return "The open switch of Claude Code's login is settled.";
  }
}

/** `switch claude --resume`: exit 0 when nothing is left, 3 when not settled. */
export async function resumeClaudeHandoff(input: {
  grant: ClaudeCodeItemGrant;
  deps: ClaudeHandoffDeps;
}): Promise<string[]> {
  const state = input.deps.state ?? getStateStore();
  const journal = readJournal(state);
  const outcome = await recoverClaudeHandoff(input);
  if (outcome === "none") return ["No switch to finish."];
  if (outcome === "completed") return ["The switch is finished."];
  if (outcome === "cleared") return ["The switch was undone. Nothing changed."];
  throw new ClaudeHandoffError(recoveryRefusal(outcome, journal), 3);
}

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

export interface HandoffTarget {
  /** A label or the account's email. */
  selector?: string;
  id?: string;
  yes?: boolean;
  /**
   * Checked with forced reads once the held account is known and again under
   * both accounts' gates: a reason stops the switch with
   * {@link ClaudeHandoffSkipped}, before anything is written.
   */
  recheck?: (pair: { from: string; to: string }) => string | null;
  /** The user chose T by hand: it becomes their pick (`manual-pick.ts`). Absent: claudish's own switch. */
  manual?: boolean;
}

interface Pair {
  h: AccountRecord;
  t: AccountRecord;
  /** T's `oauthAccount` block, written into Claude Code's config file. */
  block: ConfigAccountBlock;
  /** The generation of T's record step 7 read, which step 11 writes. */
  targetGeneration?: number;
}

function select(rows: readonly AccountRecord[], target: HandoffTarget): AccountRecord {
  const pool = rows.filter((row) => target.id === undefined || row.id === target.id);
  if (target.selector === undefined) {
    if (pool.length === 1) return pool[0];
    throw new ClaudeHandoffError("No such Claude account. See them: claudish usage claude");
  }
  const exact = pool.filter((row) => row.label === target.selector);
  if (exact.length === 1) return exact[0];
  const byEmail = pool.filter((row) => emailMatches(row.identity.email, target.selector ?? ""));
  if (exact.length === 0 && byEmail.length === 1) return byEmail[0];
  if (exact.length === 0 && byEmail.length === 0) {
    throw new ClaudeHandoffError("No such Claude account. See them: claudish usage claude");
  }
  throw new ClaudeHandoffError(
    `More than one Claude account matches ${target.selector}. Name it by its name, or use --id <id>.`
  );
}

export class ClaudeHandoff {
  private readonly env: NodeJS.ProcessEnv;
  private readonly state: StateStore;
  private readonly now: () => number;
  private readonly ask: (message: string) => Promise<boolean>;
  private readonly binding: ItemBinding;

  constructor(
    private readonly grant: ClaudeCodeItemGrant,
    private readonly deps: ClaudeHandoffDeps
  ) {
    this.env = deps.env ?? process.env;
    this.state = deps.state ?? getStateStore();
    this.now = deps.now ?? Date.now;
    this.ask = deps.confirm ?? ((message) => confirm({ message, default: false }));
    this.binding = grant.binding;
  }

  private store(kind: AccountStoreKind): TokenStore {
    return this.deps.store?.(kind) ?? storeFor(kind, this.env);
  }

  private async fault(name: HandoffFault): Promise<void> {
    if (!handoffFaultArmed(name, this.env)) return;
    log(`[handoff] fault ${name}: exiting without cleanup`);
    await (this.deps.crash ?? ((code: number) => process.exit(code)))(FAULT_EXIT_CODE);
  }

  private rows(): AccountRecord[] {
    return liveEntry(this.deps.configPath()).accounts.map(asRecord);
  }

  private needsReauth(id: string): boolean {
    return this.state.read(true).state.providers[PROVIDER]?.accounts[id]?.needsReauth !== undefined;
  }

  /** T's stored record is the one `state.json` records as its current login. */
  private storedLoginVerified(id: string, record: StoredTokenRecord | null): boolean {
    const v = this.state.read(true).state.providers[PROVIDER]?.accounts[id]?.storedLoginVerified;
    return record !== null && isRecord(v) && v.generation === record.generation;
  }

  /**
   * Step 5a, after the user agreed, for a T whose stored login is not recorded
   * as current: refresh it once through T's own refresh path, under T's refresh
   * gate. claudish owns T, so the refresh is its to make. Immediately before
   * each request sent, the live rows and owners must still allow the switch
   * (`recheck`: automatic follow's decision) and the item must still hold the
   * login step 4 proved to be H's; after the refresh, the refreshed generation
   * is recorded as verified under the same gate (`renewal.renewed` from the
   * moment T's store holds it). A refused refresh marks T for a new login; a
   * failure with no answer changes nothing but the refresh journal.
   */
  private async verifyStoredLogin(
    pair: Pick<Pair, "h" | "t">,
    refreshBefore: string,
    recheck: () => void,
    renewal: { renewed: boolean }
  ): Promise<void> {
    const { t } = pair;
    this.revalidate(pair);
    const login = `Log in again: claudish login claude ${shellWord(t.label)}`;
    let verified = false;
    const manager = new TokenManager({
      store: this.store(t.store),
      exchange: this.deps.exchange ?? claudeTokenExchange,
      state: this.state,
      now: this.now,
      env: this.env,
      lockPathFor: () => accountRefreshLockPath(t, this.env),
      validateAccount: (_ref, phase) => {
        // After the vendor answered, the new login is persisted whatever changed.
        if (phase === "before-persist") return;
        const holder = claudeOwnership(this.state.ownershipSnapshot({ force: true }), t);
        if (holder.kind !== "claudish") {
          throw new ClaudeHandoffError(
            `${who(t)} changed while switching. Nothing changed. Run this again.`
          );
        }
      },
      beforeSend: async () => {
        // The caller's decision first: under automatic follow a target that no
        // longer qualifies is skipped, not refused.
        recheck();
        this.revalidate(pair);
        await this.requireItemUnchanged(refreshBefore);
        // Asked again: the item read waits, and the decision can change meanwhile.
        recheck();
      },
      afterRefresh: async (_ref, record) => {
        renewal.renewed = true;
        await this.recordVerified(t, record.generation);
        verified = true;
      },
    });
    try {
      await manager.getAccessToken(t, { forceRefresh: true });
    } catch (err) {
      if (err instanceof ClaudeHandoffError || err instanceof ClaudeHandoffSkipped) throw err;
      if (err instanceof NeedsReauthError) {
        throw new ClaudeHandoffError(
          `${who(t)} needs a new login. Nothing changed. ${login}`,
          1,
          "relogin-required"
        );
      }
      throw new ClaudeHandoffError(
        `claudish couldn't check ${who(t)}'s saved login: ${errorText(err)}. Nothing changed.`
      );
    }
    // Another process refreshed T while this one waited for the gate: what it
    // saved is not verified here.
    if (!verified) {
      throw new ClaudeHandoffError(`${who(t)}'s login changed. Nothing changed. Run this again.`);
    }
  }

  /** Step 5a's last check before the exchange: the item still holds the login step 4 proved. */
  private async requireItemUnchanged(refreshBefore: string): Promise<void> {
    let item: ClaudeCodeItem | null;
    try {
      item = await readClaudeCodeItem(this.grant, this.binding, ITEM_READ_TIMEOUT_MS);
    } catch (err) {
      throw new ClaudeHandoffError(`${errorText(err)} Nothing changed.`);
    }
    const tokens = itemTokens(item);
    if (!tokens || fingerprintOf(tokens.refresh) !== refreshBefore) {
      throw new ClaudeHandoffError("Claude Code's login changed. Nothing changed. Run this again.");
    }
  }

  /** Under T's refresh gate, after the refresh was persisted: `generation` is T's current login. */
  private async recordVerified(t: AccountRecord, generation: number): Promise<void> {
    try {
      await this.state.commitOwnership(
        (doc) => {
          const node = claudeAccountNode(doc, t.id);
          if (node.owner !== "claudish") {
            throw new OwnershipConflictError(`${t.id} is no longer held by claudish`);
          }
          node.storedLoginVerified = { generation };
        },
        { deadline: this.now() + HOLD_DEADLINE_MS }
      );
    } catch (err) {
      // The store is current; the next switch to T refreshes it once more.
      throw new ClaudeHandoffError(`${errorText(err)}. Nothing changed. Run this again.`);
    }
  }

  /** The one row held for this binding; refused when there is none or several. */
  private heldRow(rows: readonly AccountRecord[], snapshot: OwnershipSnapshot): AccountRecord {
    const held = rows.filter((row) => {
      const holder = claudeOwnership(snapshot, row);
      return holder.kind === "claude-code" && sameItemBinding(holder.item, this.binding);
    });
    if (held.length !== 1) {
      throw new ClaudeHandoffError(
        held.length === 0
          ? `Claude Code is logged in to an account claudish doesn't know. Add it first: ${IMPORT}`
          : `claudish has more than one account marked active. Add the active one again: ${IMPORT}`
      );
    }
    return held[0];
  }

  /** Step 3's refusals of T, from one forced snapshot. */
  private async refuseTarget(t: AccountRecord, snapshot: OwnershipSnapshot): Promise<void> {
    const holder = claudeOwnership(snapshot, t);
    const login = `Log in again: claudish login claude ${shellWord(t.label)}`;
    if (holder.kind === "claude-code") {
      throw new ClaudeHandoffError(
        `${who(t)} is active in the Claude Code at ${printable(holder.item.configDir)}. Nothing changed.`
      );
    }
    if (holder.kind === "unknown") {
      throw new ClaudeHandoffError(
        holder.reason === "handoff-open"
          ? STOPPED_HALFWAY
          : holder.reason === "state-unreadable"
            ? `claudish couldn't read its account file (${this.state.path()}). Nothing changed.`
            : `claudish doesn't have ${who(t)}'s login. ${login}`,
        1,
        holder.reason === "handoff-open" || holder.reason === "state-unreadable"
          ? undefined
          : "relogin-required"
      );
    }
    if (!t.enabled) {
      throw new ClaudeHandoffError(
        `${who(t)} is turned off. Turn it on: claudish login claude ${shellWord(t.label)} --enable`
      );
    }
    if (this.needsReauth(t.id))
      throw new ClaudeHandoffError(`${who(t)} needs a new login. ${login}`, 1, "relogin-required");
    const record = await this.store(t.store).read(t, { uncached: true });
    if (!record || !completeHarness(record.harness)) {
      throw new ClaudeHandoffError(`${who(t)} needs a new login. ${login}`, 1, "relogin-required");
    }
  }

  /** Step 4: the item's account is H's. Returns the item's refresh fingerprint. */
  private async proveHeld(h: AccountRecord, rows: readonly AccountRecord[]): Promise<string> {
    let item: ClaudeCodeItem | null;
    try {
      item = await readClaudeCodeItem(this.grant, this.binding, ITEM_READ_TIMEOUT_MS);
    } catch (err) {
      throw new ClaudeHandoffError(`${errorText(err)} Nothing changed.`);
    }
    const tokens = itemTokens(item);
    if (!tokens) {
      throw new ClaudeHandoffError(
        `Claude Code isn't logged in. Log in with /login in Claude Code, then: ${IMPORT}`
      );
    }
    await this.refuseOtherAccount(h, rows, item);
    return fingerprintOf(tokens.refresh);
  }

  /** The account in `item`, the read the caller goes on to use, must be H's. */
  private async refuseOtherAccount(
    h: AccountRecord,
    rows: readonly AccountRecord[],
    item: ClaudeCodeItem | null
  ): Promise<void> {
    const account = await accountOfItem(item, this.state.ownershipSnapshot({ force: true }), {
      rows,
      ...(this.deps.profile ? { profile: this.deps.profile } : {}),
      onProfile: (profile) => saveProfileIdentity(this.deps.configPath(), rows, profile, item),
    });
    if (!sameClaudeAccount(account, h.identity)) {
      const other = findClaudeRow(rows, account);
      throw new ClaudeHandoffError(
        other
          ? `Claude Code is logged in to ${who(other)} now. Add it first: ${IMPORT}`
          : `Claude Code is logged in to an account claudish doesn't know. Add it first: ${IMPORT}`
      );
    }
  }

  private configFile(): string {
    return claudeCodeGlobalConfigPath(this.env);
  }

  /**
   * T's `oauthAccount` block: the one kept for it, else one built from a
   * profile read of `accessToken` (T's own) and kept. No read is made with a
   * token that has expired: a refresh would rotate T's refresh token.
   */
  private async targetBlock(
    t: AccountRecord,
    accessToken: string | undefined,
    expiresAt: number | undefined
  ): Promise<ConfigAccountBlock> {
    const saved = readSavedConfigAccount(this.env, t.id);
    if (saved && blockNamesAccount(saved, idsOf(t))) return saved;
    if (!accessToken || expiresAt === undefined || expiresAt <= this.now()) {
      throw new ClaudeHandoffError(
        `claudish can't switch to ${who(t)} yet. Run: claudish login claude ${shellWord(t.label)}`,
        1,
        "relogin-required"
      );
    }
    let profile: ClaudeProfile;
    try {
      profile = await (this.deps.profile ?? fetchClaudeProfile)(accessToken);
    } catch (err) {
      throw new ClaudeHandoffError(
        `claudish couldn't read ${who(t)}'s account details: ${errorText(err)}. Nothing changed.`
      );
    }
    const block = configAccountFromProfile(profile, this.now());
    if (!block || !blockNamesAccount(block, idsOf(t))) {
      throw new ClaudeHandoffError(
        `${who(t)}'s saved login belongs to another account. Nothing changed.`
      );
    }
    saveConfigAccount(this.env, t.id, block);
    return block;
  }

  /**
   * T is Claude Code's login already. When the config file shows another
   * account, T's block is written there (the second half of an earlier switch
   * that could not write it).
   */
  private async showActive(
    t: AccountRecord,
    rows: readonly AccountRecord[],
    manual: boolean
  ): Promise<string[]> {
    const file = this.configFile();
    if (configShows(file, t)) {
      // Choosing the account already in use is a choice too: it stays.
      if (manual) await recordManualPick(this.state, t.id, this.now());
      return [`${who(t)} is already active.`];
    }
    let item: ClaudeCodeItem | null;
    try {
      item = await readClaudeCodeItem(this.grant, this.binding, ITEM_READ_TIMEOUT_MS);
    } catch (err) {
      throw new ClaudeHandoffError(`${errorText(err)} Nothing changed.`);
    }
    const tokens = itemTokens(item);
    const expiresAt = item?.oauth?.expiresAt;
    const block = await this.targetBlock(
      t,
      tokens?.access,
      typeof expiresAt === "number" ? expiresAt : undefined
    );
    // The item read above must hold T's account (an identity lookup, made outside the locks).
    // Under Claude Code's locks a capped read must give the same bytes before the config file
    // is written: another tool may have logged Claude Code in to another account meanwhile.
    await this.refuseOtherAccount(t, rows, item);
    const ledger = claudeCodeLockLedger(this.state);
    let lines: string[];
    try {
      lines = await withClaudeCodeLocks(
        this.grant,
        this.binding,
        { firstWaitMs: FIRST_LOCK_WAIT_MS, laterWaitMs: LATER_LOCK_WAIT_MS, ledger },
        async (hold) => {
          let again: ClaudeCodeItem | null;
          try {
            again = await readClaudeCodeItem(
              this.grant,
              this.binding,
              capUntil(hold, VERIFIED_BY_MS)
            );
          } catch (err) {
            throw new ClaudeHandoffError(`${errorText(err)} Nothing changed.`);
          }
          if (!again || again.raw !== item?.raw) {
            throw new ClaudeHandoffError(
              "Claude Code's login changed. Nothing changed. Run this again."
            );
          }
          const written = await writeConfigAccount(file, block, CONFIG_LOCK_WAIT_MS);
          return this.verified(t, file, written.ok ? written.salvagedTo : undefined);
        }
      );
    } catch (err) {
      if (err instanceof ClaudeCodeLockHeldError) {
        throw new ClaudeHandoffError(`${err.message} Nothing changed.`, 1, "locked");
      }
      throw err;
    }
    // The repair finished a switch, recorded once the locks are released: both records name T.
    await completeSwitch(this.state, this.now(), manual ? t.id : undefined);
    return lines;
  }

  /** The success rule: the config file shows T (the item was read back as T's by the caller). */
  private verified(t: AccountRecord, file: string, salvagedTo: string | undefined): string[] {
    if (!configShows(file, t)) {
      throw new ClaudeConfigBehindItemError(
        `Claude Code still shows ${shownByConfig(file)}. Run this again: claudish switch claude ${shellWord(t.label)}`
      );
    }
    return [`Switched to ${who(t)}.`, ...salvageLine(salvagedTo)];
  }

  /** Steps 7 and 10: both live rows and both owners are still what the switch decided on. */
  private revalidate(pair: Pick<Pair, "h" | "t">): void {
    const rows = this.rows();
    const h = rows.find((row) => row.id === pair.h.id);
    const t = rows.find((row) => row.id === pair.t.id);
    if (!sameRow(h, pair.h) || !sameRow(t, pair.t) || !t?.enabled) {
      throw new ClaudeHandoffError("A Claude account changed while switching. Nothing changed.");
    }
    const snapshot = this.state.ownershipSnapshot({ force: true });
    const held = claudeOwnership(snapshot, pair.h);
    if (
      !snapshot.readable ||
      snapshot.handoff ||
      held.kind !== "claude-code" ||
      !sameItemBinding(held.item, this.binding) ||
      claudeOwnership(snapshot, pair.t).kind !== "claudish"
    ) {
      throw new ClaudeHandoffError(
        "Another switch changed the accounts while switching. Nothing changed. Run this again."
      );
    }
  }

  /** Step 7's read of T's record under its gate. */
  private async targetRecord(t: AccountRecord): Promise<StoredTokenRecord> {
    const record = await this.store(t.store).read(t, { uncached: true });
    if (!record || record.journal || this.needsReauth(t.id)) {
      throw new ClaudeHandoffError(`${who(t)}'s login changed while switching. Nothing changed.`);
    }
    // Only a record recorded as current is written; step 5a verified any other.
    if (!this.storedLoginVerified(t.id, record)) {
      throw new ClaudeHandoffError(`${who(t)}'s login changed while switching. Nothing changed.`);
    }
    if (!completeHarness(record.harness)) {
      throw new ClaudeHandoffError(`${who(t)}'s login changed while switching. Nothing changed.`);
    }
    return record;
  }

  /** Step 8: H's login, as the item holds it, saved to H's store at generation + 1 and read back. */
  private async saveHeld(
    h: AccountRecord,
    item: ClaudeCodeItem,
    holds: () => boolean
  ): Promise<number> {
    const oauth = item.oauth ?? {};
    const tokens = itemTokens(item);
    if (!tokens || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)) {
      throw new ClaudeHandoffError("Claude Code's saved login is incomplete. Nothing changed.");
    }
    const store = this.store(h.store);
    const previous = await store.read(h, { uncached: true });
    const record: StoredTokenRecord = {
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      expiresAt: oauth.expiresAt,
      ...(h.identity.accountUuid ? { accountId: h.identity.accountUuid } : {}),
      harness: harnessOf(oauth),
      generation: (previous?.generation ?? 0) + 1,
      fingerprint: fingerprintOf(tokens.refresh),
      journal: null,
      updatedAt: this.now(),
      writeId: randomBytes(16).toString("hex"),
    };
    if (!holds()) throw new ClaudeHandoffError(GATE_LOST);
    try {
      await store.write(h, record);
    } catch (err) {
      if (!(err instanceof TokenStoreAmbiguousWriteError)) {
        throw new ClaudeHandoffError(
          `claudish couldn't save ${who(h)}'s login: ${errorText(err)}. Nothing changed.`
        );
      }
    }
    const proven = await store.read(h, { uncached: true });
    if (!proven || proven.writeId !== record.writeId || proven.generation !== record.generation) {
      throw new ClaudeHandoffError(
        `claudish couldn't save ${who(h)}'s login. Claude Code's login didn't change.`
      );
    }
    if (!holds()) throw new ClaudeHandoffError(GATE_LOST);
    return record.generation;
  }

  async run(target: HandoffTarget): Promise<string[]> {
    if (target.id !== undefined && !ACCOUNT_ID_PATTERN.test(target.id)) {
      throw new ClaudeHandoffError(
        "--id takes a generated account id, as `claudish usage --json` shows."
      );
    }
    if (this.grant.mode !== "write") {
      throw new ClaudeHandoffError("Claude Code's login can only be read here. Nothing changed.");
    }
    // Step 1: the notice.
    if (!liveEntry(this.deps.configPath()).noticeAcceptedAt) {
      if (!(await this.ask(CLAUDE_OWNED_ACCOUNTS_NOTICE))) {
        return [CLAUDE_NOTICE_DECLINED];
      }
      const acceptedAt = new Date(this.now()).toISOString();
      mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
        entry.noticeAcceptedAt ??= acceptedAt;
      });
    }
    // Step 2: an open switch is settled first.
    const open = readJournal(this.state);
    if (open) {
      const outcome = await recoverClaudeHandoff({ grant: this.grant, deps: this.deps });
      // `none`: another process settled it after it was read here.
      if (outcome !== "none" && outcome !== "completed" && outcome !== "cleared") {
        throw new ClaudeHandoffError(recoveryRefusal(outcome, open), 3);
      }
    }

    // Step 3.
    const rows = this.rows();
    const t = select(rows, target);
    const snapshot = this.state.ownershipSnapshot({ force: true });
    if (!snapshot.readable) {
      throw new ClaudeHandoffError(
        `claudish couldn't read its account file (${this.state.path()}). Nothing changed.`
      );
    }
    const h = this.heldRow(rows, snapshot);
    this.recheck(target, { h, t });
    if (h.id === t.id) {
      return this.showActive(t, rows, target.manual === true);
    }
    if (snapshot.handoff) {
      throw new ClaudeHandoffError(STOPPED_HALFWAY);
    }
    await this.refuseTarget(t, snapshot);

    // Steps 4, 5 and 5a. Once step 5a renewed T's saved login, a refusal
    // says so: "Nothing changed" would no longer be true.
    const renewal = { renewed: false };
    try {
      const prepared = await this.consentAndVerify(target, h, t, rows, renewal);
      if (prepared === null) return [CLAUDE_NOTICE_DECLINED];
      const { refreshBefore, block } = prepared;
      const pair: Pair = { h, t, block };
      const lines = await underGates(
        [h.id, t.id],
        rows,
        this.env,
        this.deps.gateOptions,
        (holds) => {
          this.recheck(target, pair);
          return this.underAccountGates(pair, refreshBefore, rows, holds, () =>
            this.recheck(target, pair)
          );
        }
      );
      // A switch went through: refusals decided before it no longer hold.
      await completeSwitch(this.state, this.now(), target.manual ? t.id : undefined);
      return lines;
    } catch (err) {
      throw renewal.renewed ? renewedStop(err, t) : err;
    }
  }

  /**
   * Step 4 (H proved, T's block), step 5 (the user's consent), then step 5a for
   * a T whose stored login is not recorded as current: nothing is refreshed
   * before the user agreed. With no kept block, such a T's block is built from
   * its refreshed login. Null when the user declined.
   */
  private async consentAndVerify(
    target: HandoffTarget,
    h: AccountRecord,
    t: AccountRecord,
    rows: readonly AccountRecord[],
    renewal: { renewed: boolean }
  ): Promise<{ refreshBefore: string; block: ConfigAccountBlock } | null> {
    const refreshBefore = await this.proveHeld(h, rows);
    const record = await this.store(t.store).read(t, { uncached: true });
    const verified = this.storedLoginVerified(t.id, record);
    const kept = verified
      ? await this.targetBlock(t, record?.accessToken, record?.expiresAt)
      : keptBlock(this.env, t);
    const question =
      `Switch every Claude Code on this computer from ${who(h)} to ${who(t)}?` +
      (verified
        ? ""
        : ` claudish first checks ${who(t)}'s saved login with Anthropic; this renews it, ` +
          "and other saved copies of it stop working.");
    if (!target.yes && !(await this.ask(question))) return null;
    if (verified && kept) return { refreshBefore, block: kept };
    await this.verifyStoredLogin(
      { h, t },
      refreshBefore,
      () => this.recheck(target, { h, t }),
      renewal
    );
    if (kept) return { refreshBefore, block: kept };
    const fresh = await this.store(t.store).read(t, { uncached: true });
    return {
      refreshBefore,
      block: await this.targetBlock(t, fresh?.accessToken, fresh?.expiresAt),
    };
  }

  private recheck(target: HandoffTarget, pair: Pick<Pair, "h" | "t">): void {
    const reason = target.recheck?.({ from: pair.h.id, to: pair.t.id });
    if (reason) throw new ClaudeHandoffSkipped(reason);
  }

  /** Steps 7 and 8, then the locks. `recheck` is asked again after the locked read. */
  private async underAccountGates(
    pair: Pair,
    refreshBefore: string,
    rows: readonly AccountRecord[],
    holds: () => boolean,
    recheck: () => void
  ): Promise<string[]> {
    const { h, t } = pair;
    // Step 7.
    this.revalidate(pair);
    const record = await this.targetRecord(t);
    const written: Pair = { ...pair, targetGeneration: record.generation };

    // Step 8.
    let item: ClaudeCodeItem | null;
    try {
      item = await readClaudeCodeItem(this.grant, this.binding, ITEM_READ_TIMEOUT_MS);
    } catch (err) {
      throw new ClaudeHandoffError(`${errorText(err)} Nothing changed.`);
    }
    const tokens = itemTokens(item);
    if (!item || !tokens) {
      throw new ClaudeHandoffError("Claude Code isn't logged in anymore. Nothing changed.");
    }
    if (fingerprintOf(tokens.refresh) !== refreshBefore) {
      await this.refuseOtherAccount(h, rows, item);
    }
    if ("keychainOverflow" in item.item) {
      throw new ClaudeHandoffError(
        "Claude Code keeps part of its login in keychainOverflow; claudish does not change such a login."
      );
    }
    const nextItem = nextItemOf(item.item, oauthFromRecord(record));
    // The account Claude Code's config file shows for H, kept for a switch back.
    captureConfigAccount(this.env, h.id, idsOf(h));
    const fromGeneration = await this.saveHeld(h, item, holds);
    await this.fault("handoff-exit-after-save");
    const journalBase = {
      itemBefore: {
        access: fingerprintOf(tokens.access),
        refresh: fingerprintOf(tokens.refresh),
        otherKeys: otherKeysOf(item.item),
      },
      toAfter: {
        access: fingerprintOf(record.accessToken),
        refresh: fingerprintOf(record.refreshToken),
      },
      fromGeneration,
    };

    // Step 2 settled any open switch, so no writer of ours can still write.
    const ledger = claudeCodeLockLedger(this.state);
    removeLeftLockDirs(this.grant, this.binding, ledger);
    try {
      return await withClaudeCodeLocks(
        this.grant,
        this.binding,
        { firstWaitMs: FIRST_LOCK_WAIT_MS, laterWaitMs: LATER_LOCK_WAIT_MS, ledger },
        (hold) =>
          this.underLocks(
            written,
            item as ClaudeCodeItem,
            nextItem,
            journalBase,
            holds,
            hold,
            recheck
          )
      );
    } catch (err) {
      if (err instanceof ClaudeCodeLockHeldError) {
        throw new ClaudeHandoffError(`${err.message} Nothing changed.`, 1, "locked");
      }
      throw err;
    }
  }

  /**
   * Step 10's read under the locks: the item is still the one step 8 read, byte
   * for byte. Returns that read, which the writer is bound to, and the Keychain
   * item's creation date (null on the file backend), which the read-back
   * compares to tell an update from a creation.
   */
  private async lockedRead(
    before: ClaudeCodeItem,
    hold: ClaudeCodeLockHold
  ): Promise<{ read: ClaudeCodeItem; created: string | null }> {
    const dated = itemHasCreationDate(this.binding);
    let again: ClaudeCodeItem | null;
    let created: string | null = null;
    try {
      if (dated) {
        created = await readClaudeCodeItemCreated(
          this.grant,
          this.binding,
          capUntil(hold, VERIFIED_BY_MS)
        );
      }
      again = await readClaudeCodeItem(this.grant, this.binding, capUntil(hold, VERIFIED_BY_MS));
    } catch (err) {
      throw new ClaudeHandoffError(`${errorText(err)} Claude Code's login didn't change.`);
    }
    if (!again || again.raw !== before.raw || (dated && created === null)) {
      throw new ClaudeHandoffError("Claude Code's login changed. Run this again.");
    }
    return { read: again, created };
  }

  /** Steps 9 to 14. */
  private async underLocks(
    pair: Pair,
    before: ClaudeCodeItem,
    nextItem: Record<string, unknown>,
    journalBase: Pick<HandoffJournal, "itemBefore" | "toAfter" | "fromGeneration">,
    holds: () => boolean,
    hold: ClaudeCodeLockHold,
    recheck: () => void
  ): Promise<string[]> {
    const deadline = (byMs: number) => this.now() - hold.elapsed() + byMs;
    const tooLate = (byMs: number, step: string) => {
      if (hold.elapsed() > byMs) {
        throw new ClaudeHandoffError(
          `Switching took too long (${step}); Claude Code's login didn't change. Run this again.`
        );
      }
    };
    // Step 9.
    tooLate(LOCKS_BY_MS, "taking Claude Code's locks");

    // Step 10.
    const { read: lockedItem, created: itemCreated } = await this.lockedRead(before, hold);
    this.revalidate(pair);
    // The last ask before the write: a follow switched off while the locks
    // were awaited stops here, with Claude Code's login unchanged.
    recheck();
    if (!holds()) throw new ClaudeHandoffError(GATE_LOST);
    tooLate(VERIFIED_BY_MS, "checking Claude Code's login");

    // Step 11.
    const writer = await startItemWriter(this.grant, this.binding, nextItem, lockedItem);
    const journal: HandoffJournal = {
      version: 1,
      id: randomBytes(8).toString("hex"),
      provider: PROVIDER,
      from: pair.h.id,
      to: pair.t.id,
      writer: writer.writer,
      target: { ...this.binding },
      ...journalBase,
      ...(itemCreated === null ? {} : { itemCreated }),
      configFile: this.configFile(),
    };
    try {
      await this.state.commitOwnership(
        (doc) => {
          if (doc.handoff !== undefined) {
            throw new OwnershipConflictError("another switch of Claude Code's login is open");
          }
          requireVerifiedTarget(doc, pair);
          doc.handoff = { ...journal };
        },
        { deadline: deadline(JOURNAL_BY_MS) }
      );
    } catch (err) {
      return this.abandonUnrecorded(writer, hold, err);
    }
    await this.fault("handoff-exit-before-send");

    // Step 12.
    if (hold.elapsed() > JOURNAL_BY_MS || !holds()) {
      return this.abandonRecorded(writer, journal, hold, "took too long");
    }
    // One deadline for handing over the line and for the writer's exit.
    const sent = await settleBy(this.grant, hold, writer.send(), WRITTEN_BY_MS);
    if (sent === null) {
      return this.leaveOpen(writer, hold, "the writer did not take the line in time");
    }
    if (!sent.ok) {
      if (sent.error instanceof ClaudeCodeItemTargetRefusedError) {
        return this.abandonRecorded(writer, journal, hold, sent.error.message);
      }
      return this.leaveOpen(writer, hold, `the write did not complete (${errorText(sent.error)})`);
    }
    const code = await exitBy(this.grant, hold, writer.exited, WRITTEN_BY_MS);
    if (code === null) return this.leaveOpen(writer, hold, "the writer has not exited");
    await this.fault("handoff-exit-after-item-write");

    // Step 13: the item must read back as T's login.
    let written: ClaudeCodeItem | null;
    try {
      written = await readClaudeCodeItem(
        this.grant,
        this.binding,
        Math.max(1, capUntil(hold, READ_BACK_BY_MS))
      );
    } catch {
      written = null;
    }
    const readBack = acceptItem(written?.item ?? null, journal);
    if (readBack === "before") {
      // The write did not land: nothing to undo.
      return this.clearAfterNoWrite(journal, hold, code);
    }
    if (readBack === "other") {
      return this.rollBack(
        pair,
        journal,
        before,
        written,
        hold,
        `Claude Code's login did not read back as ${who(pair.t)}'s (writer exit ${code})`
      );
    }
    if (
      !(await sameItemCreated(this.grant, journal, Math.max(1, capUntil(hold, READ_BACK_BY_MS))))
    ) {
      throw new ClaudeHandoffError(
        `Claude Code's login reads back as ${pair.t.label}'s, but the item's creation date is not ` +
          "the one read before the write: the item was gone, and the write created a new one, " +
          "which may lack the access settings Claude Code gave its own. Both accounts stay " +
          `unknown; run \`${IMPORT}\` to adopt the login Claude Code holds now.`,
        3
      );
    }
    await this.fault("handoff-exit-before-finish");

    // Step 13a: T's block in Claude Code's config file, its lock taken last, then read back.
    const configFile = this.configFile();
    const configWritten = await writeConfigAccount(
      configFile,
      pair.block,
      Math.min(CONFIG_LOCK_WAIT_MS, CONFIG_BY_MS - hold.elapsed())
    );
    if (!configWritten.ok) {
      log(`[handoff] the config file was not written: ${configWritten.reason}`);
    }
    if (!configShows(configFile, pair.t)) {
      return this.rollBack(
        pair,
        journal,
        before,
        written,
        hold,
        `Claude Code's settings file did not take ${who(pair.t)}'s account` +
          (configWritten.ok ? "" : ` (${configWritten.reason.replace(/\.$/, "")})`)
      );
    }

    // Step 14: both records name T, so Claude Code owns T from here.
    try {
      await finishHandoff(this.state, journal, deadline(HOLD_DEADLINE_MS), true, {
        env: this.env,
        at: this.now(),
      });
    } catch (err) {
      throw new ClaudeHandoffError(
        `Claude Code's login is ${pair.t.label}'s, but recording it failed: ${errorText(err)}. ` +
          `Run \`${RESUME}\`.`,
        3
      );
    }
    getAccountRegistry().invalidate();
    // Step 15: the locks, then the gates, are released by the callers.
    return this.verified(
      pair.t,
      configFile,
      configWritten.ok ? configWritten.salvagedTo : undefined
    );
  }

  /** The write left the item as it was: the journal is cleared and the owners stay. */
  private async clearAfterNoWrite(
    journal: HandoffJournal,
    hold: ClaudeCodeLockHold,
    code: number
  ): Promise<never> {
    try {
      await clearHandoff(this.state, journal, this.now() - hold.elapsed() + HOLD_DEADLINE_MS);
    } catch (err) {
      throw new ClaudeHandoffError(
        `The write left Claude Code's login as it was (writer exit ${code}), but the switch's ` +
          `journal could not be cleared: ${errorText(err)}. Run \`${RESUME}\`.`,
        3
      );
    }
    throw new ClaudeHandoffError(
      `The write left Claude Code's login as it was (writer exit ${code}). Claude Code's login ` +
        "didn't change. Run this again."
    );
  }

  /**
   * Step 13b: the switch's result did not read back as T's, in the item or in `oauthAccount`.
   * Still under Claude Code's locks, so no Claude Code changed the item since: the item read
   * before the write is written back, its writer recorded in the journal first, and it must read
   * back as that login. Then the journal is cleared, `oauthAccount` shows H's kept block again,
   * and both owners stay as they were. A write back that cannot be proven leaves the journal
   * open for `--resume` (exit 3).
   */
  private async rollBack(
    pair: Pair,
    journal: HandoffJournal,
    before: ClaudeCodeItem,
    now: ClaudeCodeItem | null,
    hold: ClaudeCodeLockHold,
    why: string
  ): Promise<never> {
    const stuck = (what: string): ClaudeHandoffError =>
      new ClaudeHandoffError(
        `${why}, and ${what}; both accounts stay unknown. Run \`${RESUME}\`.`,
        3
      );
    let writer: ItemWriter;
    try {
      writer = await startItemWriter(this.grant, this.binding, before.item, now ?? undefined);
    } catch (err) {
      throw stuck(`the login from before could not be written back (${errorText(err)})`);
    }
    try {
      await this.state.commitOwnership(
        (doc) => {
          if (openJournalId(doc) !== journal.id || !isRecord(doc.handoff)) {
            throw new OwnershipConflictError("the switch's journal is no longer the open one");
          }
          doc.handoff.writer = { ...writer.writer };
        },
        { deadline: this.now() - hold.elapsed() + HOLD_DEADLINE_MS }
      );
    } catch (err) {
      await writer.abandon();
      throw stuck(`the write back could not be recorded (${errorText(err)})`);
    }
    const sent = await settleBy(this.grant, hold, writer.send(), HOLD_DEADLINE_MS);
    if (sent === null || !sent.ok) {
      return this.leaveOpen(writer, hold, `${why}; writing the login from before did not complete`);
    }
    const code = await exitBy(this.grant, hold, writer.exited, HOLD_DEADLINE_MS);
    if (code === null) {
      return this.leaveOpen(
        writer,
        hold,
        `${why}; the writer of the login from before has not exited`
      );
    }
    let again: ClaudeCodeItem | null;
    try {
      again = await readClaudeCodeItem(
        this.grant,
        this.binding,
        Math.max(1, capUntil(hold, HOLD_DEADLINE_MS))
      );
    } catch {
      again = null;
    }
    if (acceptItem(again?.item ?? null, journal) !== "before") {
      throw stuck(`the login written back did not read back (writer exit ${code})`);
    }
    try {
      await clearHandoff(this.state, journal, this.now() - hold.elapsed() + HOLD_DEADLINE_MS);
    } catch (err) {
      throw stuck(`the switch's journal could not be cleared (${errorText(err)})`);
    }
    getAccountRegistry().invalidate();
    await this.restoreConfigAccount(pair.h);
    throw new ClaudeHandoffError(
      `${why}; the login from before was written back. Claude Code's login didn't change. ` +
        "Run this again."
    );
  }

  /**
   * After a write back: `oauthAccount` names H again. H's block, kept at step 8, replaces what
   * the file shows when that is not H. A failure is logged; the next switch writes the file.
   */
  private async restoreConfigAccount(h: AccountRecord): Promise<void> {
    const file = this.configFile();
    if (configShows(file, h)) return;
    const block = readSavedConfigAccount(this.env, h.id);
    if (!block || !blockNamesAccount(block, idsOf(h))) {
      log("[handoff] no kept Claude Code account details to restore for the account before");
      return;
    }
    const written = await writeConfigAccount(file, block, CONFIG_LOCK_WAIT_MS);
    if (!written.ok) log(`[handoff] the config file was not restored: ${written.reason}`);
  }

  /** No journal was recorded: the writer was given nothing. */
  private async abandonUnrecorded(
    writer: ItemWriter,
    hold: ClaudeCodeLockHold,
    cause: unknown
  ): Promise<never> {
    await writer.abandon();
    const code = await exitBy(this.grant, hold, writer.exited, ABORT_DEADLINE_MS);
    if (code === null) {
      hold.leaveLocks();
      writer.detach();
      throw new ClaudeHandoffError(
        `The switch could not be recorded (${errorText(cause)}), and its writer (pid ` +
          `${writer.writer.pid}), given nothing, has not exited; Claude Code's lock directories were ` +
          "left in place.",
        3
      );
    }
    throw new ClaudeHandoffError(
      `The switch could not be recorded: ${errorText(cause)}. Claude Code's login didn't change.`
    );
  }

  /** Step 12's abort: nothing sent, the journal cleared. */
  private async abandonRecorded(
    writer: ItemWriter,
    journal: HandoffJournal,
    hold: ClaudeCodeLockHold,
    why: string
  ): Promise<never> {
    await writer.abandon();
    const code = await exitBy(this.grant, hold, writer.exited, ABORT_DEADLINE_MS);
    if (code === null)
      return this.leaveOpen(writer, hold, "the writer, given nothing, has not exited");
    try {
      await clearHandoff(this.state, journal, this.now() - hold.elapsed() + ABORT_DEADLINE_MS);
    } catch (err) {
      throw new ClaudeHandoffError(
        `The switch stopped before writing (${why}), but its journal could not be cleared: ` +
          `${errorText(err)}. Run \`${RESUME}\`.`,
        3
      );
    }
    throw new ClaudeHandoffError(
      `The switch stopped before writing (${why}); Claude Code's login didn't change. Run this again.`
    );
  }

  /** A writer that may still write: the locks and the journal stay, exit 3. */
  private leaveOpen(writer: ItemWriter, hold: ClaudeCodeLockHold, why: string): never {
    hold.leaveLocks();
    writer.detach();
    throw new ClaudeHandoffError(
      `The switch's outcome is unknown: ${why} (pid ${writer.writer.pid}). Claude Code's lock ` +
        `directories were left in place and both accounts stay unknown; run \`${RESUME}\` once it ` +
        "has ended.",
      3
    );
  }
}

/** `switch claude <label|email> [--id] [--yes]`: a switch the user makes, so T becomes their pick. */
export async function runClaudeHandoff(input: {
  to: HandoffTarget;
  grant: ClaudeCodeItemGrant;
  deps: ClaudeHandoffDeps;
}): Promise<string[]> {
  return new ClaudeHandoff(input.grant, input.deps).run({ ...input.to, manual: true });
}

/**
 * A verified switch completed at `at`: refusals decided before it are cleared and a later-arriving
 * older one is dropped (`withSwitchCompleted`, one transition under `state.lock`); a refusal
 * decided after it stays. Never throws: a failed write is logged.
 */
export async function completeSwitch(state: StateStore, at: number, pick?: string): Promise<void> {
  try {
    await state.commitFollow((current) => withSwitchCompleted(current, at, pick));
  } catch (err) {
    log(`[accounts] native-anthropic: the completed switch was not recorded: ${errorText(err)}`);
  }
}
