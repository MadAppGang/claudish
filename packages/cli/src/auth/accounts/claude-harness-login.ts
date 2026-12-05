/**
 * `claudish add claude [name]` and `claudish login claude [name]`: a Claude
 * login made by Claude Code itself (`claude auth login --claudeai`), which
 * claudish then reads. claudish never writes Claude Code's item here.
 *
 * 0. The installed Claude Code passes the facts check the adoption of step 3
 *    makes (`item`, `locks`), before anything runs: a refusal after Claude
 *    Code's login would leave the item replaced and claudish's records not.
 * 1. The account the item holds now (H) is saved to claudish first, so its
 *    tokens survive the login that replaces them: a registered H gets the item's
 *    login in its store; an unregistered H is adopted as a row.
 * 2. Claude Code's login runs as a child on this terminal.
 * 3. The item is read again; its account (N) is bound as held by Claude Code
 *    (a new row, or a registered row whose stored login is replaced), and H,
 *    when it is another account, becomes claudish's in the same commit.
 *
 * The owner rule holds throughout: H's store is written only while Claude Code
 * holds H, or while H has no owner, so nothing refreshes it; N's stored login
 * is written only after the commit records Claude Code as its holder.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { input } from "@inquirer/prompts";
import {
  type ClaudeCodeItem,
  type ClaudeCodeItemGrant,
  ITEM_READ_TIMEOUT_MS,
  accountOfItem,
  itemTokens,
  readClaudeCodeItem,
} from "../claude-code-credentials.js";
import type { ClaudeProfile } from "../claude-oauth.js";
import { ACCOUNT_LABEL_PATTERN, ACCOUNT_LABEL_RULE, labelTaken } from "./account-label.js";
import { captureConfigAccount } from "./claude-config-account.js";
import { type ClaudeAccountKey, findClaudeRow } from "./claude-identity.js";
import {
  ClaudeAccountImport,
  type ClaudeImportDeps,
  fillClaudeIdentity,
  requireClaudeCodeFacts,
  saveProfileIdentity,
} from "./claude-import.js";
import { ClaudeNoticeError, acceptClaudeNotice } from "./claude-management.js";
import { type AccountOwner, claudeOwnership, sameItemBinding } from "./claude-ownership.js";
import { withRawConfigTransaction } from "./config-lock.js";
import { LoginCancelledError } from "./errors.js";
import { accountRefreshLockPath } from "./paths.js";
import { withRefreshGate } from "./refresh-lock.js";
import { getAccountRegistry } from "./registry.js";
import { getStateStore } from "./state-store.js";
import {
  type StoredTokenRecord,
  TokenStoreAmbiguousWriteError,
  fingerprintOf,
  storeFor,
} from "./token-store.js";
import { type AccountRecord, type SubscriptionAccountsEntry, printable } from "./types.js";

const PROVIDER = "native-anthropic";
type ConfigRow = SubscriptionAccountsEntry["accounts"][number];

/** Claude Code's browser login; it takes no token, and claudish passes no `--email`. */
export const CLAUDE_CODE_LOGIN_ARGS = ["auth", "login", "--claudeai"] as const;

/** The usage refusal without a terminal; nothing is read or run before it. */
export const NEEDS_TERMINAL =
  "needs a terminal: it opens Claude Code's login in your browser. " +
  "Run it in a terminal: claudish add claude [<account>]";

/** Claude Code's login exited non-zero, or saved no login. */
export const LOGIN_NOT_FINISHED = "Login didn't finish. Nothing changed.";

/** Claude Code's login dropped the item's MCP logins (`mcpOAuth`). */
export const MCP_LOGINS_DROPPED =
  "Your MCP logins are gone after this login. Log in to them again in Claude Code.";

/** A row as messages name it: its email, else its name. */
function shownName(row: { label: string; identity?: { email?: string } }): string {
  return row.identity?.email ? printable(row.identity.email) : row.label;
}

/** A refusal or failure with its exit code: 1 nothing changed, 2 usage, 3 unknown. */
export class ClaudeHarnessLoginError extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2 | 3 = 1
  ) {
    super(message);
    this.name = "ClaudeHarnessLoginError";
  }
}

