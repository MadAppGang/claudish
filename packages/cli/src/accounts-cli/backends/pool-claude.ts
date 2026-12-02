/**
 * The Claude pool behind the account verbs: adoption of Claude Code's login,
 * row management, and the switch of Claude Code's login.
 *
 * This module is the one place a grant to Claude Code's login item is made
 * (`grantClaudeCodeItemAccess`). Only the verbs that read the item (adoption,
 * add, login) get a read grant, and only `switch` gets a write grant, so a
 * refused grant never blocks a row verb.
 */

import type { ClaudeChangeCheckDeps } from "../../auth/accounts/claude-change-check.js";
import type { ClaudeHandoffDeps } from "../../auth/accounts/claude-handoff.js";
import type { ClaudeHarnessLoginDeps } from "../../auth/accounts/claude-harness-login.js";
import type { ClaudeImportDeps } from "../../auth/accounts/claude-import.js";
import type { ClaudeManagementCommand } from "../../auth/accounts/claude-management.js";
import type { AccountDescription } from "../../auth/accounts/pool.js";
import type { AccountMaximumChange } from "../../auth/accounts/types.js";
import type { ClaudeCodeItemGrant } from "../../auth/claude-code-credentials.js";
import type { AccountBackend, AccountRef, AccountRow, LoginRunner } from "../backend.js";
import { AccountCommandError } from "../errors.js";
import type { ClaudeCodeShown } from "../views/usage-view.js";
import type { ClaudeRowUsage } from "./claude-usage-read.js";
import { poolRows, poolStats, poolUsage, refreshPoolCaches, translated } from "./pool-common.js";

type GrantAccess = (env: NodeJS.ProcessEnv, mode: "read" | "write") => ClaudeCodeItemGrant;

export interface ClaudeBackendDeps {
  /** Replaces `grantClaudeCodeItemAccess`; tests hand in a grant over a fake item. */
  grantAccess?: GrantAccess;
  env?: NodeJS.ProcessEnv;
  /** The switch's dependencies; tests hand in a state store, a token store and checked facts. */
  handoff?: Partial<ClaudeHandoffDeps>;
  /** Both stdin and stdout are a terminal; default: read from the process. */
  interactive?: boolean;
  /** The login's dependencies; tests hand in the runner, so Claude Code is never started. */
  login?: Partial<Omit<ClaudeHarnessLoginDeps, "grant" | "interactive">>;
  /** The re-read after a change; tests hand in the wait and the claude-swap lookup. */
  check?: Partial<Pick<ClaudeChangeCheckDeps, "settleMs" | "sleep" | "claudeSwapPresent">>;
  /** Replaces the usage read of the rows `pick` keeps; tests hand in a fixed answer. */
  readUsage?: (pick: (row: AccountDescription) => boolean) => Promise<UsageReads>;
}

type UsageReads = Map<string, ClaudeRowUsage>;

/** A reading this recent is shown as it is; an older one, or none, is read again. */
const FRESH_USAGE_MS = 5 * 60_000;

/**
 * The rows to read: a stored reading missing, older than {@link FRESH_USAGE_MS}
 * or past a reset, or a row with no plan name or organization name saved, whose
 * read also reads the profile that fills them.
 */
function needsUsageRead(now: number): (row: AccountDescription) => boolean {
  return (row) => {
    const identity = row.record.identity;
    if (!identity.planName || !identity.orgName) return true;
    const usage = row.state.usage;
    if (!usage || now - usage.observedAt > FRESH_USAGE_MS) return true;
    return usage.windows.some((w) => w.resetAt !== undefined && w.resetAt <= now);
  };
}

/**
 * Claude Code's item under a read grant: the login it holds (account and
 * organization, `accountOfItem`) and its access token, which reads only that
 * row's usage.
 */
