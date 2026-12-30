/**
 * `claudish add claude --from-claude-code [--label <label>]`: adopt the login in Claude
 * Code's item as a Claude account that Claude Code holds.
 *
 * Import never writes the item and asks nothing. A row it displaces, one that
 * Claude Code held in this item before, becomes `claudish`: the item now holds
 * another login, so Claude Code no longer refreshes that row's login, and
 * claudish's stored copy is the only one left. A stored copy Anthropic no
 * longer accepts is marked for a new login on its first refresh, as any other
 * row's would be. The ownership change is one commit made
 * under the refresh gates of every row it changes and under Claude Code's own
 * locks, after the item is read again and found unchanged, so neither Claude
 * Code nor a claudish refresh can change what the commit rests on.
 */

import { randomBytes } from "node:crypto";
import { log } from "../../logger.js";
import { configAccountIds, readClaudeCodeConfig } from "../claude-code-config-file.js";
import {
  CLAUDE_CODE_FIRST_LOCK_WAIT_MS,
  CLAUDE_CODE_LATER_LOCK_WAIT_MS,
  type ClaudeCodeItem,
  type ClaudeCodeItemGrant,
  ITEM_READ_TIMEOUT_MS,
  itemFingerprints,
  itemLoginKey,
  itemOrganizationUuid,
  itemTokens,
  missingLoginField,
  readClaudeCodeItem,
  removeLeftLockDirs,
  withClaudeCodeLocks,
  writerRunning,
} from "../claude-code-credentials.js";
import {
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  CLAUDE_OAUTH_CLIENT_ID,
  type ItemBinding,
  claudeCodeGlobalConfigPath,
} from "../claude-code-facts.js";
import {
  type ClaudeProfile,
  ClaudeProfileError,
  fetchClaudeProfile,
  isEmail,
  isOrgName,
} from "../claude-oauth.js";
import { ACCOUNT_LABEL_RULE, deriveAccountLabel, labelTaken } from "./account-label.js";
import { captureConfigAccount, configAccountFromProfile } from "./claude-config-account.js";
import {
  type RecoveryOutcome,
  claudeCodeLockLedger,
  parseJournal,
  recoverClaudeHandoff,
  recoveryRefusal,
} from "./claude-handoff.js";
import { type ClaudeAccountKey, findClaudeRow, sameClaudeAccount } from "./claude-identity.js";
import { ClaudeNoticeError, acceptClaudeNotice } from "./claude-management.js";
import { parseItemBinding, sameItemBinding } from "./claude-ownership.js";
import { mutateAccountsConfig, withRawConfigTransaction } from "./config-lock.js";
import { LoginCancelledError } from "./errors.js";
import { accountRefreshLockPath } from "./paths.js";
import { type AcquireGateOptions, withRefreshGate } from "./refresh-lock.js";
import { getAccountRegistry } from "./registry.js";
import {
  OwnershipConflictError,
  type StateDoc,
  type StateStore,
  claudeAccountNode,
  getStateStore,
} from "./state-store.js";
import {
  type StoredTokenRecord,
  type TokenStore,
  TokenStoreAmbiguousWriteError,
  defaultAccountStore,
  fingerprintOf,
  storeFor,
} from "./token-store.js";
import {
  ACCOUNT_ID_PATTERN,
  ACCOUNT_LABEL_PATTERN,
  type AccountIdentity,
  type AccountRecord,
  type AccountStoreKind,
  type SubscriptionAccountsEntry,
  printable,
} from "./types.js";

const PROVIDER = "native-anthropic";
type ConfigRow = SubscriptionAccountsEntry["accounts"][number];

export const NO_CLAUDE_CODE_LOGIN =
  "Claude Code has no login on this Mac. Run `claude`, use /login, then run " +
  "`claudish add claude --from-claude-code`.";

const RUN_AGAIN = "Nothing changed. Run it again: claudish add claude --from-claude-code";

const LOGIN_NOT_ACCEPTED =
  "Anthropic didn't accept Claude Code's login. Open Claude Code once so it renews it, " +
  "then run this again.";

/** Claude Code's first lock, then each later lock, is waited for this long, before the import's clock starts. */
const FIRST_LOCK_WAIT_MS = CLAUDE_CODE_FIRST_LOCK_WAIT_MS;
const LATER_LOCK_WAIT_MS = CLAUDE_CODE_LATER_LOCK_WAIT_MS;
/** The read under the locks waits at most this long. */
const LOCKED_READ_MS = 1_000;
/** The commit must land this soon after all three locks were held. */
const COMMIT_DEADLINE_MS = 7_000;

/** A refusal or failure with the exit code the command ends with: 1 unchanged, 3 unknown. */
export class ClaudeImportError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 3 = 1
  ) {
    super(message);
    this.name = "ClaudeImportError";
  }
}

