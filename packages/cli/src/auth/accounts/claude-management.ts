/**
 * Claude row mutations: `claudish remove claude`, and `login claude` with
 * `--enable`, `--rename` or `--disable`. They touch only claudish's own files;
 * a login itself is Claude Code's (`claude-harness-login.ts`).
 *
 * As for Codex (`management.ts`), every config change is one raw `config.json`
 * transaction under the config lock, each row verb runs under the row's
 * refresh gate, and no lock is held across a confirmation. What depends on who
 * holds a row (`claudeOwnership`) is refused while that is unknown.
 */

import { confirm } from "@inquirer/prompts";
import { ACCOUNT_LABEL_RULE, emailMatches, labelTaken } from "./account-label.js";
import { sameClaudeAccount } from "./claude-identity.js";
import { type Holder, claudeOwnership } from "./claude-ownership.js";
import { mutateAccountsConfig, withRawConfigTransaction } from "./config-lock.js";
import { accountRefreshLockPath } from "./paths.js";
import { type AcquireGateOptions, withRefreshGate } from "./refresh-lock.js";
import { getAccountRegistry } from "./registry.js";
import { type StateStore, getStateStore } from "./state-store.js";
import { type TokenStore, storeFor } from "./token-store.js";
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
  | { verb: "enable" | "disable"; selector?: string; id?: string }
  | { verb: "remove"; selector?: string; id?: string; yes?: boolean }
  | { verb: "rename"; selector?: string; id?: string; newLabel: string };

/** The owned-accounts notice, asked once per provider; `confirm` adds `(y/N)`. */
export const CLAUDE_OWNED_ACCOUNTS_NOTICE = "Use only accounts you own and pay for. Continue?";

/** The notice not yet accepted, and no terminal to ask it on. */
export const CLAUDE_NOTICE_NEEDS_TERMINAL =
  "Use only accounts you own and pay for. Run this in a terminal once to accept.";

/** The notice declined. */
export const CLAUDE_NOTICE_DECLINED = "Cancelled. Nothing changed.";

/** The owned-accounts notice was not accepted, or could not be asked. */
export class ClaudeNoticeError extends Error {
  constructor(
    message: string,
    readonly cancelled: boolean
  ) {
    super(message);
    this.name = "ClaudeNoticeError";
  }
}

/**
 * Asks the owned-accounts notice when the Claude entry has no
 * `noticeAcceptedAt`, and records the acceptance. Once accepted it is never
 * asked or printed again, by any verb. Without a terminal it refuses rather
 * than accept on the user's behalf.
 */
export async function acceptClaudeNotice(deps: {
  configPath: () => string;
  interactive: boolean;
  confirm?: (message: string) => Promise<boolean>;
  now?: () => number;
}): Promise<void> {
  const accepted = withRawConfigTransaction(deps.configPath(), (raw) => ({
    config: raw,
    result: entryOf(raw).noticeAcceptedAt,
  }));
  if (accepted) return;
  if (!deps.interactive) throw new ClaudeNoticeError(CLAUDE_NOTICE_NEEDS_TERMINAL, false);
  const ask =
    deps.confirm ??
    (async (message: string) =>
      (await import("@inquirer/prompts")).confirm({ message, default: false }));
  if (!(await ask(CLAUDE_OWNED_ACCOUNTS_NOTICE))) {
    throw new ClaudeNoticeError(CLAUDE_NOTICE_DECLINED, true);
  }
  const acceptedAt = new Date((deps.now ?? Date.now)()).toISOString();
  mutateAccountsConfig(deps.configPath(), PROVIDER, (entry) => {
    entry.noticeAcceptedAt ??= acceptedAt;
  });
}

export interface ClaudeManagementDeps {
  configPath: () => string;
  env?: NodeJS.ProcessEnv;
  confirm?: (message: string) => Promise<boolean>;
  store?: (kind: AccountStoreKind) => TokenStore;
  state?: StateStore;
  gateOptions?: Pick<AcquireGateOptions, "deps">;
  invalidate?: () => Promise<void> | void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    !sameClaudeAccount(current.identity, expected.identity)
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

export class ClaudeAccountManagement {
  private readonly env: NodeJS.ProcessEnv;
  private readonly ask: (message: string) => Promise<boolean>;

  constructor(private readonly deps: ClaudeManagementDeps) {
    this.env = deps.env ?? process.env;
    this.ask = deps.confirm ?? ((message) => confirm({ message, default: false }));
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

  async run(command: ClaudeManagementCommand): Promise<string[]> {
    if (command.verb === "rename" && !ACCOUNT_LABEL_PATTERN.test(command.newLabel)) {
      throw new Error(ACCOUNT_LABEL_RULE);
    }
    if (command.id !== undefined && !ACCOUNT_ID_PATTERN.test(command.id)) {
      throw new Error("--id takes a generated account id, as `claudish usage --json` shows.");
    }
    if (command.selector !== undefined) validSelector(command.selector);
    if (command.selector === undefined && command.id === undefined) {
      throw new Error("Name the Claude account by label or email, or with --id <generated-id>.");
    }
    const target = this.inspect((entry) => this.select(entry, command));
    if (command.verb === "rename") return this.rename(target, command.newLabel);
    if (command.verb === "remove") return this.remove(target, command.yes === true);
    return this.setEnabled(target, command.verb === "enable");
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