async function itemLogin(deps: ClaudeBackendDeps) {
  const credentials = await import("../../auth/claude-code-credentials.js");
  const { getStateStore } = await import("../../auth/accounts/state-store.js");
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const { CLAUDE_USAGE_DEADLINE_MS } = await import("./claude-usage-read.js");
  const grant = await grantFor(deps, "read");
  const item = await credentials.readClaudeCodeItem(grant, grant.binding, CLAUDE_USAGE_DEADLINE_MS);
  const tokens = credentials.itemTokens(item);
  if (!tokens) return null;
  const rows = getAccountRegistry().snapshot("native-anthropic").accounts["native-anthropic"];
  const { saveProfileIdentity } = await import("../../auth/accounts/claude-import.js");
  const config = (await configPath())();
  const key = await credentials.accountOfItem(
    item,
    getStateStore().ownershipSnapshot({ force: true }),
    { rows, onProfile: (profile) => saveProfileIdentity(config, rows, profile, item) }
  );
  return { key, accessToken: tokens.access, binding: grant.binding };
}

/**
 * Reads the plan windows of the rows `pick` keeps (`readClaudeUsages`) and
 * records each reading in the state. An unreadable account list reads nothing.
 */
async function readUsages(
  deps: ClaudeBackendDeps,
  pick: (row: AccountDescription) => boolean
): Promise<UsageReads> {
  if (deps.readUsage) return deps.readUsage(pick);
  const { getAccountPool } = await import("../../auth/accounts/pool.js");
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const { getStateStore } = await import("../../auth/accounts/state-store.js");
  const pool = getAccountPool("native-anthropic");
  let accounts: AccountDescription[];
  try {
    accounts = pool.describe().accounts;
  } catch {
    return new Map();
  }
  const rows = accounts.filter(pick);
  if (rows.length === 0) return new Map();
  const { readClaudeUsages } = await import("./claude-usage-read.js");
  const { fetchClaudeProfile, fetchClaudeUsage } = await import("../../auth/claude-oauth.js");
  const { displayFieldsOf, fillClaudeIdentity, loginKeyOf } = await import(
    "../../auth/accounts/claude-import.js"
  );
  const config = (await configPath())();
  const reads = await readClaudeUsages({
    rows,
    identities: accounts.map((row) => row.record),
    ownToken: (ref) => pool.ownAccessToken(ref.id),
    itemLogin: () => itemLogin(deps),
    fetchUsage: (token) => fetchClaudeUsage(token),
    fetchProfile: (token) => fetchClaudeProfile(token),
    saveIdentity: (id, profile) =>
      fillClaudeIdentity(config, id, loginKeyOf(profile, null), displayFieldsOf(profile, null)) !==
      undefined,
    record: (ref, usage) => pool.report(ref, { kind: "usage", usage }),
  });
  await getStateStore()
    .flush()
    .catch(() => {});
  // A saved display field shows in this same listing.
  getAccountRegistry().invalidate();
  return reads;
}

/** Why each read row has no reading, by id. */
function unavailableOf(reads: UsageReads): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, read] of reads) if (read.kind === "unavailable") out.set(id, read.reason);
  return out;
}

async function handoffDeps(deps: ClaudeBackendDeps): Promise<ClaudeHandoffDeps> {
  return { configPath: await configPath(), ...deps.handoff };
}

async function stateOf(handoff: ClaudeHandoffDeps) {
  return handoff.state ?? (await import("../../auth/accounts/state-store.js")).getStateStore();
}

/**
 * A switch or `--resume` whose outcome is unknown (exit 3) suspends automatic
 * follow. `plain`: a switch's exit 3 is told as one sentence, the cause going
 * to the debug log; `--resume` keeps its cause, which says what to wait for.
 */
async function suspendOnUnknown(
  handoff: ClaudeHandoffDeps,
  work: () => Promise<string[]>,
  o: { plain?: boolean } = {}
): Promise<string[]> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Error && (err as { exitCode?: unknown }).exitCode === 3) {
      const { suspendFollow } = await import("../../auth/accounts/claude-follow.js");
      await suspendFollow(await stateOf(handoff), err.message, (handoff.now ?? Date.now)());
      if (o.plain) {
        const { log } = await import("../../logger.js");
        const { STOPPED_HALFWAY } = await import("../../auth/accounts/claude-handoff.js");
        log(`[accounts] switch claude stopped halfway: ${err.message}`);
        throw new AccountCommandError(3, STOPPED_HALFWAY);
      }
    }
    throw err;
  }
}

