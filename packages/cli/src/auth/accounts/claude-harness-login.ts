/**
 * `claudish add claude [name]` and `claudish login claude [name]`: a Claude
 * login made by Claude Code itself (`claude auth login --claudeai`), which
 * claudish then reads. claudish never writes Claude Code's item here.
 *
 * Claude Code is a black box here: its binary is found and run, never read.
 *
 * 1. The account the item holds now (H) is saved to claudish first, so its
 *    tokens survive the login that replaces them: a registered H gets the item's
 *    login in its store; an unregistered H is adopted as a row. An H that cannot
 *    be named or saved does not stop the login; the user is told first.
 * 2. Claude Code's login runs as a child on this terminal. It refreshes an
 *    expired H as it starts, which ends the tokens saved in step 1, so the
 *    refreshed login is saved in their place.
 * 3. The item is read again. The same login as before is no login, nor is the same
 *    account's with the same end date where Claude Code could refresh the old one at the
 *    start of step 2. Nothing is adopted then.
 *    Otherwise that login, and no other, is adopted: its account (N) is bound as held by Claude Code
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
import { log } from "../../logger.js";
import {
  type ClaudeCodeItem,
  ClaudeCodeItemCheckError,
  type ClaudeCodeItemGrant,
  ITEM_READ_TIMEOUT_MS,
  accountOfItem,
  itemFingerprints,
  itemLoginKey,
  itemTokens,
  missingLoginField,
  readClaudeCodeItem,
} from "../claude-code-credentials.js";
import { type ClaudeProfile, ClaudeProfileError } from "../claude-oauth.js";
import { ACCOUNT_LABEL_PATTERN, ACCOUNT_LABEL_RULE, labelTaken } from "./account-label.js";
import { captureConfigAccount } from "./claude-config-account.js";
import { type ClaudeAccountKey, findClaudeRow, sameClaudeAccount } from "./claude-identity.js";
import {
  type AdoptResult,
  ClaudeAccountImport,
  type ClaudeImportDeps,
  ClaudeLoginChangedError,
  ClaudeLoginUnusableError,
  fillClaudeIdentity,
  hasForeignClient,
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

/** Shown with the sign-in when the login it replaces could not be named or saved. */
export const CURRENT_LOGIN_NOT_SAVED =
  "Current login not saved. To keep it, cancel and open claude once.";

/** Claude Code's login dropped the item's MCP logins (`mcpOAuth`). */
export const MCP_LOGINS_DROPPED =
  "Your MCP logins are gone after this login. Log in to them again in Claude Code.";

/**
 * A refresh keeps the date a login ends, within seconds; a browser login moves it by weeks.
 */
const SAME_TERM_MS = 60_000;

/**
 * Claude Code refreshes a login that expires this soon when its sign-in starts: such a current
 * login is watched during it. One with more time left keeps its tokens.
 */
const EXPIRES_SOON_MS = 10 * 60_000;
/** The watch reads the item this often, for at most this long, each read capped. */
const WATCH_INTERVAL_MS = 1_000;
const WATCH_MS = 10_000;
const WATCH_READ_TIMEOUT_MS = 3_000;
/** The watch ends after this many failed reads: each may be an access dialog the user refused. */
const WATCH_FAILED_READS = 3;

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
  /** Runs Claude Code's login with this terminal, showing `note` first; resolves to its exit code. */
  runLogin?: (
    binary: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    note?: string
  ) => Promise<number>;
  /** Asks the name of a new account; `defaultLabel` is the profile's email. Undefined: a free one is derived. */
  askLabel?: (defaultLabel: string) => Promise<string | undefined>;
  confirm?: (message: string) => Promise<boolean>;
  /** The wait between two reads of the item during the sign-in. */
  sleep?: (ms: number) => Promise<void>;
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
  env: NodeJS.ProcessEnv,
  note?: string
): Promise<number> {
  if (note) console.error(note);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { stdio: "inherit", env });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // The process may end while a wait is pending.
    setTimeout(resolve, ms).unref();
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

/**
 * Whether one account's login in `after` is a browser login's, not `before`'s refreshed: it ends
 * later, or the end date was missing before. Undefined without a date to tell by.
 */
function startsNewTerm(
  before: ClaudeCodeItem | null,
  after: ClaudeCodeItem | null
): boolean | undefined {
  const [was, is] = [before, after].map((item) => item?.oauth?.refreshTokenExpiresAt);
  if (typeof is !== "number") return undefined;
  return typeof was !== "number" || is > was + SAME_TERM_MS;
}

/** H: the row the item held before the login, and the access fingerprint it was saved with. */
interface Held {
  row: ConfigRow;
  access: string;
  /** The refresh token, by fingerprint, H's login was seen to change to during the sign-in. */
  refreshed?: string;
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