export interface ClaudeHarnessLoginDeps extends Omit<ClaudeImportDeps, "grant"> {
  grant: ClaudeCodeItemGrant;
  /** Both stdin and stdout are a terminal: Claude Code's login asks on it. */
  interactive: boolean;
  /** Claude Code's binary, as launches find it; null when there is none. */
  findClaude?: (env: NodeJS.ProcessEnv) => Promise<string | null>;
  /** Runs Claude Code's login with this terminal; resolves to its exit code. */
  runLogin?: (binary: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /** Asks the name of a new account; `defaultLabel` is the profile's email. */
  askLabel?: (defaultLabel: string) => Promise<string>;
  confirm?: (message: string) => Promise<boolean>;
  /** One line on stderr. */
  warn?: (line: string) => void;
}

async function findClaudeDefault(env: NodeJS.ProcessEnv): Promise<string | null> {
  const { findClaudeBinary } = await import("../../claude-runner.js");
  return findClaudeBinary(env);
}

function runLoginDefault(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { stdio: "inherit", env });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function askLabelDefault(defaultLabel: string): Promise<string> {
  return input({
    message: "Name for this Claude account:",
    default: defaultLabel,
    validate: (value) => ACCOUNT_LABEL_PATTERN.test(value.trim()) || ACCOUNT_LABEL_RULE,
  }).then((value) => value.trim());
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function entryOf(raw: Record<string, unknown>): SubscriptionAccountsEntry {
  const block = raw.subscriptionAccounts as Record<string, unknown> | undefined;
  const entry = block?.[PROVIDER] as SubscriptionAccountsEntry | undefined;
  return entry && Array.isArray(entry.accounts) ? entry : { generation: 0, accounts: [] };
}

function harnessOf(oauth: Record<string, unknown>): Record<string, unknown> {
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = oauth;
  return rest;
}

/** H: the row the item held before the login, and the access fingerprint it was saved with. */
interface Held {
  row: ConfigRow;
  access: string;
  /** H becomes claudish's when N is another account. */
  release: boolean;
}

export class ClaudeHarnessLogin {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly warn: (line: string) => void;

  constructor(private readonly deps: ClaudeHarnessLoginDeps) {
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? Date.now;
    this.warn = deps.warn ?? console.error;
  }

  private state() {
    return this.deps.state ?? getStateStore();
  }

  private entry(): SubscriptionAccountsEntry {
    return withRawConfigTransaction(this.deps.configPath(), (raw) => ({
      config: raw,
      result: entryOf(raw),
    }));
  }

  private importer(): ClaudeAccountImport {
    // The import's own notice is this command's notice; it prints nothing more.
    return new ClaudeAccountImport({ ...this.deps, print: () => {} });
  }

  async run(opts: { label?: string } = {}): Promise<string[]> {
    if (!this.deps.interactive) throw new ClaudeHarnessLoginError(NEEDS_TERMINAL, 2);
    if (opts.label !== undefined && !ACCOUNT_LABEL_PATTERN.test(opts.label)) {
      throw new ClaudeHarnessLoginError(ACCOUNT_LABEL_RULE);
    }
    await this.acceptNotice();

    const snapshot = this.state().ownershipSnapshot({ force: true });
    if (!snapshot.readable) {
      throw new ClaudeHarnessLoginError(
        `claudish couldn't read its account file (${this.state().path()}). Nothing changed.`
      );
    }
    if (snapshot.handoff) {
      throw new ClaudeHarnessLoginError(
        "The switch stopped halfway. Finish it: claudish switch claude --resume"
      );
    }
    const binary = await (this.deps.findClaude ?? findClaudeDefault)(this.env);
    if (binary === null) {
      throw new ClaudeHarnessLoginError(
        "Claude Code wasn't found. Install it, or set CLAUDE_PATH. Nothing changed."
      );
    }

    // The facts the adoption of step 3 checks, checked here: Claude Code's login
    // replaces the item, so a refusal after it would leave the item changed and
    // claudish's records not, with both accounts reading "relogin required".
    try {
      await requireClaudeCodeFacts(["item", "locks"], { ...this.deps, env: this.env });
    } catch (err) {
      throw new ClaudeHarnessLoginError(errorText(err));
    }

    // Step 1: H saved before Claude Code's login replaces it. The item's other
    // top-level keys (MCP logins among them) are remembered by name only.
    const before = await this.readItem();
    const keysBefore = Object.keys(before?.item ?? {});
    const held = await this.saveHeld(before);

    // Step 2. Nothing is printed before Claude Code's own output.
    let code: number;
    try {
      code = await (this.deps.runLogin ?? runLoginDefault)(
        binary,
        CLAUDE_CODE_LOGIN_ARGS,
        this.env
      );
    } catch (err) {
      if (err instanceof LoginCancelledError) throw err;
      throw new ClaudeHarnessLoginError(
        `Claude Code's login couldn't start: ${errorText(err)}. Nothing changed.`
      );
    }
    if (code !== 0) throw new ClaudeHarnessLoginError(LOGIN_NOT_FINISHED);

    // Step 3.
    const after = await this.readItem();
    if (!itemTokens(after)) throw new ClaudeHarnessLoginError(LOGIN_NOT_FINISHED);
    // claudish never writes the item here: a key Claude Code's login dropped
    // is reported, never put back, and never shown by value.
    const dropped = keysBefore.filter((key) => !(key in (after?.item ?? {})));
    if (dropped.includes("mcpOAuth")) this.warn(MCP_LOGINS_DROPPED);
    const others = dropped.filter((key) => key !== "mcpOAuth");
    if (others.length > 0) {
      this.warn(`Claude Code's login removed these saved settings: ${others.join(", ")}.`);
    }
    const result = await this.importer().adopt({
      ...(opts.label !== undefined && !this.labelUsed(opts.label) ? { label: opts.label } : {}),
      askLabel: (profile) => this.askLabel(profile),
      saveExisting: true,
      ...(held?.release ? { release: { id: held.row.id, access: held.access } } : {}),
    });
    getAccountRegistry().invalidate();
    return [this.summary(result.row, result.added)];
  }

  private labelUsed(label: string): boolean {
    return labelTaken(
      this.entry().accounts.map((row) => row.label),
      label
    );
  }

  private async askLabel(profile: ClaudeProfile): Promise<string> {
    const ask = this.deps.askLabel ?? askLabelDefault;
    return ask(profile.email ?? profile.accountUuid);
  }

  private async acceptNotice(): Promise<void> {
    try {
      await acceptClaudeNotice({
        configPath: this.deps.configPath,
        interactive: true,
        ...(this.deps.confirm ? { confirm: this.deps.confirm } : {}),
        now: this.now,
      });
    } catch (err) {
      if (err instanceof ClaudeNoticeError) throw new LoginCancelledError(err.message);
      throw err;
    }
  }

  private async readItem(): Promise<ClaudeCodeItem | null> {
    try {
      return await readClaudeCodeItem(
        this.deps.grant,
        this.deps.grant.binding,
        ITEM_READ_TIMEOUT_MS
      );
    } catch (err) {
      throw new ClaudeHarnessLoginError(`${errorText(err)} Nothing changed.`);
    }
  }

  /**
   * Step 1. No login in the item: nothing to save. A registered H held by
   * Claude Code for this item, or with no owner, gets the item's login in its
   * store; a registered H claudish holds keeps its own. An unregistered H is
   * adopted, which stores its login and binds it as held.
   */
  private async saveHeld(item: ClaudeCodeItem | null): Promise<Held | undefined> {
    const tokens = itemTokens(item);
    if (!item || !tokens) return undefined;
    const rows = this.entry().accounts;
    const snapshot = this.state().ownershipSnapshot({ force: true });
    let key: ClaudeAccountKey | null;
    try {
      key = await accountOfItem(item, snapshot, {
        rows: rows.map(asRecord),
        ...(this.deps.profile ? { profile: this.deps.profile } : {}),
        onProfile: (profile) => saveProfileIdentity(this.deps.configPath(), rows, profile, item),
      });
    } catch (err) {
      throw new ClaudeHarnessLoginError(`${errorText(err)} Nothing changed.`);
    }
    const access = fingerprintOf(tokens.access);
    const found = findClaudeRow(rows, key);
    const row =
      found && key ? (fillClaudeIdentity(this.deps.configPath(), found.id, key) ?? found) : found;
    if (!row) {
      // The name given is the new login's; the held one gets a derived label.
      // Nothing is printed about it: the login's one line names the new account.
      const adopted = await this.importer().adopt({});
      return { row: adopted.row, access, release: true };
    }
    // The account Claude Code's config file shows for H, before the login replaces it.
    captureConfigAccount(this.env, row.id, {
      accountUuid: row.identity?.accountUuid,
      organizationUuid: row.identity?.organizationUuid,
    });
    const holder = claudeOwnership(snapshot, asRecord(row));
    if (holder.kind === "claudish") return { row, access, release: false };
    if (holder.kind === "claude-code" && !sameItemBinding(holder.item, this.deps.grant.binding)) {
      throw new ClaudeHarnessLoginError(
        `${shownName(row)} is active in the Claude Code at ${printable(holder.item.configDir)}, ` +
          `not this one (${printable(this.deps.grant.binding.configDir)}). Nothing changed.`
      );
    }
    if (holder.kind === "unknown" && holder.reason === "handoff-open") {
      throw new ClaudeHarnessLoginError(
        "The switch stopped halfway. Finish it: claudish switch claude --resume"
      );
    }
    if (holder.kind === "unknown" && holder.reason !== "owner-absent") {
      throw new ClaudeHarnessLoginError(
        `claudish couldn't read its account file (${this.state().path()}). Nothing changed.`
      );
    }
    await this.saveItemLogin(row, item, holder.kind === "claude-code" ? "claude-code" : undefined);
    return { row, access, release: true };
  }

  /** The item's login into `row`'s store at generation + 1, read back, under its gate. */
  private async saveItemLogin(
    row: ConfigRow,
    item: ClaudeCodeItem,
    owner: AccountOwner | undefined
  ): Promise<void> {
    const ref = asRecord(row);
    const oauth = item.oauth ?? {};
    const tokens = itemTokens(item);
    if (!tokens || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)) {
      throw new ClaudeHarnessLoginError(
        "Claude Code's saved login is incomplete. Nothing changed."
      );
    }
    const store = this.deps.store?.(ref.store) ?? storeFor(ref.store, this.env);
    await withRefreshGate(
      PROVIDER,
      row.id,
      async (handle) => {
        // Under the gate: the owner the save rests on is still the owner.
        const now = claudeOwnership(this.state().ownershipSnapshot({ force: true }), ref);
        const still = owner === undefined ? now.kind === "unknown" : now.kind === owner;
        if (!still) {
          throw new ClaudeHarnessLoginError(
            `${shownName(row)} changed while claudish was saving it. Nothing changed. Run this again.`
          );
        }
        const previous = await store.read(ref, { uncached: true });
        const record: StoredTokenRecord = {
          accessToken: tokens.access,
          refreshToken: tokens.refresh,
          expiresAt: oauth.expiresAt as number,
          ...(row.identity?.accountUuid ? { accountId: row.identity.accountUuid } : {}),
          harness: harnessOf(oauth),
          generation: (previous?.generation ?? 0) + 1,
          fingerprint: fingerprintOf(tokens.refresh),
          journal: null,
          updatedAt: this.now(),
          writeId: randomBytes(16).toString("hex"),
        };
        if (!handle.holdsLock()) {
          throw new ClaudeHarnessLoginError(
            "Another claudish was saving the same account. Nothing changed. Run this again."
          );
        }
        try {
          await store.write(ref, record);
        } catch (err) {
          if (!(err instanceof TokenStoreAmbiguousWriteError)) {
            throw new ClaudeHarnessLoginError(
              `claudish couldn't save ${shownName(row)}'s login: ${errorText(err)}. Nothing changed.`
            );
          }
        }
        const proven = await store.read(ref, { uncached: true });
        if (!proven || proven.writeId !== record.writeId) {
          throw new ClaudeHarnessLoginError(
            `claudish couldn't save ${shownName(row)}'s login. Nothing changed.`
          );
        }
      },
      { ...this.deps.gateOptions, path: accountRefreshLockPath(ref, this.env) }
    );
  }

  /** The login's one line: the account it made active, and nothing about the previous one. */
  private summary(n: ConfigRow, added: boolean): string {
    return added ? `Added ${shownName(n)}.` : `Logged in again as ${shownName(n)}.`;
  }
}