/**
 * The usage block with the automatic follow: the setting, the last follow and
 * a suspension. An unreadable account list or state adds nothing.
 */
async function withFollow(
  output: string[] | object,
  rows: () => Promise<AccountRow[]>,
  verbose = false
): Promise<string[] | object> {
  const { getStateStore } = await import("../../auth/accounts/state-store.js");
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const { followJson, followLines } = await import("../views/follow-view.js");
  const snapshot = getStateStore().followSnapshot({ force: false });
  let list: AccountRow[];
  let setting: "on" | "off" | undefined;
  try {
    list = await rows();
    setting =
      getAccountRegistry().snapshot("native-anthropic").settings["native-anthropic"]?.follow;
  } catch {
    return output;
  }
  if (!snapshot.readable) return output;
  const { readable: _readable, ...state } = snapshot;
  const context = { setting, accounts: list.length };
  if (!Array.isArray(output)) return { ...output, follow: followJson(state, context) };
  const labels = new Map(list.map((row) => [row.id, row.table.account]));
  // The limit an account hit, from the windows its row shows at 100%.
  const limitOf = (id: string) => {
    const full = list
      .find((row) => row.id === id)
      ?.table.windows.filter((w) => w.usedPercent >= 100);
    if (full?.some((w) => w.name === "week")) return "weekly";
    if (full?.some((w) => w.name === "session")) return "session";
    return undefined;
  };
  const maximumOf = (id: string, window: "session" | "week") =>
    list.find((row) => row.id === id)?.maximum?.[window === "session" ? "5h" : "7d"];
  return [...output, ...followLines(state, { ...context, labels, limitOf, maximumOf, verbose })];
}

/** `switch claude --follow on|off`: the setting only; nothing of Claude Code's is read. */
async function setFollow(deps: ClaudeBackendDeps, value: "on" | "off"): Promise<string[]> {
  const { mutateAccountsConfig } = await import("../../auth/accounts/config-lock.js");
  const path = (await handoffDeps(deps)).configPath();
  let accounts = 0;
  mutateAccountsConfig(path, "native-anthropic", (entry) => {
    entry.follow = value;
    accounts = entry.accounts.length;
  });
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  getAccountRegistry().invalidate();
  if (value === "off") {
    return ["Automatic switching is off. claudish switch claude still works."];
  }
  const lines = [
    "Automatic switching is on: when the active account hits a limit, claudish switches to another.",
  ];
  if (accounts < 2) lines.push("It starts once you add a second Claude account.");
  const suspended = (await stateOf(await handoffDeps(deps))).followSnapshot({
    force: true,
  }).followSuspended;
  if (suspended) {
    lines.push("It waits until the stopped switch is finished: claudish switch claude --resume");
  }
  return lines;
}

/** One account's own maximum: the setting only; nothing of Claude Code's is read. */
async function setMaximum(
  deps: ClaudeBackendDeps,
  ref: AccountRef,
  change: AccountMaximumChange
): Promise<string[]> {
  const { setClaudeAccountMaximum } = await import("../../auth/accounts/claude-management.js");
  const { changed, lines } = setClaudeAccountMaximum(
    (await handoffDeps(deps)).configPath,
    ref.id,
    change
  );
  if (changed) {
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    getAccountRegistry().invalidate();
  }
  return lines;
}