  /**
   * `note`: a line shown before Claude Code's own output. `onAccount`: called with the account
   * the login reached, once it is saved.
   */
  async run(
    opts: {
      label?: string;
      note?: string;
      onAccount?: (login: Pick<AdoptResult, "row" | "added" | "rejected">) => void;
    } = {}
  ): Promise<string[]> {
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

    // Step 1: H saved before Claude Code's login replaces it. The item's other
    // top-level keys (MCP logins among them) are remembered by name only.
    const before = await this.readItem();
    const keysBefore = Object.keys(before?.item ?? {});
    const saved = await this.saveHeld(before);
    const held = saved === "not-saved" ? undefined : saved;

    // Step 2. Only the note is printed before Claude Code's own output.
    let code: number;
    let watch: Promise<void> | undefined;
    const refreshable = this.expiresSoon(before);
    const notes = [opts.note, saved === "not-saved" ? CURRENT_LOGIN_NOT_SAVED : undefined];
    const note = notes.filter((line) => line !== undefined).join(" ");
    try {
      const login = (this.deps.runLogin ?? runLoginDefault)(
        binary,
        CLAUDE_CODE_LOGIN_ARGS,
        this.env,
        note === "" ? undefined : note
      );
      if (held && before && refreshable) watch = this.keepRefreshed(held, before, login);
      code = await login;
    } catch (err) {
      if (err instanceof LoginCancelledError) throw err;
      throw new ClaudeHarnessLoginError(
        `Claude Code's login couldn't start: ${errorText(err)}. Nothing changed.`
      );
    } finally {
      await watch;
    }
    if (code !== 0) throw new ClaudeHarnessLoginError(LOGIN_NOT_FINISHED);

    // Step 3.
    const after = await this.readItem();
    const login = itemFingerprints(after);
    // The login held before is still there: the browser's login never reached the item.
    if (!login || login.refresh === itemFingerprints(before)?.refresh) {
      throw new ClaudeHarnessLoginError(LOGIN_NOT_FINISHED);
    }
    const account = held?.row.identity ?? itemLoginKey(before);
    const isNew =
      !refreshable || (startsNewTerm(before, after) ?? login.refresh !== held?.refreshed);
    // claudish never writes the item here: a key Claude Code's login dropped
    // is reported, never put back, and never shown by value.
    const dropped = keysBefore.filter((key) => !(key in (after?.item ?? {})));
    if (dropped.includes("mcpOAuth")) this.warn(MCP_LOGINS_DROPPED);
    const others = dropped.filter((key) => key !== "mcpOAuth");
    if (others.length > 0) {
      this.warn(`Claude Code's login removed these saved settings: ${others.join(", ")}.`);
    }
    const adopting = this.importer().adopt({
      login,
      // The account held before, with its login only refreshed.
      check: (reached) => {
        if (!isNew && sameClaudeAccount(account, reached)) {
          throw new ClaudeHarnessLoginError(LOGIN_NOT_FINISHED);
        }
      },
      ...(opts.label !== undefined && !this.labelUsed(opts.label) ? { label: opts.label } : {}),
      askLabel: (profile) => this.askLabel(profile),
      saveExisting: true,
      ...(held?.release ? { release: { id: held.row.id, access: held.access } } : {}),
    });
    const result = await adopting.catch((err: unknown): never => {
      if (err instanceof ClaudeLoginChangedError) {
        throw new ClaudeHarnessLoginError(err.added ? err.message : LOGIN_NOT_FINISHED);
      }
      throw err;
    });
    getAccountRegistry().invalidate();
    opts.onAccount?.(result);
    return [this.summary(result.row, result.added)];
  }

  private expiresSoon(item: ClaudeCodeItem | null): boolean {
    const expiresAt = item?.oauth?.expiresAt;
    return typeof expiresAt === "number" && expiresAt <= this.now() + EXPIRES_SOON_MS;
  }

  private labelUsed(label: string): boolean {
    return labelTaken(
      this.entry().accounts.map((row) => row.label),
      label
    );
  }