/** The login in the item cannot be named, or lacks what a saved login needs. */
export class ClaudeLoginUnusableError extends ClaudeImportError {}

export interface ClaudeImportDeps {
  grant: ClaudeCodeItemGrant;
  env?: NodeJS.ProcessEnv;
  configPath: () => string;
  state?: StateStore;
  profile?: (accessToken: string) => Promise<ClaudeProfile>;
  newStore?: () => TokenStore;
  /** The store of a registered row; default the store its kind names. */
  store?: (kind: AccountStoreKind) => TokenStore;
  gateOptions?: Pick<AcquireGateOptions, "deps">;
  now?: () => number;
  newId?: () => string;
  print?: (line: string) => void;
  /** Both stdin and stdout are a terminal: the owned-accounts notice can be asked. */
  interactive?: boolean;
  /** Asks the owned-accounts notice; answers whether it was accepted. */
  confirm?: (message: string) => Promise<boolean>;
}

/** The item no longer holds the login the adoption was started for, or changed while it ran. */
export class ClaudeLoginChangedError extends ClaudeImportError {
  /** `added`: the account of the login read first was already added to the account list. */
  constructor(readonly added: boolean) {
    super(`Claude Code's login changed while adding. ${added ? "Run this again." : RUN_AGAIN}`);
  }
}

/** What an adoption may do beyond binding the item's account. */
export interface AdoptOptions {
  label?: string;
  /** The only login to adopt, by its fingerprints; the item holding another one is refused. */
  login?: { access: string; refresh: string };
  /** Called with the login's account before anything is saved; throws to refuse it. */
  check?: (account: ClaudeAccountKey) => void;
  /** Names a new row when no label is given; its answer is checked like a label. Undefined: derived. */
  askLabel?: (profile: ClaudeProfile) => Promise<string | undefined>;
  /** A registered row's stored login is replaced by the item's, once the item is bound to it. */
  saveExisting?: boolean;
  /**
   * The row the item held before, whose login claudish already saved: it
   * becomes claudish's in the same commit, unless it is the adopted row.
   * `access` is the fingerprint of the access token it was saved with.
   */
  release?: { id: string; access: string };
}