/** `switch claude --id <T> --if-exhausted <H> --item <key>`: one JSON line, exit 0, 1 or 3. */
async function follow(deps: ClaudeBackendDeps, to: string, from: string, item: string) {
  const { runClaudeFollow } = await import("../../auth/accounts/claude-follow.js");
  const { approveBeforeSwitch } = await import("../../auth/claude-code-account-moves-sync.js");
  const handoff = await handoffDeps(deps);
  let result: Awaited<ReturnType<typeof runClaudeFollow>>;
  let grant: Awaited<ReturnType<typeof grantFor>> | undefined;
  let refusedAt = 0;
  let grantError: unknown;
  try {
    grant = await grantFor(deps, "write");
  } catch (err) {
    // When the refusal was decided, before any wait below.
    refusedAt = (handoff.now ?? Date.now)();
    grantError = err;
  }
  if (grant === undefined) {
    // Refused before the follow could start: recorded like any refused automatic switch.
    const { refuseFollowBeforeStart } = await import("../../auth/accounts/claude-follow.js");
    result = await refuseFollowBeforeStart({ from, to }, grantError, {
      state: await stateOf(handoff),
      configPath: handoff.configPath,
      at: refusedAt,
    });
  } else {
    result = await runClaudeFollow(
      { grant, from, to, item },
      {
        ...handoff,
        // The approvals run once the claim is taken: a follow that is skipped reads nothing.
        beforeSwitch: async () =>
          syncedDeps(
            handoff,
            await approveBeforeSwitch({
              prepare: async () => undefined,
              sync: (signal, deadlineAt) => syncAccountMoves(deps, signal, deadlineAt),
              run: async (_prepared, synced) => synced,
            })
          ),
      }
    );
  }
  const line = JSON.stringify(result);
  if (result.outcome === "refused" || result.outcome === "unknown") {
    throw new AccountCommandError(
      result.outcome === "refused" ? 1 : 3,
      `follow ${from} -> ${to}: ${result.outcome} (${result.reason ?? "no reason"})`,
      [line]
    );
  }
  return [line];
}

/** Whether this process is a test run: `bun test` runs a `*.test.*` file, whatever NODE_ENV says. */
function underTestRunner(): boolean {
  const main = typeof Bun !== "undefined" ? Bun.main : "";
  return process.env.NODE_ENV === "test" || /\.test\.[cm]?[jt]sx?$/u.test(main);
}

/**
 * Claude Code's global config file for this backend's environment (the handoff's, when it has one).
 * Under a test run: none without an environment handed in, and never a file in the real home
 * (the account database's home, which HOME does not change), so a test never reads or writes the user's
 * own config file.
 */