  private async askLabel(profile: ClaudeProfile): Promise<string | undefined> {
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
   * adopted, which stores its login and binds it as held. `not-saved`: the
   * login cannot be named, or lacks a field a saved login needs.
   */
  private async saveHeld(item: ClaudeCodeItem | null): Promise<Held | "not-saved" | undefined> {
    const tokens = itemTokens(item);
    if (!item || !tokens) return undefined;
    const rows = this.entry().accounts;
    const snapshot = this.state().ownershipSnapshot({ force: true });
    let key: ClaudeAccountKey | null;
    let byIds = false;
    try {
      key = await accountOfItem(item, snapshot, {
        rows: rows.map(asRecord),
        ...(this.deps.profile ? { profile: this.deps.profile } : {}),
        onProfile: (profile) => saveProfileIdentity(this.deps.configPath(), rows, profile, item),
        itemIds: () => {
          byIds = true;
        },
      });
    } catch (err) {
      if (err instanceof ClaudeProfileError || err instanceof ClaudeCodeItemCheckError) {
        return "not-saved";
      }
      throw new ClaudeHarnessLoginError(`${errorText(err)} Nothing changed.`);
    }
    const access = fingerprintOf(tokens.access);
    const found = findClaudeRow(rows, key);
    const row =
      found && key ? (fillClaudeIdentity(this.deps.configPath(), found.id, key) ?? found) : found;
    if (!row) {
      // The name given is the new login's; the held one gets a derived label.
      // Nothing is printed about it: the login's one line names the new account.
      try {
        const adopted = await this.importer().adopt({});
        return { row: adopted.row, access, release: true };
      } catch (err) {
        if (err instanceof ClaudeLoginUnusableError) return "not-saved";
        throw err;
      }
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
    if (missingLoginField(item) !== null || hasForeignClient(item)) return "not-saved";
    await this.saveItemLogin(
      row,
      item,
      holder.kind === "claude-code" ? "claude-code" : undefined,
      byIds
    );
    return { row, access, release: true };
  }

  /**
   * Claude Code's login refreshes an expired H before the user signs in, and the tokens saved
   * from `before` stop working: the refreshed login is saved in their place. Its ids must match
   * both H's row and `before`, so no other account's login is saved as H's. An item whose ids
   * already disagreed with the row is not watched. Never throws.
   */
  private async keepRefreshed(
    held: Held,
    before: ClaudeCodeItem,
    login: Promise<unknown>
  ): Promise<void> {
    const { identity } = held.row;
    const idsBefore = itemLoginKey(before);
    if (!held.release || (idsBefore && !sameClaudeAccount(identity, idsBefore))) return;
    try {
      const item = await this.changedItem(before, login);
      const now = itemFingerprints(item);
      if (!item || !now) return;
      const ids = itemLoginKey(item);
      // The row may lack its organization; the item read before then names it.
      const known = idsBefore ?? identity;
      const sameLogin = sameClaudeAccount(known, ids) && sameClaudeAccount(identity, ids);
      if (!known?.organizationUuid || !sameLogin) throw new Error("another login");
      if (hasForeignClient(item)) throw new Error("another app's login");
      held.refreshed = now.refresh;
      const snapshot = this.state().ownershipSnapshot({ force: true });
      const holder = claudeOwnership(snapshot, asRecord(held.row));
      const ours =
        holder.kind === "claude-code" && sameItemBinding(holder.item, this.deps.grant.binding);
      if (!ours && !(holder.kind === "unknown" && holder.reason === "owner-absent")) {
        throw new Error("another holder");
      }
      await this.saveItemLogin(held.row, item, ours ? "claude-code" : undefined, true);
      held.access = now.access;
    } catch {
      log("[accounts] native-anthropic: the login read during the sign-in was not saved");
    }
  }

  /**
   * The item once its tokens differ from `before`'s, read again until `login` settles or the
   * watch's time is over (null). An item without both tokens is read again; the last of
   * {@link WATCH_FAILED_READS} failed reads ends the watch. Only an expired login is read again:
   * on macOS each read can show an access dialog.
   */
  private async changedItem(
    before: ClaudeCodeItem,
    login: Promise<unknown>
  ): Promise<ClaudeCodeItem | null> {
    let over = false;
    const end = () => {
      over = true;
    };
    const ended = login.then(end, end);
    const { grant } = this.deps;
    const old = itemFingerprints(before);
    const deadline = this.now() + WATCH_MS;
    let failed = 0;
    for (let left = WATCH_MS / WATCH_INTERVAL_MS; left > 0 && this.now() < deadline; left--) {
      await Promise.race([(this.deps.sleep ?? sleepDefault)(WATCH_INTERVAL_MS), ended]);
      if (over) return null;
      const item = await readClaudeCodeItem(grant, grant.binding, WATCH_READ_TIMEOUT_MS).catch(
        () => {
          failed++;
          return null;
        }
      );
      if (failed === WATCH_FAILED_READS) break;
      const now = itemFingerprints(item);
      if (now && (now.access !== old?.access || now.refresh !== old.refresh)) return item;
    }
    if (!over) log("[accounts] native-anthropic: the watch of the sign-in saw no new login");
    return null;
  }

  /**
   * The item's login into `row`'s store at generation + 1, read back, under its gate.
   * `byIds`: only the item's ids named the login, so it may be an older copy of the stored one.
   */
  private async saveItemLogin(
    row: ConfigRow,
    item: ClaudeCodeItem,
    owner: AccountOwner | undefined,
    byIds: boolean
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
        // With no owner, the later of the two logins is the one to keep.
        if (
          byIds &&
          owner === undefined &&
          previous &&
          previous.expiresAt > (oauth.expiresAt as number)
        ) {
          return;
        }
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