/** The adopted row, whether it was added, and the rows no longer held. */
export interface AdoptResult {
  row: ConfigRow;
  added: boolean;
  /** Anthropic answered 401 to the saved login; the item's own ids named its account. */
  rejected?: true;
  displaced: string[];
  lines: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameFingerprints(
  a: ReturnType<typeof itemFingerprints>,
  b: ReturnType<typeof itemFingerprints>
): boolean {
  return a?.access === b?.access && a?.refresh === b?.refresh;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function claudeRecord(row: ConfigRow): AccountRecord {
  return {
    ...row,
    provider: PROVIDER,
    identity: row.identity ?? {},
    enabled: row.enabled !== false,
    legacy: false,
  };
}

function claudeEntry(raw: Record<string, unknown>): SubscriptionAccountsEntry {
  const block = isRecord(raw.subscriptionAccounts) ? raw.subscriptionAccounts : {};
  const entry = block[PROVIDER];
  return isRecord(entry) && Array.isArray(entry.accounts)
    ? (entry as unknown as SubscriptionAccountsEntry)
    : { generation: 0, accounts: [] };
}

/** The login a profile read and the item name: the profile's organization, else the item's. */
export function loginKeyOf(profile: ClaudeProfile, item: ClaudeCodeItem | null): ClaudeAccountKey {
  const organizationUuid = profile.organizationUuid ?? itemOrganizationUuid(item);
  return { accountUuid: profile.accountUuid, ...(organizationUuid ? { organizationUuid } : {}) };
}

/** What a row shows beside its login, from a profile read; display only. */
export type ClaudeDisplayFields = Pick<
  AccountIdentity,
  "email" | "orgName" | "plan" | "planName" | "rateLimitTier"
>;

/** A string field of the item's `claudeAiOauth` that prints as itself. */
function itemText(item: ClaudeCodeItem | null, key: string): string | undefined {
  const value = item?.oauth?.[key];
  return typeof value === "string" && value.length <= 40 && /^[\w .+-]+$/.test(value)
    ? value
    : undefined;
}

/**
 * The display fields of a login: the profile's, with the item's
 * `subscriptionType` and `rateLimitTier` (which Claude Code wrote from its own
 * profile read) standing in for a plan or tier the profile did not give.
 */
export function displayFieldsOf(
  profile: ClaudeProfile,
  item: ClaudeCodeItem | null
): ClaudeDisplayFields {
  const plan = profile.plan ?? itemText(item, "subscriptionType");
  const rateLimitTier = profile.rateLimitTier ?? itemText(item, "rateLimitTier");
  return {
    ...(profile.email ? { email: profile.email } : {}),
    ...(profile.orgName ? { orgName: profile.orgName } : {}),
    ...(plan ? { plan } : {}),
    ...(profile.planName ? { planName: profile.planName } : {}),
    ...(rateLimitTier ? { rateLimitTier } : {}),
  };
}

/**
 * Updates the row `id` from a profile read, only while it is still the same
 * login: the organization is added when the row lacks it (a row registered
 * before rows kept it) and never changed; the display fields take the read's
 * values, so a renamed organization or a changed plan shows on the next read.
 */
export function fillClaudeIdentity(
  configPath: string,
  id: string,
  key: ClaudeAccountKey,
  details: ClaudeDisplayFields = {}
): ConfigRow | undefined {
  let filled: ConfigRow | undefined;
  mutateAccountsConfig(configPath, PROVIDER, (entry) => {
    const row = entry.accounts.find((r) => r.id === id);
    if (!row || !sameClaudeAccount(row.identity, key)) return;
    const current: AccountIdentity = row.identity ?? {};
    const add: AccountIdentity = {
      ...(!current.organizationUuid && key.organizationUuid
        ? { organizationUuid: key.organizationUuid }
        : {}),
    };
    for (const field of ["email", "orgName", "plan", "planName", "rateLimitTier"] as const) {
      const value = details[field];
      if (value !== undefined && current[field] !== value) add[field] = value;
    }
    if (Object.keys(add).length === 0) return;
    row.identity = { ...current, ...add };
    filled = row;
  });
  return filled;
}

/**
 * Saves what a profile read gave onto the row that is its login
 * (`findClaudeRow`), under the config lock: the read that names a login also
 * repairs a row registered before claudish kept these fields. A profile no row
 * is changes nothing. Returns the updated row, or undefined when nothing changed.
 */
export function saveProfileIdentity(
  configPath: string,
  rows: readonly { id: string; identity?: ClaudeAccountKey }[],
  profile: ClaudeProfile,
  item: ClaudeCodeItem | null
): ConfigRow | undefined {
  const key = loginKeyOf(profile, item);
  const row = findClaudeRow(rows, key);
  if (!row) return undefined;
  try {
    return fillClaudeIdentity(configPath, row.id, key, displayFieldsOf(profile, item));
  } catch (err) {
    // Display fields only: the command goes on without them.
    log(`[accounts] native-anthropic: saving a profile's fields failed: ${errorText(err)}`);
    return undefined;
  }
}

/** `claudeAiOauth` without the three token fields: what a stored record keeps beside them. */
function harnessOf(oauth: Record<string, unknown>): Record<string, unknown> {
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = oauth;
  return rest;
}

/** Holders of Claude Code's item per the document: ids of rows held for `binding`. */
function heldFor(doc: StateDoc, binding: ItemBinding): string[] {
  const providers = isRecord(doc.providers) ? doc.providers : {};
  const node = providers[PROVIDER];
  const rows = isRecord(node) && isRecord(node.accounts) ? node.accounts : {};
  const ids: string[] = [];
  for (const [id, row] of Object.entries(rows)) {
    if (!isRecord(row) || row.owner !== "claude-code") continue;
    const held = parseItemBinding(row.heldItem);
    if (held && sameItemBinding(held, binding)) ids.push(id);
  }
  return ids;
}

/** The item's login was made by another app's OAuth client, so claudish cannot keep it. */
export function hasForeignClient(item: ClaudeCodeItem): boolean {
  const clientId = item.oauth?.clientId;
  return clientId !== undefined && clientId !== CLAUDE_OAUTH_CLIENT_ID;
}

/**
 * The login an import may adopt: a `claudeAiOauth` with both tokens and an
 * `expiresAt`, from Claude Code's own OAuth client. Refuses anything else by name.
 */
function importableLogin(item: ClaudeCodeItem | null): {
  oauth: Record<string, unknown>;
  tokens: { access: string; refresh: string };
} {
  if (item !== null && item.oauth === null && Object.keys(item.item).length > 0) {
    throw new ClaudeImportError(
      `Claude Code has no Claude.ai login saved (no ${CLAUDE_CODE_OAUTH_ITEM_KEY}` +
        ("keychainOverflow" in item.item ? ", it uses keychainOverflow" : "") +
        "), so claudish can't add it."
    );
  }
  if (item === null || item.oauth === null) throw new ClaudeImportError(NO_CLAUDE_CODE_LOGIN);
  const missing = missingLoginField(item);
  if (missing !== null) {
    throw new ClaudeLoginUnusableError(
      `Claude Code's login has no ${missing}, so claudish can't add it. Nothing changed.`
    );
  }
  const oauth = item.oauth;
  const tokens = itemTokens(item) as { access: string; refresh: string };
  if (hasForeignClient(item)) {
    throw new ClaudeLoginUnusableError(
      "Claude Code is logged in through another app's login (clientId), so claudish can't add it."
    );
  }
  return { oauth, tokens };
}

/**
 * Stands in for the profile of a login named by the item's ids. Email and organization name come
 * from Claude Code's config file, only when it names the same account and the same organization.
 */
function profileFromIds(
  env: NodeJS.ProcessEnv,
  key: { accountUuid: string; organizationUuid: string }
): ClaudeProfile {
  const read = readClaudeCodeConfig(claudeCodeGlobalConfigPath(env));
  const block = read.kind === "ok" ? read.account : null;
  const ids = configAccountIds(block);
  if (!ids.organizationUuid || !sameClaudeAccount(ids, key)) return key;
  const email = ids.emailAddress;
  const orgName = block?.organizationName;
  return {
    ...key,
    ...(email && isEmail(email) ? { email } : {}),
    ...(typeof orgName === "string" && isOrgName(orgName) ? { orgName } : {}),
  };
}

/** An open switch recovery could not settle, which this import closes. */
export interface KeptJournal {
  id: string;
  from: string;
  to: string;
}

/**
 * The import's commit: `rId` held for `binding`, every other row held for it
 * displaced to `claudish`, and so are the rows of the `kept` journal, which is
 * deleted. No displaced row, and not `rId`, keeps a `storedLoginVerified`.
 * Compare-and-set: the open journal is `kept` (or none, without one), and every
 * displaced row is in `gateSet`. Returns the displaced ids.
 */
export function adoptItem(
  doc: StateDoc,
  binding: ItemBinding,
  rId: string,
  gateSet: ReadonlySet<string>,
  boundAccess: string,
  kept?: KeptJournal
): string[] {
  // The journal open now is exactly the one decided on: the kept one, or none.
  // A kept journal another process settled meanwhile is not closed again.
  const openId = isRecord(doc.handoff) ? doc.handoff.id : undefined;
  if (kept === undefined ? doc.handoff !== undefined : openId !== kept.id) {
    throw new OwnershipConflictError(
      kept === undefined
        ? "a switch of Claude Code's login began"
        : "the open switch of Claude Code's login changed"
    );
  }
  const journalRows = kept ? [kept.from, kept.to] : [];
  const displaced = [...new Set([...heldFor(doc, binding), ...journalRows])].filter(
    (id) => id !== rId
  );
  delete doc.handoff;
  const outside = displaced.find((id) => !gateSet.has(id));
  if (outside !== undefined) {
    throw new OwnershipConflictError(`account ${outside} became held meanwhile`);
  }
  for (const id of displaced) {
    const node = claudeAccountNode(doc, id);
    node.owner = "claudish";
    delete node.heldItem;
    // The stored login is whatever claudish saved before Claude Code (or the
    // switch) took the account; a refresh in Claude Code since may have
    // rotated it away. A switch to the row refreshes it first.
    delete node.storedLoginVerified;
  }
  const node = claudeAccountNode(doc, rId);
  node.owner = "claude-code";
  node.heldItem = { ...binding };
  node.boundAccess = boundAccess;
  // Claude Code refreshes the account from here on, so the stored copy stops
  // being current.
  delete node.needsReauth;
  delete node.storedLoginVerified;
  return displaced;
}

export class ClaudeAccountImport {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly state: StateStore;

  constructor(private readonly deps: ClaudeImportDeps) {
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? Date.now;
    this.state = deps.state ?? getStateStore();
  }

  private rows(): ConfigRow[] {
    return withRawConfigTransaction(this.deps.configPath(), (raw) => ({
      config: raw,
      result: claudeEntry(raw).accounts,
    }));
  }

  /** The item's login, its account and its fingerprints; every refusal of step 2. */
  private async readLogin(
    binding: ItemBinding,
    expected?: AdoptOptions["login"]
  ): Promise<{
    item: ClaudeCodeItem;
    oauth: Record<string, unknown>;
    tokens: { access: string; refresh: string };
    profile: ClaudeProfile;
    /** The profile read failed, and the item's own ids named the login. */
    byIds: boolean;
    /** That read was answered 401. */
    rejected: boolean;
  }> {
    let item: ClaudeCodeItem | null;
    try {
      item = await readClaudeCodeItem(this.deps.grant, binding, ITEM_READ_TIMEOUT_MS);
    } catch (err) {
      throw new ClaudeImportError(`${errorText(err)} Nothing changed.`);
    }
    if (expected && !sameFingerprints(itemFingerprints(item), expected)) {
      throw new ClaudeLoginChangedError(false);
    }
    const { oauth, tokens } = importableLogin(item);
    let profile: ClaudeProfile;
    let byIds = false;
    let rejected = false;
    try {
      profile = await (this.deps.profile ?? fetchClaudeProfile)(tokens.access);
    } catch (err) {
      if (!(err instanceof ClaudeProfileError)) {
        throw new ClaudeImportError(`${errorText(err)} Nothing changed.`);
      }
      const key = itemLoginKey(item);
      if (!key) {
        throw new ClaudeLoginUnusableError(
          err.status === 401 ? LOGIN_NOT_ACCEPTED : `${errorText(err)} Nothing changed.`
        );
      }
      profile = profileFromIds(this.env, key);
      byIds = true;
      rejected = err.status === 401;
    }
    return { item: item as ClaudeCodeItem, oauth, tokens, profile, byIds, rejected };
  }

  private newId(rows: readonly ConfigRow[]): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = this.deps.newId?.() ?? randomBytes(6).toString("hex");
      if (!ACCOUNT_ID_PATTERN.test(id)) {
        throw new ClaudeImportError("The account id generator returned an invalid id.");
      }
      if (!rows.some((row) => row.id === id)) return id;
    }
    throw new ClaudeImportError("Could not generate an unused account id.");
  }

