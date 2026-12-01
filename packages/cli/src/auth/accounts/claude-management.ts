/**
 * Explicit Claude account mutations: `claudish add|login|remove claude`,
 * with `--enable`, `--rename` and `--disable`.
 *
 * As for Codex (`management.ts`), every config change is one raw `config.json`
 * transaction under the config lock, each row verb runs under the row's
 * refresh gate, no lock is held across the browser or a confirmation, and token
 * material is stored and read back before a row naming it is published.
 *
 * What is Claude's own: who may refresh an account (`claudeOwnership`). The
 * first Claude account is the login Claude Code holds (`add claude
 * --from-claude-code`), so `add` requires one; a login never goes to the account Claude
 * Code is logged in to (the item check), because two holders of one refresh
 * token revoke each other; and a row only becomes `claudish` through
 * `commitOwnership` after a fresh browser login.
 */

import { randomBytes } from "node:crypto";
import { confirm } from "@inquirer/prompts";
import { type ClaudeCodeItemGrant, itemAccount } from "../claude-code-credentials.js";
import type { checkClaudeCodeFacts } from "../claude-code-facts-check.js";
import { type ClaudeLoginResult, type ClaudeProfile, runClaudeLogin } from "../claude-oauth.js";
import {
  ACCOUNT_LABEL_RULE,
  deriveAccountLabel,
  emailMatches,
  labelTaken,
} from "./account-label.js";
import { requireClaudeCodeFacts } from "./claude-import.js";
import { type Holder, claudeOwnership, parseItemBinding } from "./claude-ownership.js";
import { mutateAccountsConfig, withRawConfigTransaction } from "./config-lock.js";
import { LoginCancelledError } from "./errors.js";
import { loginStarted, resetAfterLogin } from "./management.js";
import { accountRefreshLockPath } from "./paths.js";
import { type AcquireGateOptions, withRefreshGate } from "./refresh-lock.js";
import { getAccountRegistry } from "./registry.js";
import {
  OwnershipConflictError,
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

/** `selector` is a label or the account's email. */
export type ClaudeManagementCommand =
  | { verb: "add"; label?: string }
  | { verb: "login" | "enable" | "disable"; selector?: string; id?: string }
  | { verb: "remove"; selector?: string; id?: string; yes?: boolean }
  | { verb: "rename"; selector?: string; id?: string; newLabel: string };

export const CLAUDE_OWNED_ACCOUNTS_NOTICE =
  "Add only Claude accounts you own and pay for. Switching between subscriptions may be " +
  "restricted by Anthropic's terms; this tool is not permission to bypass them. Accept and continue?";

export const IMPORT_FIRST =
  "Run `claudish add claude --from-claude-code` first: the first Claude account is the login Claude Code holds.";

export interface ClaudeManagementDeps {
  /** Read access to Claude Code's item; `add` and `login` refuse without it. */
  grant?: ClaudeCodeItemGrant;
  configPath: () => string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  newId?: () => string;
  login?: () => Promise<ClaudeLoginResult>;
  /** The item check's profile read. */
  profile?: (accessToken: string) => Promise<ClaudeProfile>;
  claudeCodeBinary?: () => Promise<string | null>;
  checkFacts?: typeof checkClaudeCodeFacts;
  confirm?: (message: string) => Promise<boolean>;
  print?: (message: string) => void;
  store?: (kind: AccountStoreKind) => TokenStore;
  newStore?: () => TokenStore;
  state?: StateStore;
  gateOptions?: Pick<AcquireGateOptions, "deps">;
  invalidate?: () => Promise<void> | void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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

function sameUuid(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

function named(row: AccountRecord): string {
  return `${row.label} (id ${row.id})`;
}

function note(identity: AccountIdentity, label: string): string {
  const email =
    identity.email && identity.email.toLowerCase() !== label.toLowerCase()
      ? printable(identity.email)
      : "";
  const plan = identity.plan ? printable(identity.plan) : "";
  const text = [email, plan].filter(Boolean).join(", ");
  return text ? ` (${text})` : "";
}

/** The row resolved before a lock is still the same account under it. */
function sameTarget(current: AccountRecord, expected: AccountRecord): void {
  if (
    current.id !== expected.id ||
    current.store !== expected.store ||
    !sameUuid(current.identity.accountUuid, expected.identity.accountUuid)
  ) {
    throw new Error("The Claude account changed while the command was pending; retry it.");
  }
}

function validSelector(selector: string): void {
  const control = [...selector].some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
  if (selector.length < 1 || selector.length > 254 || control) {
    throw new Error(
      "An account selector is a label or an email: 1 to 254 characters, no control characters."
    );
  }
}

/** `claudeAiOauth` without the three token fields. */
function harnessOf(oauth: Record<string, unknown>): Record<string, unknown> {
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = oauth;
  return rest;
}

/** What one holder means for `login claude`, as a refusal; null when it may log in. */
function loginRefusal(holder: Holder, row: AccountRecord): string | null {
  if (holder.kind === "claudish") return null;
  if (holder.kind === "claude-code") {
    return (
      `Claude account ${row.label} is the login Claude Code holds in ${printable(holder.item.configDir)}; ` +
      "Claude Code refreshes it, so claudish does not log it in."
    );
  }
  if (holder.reason === "owner-absent") return null;
  if (holder.reason === "handoff-open") {
    return (
      `A switch of Claude Code's login names ${row.label}; run ` +
      "`claudish switch claude --resume` first."
    );
  }
  return "claudish's account state could not be read; nothing was changed.";
}

export class ClaudeAccountManagement {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly ask: (message: string) => Promise<boolean>;
  private readonly print: (message: string) => void;

  constructor(private readonly deps: ClaudeManagementDeps) {
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? Date.now;
    this.ask = deps.confirm ?? ((message) => confirm({ message, default: false }));
    this.print = deps.print ?? console.log;
  }

  private state(): StateStore {
    return this.deps.state ?? getStateStore();
  }

  private inspect<T>(read: (entry: SubscriptionAccountsEntry) => T): T {
    return withRawConfigTransaction(this.deps.configPath(), (raw) => ({
      config: raw,
      result: read(entryOf(raw)),
    }));
  }

  private store(kind: AccountStoreKind): TokenStore {
    return this.deps.store?.(kind) ?? storeFor(kind, this.env);
  }

  private async invalidate(): Promise<void> {
    getAccountRegistry().invalidate();
    if (this.deps.invalidate) await this.deps.invalidate();
  }

  private gate<T>(row: AccountRecord, work: (holds: () => boolean) => Promise<T>): Promise<T> {
    return withRefreshGate(PROVIDER, row.id, (handle) => work(() => handle.holdsLock()), {
      ...this.deps.gateOptions,
      path: accountRefreshLockPath(row, this.env),
    });
  }

  private fence(holds: () => boolean): void {
    if (!holds()) throw new Error("The account gate was lost; nothing more was changed.");
  }

  private holderOf(id: string): Holder {
    return claudeOwnership(this.state().ownershipSnapshot({ force: true }), {
      provider: PROVIDER,
      id,
      label: "",
    });
  }

  /** `--id` filters first; then an exact label; only without one, a unique email match. */
  private select(
    entry: SubscriptionAccountsEntry,
    target: { selector?: string; id?: string }
  ): AccountRecord {
    const rows = entry.accounts
      .map(asRecord)
      .filter((row) => target.id === undefined || row.id === target.id);
    const { selector } = target;
    if (selector === undefined) {
      if (rows.length === 1) return rows[0];
      throw new Error("No such Claude account; run `claudish usage`.");
    }
    const exact = rows.filter((row) => row.label === selector);
    if (exact.length === 1) return exact[0];
    const byEmail = rows.filter((row) => emailMatches(row.identity.email, selector));
    if (exact.length === 0 && byEmail.length === 1) return byEmail[0];
    if (exact.length === 0 && byEmail.length === 0) {
      throw new Error("No such Claude account; run `claudish usage`.");
    }
    throw new Error(
      `More than one Claude account matches ${selector}: ${[...exact, ...byEmail].map(named).join(", ")}. ` +
        "Name one by label, or pass --id <generated-id>."
    );
  }

  private newId(entry: SubscriptionAccountsEntry): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = this.deps.newId?.() ?? randomBytes(6).toString("hex");
      if (!ACCOUNT_ID_PATTERN.test(id)) {
        throw new Error("The account id generator returned an invalid id.");
      }
      if (!entry.accounts.some((row) => row.id === id)) return id;
    }
    throw new Error("Could not generate an unused account id.");
  }

  private chooseLabel(
    rows: readonly ConfigRow[],
    identity: AccountIdentity,
    explicit?: string
  ): string {
    const taken = rows.map((row) => row.label);
    if (explicit !== undefined) {
      if (labelTaken(taken, explicit)) {
        throw new Error(`A Claude account labelled ${explicit} already exists.`);
      }
      return explicit;
    }
    return deriveAccountLabel({
      email: identity.email,
      plan: identity.plan,
      chatgptAccountId: identity.accountUuid,
      taken,
    });
  }

  private refuseDuplicate(rows: readonly ConfigRow[], accountUuid: string, except?: string): void {
    const hit = rows.find(
      (row) => row.id !== except && sameUuid(row.identity?.accountUuid, accountUuid)
    );
    if (hit) throw new Error(`This Claude account is already registered as ${hit.label}.`);
  }

  /** A live row Claude Code holds: the imported login `add` builds on. */
  private hasHeldRow(rows: readonly ConfigRow[]): boolean {
    const snapshot = this.state().ownershipSnapshot({ force: true });
    return rows.some(
      (row) =>
        claudeOwnership(snapshot, { provider: PROVIDER, id: row.id, label: row.label }).kind ===
        "claude-code"
    );
  }

  private grant(): ClaudeCodeItemGrant {
    if (!this.deps.grant) {
      throw new Error("Claude Code's login cannot be read here, so claudish cannot check it.");
    }
    return this.deps.grant;
  }

  /**
   * The item check: the account in Claude Code's item must not be `accountUuid`.
   * Two holders of one login revoke each other's refresh token.
   */
  private async refuseItemAccount(accountUuid: string, label: string): Promise<void> {
    const grant = this.grant();
    const rows = this.inspect((entry) => entry.accounts.map(asRecord));
    const inItem = await itemAccount(
      grant,
      grant.binding,
      this.state().ownershipSnapshot({ force: true }),
      { rows, ...(this.deps.profile ? { profile: this.deps.profile } : {}) }
    );
    if (sameUuid(inItem ?? undefined, accountUuid)) {
      throw new Error(
        `Claude Code is logged in to ${label} in ${printable(grant.binding.configDir)}; ` +
          "run `claudish add claude --from-claude-code` so Claude Code keeps it."
      );
    }
  }

  private async checkFacts(): Promise<void> {
    await requireClaudeCodeFacts(["login", "item"], {
      env: this.env,
      ...(this.deps.claudeCodeBinary ? { claudeCodeBinary: this.deps.claudeCodeBinary } : {}),
      ...(this.deps.checkFacts ? { checkFacts: this.deps.checkFacts } : {}),
    });
  }

  private record(login: ClaudeLoginResult, previous?: StoredTokenRecord | null): StoredTokenRecord {
    const { oauth, profile } = login;
    const access = oauth.accessToken;
    const refresh = oauth.refreshToken;
    const expiresAt = oauth.expiresAt;
    if (
      typeof access !== "string" ||
      typeof refresh !== "string" ||
      typeof expiresAt !== "number"
    ) {
      throw new Error("The Claude login returned invalid token material; no account was saved.");
    }
    return {
      accessToken: access,
      refreshToken: refresh,
      expiresAt,
      accountId: profile.accountUuid,
      harness: harnessOf(oauth),
      generation: (previous?.generation ?? 0) + 1,
      fingerprint: fingerprintOf(refresh),
      journal: null,
      updatedAt: this.now(),
      writeId: randomBytes(16).toString("hex"),
    };
  }

  private async persist(store: TokenStore, ref: AccountRecord, record: StoredTokenRecord) {
    try {
      await store.write(ref, record);
    } catch (error) {
      if (!(error instanceof TokenStoreAmbiguousWriteError)) throw error;
    }
    const proven = await store.read(ref, { uncached: true });
    if (
      !proven ||
      proven.writeId !== record.writeId ||
      proven.generation !== record.generation ||
      proven.fingerprint !== record.fingerprint
    ) {
      throw new Error(
        "The Claude login could not be read back from its store; no account metadata was published."
      );
    }
  }

  private identityOf(login: ClaudeLoginResult): AccountIdentity {
    const { profile } = login;
    return {
      accountUuid: profile.accountUuid,
      ...(profile.email ? { email: profile.email } : {}),
      ...(profile.plan ? { plan: profile.plan } : {}),
    };
  }

  async run(command: ClaudeManagementCommand): Promise<string[]> {
    if (command.verb === "add") {
      if (command.label !== undefined && !ACCOUNT_LABEL_PATTERN.test(command.label)) {
        throw new Error(ACCOUNT_LABEL_RULE);
      }
      try {
        return await this.add(command.label);
      } catch (err) {
        if (err instanceof LoginCancelledError) return [err.message];
        throw err;
      }
    }
    if (command.verb === "rename" && !ACCOUNT_LABEL_PATTERN.test(command.newLabel)) {
      throw new Error(ACCOUNT_LABEL_RULE);
    }
    if (command.id !== undefined && !ACCOUNT_ID_PATTERN.test(command.id)) {
      throw new Error("--id takes a generated account id, as `claudish usage --json` shows.");
    }
    if (command.selector !== undefined) validSelector(command.selector);
    if (command.selector === undefined && command.id === undefined && command.verb !== "login") {
      throw new Error("Name the Claude account by label or email, or with --id <generated-id>.");
    }
    const target = this.inspect((entry) => this.select(entry, command));
    if (command.verb === "login") return this.login(target);
    if (command.verb === "rename") return this.rename(target, command.newLabel);
    if (command.verb === "remove") return this.remove(target, command.yes === true);
    return this.setEnabled(target, command.verb === "enable");
  }

  // -- add -----------------------------------------------------------------

  private async add(requestedLabel?: string): Promise<string[]> {
    const initial = this.inspect((entry) => {
      if (
        requestedLabel !== undefined &&
        labelTaken(
          entry.accounts.map((r) => r.label),
          requestedLabel
        )
      ) {
        throw new Error(`A Claude account labelled ${requestedLabel} already exists.`);
      }
      return { notice: entry.noticeAcceptedAt, rows: entry.accounts };
    });
    if (!this.hasHeldRow(initial.rows)) throw new Error(IMPORT_FIRST);
    const cancelled = "Cancelled; no account was added.";
    if (!initial.notice && !(await this.ask(CLAUDE_OWNED_ACCOUNTS_NOTICE))) {
      throw new LoginCancelledError(cancelled);
    }
    const acceptedAt = new Date(this.now()).toISOString();
    await this.checkFacts();
    this.grant();

    const store = this.deps.newStore?.() ?? defaultAccountStore(this.env);
    this.print(
      `New Claude account${requestedLabel === undefined ? "" : ` ${requestedLabel}`}; store: ${store.kind}.` +
        (store.kind === "file"
          ? " Warning: its tokens are kept in plaintext files readable only by you (0600)."
          : "")
    );
    const login = await (this.deps.login ?? (() => runClaudeLogin()))();
    const identity = this.identityOf(login);
    this.inspect((entry) => this.refuseDuplicate(entry.accounts, login.profile.accountUuid));
    this.print(`Logged in as ${printable(identity.email ?? login.profile.accountUuid)}.`);

    const row: ConfigRow = {
      id: this.inspect((entry) => this.newId(entry)),
      label: "",
      identity,
      store: store.kind,
      enabled: true,
      addedAt: acceptedAt,
    };
    const ref = asRecord(row);

    let finalLabel = "";
    await this.gate(ref, async (holds) => {
      // Under the gate, immediately before the owner is recorded: a Claude Code
      // `/login` to this account that landed since the browser login is seen.
      await this.refuseItemAccount(
        login.profile.accountUuid,
        identity.email ?? identity.accountUuid ?? "it"
      );
      // The owner first: a row whose owner is not recorded is never refreshed.
      await this.state().commitOwnership((doc) => {
        const node = claudeAccountNode(doc, row.id);
        if (node.owner !== undefined) {
          throw new OwnershipConflictError(`account ${row.id} already has an owner`);
        }
        node.owner = "claudish";
      });
      if (await store.read(ref, { uncached: true })) {
        throw new Error("A token item already exists for the generated account id; retry the add.");
      }
      try {
        this.fence(holds);
        await this.persist(store, ref, this.record(login));
        this.fence(holds);
        mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
          this.fence(holds);
          if (entry.accounts.some((a) => a.id === row.id)) {
            throw new Error("The generated account id is taken; retry the add.");
          }
          this.refuseDuplicate(entry.accounts, login.profile.accountUuid);
          if (!this.hasHeldRow(entry.accounts)) throw new Error(IMPORT_FIRST);
          finalLabel = this.chooseLabel(entry.accounts, identity, requestedLabel);
          entry.accounts.push({ ...row, label: finalLabel });
          entry.noticeAcceptedAt ??= acceptedAt;
        });
      } catch (error) {
        await this.cleanupUnpublished(store, ref, error);
      }
    });
    await this.invalidate();
    return [
      `Added Claude account ${finalLabel}${note(identity, finalLabel)}; store: ${store.kind}.`,
    ];
  }

  /** Delete only the new record, and only when its row is confirmed absent. */
  private async cleanupUnpublished(
    store: TokenStore,
    ref: AccountRecord,
    error: unknown
  ): Promise<never> {
    let published: boolean | undefined;
    try {
      published = this.inspect((entry) => entry.accounts.some((a) => a.id === ref.id));
    } catch {
      published = undefined;
    }
    if (published === false) {
      try {
        await store.delete(ref);
      } catch {
        throw new Error(
          `The add was not published, and cleanup of its new token item (${store.kind}, id ` +
            `${ref.id}) failed. Existing accounts were not changed. Cause: ${errorText(error)}`
        );
      }
      throw error;
    }
    throw new Error(
      `The add's outcome is unresolved: its token item (${store.kind}, id ${ref.id}) was kept ` +
        "because the account list could not confirm the row is absent. Run `claudish usage`. " +
        `Cause: ${errorText(error)}`
    );
  }

  // -- login ---------------------------------------------------------------

  private async login(target: AccountRecord): Promise<string[]> {
    const first = this.holderOf(target.id);
    const refusal = loginRefusal(first, target);
    if (refusal) throw new Error(refusal);
    await this.checkFacts();
    const accountUuid = target.identity.accountUuid;
    if (!accountUuid) {
      throw new Error(
        `Claude account ${target.label} records no account uuid; remove and add it again.`
      );
    }
    await this.refuseItemAccount(accountUuid, target.label);

    this.print(`Logging in Claude account ${named(target)}; store: ${target.store}.`);
    const began = loginStarted(this.state(), target, this.now());
    const login = await (this.deps.login ?? (() => runClaudeLogin()))();
    if (!sameUuid(login.profile.accountUuid, accountUuid)) {
      throw new Error(
        `This login is a different Claude account than ${target.label}; ` +
          "use `claudish add claude` for a different account."
      );
    }
    const identity = this.identityOf(login);
    const ownerAbsent = first.kind === "unknown";

    await this.gate(target, async (holds) => {
      const validate = (entry: SubscriptionAccountsEntry) => {
        sameTarget(this.select(entry, { id: target.id }), target);
        this.refuseDuplicate(entry.accounts, accountUuid, target.id);
      };
      this.inspect(validate);
      const now = this.holderOf(target.id);
      if (now.kind !== first.kind || loginRefusal(now, target)) {
        throw new Error(
          `Claude account ${target.label}'s holder changed during the login; nothing was saved.`
        );
      }
      // Immediately before the save: a Claude Code `/login` to this account
      // that landed since the browser login is seen.
      await this.refuseItemAccount(accountUuid, target.label);
      const store = this.store(target.store);
      const previous = await store.read(target, { uncached: true });
      this.inspect(validate);
      this.fence(holds);
      await this.persist(store, target, this.record(login, previous));
      this.fence(holds);
      if (ownerAbsent) {
        await this.state().commitOwnership((doc) => {
          if (
            isRecord(doc.handoff) &&
            (doc.handoff.from === target.id || doc.handoff.to === target.id)
          ) {
            throw new OwnershipConflictError("a switch of Claude Code's login names this account");
          }
          const node = claudeAccountNode(doc, target.id);
          // Owner-absent is also `claude-code` with no item binding; only a
          // valid owner is someone else's now.
          const owned =
            node.owner === "claudish" ||
            (node.owner === "claude-code" && parseItemBinding(node.heldItem) !== undefined);
          if (owned) {
            throw new OwnershipConflictError(`account ${target.id} has an owner now`);
          }
          node.owner = "claudish";
          delete node.heldItem;
        });
      }
      mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
        validate(entry);
        const row = entry.accounts.find((a) => a.id === target.id);
        if (row) row.identity = identity;
      });
    });
    const reset = await resetAfterLogin(this.state(), target, began);
    await this.invalidate();
    return [
      `Claude account ${named(target)}${note(identity, target.label)}: login saved; store: ` +
        `${target.store}. ${reset}`,
    ];
  }

  // -- enable / disable ----------------------------------------------------

  /**
   * Refuses a change that depends on who holds `target`: when an open switch
   * names it, and when `state.json` cannot be read, so that is unknown.
   */
  private refuseHandoff(target: AccountRecord, verb: string): void {
    const snapshot = this.state().ownershipSnapshot({ force: true });
    if (!snapshot.readable) {
      throw new Error(
        `claudish's account state (${this.state().path()}) could not be ${
          snapshot.failure === "corrupt" ? "understood" : "read"
        }, so who holds ${target.label} is unknown and it cannot be ${verb}. Nothing was changed.`
      );
    }
    if (snapshot.handoff?.from === target.id || snapshot.handoff?.to === target.id) {
      throw new Error(
        `A switch of Claude Code's login names ${target.label}, so it cannot be ${verb}; run ` +
          "`claudish switch claude --resume` first."
      );
    }
  }

  private async setEnabled(target: AccountRecord, enabled: boolean): Promise<string[]> {
    let changed = false;
    await this.gate(target, async (holds) => {
      if (!enabled) this.refuseHandoff(target, "disabled");
      changed = mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
        this.fence(holds);
        sameTarget(this.select(entry, { id: target.id }), target);
        const row = entry.accounts.find((a) => a.id === target.id);
        if (row && (row.enabled !== false) !== enabled) row.enabled = enabled;
      });
    });
    if (changed) await this.invalidate();
    return [
      `Claude account ${named(target)} ${changed ? "" : "is already "}${enabled ? "enabled" : "disabled"}.`,
    ];
  }

  // -- rename --------------------------------------------------------------

  private async rename(target: AccountRecord, newLabel: string): Promise<string[]> {
    let changed = false;
    await this.gate(target, async (holds) => {
      changed = mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
        this.fence(holds);
        const current = this.select(entry, { id: target.id });
        sameTarget(current, target);
        if (current.label === newLabel) return;
        const others = entry.accounts.filter((row) => row.id !== current.id).map((r) => r.label);
        if (labelTaken(others, newLabel)) {
          throw new Error(`A Claude account labelled ${newLabel} already exists.`);
        }
        const row = entry.accounts.find((a) => a.id === target.id);
        if (row) row.label = newLabel;
      });
    });
    if (changed) await this.invalidate();
    return [
      changed
        ? `Renamed Claude account ${named(target)} to ${newLabel}.`
        : `Claude account ${named(target)} is already labelled ${newLabel}.`,
    ];
  }

  // -- remove --------------------------------------------------------------

  private async remove(target: AccountRecord, yes: boolean): Promise<string[]> {
    if (
      !yes &&
      !(await this.ask(
        `Remove Claude account ${named(target)}${note(target.identity, target.label)}? ` +
          "Claude Code's own login is left as it is. Requests already in flight cannot be recalled."
      ))
    ) {
      return ["Cancelled; no account was removed."];
    }
    const warnings: string[] = [];
    await this.gate(target, async (holds) => {
      this.refuseHandoff(target, "removed");
      const held = this.holderOf(target.id).kind === "claude-code";
      mutateAccountsConfig(this.deps.configPath(), PROVIDER, (entry) => {
        this.fence(holds);
        sameTarget(this.select(entry, { id: target.id }), target);
        if (held && entry.accounts.length > 1) {
          throw new Error(
            `Claude account ${target.label} is the login Claude Code holds; it can be removed ` +
              "only as the last Claude account."
          );
        }
        entry.accounts = entry.accounts.filter((row) => row.id !== target.id);
        if (entry.preferred === target.id) delete entry.preferred;
      });
      await this.invalidate();
      try {
        if (!(await this.state().setActive(PROVIDER, target.id, target.id))) {
          warnings.push(
            "Clearing the active-account pointer is pending; state.json was not written."
          );
        }
      } catch {
        warnings.push(
          "Clearing the active-account pointer is pending; state.json was not written."
        );
      }
      try {
        this.fence(holds);
        await this.store(target.store).delete(target);
      } catch {
        warnings.push(
          `The removal is committed, but deleting ${target.label}'s token item (${target.store}) ` +
            "failed; the account was not restored."
        );
      }
    });
    return [
      `Removed Claude account ${named(target)}${note(target.identity, target.label)}. ` +
        "Claude Code's own login was not changed.",
      ...warnings,
    ];
  }
}