export async function claudeCodeConfigFileFor(
  deps: ClaudeBackendDeps,
  o: { realHome?: string | null } = {}
): Promise<string | null> {
  const env = deps.env ?? deps.handoff?.env;
  const testRun = underTestRunner();
  if (!env && testRun) return null;
  const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
  const path = claudeCodeGlobalConfigPath(env ?? process.env);
  if (testRun) {
    const { accountDatabaseHome } = await import("../../auth/claude-code-credentials.js");
    const { existsSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { basename, dirname } = await import("node:path");
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const inside = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
    // The account database's home: HOME may already point at a scratch folder.
    const realHome = o.realHome === undefined ? accountDatabaseHome() : o.realHome;
    if (realHome === null) return null;
    // The file a write lands in: a link's target when it exists, else the resolved folder's entry.
    const target = existsSync(path) ? real(path) : `${real(dirname(path))}/${basename(path)}`;
    if (inside(target, real(realHome))) return null;
    // A test's file lives in a temporary folder, never anywhere else.
    if (![real(tmpdir()), real("/tmp")].some((root) => inside(target, root))) return null;
  }
  return path;
}

/**
 * The follow setting and the identified Claude accounts, read now (the registry invalidated
 * first); null when the account list could not be read.
 */
async function accountMovesPool() {
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const { moveAccountsOf } = await import("../../auth/claude-code-account-moves.js");
  return () => {
    const registry = getAccountRegistry();
    registry.invalidate();
    let snapshot: ReturnType<typeof registry.snapshot>;
    try {
      snapshot = registry.snapshot("native-anthropic");
    } catch {
      return null;
    }
    if (snapshot.config.state === "failed") return null;
    const accounts = moveAccountsOf(snapshot.accounts["native-anthropic"]);
    return { follow: snapshot.settings["native-anthropic"]?.follow, accounts };
  };
}

/** What a sync read that the switch can use: the installed Claude Code's text, when it read it. */
interface SyncedMoves {
  text?: string;
  /** Where that text was read, so a facts refusal names its path. */
  path?: string;
}

/**
 * While automatic switching is on, every ordered pair of the pool's identified accounts approved in
 * Claude Code's config file (`syncApprovedAccountMoves`), so a session never stops at "This session
 * belongs to another account". Never throws: a refusal is one debug line, and Claude Code then asks.
 * Once `signal` aborts or `deadlineAt` passes (the switch is due), nothing more is read, locked or
 * written. Returns the binary text it read, so the switch's own facts check does not read the
 * binary a second time.
 */
async function syncAccountMoves(
  deps: ClaudeBackendDeps,
  signal: AbortSignal,
  deadlineAt: number
): Promise<SyncedMoves> {
  const { log } = await import("../../logger.js");
  const synced: SyncedMoves = {};
  try {
    const claudeConfig = await claudeCodeConfigFileFor(deps);
    if (claudeConfig === null || signal.aborted) return synced;
    const { syncApprovedAccountMoves } = await import(
      "../../auth/claude-code-account-moves-sync.js"
    );
    await syncApprovedAccountMoves({
      pool: await accountMovesPool(),
      configPath: claudeConfig,
      signal,
      deadlineAt,
      claudeCodeText: async (s) => {
        if (deps.handoff?.claudeCodeBinary) {
          const text = await deps.handoff.claudeCodeBinary();
          if (text !== null) synced.text = text;
          return text;
        }
        const { installedClaudeCode } = await import("../../auth/accounts/claude-import.js");
        const found = await installedClaudeCode(deps.env ?? deps.handoff?.env ?? process.env, {
          signal: s,
        });
        if (found.text !== null) {
          synced.text = found.text;
          if (found.path !== null) synced.path = found.path;
        }
        return found.text;
      },
      log: (line) => log(line),
    });
  } catch (err) {
    log(`[account-moves] skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  return synced;
}

/**
 * What the switch's dependencies gain from the sync: its facts check handed the binary text the
 * sync already read, with the path it was read from. Nothing when the sync read none, or when the
 * dependencies already name a binary.
 */
function syncedDeps(
  handoff: { claudeCodeBinary?: () => Promise<string | null> },
  synced: SyncedMoves | undefined
): { claudeCodeBinary?: () => Promise<string | null>; claudeCodePath?: string } {
  const text = synced?.text;
  if (text === undefined || handoff.claudeCodeBinary) return {};
  return {
    claudeCodeBinary: async () => text,
    ...(synced?.path !== undefined ? { claudeCodePath: synced.path } : {}),
  };
}

/** The switch's dependencies with {@link syncedDeps} added. */
function withSyncedBinary<D extends { claudeCodeBinary?: () => Promise<string | null> }>(
  handoff: D,
  synced: SyncedMoves | undefined
): D {
  return { ...handoff, ...syncedDeps(handoff, synced) };
}

async function grantFor(deps: ClaudeBackendDeps, mode: "read" | "write") {
  const grant =
    deps.grantAccess ??
    (await import("../../auth/claude-code-credentials.js")).grantClaudeCodeItemAccess;
  return grant(deps.env ?? process.env, mode);
}

async function configPath(): Promise<() => string> {
  return (await import("../../profile-config.js")).activeConfigFile;
}

/** Row management; it touches only claudish's own files, never Claude Code's item. */
async function manage(_deps: ClaudeBackendDeps, command: ClaudeManagementCommand) {
  const { ClaudeAccountManagement } = await import("../../auth/accounts/claude-management.js");
  return new ClaudeAccountManagement({ configPath: await configPath() }).run(command);
}

/**
 * `add|login claude [name]`: Claude Code's own login, run on this terminal;
 * claudish only reads Claude Code's item. No terminal is a usage error, found
 * before any grant or read.
 */
/** What the adoption after a changed-back login needs: the import's own dependencies. */
type CheckImportDeps = Omit<ClaudeImportDeps, "grant">;

/**
 * Reads Claude Code's login again after a change and fails when it no longer
 * holds the account just made active (`confirmClaudeCodeAccount`). The
 * adoption that records what it really holds runs under the same grant.
 */
async function confirmAfterChange(
  deps: ClaudeBackendDeps,
  grant: ClaudeCodeItemGrant,
  importDeps: CheckImportDeps
): Promise<void> {
  const { confirmClaudeCodeAccount } = await import("../../auth/accounts/claude-change-check.js");
  const env = importDeps.env ?? deps.env;
  const { ClaudeAccountImport } = await import("../../auth/accounts/claude-import.js");
  await confirmClaudeCodeAccount({
    grant,
    configPath: importDeps.configPath,
    ...(importDeps.state ? { state: importDeps.state } : {}),
    ...(importDeps.profile ? { profile: importDeps.profile } : {}),
    ...(env ? { env } : {}),
    adoptItem: () =>
      new ClaudeAccountImport({
        ...importDeps,
        grant,
        interactive: false,
        print: () => {},
      }).run({}),
    ...deps.check,
  });
}

/**
 * `runLogin`: the runner the dispatcher hands in for a login started from a
 * selector, which shows Claude Code's login in a dialog; a runner in
 * `deps.login` (tests) wins over it.
 */
async function harnessLogin(
  deps: ClaudeBackendDeps,
  label: string | undefined,
  runLogin?: LoginRunner
) {
  const interactive =
    deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const { ClaudeHarnessLogin, ClaudeHarnessLoginError, NEEDS_TERMINAL } = await import(
    "../../auth/accounts/claude-harness-login.js"
  );
  if (!interactive) throw new ClaudeHarnessLoginError(NEEDS_TERMINAL, 2);
  const grant = await grantFor(deps, "read").catch((err: unknown) => {
    throw new ClaudeHarnessLoginError(err instanceof Error ? err.message : String(err));
  });
  const loginDeps = {
    configPath: await configPath(),
    ...(deps.env ? { env: deps.env } : {}),
    // A login started from the selector asks nothing on the terminal: a new
    // account is named by its email, the name the question would offer.
    ...(runLogin ? { runLogin, askLabel: async (offered: string) => offered } : {}),
    ...deps.login,
  };
  const lines = await new ClaudeHarnessLogin({ grant, interactive, ...loginDeps }).run(
    label === undefined ? {} : { label }
  );
  const {
    askLabel: _askLabel,
    confirm: _confirm,
    findClaude: _findClaude,
    runLogin: _runLogin,
    warn: _warn,
    ...importDeps
  } = loginDeps;
  await confirmAfterChange(deps, grant, importDeps);
  return lines;
}

/** The adoption's dependencies a switch's carry: tests hand them in through `handoff`. */
function importDepsOf(handoff: ClaudeHandoffDeps): CheckImportDeps {
  return {
    configPath: handoff.configPath,
    ...(handoff.env ? { env: handoff.env } : {}),
    ...(handoff.state ? { state: handoff.state } : {}),
    ...(handoff.store ? { store: handoff.store } : {}),
    ...(handoff.profile ? { profile: handoff.profile } : {}),
    ...(handoff.checkFacts ? { checkFacts: handoff.checkFacts } : {}),
    ...(handoff.claudeCodeBinary ? { claudeCodeBinary: handoff.claudeCodeBinary } : {}),
    ...(handoff.gateOptions ? { gateOptions: handoff.gateOptions } : {}),
    ...(handoff.now ? { now: handoff.now } : {}),
  };
}

/**
 * Follows a login another program put into Claude Code's item. The item's
 * access token is compared with the one the held row was bound with; only when
 * they differ is the item's login adopted (`ClaudeAccountImport.adopt`, one
 * profile read): an account no row is becomes a new row Claude Code holds, a
 * registered one becomes the held row and the row held before becomes
 * claudish's. An unreadable state, an open switch, no Claude rows or any
 * failure changes nothing. Returns the line naming a row it added.
 */
async function followItemLogin(deps: ClaudeBackendDeps): Promise<string[]> {
  try {
    const handoff = await handoffDeps(deps);
    const snapshot = (await stateOf(handoff)).ownershipSnapshot({ force: true });
    if (!snapshot.readable || snapshot.handoff) return [];
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    const rows = getAccountRegistry().snapshot("native-anthropic").accounts["native-anthropic"];
    if (rows.length === 0) return [];
    const credentials = await import("../../auth/claude-code-credentials.js");
    const { CLAUDE_USAGE_DEADLINE_MS } = await import("./claude-usage-read.js");
    const grant = await grantFor(deps, "read");
    const item = await credentials.readClaudeCodeItem(
      grant,
      grant.binding,
      CLAUDE_USAGE_DEADLINE_MS
    );
    const tokens = credentials.itemTokens(item);
    if (!tokens) return [];
    const { fingerprintOf } = await import("../../auth/accounts/token-store.js");
    const { sameItemBinding } = await import("../../auth/accounts/claude-ownership.js");
    const access = fingerprintOf(tokens.access);
    const unchanged = Object.values(snapshot.accounts).some(
      (fields) =>
        fields.owner === "claude-code" &&
        fields.heldItem !== undefined &&
        sameItemBinding(fields.heldItem, grant.binding) &&
        fields.boundAccess === access
    );
    if (unchanged) return [];
    const { ClaudeAccountImport } = await import("../../auth/accounts/claude-import.js");
    const { fetchClaudeProfile } = await import("../../auth/claude-oauth.js");
    const result = await new ClaudeAccountImport({
      ...importDepsOf(handoff),
      profile:
        handoff.profile ??
        ((token) => fetchClaudeProfile(token, { timeoutMs: CLAUDE_USAGE_DEADLINE_MS })),
      grant,
      interactive: false,
      print: () => {},
    }).adopt({});
    if (!result.added) return [];
    const { printable } = await import("../../auth/accounts/types.js");
    const email = result.row.identity?.email;
    return [`Added ${email ? printable(email) : result.row.label} from Claude Code.`];
  } catch (err) {
    const { log } = await import("../../logger.js");
    log(
      `[accounts] following Claude Code's login failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }
}

/** Adopts the login Claude Code holds as a new account. */
async function adopt(deps: ClaudeBackendDeps, label: string | undefined) {
  const { ClaudeAccountImport } = await import("../../auth/accounts/claude-import.js");
  const grant = await grantFor(deps, "read");
  return new ClaudeAccountImport({ grant, configPath: await configPath() }).run(
    label === undefined ? {} : { label }
  );
}

/**
 * The account `oauthAccount` in Claude Code's config file names, read from the
 * backend's environment (the handoff's, when it has one). Under `bun test`
 * with neither, it is not read: a test never reads the user's own config file.
 */
async function claudeCodeShown(deps: ClaudeBackendDeps): Promise<ClaudeCodeShown> {
  const env = deps.env ?? deps.handoff?.env;
  if (!env && process.env.NODE_ENV === "test") return undefined;
  const { readClaudeCodeConfig, configAccountIds } = await import(
    "../../auth/claude-code-config-file.js"
  );
  const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
  const read = readClaudeCodeConfig(claudeCodeGlobalConfigPath(env ?? process.env));
  if (read.kind !== "ok" || !read.account) return null;
  const { accountUuid, organizationUuid } = configAccountIds(read.account);
  return {
    ...(accountUuid ? { accountUuid } : {}),
    ...(organizationUuid ? { organizationUuid } : {}),
  };
}

export function claudeBackend(deps: ClaudeBackendDeps = {}): AccountBackend {
  const rows = async () =>
    poolRows("native-anthropic", Date.now(), new Map(), await claudeCodeShown(deps));
  return {
    rows,
    selectorRows: async () => {
      await followItemLogin(deps);
      const now = Date.now();
      const reads = await readUsages(deps, needsUsageRead(now));
      return poolRows(
        "native-anthropic",
        Date.now(),
        unavailableOf(reads),
        await claudeCodeShown(deps)
      );
    },
    loginDecidesAccount: true,
    signIn: (target, o) =>
      translated(async () => {
        if (o.fromHarness && !("ref" in target)) return adopt(deps, target.newLabel);
        // A named row or a new name alike: Claude Code's own login, then read.
        return harnessLogin(deps, "ref" in target ? undefined : target.newLabel, o.runLogin);
      }),
    edit: (ref, change) =>
      translated(() =>
        "enable" in change
          ? manage(deps, { verb: "enable", id: ref.id })
          : manage(deps, { verb: "rename", id: ref.id, newLabel: change.rename })
      ),
    remove: (ref: AccountRef | undefined, o) => {
      if (!ref) throw new Error("names no Claude account.");
      return translated(() =>
        o.disable
          ? manage(deps, { verb: "disable", id: ref.id })
          : manage(deps, { verb: "remove", id: ref.id, yes: o.yes })
      );
    },
    switchTo: (ref, o) =>
      translated(async () => {
        if (o.ifExhausted !== undefined) {
          return follow(deps, ref.id, o.ifExhausted, o.item ?? "");
        }
        const { approveBeforeSwitch } = await import(
          "../../auth/claude-code-account-moves-sync.js"
        );
        return approveBeforeSwitch({
          // Claude Code's current login adopted first, so its pairs are written at this switch.
          prepare: () => followItemLogin(deps),
          sync: (signal, deadlineAt) => syncAccountMoves(deps, signal, deadlineAt),
          run: async (added, synced) => {
            const { runClaudeHandoff } = await import("../../auth/accounts/claude-handoff.js");
            const handoff = withSyncedBinary(await handoffDeps(deps), synced);
            const grant = await grantFor(deps, "write");
            const lines = await suspendOnUnknown(
              handoff,
              () => runClaudeHandoff({ to: { id: ref.id, yes: o.yes }, grant, deps: handoff }),
              { plain: true }
            );
            await confirmAfterChange(deps, grant, importDepsOf(handoff));
            return [...added, ...lines];
          },
        });
      }),
    setFollow: (value) => setFollow(deps, value),
    setMaximum: (ref, change) => translated(() => setMaximum(deps, ref, change)),
    resume: () =>
      translated(async () => {
        const { resumeClaudeHandoff } = await import("../../auth/accounts/claude-handoff.js");
        const handoff = await handoffDeps(deps);
        const lines = await suspendOnUnknown(handoff, async () =>
          resumeClaudeHandoff({ grant: await grantFor(deps, "write"), deps: handoff })
        );
        const { clearFollowSuspension } = await import("../../auth/accounts/claude-follow.js");
        try {
          const cleared = await clearFollowSuspension(await stateOf(handoff));
          return cleared ? [...lines, "Automatic switching is on again."] : lines;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return [...lines, `Automatic switching stays off: ${reason}`];
        }
      }),
    usage: async (ref, o) => {
      if (o.refresh) await refreshPoolCaches();
      // The overview reads only what is stored; a named provider reads its usage.
      const added = o.overview ? [] : await followItemLogin(deps);
      const now = Date.now();
      const stale = needsUsageRead(now);
      const reads = o.overview
        ? new Map()
        : await readUsages(deps, (row) => (!ref || row.ref.id === ref.id) && stale(row));
      const output = poolUsage("native-anthropic", ref, {
        json: o.json,
        verbose: o.verbose === true,
        unavailable: unavailableOf(reads),
        shown: await claudeCodeShown(deps),
      });
      const shown = await withFollow(output, rows, o.verbose === true);
      return Array.isArray(shown) ? [...added, ...shown] : shown;
    },
    stats: (ref, o) => poolStats("native-anthropic", ref, o),
  };
}