  private chooseLabel(
    rows: readonly ConfigRow[],
    profile: ClaudeProfile,
    explicit?: string
  ): string {
    const taken = rows.map((row) => row.label);
    if (explicit !== undefined) {
      if (labelTaken(taken, explicit)) {
        throw new ClaudeImportError(`A Claude account labelled ${explicit} already exists.`);
      }
      return explicit;
    }
    return deriveAccountLabel({
      email: profile.email,
      plan: profile.plan,
      chatgptAccountId: profile.accountUuid,
      taken,
    });
  }

  /** Write, then prove the write by its id; an ambiguous write is read back, never retried. */
  private async persist(store: TokenStore, ref: AccountRecord, record: StoredTokenRecord) {
    try {
      await store.write(ref, record);
    } catch (error) {
      if (!(error instanceof TokenStoreAmbiguousWriteError)) throw error;
    }
    const proven = await store.read(ref, { uncached: true });
    if (!proven || proven.writeId !== record.writeId || proven.fingerprint !== record.fingerprint) {
      throw new ClaudeImportError("claudish couldn't save the login. No account was added.");
    }
  }

  /**
   * Step 3: R as a registered row. A new row's record is stored and read back
   * before the row is published; a row published meanwhile for the same account
   * wins, and the new record is deleted.
   */
  private async register(
    login: Awaited<ReturnType<ClaudeAccountImport["readLogin"]>>,
    requested: string | undefined,
    askLabel?: (profile: ClaudeProfile) => Promise<string | undefined>
  ): Promise<{ row: ConfigRow; added: boolean }> {
    const { profile } = login;
    const key = loginKeyOf(profile, login.item);
    const existing = findClaudeRow(this.rows(), key);
    if (existing) {
      const filled = fillClaudeIdentity(
        this.deps.configPath(),
        existing.id,
        key,
        login.byIds ? {} : displayFieldsOf(profile, login.item)
      );
      return { row: filled ?? existing, added: false };
    }

    const label = requested ?? (askLabel ? await askLabel(profile) : undefined);
    if (label !== undefined && !ACCOUNT_LABEL_PATTERN.test(label)) {
      throw new ClaudeImportError(ACCOUNT_LABEL_RULE);
    }
    const rows = this.rows();
    this.chooseLabel(rows, profile, label);
    const store = this.deps.newStore?.() ?? defaultAccountStore(this.env);
    const row: ConfigRow = {
      id: this.newId(rows),
      label: "",
      identity: {
        ...key,
        ...(profile.email ? { email: profile.email } : {}),
        ...displayFieldsOf(profile, login.item),
      },
      store: store.kind,
      enabled: true,
      addedAt: new Date(this.now()).toISOString(),
    };
    const ref = claudeRecord(row);
    const record: StoredTokenRecord = {
      accessToken: login.tokens.access,
      refreshToken: login.tokens.refresh,
      expiresAt: login.oauth.expiresAt as number,
      accountId: profile.accountUuid,
      harness: harnessOf(login.oauth),
      generation: 1,
      fingerprint: fingerprintOf(login.tokens.refresh),
      journal: null,
      updatedAt: this.now(),
      writeId: randomBytes(16).toString("hex"),
    };

    return withRefreshGate(
      PROVIDER,
      row.id,
      async (handle) => {
        if (await store.read(ref, { uncached: true })) {
          throw new ClaudeImportError(
            "claudish picked an account id that's already in use. Run this again."
          );
        }
        let published: ConfigRow | undefined;
        try {
          if (!handle.holdsLock()) throw new ClaudeImportError("The account gate was lost.");
          await this.persist(store, ref, record);
          mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
            const hit = findClaudeRow(entry.accounts, key);
            if (hit) {
              published = hit;
              return;
            }
            if (entry.accounts.some((r) => r.id === row.id)) {
              throw new ClaudeImportError("The generated account id is taken; retry the import.");
            }
            const final = { ...row, label: this.chooseLabel(entry.accounts, profile, label) };
            entry.accounts.push(final);
            published = final;
          });
        } catch (err) {
          await this.deleteUnpublished(store, ref, err);
        }
        if (!published) throw new ClaudeImportError("The account row was not published.");
        if (published.id !== row.id) {
          await this.deleteUnpublished(store, ref, null);
          return { row: published, added: false };
        }
        return { row: published, added: true };
      },
      { ...this.deps.gateOptions, path: accountRefreshLockPath(ref, this.env) }
    );
  }

  /** Delete the new record when its row is confirmed absent; `err` null means only delete. */
  private async deleteUnpublished(
    store: TokenStore,
    ref: AccountRecord,
    err: unknown
  ): Promise<void> {
    let absent: boolean | undefined;
    try {
      absent = !this.rows().some((row) => row.id === ref.id);
    } catch {
      absent = undefined;
    }
    if (absent === true) {
      try {
        await store.delete(ref);
      } catch (cleanup) {
        throw new ClaudeImportError(
          `The account wasn't added, and claudish couldn't delete the login it saved ` +
            `(id ${ref.id}): ${errorText(cleanup)}`
        );
      }
      if (err !== null) throw err;
      return;
    }
    if (err === null) return;
    throw new ClaudeImportError(
      `claudish can't tell whether the account was added (id ${ref.id}). ` +
        `Check with claudish usage claude. Cause: ${errorText(err)}`
    );
  }

  /** Take the refresh gates of `ids`, sorted, then run `work`. */
  private async underGates<T>(
    ids: readonly string[],
    rows: readonly ConfigRow[],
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
        this.env
      );
      return withRefreshGate(
        PROVIDER,
        id,
        (handle) => {
          held.push(() => handle.holdsLock());
          return take(i + 1);
        },
        { ...this.deps.gateOptions, path }
      );
    };
    return take(0);
  }

  /**
   * Step 1's recovery of an open switch. Settled: nothing is kept. Neither the
   * login before nor the one written: the journal is returned, for this import's
   * commit to close. Anything else stops with exit 3.
   */
  private async recover(): Promise<KeptJournal | undefined> {
    const journal = parseJournal(this.state.read(true).state.handoff);
    let outcome: RecoveryOutcome;
    try {
      outcome = await recoverClaudeHandoff({
        grant: this.deps.grant,
        deps: {
          configPath: this.deps.configPath,
          env: this.env,
          state: this.state,
          now: this.now,
          ...(this.deps.gateOptions ? { gateOptions: this.deps.gateOptions } : {}),
        },
      });
    } catch (err) {
      throw new ClaudeImportError(errorText(err), 3);
    }
    if (outcome === "none" || outcome === "completed" || outcome === "cleared") return undefined;
    if (outcome === "other-item-state" && journal) {
      return { id: journal.id, from: journal.from, to: journal.to };
    }
    throw new ClaudeImportError(recoveryRefusal(outcome, journal), 3);
  }

  /**
   * Remove the lock directories a claudish that has ended left behind, under
   * the conditions recovery removes them: the state read again now shows no
   * open switch, or only the `kept` one, and no writer of it still runs. A
   * switch opened since this import's own check refuses.
   */
  private removeLeftLocks(
    binding: ItemBinding,
    ledger: ReturnType<typeof claudeCodeLockLedger>,
    kept: KeptJournal | undefined
  ): void {
    const snapshot = this.state.ownershipSnapshot({ force: true });
    if (!snapshot.readable) {
      throw new ClaudeImportError(`claudish's account file changed while adding. ${RUN_AGAIN}`);
    }
    if (snapshot.handoff) {
      const journal = parseJournal(this.state.read(true).state.handoff);
      if (kept === undefined || journal === null || journal.id !== kept.id) {
        throw new ClaudeImportError(`A switch started while adding. ${RUN_AGAIN}`);
      }
      if (writerRunning(this.deps.grant, journal.writer)) {
        throw new ClaudeImportError(
          `A switch is still saving Claude Code's login (pid ${journal.writer.pid}). ${RUN_AGAIN}`,
          3
        );
      }
    }
    removeLeftLockDirs(this.deps.grant, binding, ledger);
  }

  /**
   * The row to adopt is still configured as it was registered: the same id,
   * store and account. Read under the gates, so a row removed or replaced
   * while the import waited for them gets no ownership mark.
   */
  private requireRowUnchanged(r: ConfigRow): void {
    let now: ConfigRow | undefined;
    try {
      now = this.rows().find((row) => row.id === r.id);
    } catch (err) {
      throw new ClaudeImportError(`${errorText(err)} ${RUN_AGAIN}`);
    }
    if (
      !now ||
      now.store !== r.store ||
      !r.identity?.accountUuid ||
      !sameClaudeAccount(now.identity, r.identity)
    ) {
      throw new ClaudeImportError(
        `${r.identity?.email ? printable(r.identity.email) : r.label} changed or was removed while adding. ${RUN_AGAIN}`
      );
    }
  }

  /**
   * A login named only by the item's ids may be an old copy, restored by another program, of one
   * claudish stores in a later version. Handing the row to Claude Code then would let the old copy
   * replace the working stored login, so it is refused. A row Claude Code already holds is not
   * checked: its current login is the item's, whatever claudish stores.
   */
  private async refuseOlderCopy(
    r: ConfigRow,
    login: Awaited<ReturnType<ClaudeAccountImport["readLogin"]>>
  ): Promise<void> {
    if (!login.byIds) return;
    const { accounts } = this.state.ownershipSnapshot({ force: true });
    if (accounts[r.id]?.owner === "claude-code") return;
    const ref = claudeRecord(r);
    const store = this.deps.store?.(ref.store) ?? storeFor(ref.store, this.env);
    const stored = await store.read(ref, { uncached: true });
    if (stored && stored.expiresAt > (login.oauth.expiresAt as number)) {
      throw new ClaudeImportError(LOGIN_NOT_ACCEPTED);
    }
  }

  /** The owned-accounts notice, asked once; refused without a terminal, a cancel when declined. */
  private async acceptNotice(): Promise<void> {
    try {
      await acceptClaudeNotice({
        configPath: this.deps.configPath,
        interactive:
          this.deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true),
        ...(this.deps.confirm ? { confirm: this.deps.confirm } : {}),
        now: this.now,
      });
    } catch (err) {
      if (err instanceof ClaudeNoticeError && err.cancelled) {
        throw new LoginCancelledError(err.message);
      }
      throw err instanceof ClaudeNoticeError ? new ClaudeImportError(err.message) : err;
    }
  }

  async run(opts: { label?: string } = {}): Promise<string[]> {
    return (await this.adopt(opts)).lines;
  }

  /** The import, with the options a login through Claude Code adds. */
  async adopt(opts: AdoptOptions = {}): Promise<AdoptResult> {
    if (opts.label !== undefined && !ACCOUNT_LABEL_PATTERN.test(opts.label)) {
      throw new ClaudeImportError(ACCOUNT_LABEL_RULE);
    }
    await this.acceptNotice();
    const binding = this.deps.grant.binding;

    const before = this.state.ownershipSnapshot({ force: true });
    if (!before.readable) {
      throw new ClaudeImportError(
        `claudish couldn't read its account file (${this.state.path()}). Nothing changed.`
      );
    }
    const kept = before.handoff ? await this.recover() : undefined;

    const login = await this.readLogin(binding, opts.login);
    opts.check?.(loginKeyOf(login.profile, login.item));
    // When the login now in Claude Code's item was read: a refusal about this account decided
    // before it is about the login it replaced.
    const savedAt = this.now();
    const { row: r, added } = await this.register(login, opts.label, opts.askLabel);
    await this.refuseOlderCopy(r, login);
    const release = opts.release && opts.release.id !== r.id ? opts.release : undefined;
    const fingerprints = itemFingerprints(login.item);
    if (!fingerprints) throw new ClaudeImportError(NO_CLAUDE_CODE_LOGIN);

    const rows = this.rows();
    const snapshot = this.state.ownershipSnapshot({ force: true });
    const sameJournal =
      snapshot.handoff === undefined ||
      (kept !== undefined &&
        snapshot.handoff.from === kept.from &&
        snapshot.handoff.to === kept.to);
    if (!snapshot.readable || !sameJournal) {
      throw new ClaudeImportError(`claudish's account file changed while adding. ${RUN_AGAIN}`);
    }
    const heldNow = Object.entries(snapshot.accounts)
      .filter(
        ([, f]) => f.owner === "claude-code" && f.heldItem && sameItemBinding(f.heldItem, binding)
      )
      .map(([id]) => id);
    const gateSet = new Set([
      r.id,
      ...heldNow,
      ...(kept ? [kept.from, kept.to] : []),
      ...(release ? [release.id] : []),
    ]);
    const displaced: string[] = [];

    await this.underGates([...gateSet], rows, async (holds) => {
      // Again under `r`'s gate, where no refresh can change its stored login.
      await this.refuseOlderCopy(r, login);
      const ledger = claudeCodeLockLedger(this.state);
      this.removeLeftLocks(binding, ledger, kept);
      await withClaudeCodeLocks(
        this.deps.grant,
        binding,
        { firstWaitMs: FIRST_LOCK_WAIT_MS, laterWaitMs: LATER_LOCK_WAIT_MS, ledger },
        async (hold) => {
          const deadline = this.now() - hold.elapsed() + COMMIT_DEADLINE_MS;
          let again: ClaudeCodeItem | null;
          try {
            again = await readClaudeCodeItem(this.deps.grant, binding, LOCKED_READ_MS);
          } catch (err) {
            throw new ClaudeImportError(`${errorText(err)} ${RUN_AGAIN}`);
          }
          if (!sameFingerprints(itemFingerprints(again), fingerprints)) {
            throw new ClaudeLoginChangedError(added);
          }
          if (!holds()) {
            throw new ClaudeImportError(
              `Another claudish was saving the same account. ${RUN_AGAIN}`
            );
          }
          this.requireRowUnchanged(r);
          try {
            await this.state.commitOwnership(
              (doc) => {
                const gone = adoptItem(doc, binding, r.id, gateSet, fingerprints.access, kept);
                const ends = login.oauth.refreshTokenExpiresAt;
                const adopted = claudeAccountNode(doc, r.id);
                if (typeof ends === "number" && Number.isFinite(ends)) adopted.loginEndsAt = ends;
                else delete adopted.loginEndsAt;
                if (release) {
                  const node = claudeAccountNode(doc, release.id);
                  node.owner = "claudish";
                  delete node.heldItem;
                  node.boundAccess = release.access;
                  // Saved from the item before an interactive login, during
                  // which Claude Code may have refreshed it: not verified.
                  delete node.storedLoginVerified;
                }
                displaced.splice(0, displaced.length, ...gone.filter((id) => id !== release?.id));
              },
              { deadline }
            );
          } catch (err) {
            throw new ClaudeImportError(`${errorText(err)}. ${RUN_AGAIN}`);
          }
        }
      );
      // After the commit: Claude Code holds `r` now, so claudish never
      // refreshes the login stored here. Still under `r`'s gate.
      if (opts.saveExisting && !added) await this.saveLogin(r, login, holds);
    });

    getAccountRegistry().invalidate();
    // The account Claude Code's config file shows for this login, for a later
    // switch back to it.
    captureConfigAccount(
      this.env,
      r.id,
      { accountUuid: login.profile.accountUuid, organizationUuid: login.profile.organizationUuid },
      configAccountFromProfile(login.profile, this.now())
    );
    const shown = r.identity?.email ? printable(r.identity.email) : r.label;
    // One line: the account Claude Code uses now. A displaced account is not
    // mentioned: claudish keeps its login and can switch to it.
    const lines = [added ? `Added ${shown}.` : `${shown} is already added.`];
    // `r`'s login is Claude Code's current one, saved at `savedAt`: a refusal that asked for its
    // new login, decided before then, is settled. A login named by its ids alone was not proven
    // to work, so it settles nothing.
    if (!login.byIds) {
      const { clearReloginRefusals } = await import("./claude-follow.js");
      await clearReloginRefusals(this.state, r.id, savedAt);
    }
    return { row: r, added, ...(login.rejected ? { rejected: true } : {}), displaced, lines };
  }

  /** A registered row's stored login replaced by the item's, at generation + 1, read back. */
  private async saveLogin(
    r: ConfigRow,
    login: Awaited<ReturnType<ClaudeAccountImport["readLogin"]>>,
    holds: () => boolean
  ): Promise<void> {
    const ref = claudeRecord(r);
    const store = this.deps.store?.(ref.store) ?? storeFor(ref.store, this.env);
    if (!holds()) {
      throw new ClaudeImportError("Another claudish was saving the same account. Run this again.");
    }
    const previous = await store.read(ref, { uncached: true });
    await this.persist(store, ref, {
      accessToken: login.tokens.access,
      refreshToken: login.tokens.refresh,
      expiresAt: login.oauth.expiresAt as number,
      accountId: login.profile.accountUuid,
      harness: harnessOf(login.oauth),
      generation: (previous?.generation ?? 0) + 1,
      fingerprint: fingerprintOf(login.tokens.refresh),
      journal: null,
      updatedAt: this.now(),
      writeId: randomBytes(16).toString("hex"),
    });
  }
}
