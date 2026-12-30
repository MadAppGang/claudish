/**
 * The Claude pool behind the account verbs: adoption of Claude Code's login,
 * row management, and the switch of Claude Code's login.
 *
 * This module is the one place a grant to Claude Code's login item is made
 * (`grantClaudeCodeItemAccess`). Only the verbs that read the item (adoption,
 * add, login) get a read grant, and only `switch` gets a write grant, so a
 * refused grant never blocks a row verb.
 */

import type { AllowanceReport } from "../../auth/accounts/allowance-report-schema.js";
import {
  BACKGROUND_FORECAST_MS,
  FORECAST_HORIZON_MS,
  readLatestForecast,
  runBackgroundForecast,
  writeLatestForecast,
} from "../../auth/accounts/background-forecast.js";
import type { ClaudeChangeCheckDeps } from "../../auth/accounts/claude-change-check.js";
import type { Thresholds } from "../../auth/accounts/claude-follow-trigger.js";
import type {
  FollowResult,
  LiveFollowFacts,
  LiveFollowStep,
} from "../../auth/accounts/claude-follow.js";
import type { ClaudeHandoffDeps } from "../../auth/accounts/claude-handoff.js";
import type { ClaudeHarnessLoginDeps } from "../../auth/accounts/claude-harness-login.js";
import type { ClaudeImportDeps } from "../../auth/accounts/claude-import.js";
import type {
  ClaudeManagementCommand,
  SwitchAtChange,
} from "../../auth/accounts/claude-management.js";
import { poolSwitchAtFor } from "../../auth/accounts/policy.js";
import type { AccountDescription } from "../../auth/accounts/pool.js";
import type { FollowRefusal } from "../../auth/accounts/state-store.js";
import type { SwitchAlert } from "../../auth/accounts/switch-alert.js";
import {
  type AccountMaximumChange,
  printable,
  switchAtPercent,
} from "../../auth/accounts/types.js";
import type { ClaudeCodeItemGrant } from "../../auth/claude-code-credentials.js";
import type {
  AccountBackend,
  AccountRef,
  AccountRow,
  LiveAccounts,
  LiveFollowState,
  LivePanel,
  LiveRefresh,
  LoginRunner,
  ScreenSwitcher,
  SignedInAccount,
} from "../backend.js";
import { AccountCommandError, withLines } from "../errors.js";
import { NEXT_STATUS } from "../views/account-table.js";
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
  readUsage?: (
    pick: (row: AccountDescription) => boolean,
    /** Called as each account's reading is answered, for the live view's progress. */
    onRead?: () => void
  ) => Promise<UsageReads>;
  /**
   * Replaces the live view's automatic switch from H to T (the in-process
   * `runClaudeFollow` under a write grant); tests hand in its result.
   */
  liveFollow?: (from: string, to: string) => Promise<FollowResult>;
  /**
   * Replaces the Claude pool's allowance report the auto-switch screen draws
   * (`AllowanceService.report`); tests hand in a fixed report.
   */
  allowanceReport?: () => Promise<AllowanceReport>;
}

type UsageReads = Map<string, ClaudeRowUsage>;

/** A reading this recent is shown as it is; an older one, or none, is read again. */
const FRESH_USAGE_MS = 5 * 60_000;

/** How often the live switch view refreshes: no faster than one follow per minute allows. */
export const LIVE_REFRESH_MS = 60_000;
/** A reading this recent is not read again by the live view, so each row reads once a tick. */
export const LIVE_USAGE_FRESH_MS = 50_000;

/**
 * The rows to read: a stored reading missing, older than `freshMs` or past a
 * reset, or a row with no plan name or organization name saved, whose read
 * also reads the profile that fills them.
 */
function needsUsageRead(
  now: number,
  freshMs: number = FRESH_USAGE_MS
): (row: AccountDescription) => boolean {
  return (row) => {
    const identity = row.record.identity;
    if (!identity.planName || !identity.orgName) return true;
    const usage = row.state.usage;
    if (!usage || now - usage.observedAt > freshMs) return true;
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
/** How many accounts a usage read with `pick` covers; 0 when the pool cannot be described. */
async function usageReadCount(pick: (row: AccountDescription) => boolean): Promise<number> {
  try {
    const { getAccountPool } = await import("../../auth/accounts/pool.js");
    return getAccountPool("native-anthropic").describe().accounts.filter(pick).length;
  } catch {
    return 0;
  }
}

async function readUsages(
  deps: ClaudeBackendDeps,
  pick: (row: AccountDescription) => boolean,
  onRead?: () => void
): Promise<UsageReads> {
  if (deps.readUsage) return deps.readUsage(pick, onRead);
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
    record: (ref, usage) =>
      pool.report(ref, { kind: "usage", usage }).finally(() => {
        onRead?.();
      }),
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
  const { followJson, followLines, followWordsOf } = await import("../views/follow-view.js");
  const snapshot = getStateStore().followSnapshot({ force: false });
  let list: AccountRow[];
  let setting: "on" | "off" | undefined;
  let shared: Thresholds;
  try {
    list = await rows();
    const entry = getAccountRegistry().snapshot("native-anthropic").settings["native-anthropic"];
    setting = entry?.follow;
    shared = await sharedThresholds();
  } catch {
    return output;
  }
  if (!snapshot.readable) return output;
  const { readable: _readable, ...state } = snapshot;
  const context = { setting, accounts: list.length };
  if (!Array.isArray(output)) return { ...output, follow: followJson(state, context) };
  return [
    ...output,
    ...followLines(state, { ...context, ...followWordsOf(list, poolPercents(shared)), verbose }),
  ];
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

/** The Claude pool's switch-at values as configured: explicit ones only. */
async function sharedThresholds(): Promise<Thresholds> {
  const { sharedThresholdsOf } = await import("../../auth/accounts/switch-rule.js");
  return sharedThresholdsOf("native-anthropic");
}

/** The switch-at for all accounts set explicitly, in percent by window slot. */
function poolPercents(shared: Thresholds): Partial<Record<"5h" | "7d", number>> {
  const out: Partial<Record<"5h" | "7d", number>> = {};
  for (const slot of ["5h", "7d"] as const) {
    const value = poolSwitchAtFor(slot, shared);
    if (value !== undefined) out[slot] = switchAtPercent(value);
  }
  return out;
}

/** The switch-at for all accounts: the setting only; nothing of Claude Code's is read. */
async function setSwitchAt(deps: ClaudeBackendDeps, change: SwitchAtChange): Promise<string[]> {
  const { setClaudeSwitchAt } = await import("../../auth/accounts/claude-management.js");
  const { changed, lines } = setClaudeSwitchAt((await handoffDeps(deps)).configPath, change);
  if (changed) {
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    getAccountRegistry().invalidate();
  }
  return lines;
}

/**
 * The pinned priority order (account ids, highest first), or the measured order again (null): the
 * account list's `priority` only; nothing of Claude Code's is read.
 */
async function setPriority(deps: ClaudeBackendDeps, order: string[] | null): Promise<string[]> {
  const { setClaudePriority } = await import("../../auth/accounts/priority.js");
  const { changed, lines } = setClaudePriority((await handoffDeps(deps)).configPath, order);
  if (changed) {
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    getAccountRegistry().invalidate();
  }
  return lines;
}

/** One account's own switch-at: the setting only; nothing of Claude Code's is read. */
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
  // Claude Code's current login first, as every reader of the item does: a /login, or a refreshed
  // login Claude Code wrote back, becomes the held row before anything is decided. It never
  // throws: an item that cannot be read leaves the state as it is, with one debug line.
  await followItemLogin(deps);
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
          approveBeforeSwitch({
            prepare: async () => undefined,
            sync: (signal, deadlineAt) => syncAccountMoves(deps, signal, deadlineAt),
            run: async () => ({}),
          }),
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

/**
 * While automatic switching is on, every ordered pair of the pool's identified accounts approved in
 * Claude Code's config file (`syncApprovedAccountMoves`), so a session never stops at "This session
 * belongs to another account". Never throws: a refusal is one debug line, and Claude Code then asks.
 * Once `signal` aborts or `deadlineAt` passes (the switch is due), nothing more is read, locked or
 * written.
 */
async function syncAccountMoves(
  deps: ClaudeBackendDeps,
  signal: AbortSignal,
  deadlineAt: number
): Promise<void> {
  const { log } = await import("../../logger.js");
  try {
    const claudeConfig = await claudeCodeConfigFileFor(deps);
    if (claudeConfig === null || signal.aborted) return;
    const { syncApprovedAccountMoves } = await import(
      "../../auth/claude-code-account-moves-sync.js"
    );
    await syncApprovedAccountMoves({
      pool: await accountMovesPool(),
      configPath: claudeConfig,
      signal,
      deadlineAt,
      log: (line) => log(line),
    });
  } catch (err) {
    log(`[account-moves] skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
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
 * `deps.login` (tests) wins over it. `onAccount`: called with the account the
 * login reached, only once the check after the login passed. In the dialog the
 * login's warnings are returned before its own line, or kept on its error: a
 * line on stderr would be painted over.
 */
async function harnessLogin(
  deps: ClaudeBackendDeps,
  label: string | undefined,
  o: {
    runLogin?: LoginRunner;
    note?: string;
    onAccount?: (account: SignedInAccount) => void;
  }
) {
  const { runLogin, note } = o;
  const interactive =
    deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const { ClaudeHarnessLogin, ClaudeHarnessLoginError, NEEDS_TERMINAL } = await import(
    "../../auth/accounts/claude-harness-login.js"
  );
  if (!interactive) throw new ClaudeHarnessLoginError(NEEDS_TERMINAL, 2);
  const grant = await grantFor(deps, "read").catch((err: unknown) => {
    throw new ClaudeHarnessLoginError(err instanceof Error ? err.message : String(err));
  });
  const warned: string[] = [];
  const loginDeps = {
    configPath: await configPath(),
    ...(deps.env ? { env: deps.env } : {}),
    // A login started from the selector asks nothing on the terminal: a new
    // account gets a free name derived from its email.
    ...(runLogin
      ? {
          runLogin,
          askLabel: async () => undefined,
          warn: (line: string) => {
            warned.push(line);
          },
        }
      : {}),
    ...deps.login,
  };
  const saved: SignedInAccount[] = [];
  const login = new ClaudeHarnessLogin({ grant, interactive, ...loginDeps });
  const {
    askLabel: _askLabel,
    confirm: _confirm,
    findClaude: _findClaude,
    runLogin: _runLogin,
    warn: _warn,
    ...importDeps
  } = loginDeps;
  const lines = await translated(async () => {
    const own = await login.run({
      ...(label === undefined ? {} : { label }),
      ...(note === undefined ? {} : { note }),
      onAccount: ({ row, added, rejected }) => {
        const { email, orgName } = row.identity ?? {};
        saved.push({
          id: row.id,
          label: printable(row.label),
          ...(email ? { email: printable(email) } : {}),
          ...(orgName ? { orgName: printable(orgName) } : {}),
          added,
          ...(rejected ? { rejected } : {}),
        });
      },
    });
    await confirmAfterChange(deps, grant, importDeps);
    return own;
  }).catch((err: unknown): never => {
    throw withLines(err, warned);
  });
  for (const account of saved) o.onAccount?.(account);
  return [...warned, ...lines];
}

/** The adoption's dependencies a switch's carry: tests hand them in through `handoff`. */
function importDepsOf(handoff: ClaudeHandoffDeps): CheckImportDeps {
  return {
    configPath: handoff.configPath,
    ...(handoff.env ? { env: handoff.env } : {}),
    ...(handoff.state ? { state: handoff.state } : {}),
    ...(handoff.store ? { store: handoff.store } : {}),
    ...(handoff.profile ? { profile: handoff.profile } : {}),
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
 * claudish's. An unreadable state, an open switch or any failure changes
 * nothing; so do no Claude rows, unless `first`: the selector and the
 * auto-switch screen, opened in a terminal, register the item's login as the
 * first row, asking the owned-accounts notice there when it is not accepted.
 * Returns the line naming a row it added.
 *
 * Each read of the item is also an observation for the ledger
 * (`recordItemLogin`, cause `read`): the row the item's login is, or none when
 * it is a login claudish does not know.
 */
async function followItemLogin(
  deps: ClaudeBackendDeps,
  o: { first?: boolean } = {}
): Promise<string[]> {
  try {
    const handoff = await handoffDeps(deps);
    const snapshot = (await stateOf(handoff)).ownershipSnapshot({ force: true });
    if (!snapshot.readable || snapshot.handoff) return [];
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    const rows = getAccountRegistry().snapshot("native-anthropic").accounts["native-anthropic"];
    if (rows.length === 0 && !o.first) return [];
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
    const { recordItemLogin } = await import("../../auth/accounts/harness-usage/item-login.js");
    const observe = (accountId: string | null) =>
      recordItemLogin({
        binding: grant.binding,
        accountId,
        cause: "read",
        ...(deps.env ? { env: deps.env } : {}),
      });
    const unchanged = Object.entries(snapshot.accounts).find(
      ([, fields]) =>
        fields.owner === "claude-code" &&
        fields.heldItem !== undefined &&
        sameItemBinding(fields.heldItem, grant.binding) &&
        fields.boundAccess === access
    );
    if (unchanged) {
      const held = rows.find((row) => row.id === unchanged[0]);
      observe(held ? held.id : null);
      // Claude Code refreshes this login, so claudish learns when it ends only here.
      const store = await stateOf(handoff);
      const ref = {
        provider: "native-anthropic" as const,
        id: unchanged[0],
        label: held?.label ?? "",
      };
      if (held && store.noteLoginEnds(ref, item?.oauth?.refreshTokenExpiresAt)) {
        await store.flush();
      }
      return [];
    }
    // The row held in this item before: a login for another account is one Claude Code got by
    // itself (its own /login), the user's pick; the same account's refreshed login is not.
    const heldBefore = Object.entries(snapshot.accounts).find(
      ([, fields]) =>
        fields.owner === "claude-code" &&
        fields.heldItem !== undefined &&
        sameItemBinding(fields.heldItem, grant.binding)
    )?.[0];
    const { ClaudeAccountImport } = await import("../../auth/accounts/claude-import.js");
    const { fetchClaudeProfile } = await import("../../auth/claude-oauth.js");
    const result = await new ClaudeAccountImport({
      ...importDepsOf(handoff),
      profile:
        handoff.profile ??
        ((token) => fetchClaudeProfile(token, { timeoutMs: CLAUDE_USAGE_DEADLINE_MS })),
      grant,
      interactive: rows.length === 0,
      ...(handoff.confirm ? { confirm: handoff.confirm } : {}),
      print: () => {},
    })
      .adopt({})
      .catch((err: unknown) => {
        observe(null);
        throw err;
      });
    observe(result.row.id);
    if (result.row.id !== heldBefore) {
      const { recordManualPick } = await import("../../auth/accounts/manual-pick.js");
      await recordManualPick(await stateOf(handoff), result.row.id, (handoff.now ?? Date.now)());
    }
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The binding of Claude Code's item this process reaches; null when no grant is given. */
async function itemBinding(deps: ClaudeBackendDeps) {
  try {
    return (await grantFor(deps, "read")).binding;
  } catch {
    return null;
  }
}

/**
 * The live view's follow facts as they are now: the pool (throws when the
 * account list is unreadable), the follow setting, the pool's switch-at as
 * configured, the follow state forced, and the one row Claude Code holds in
 * this process's item. The candidates are `followCandidatesOf`, the mapping
 * the MCP render's switching rule uses too.
 */
async function readLiveFollow(
  deps: ClaudeBackendDeps,
  now: number
): Promise<
  LiveFollowFacts & {
    rows: AccountDescription[];
    realSwitch?: RealSwitch;
    refusal?: FollowRefusal;
  }
> {
  const { getAccountPool } = await import("../../auth/accounts/pool.js");
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const { getAllowanceService } = await import("../../auth/accounts/allowance-service.js");
  const { stickyAccountOf } = await import("../../auth/accounts/sticky-account.js");
  const { followCandidatesOf, nextFollowTarget, spentFactsOfRow } = await import(
    "../../auth/accounts/claude-follow.js"
  );
  const { sameItemBinding } = await import("../../auth/accounts/claude-ownership.js");
  const pool = getAccountPool("native-anthropic").describe();
  const setting =
    getAccountRegistry().snapshot("native-anthropic").settings["native-anthropic"]?.follow;
  const store = await stateOf(await handoffDeps(deps));
  const snapshot = store.followSnapshot({ force: true });
  const binding = snapshot.readable ? await itemBinding(deps) : null;
  const held = binding
    ? pool.accounts.filter(
        (row) => row.holder?.kind === "claude-code" && sameItemBinding(row.holder.item, binding)
      )
    : [];
  const heldRow = held.length === 1 ? held[0] : undefined;
  const heldFacts = heldRow ? { id: heldRow.ref.id, ...spentFactsOfRow(heldRow) } : null;
  const shared = await sharedThresholds();
  const refusal = snapshot.followRefusals?.at(-1);
  return {
    now,
    setting,
    ...(refusal ? { refusal } : {}),
    accounts: pool.accounts.length,
    suspended: snapshot.followSuspended !== undefined,
    manualPick: snapshot.manualPick?.id ?? null,
    ...(snapshot.lastFollow ? { lastFollowAt: snapshot.lastFollow.at } : {}),
    ...(snapshot.lastFollow?.outcome === "switched"
      ? { realSwitch: { to: snapshot.lastFollow.to, at: snapshot.lastFollow.at } }
      : {}),
    held: heldFacts,
    shared,
    target: nextFollowTarget(
      followCandidatesOf(pool.accounts),
      heldFacts?.id ?? null,
      now,
      shared,
      pool.priority,
      // The sticky account as the proxy keeps it: a stale active one gives way to the held one.
      stickyAccountOf({
        active: pool.accounts.find((row) => row.isActive)?.ref.id ?? null,
        activeAt: store.read().state.providers["native-anthropic"]?.activeAt ?? null,
        spending: null,
        held: heldFacts?.id ?? null,
        now,
      }),
      (options) => getAllowanceService().followRanker("native-anthropic", options)
    ),
    // Where the rule wants the login now, the held account kept: a higher account that can
    // serve again is priority fill's one return.
    wanted: heldFacts
      ? nextFollowTarget(
          followCandidatesOf(pool.accounts),
          heldFacts.id,
          now,
          shared,
          pool.priority,
          heldFacts.id,
          undefined,
          true
        )
      : null,
    rows: pool.accounts,
  };
}

/** The panel's report built now in this process (`AllowanceService.report`, off any request path). */
async function buildPanelReport(deps: ClaudeBackendDeps): Promise<AllowanceReport> {
  return deps.allowanceReport
    ? deps.allowanceReport()
    : (await import("../../auth/accounts/allowance-service.js"))
        .getAllowanceService()
        .report("native-anthropic", FORECAST_HORIZON_MS);
}

/**
 * The auto-switch screen's panel: the Claude pool's allowance report drawn as
 * `viewOfReport`'s view, its next account the follow's own target and its
 * switch-at values the pool's and each account's own. The report is the latest
 * forecast (`background-forecast.ts`) while it is recent enough, else, or when
 * `fresh`, one built here and written as the latest. A report that fails says why.
 */
async function livePanel(
  deps: ClaudeBackendDeps,
  facts: LiveFollowFacts & { rows: AccountDescription[]; realSwitch?: RealSwitch },
  o: { fresh?: boolean } = {}
): Promise<LivePanel> {
  try {
    const env = deps.env ?? process.env;
    const latest = o.fresh ? null : readLatestForecast(env, Date.now());
    let report: AllowanceReport;
    let computedAt: number;
    if (latest) {
      report = latest.report;
      computedAt = latest.computedAt;
    } else {
      computedAt = Date.now();
      report = await buildPanelReport(deps);
      writeLatestForecast({ computedAt, report }, env);
    }
    const { autoSwitchViewOf, viewAccountIds } = await import("../views/auto-switch-view.js");
    const { switchAtOptionsOf, withSwitchAtScale } = await import(
      "../../auth/accounts/switch-at-view.js"
    );
    const switchAt = switchAtOptionsOf(
      facts.shared ?? {},
      facts.rows.map((row) => ({
        id: row.ref.id,
        ...(row.record.maxUsageByWindow ? { maxUsageByWindow: row.record.maxUsageByWindow } : {}),
      }))
    );
    // The switch-at facts come from the switching rule; the panel only draws them.
    const view = withSwitchAtScale(
      autoSwitchViewOf(report, { nextAccountId: facts.held ? facts.target : null, switchAt })
    );
    // The ids in the view's order: the priority order when the report sends one.
    const ids = viewAccountIds(report, view);
    // The last real switch: after the report was built, it is the current state, not the forecast's.
    const real = facts.realSwitch;
    const realNumber = real ? view.accounts[ids.indexOf(real.to)]?.number : undefined;
    if (real && realNumber !== undefined) view.realSwitch = { account: realNumber, at: real.at };
    return { kind: "view", view, ids, computedAt };
  } catch (err) {
    return { kind: "failed", reason: errorText(err) };
  }
}

/** The last automatic switch that went through: the account it moved Claude Code's login to. */
type RealSwitch = { to: string; at: number };

/**
 * The alert the facts call for. `refused`: a refusal this process just had, for the case where
 * the state file did not take its record.
 */
async function alertOf(
  facts: Awaited<ReturnType<typeof readLiveFollow>>,
  refused?: FollowRefusal
): Promise<SwitchAlert | null> {
  const { switchAlertOf } = await import("../../auth/accounts/switch-alert.js");
  const { printable } = await import("../../auth/accounts/types.js");
  const refusal = facts.refusal ?? refused;
  return switchAlertOf({
    follow: facts,
    ...(refusal ? { refusal } : {}),
    nameOf: (id) => {
      const row = facts.rows.find((r) => r.ref.id === id);
      if (!row) return undefined;
      const email = row.record.identity.email;
      return email ? printable(email) : row.ref.label;
    },
  });
}

/**
 * The alert for this process's Claude Code login as the files say it now; null when switching
 * works or is not needed. Reads no usage, switches nothing. A running session polls it.
 */
export async function currentSwitchAlert(): Promise<SwitchAlert | null> {
  return alertOf(await readLiveFollow({}, Date.now()));
}

/** Automatic switching as the view shows it. */
function liveFollowStateOf(facts: Pick<LiveFollowFacts, "setting" | "accounts" | "suspended">) {
  const state: LiveFollowState =
    facts.accounts < 2
      ? "single"
      : facts.suspended
        ? "stopped"
        : facts.setting === "off"
          ? "off"
          : "on";
  return state;
}

/**
 * The view's switch: `runClaudeFollow` in this process, under a write grant,
 * the same function the proxy's follow child runs. Never throws.
 */
async function followInProcess(
  deps: ClaudeBackendDeps,
  from: string,
  to: string
): Promise<FollowResult> {
  try {
    if (deps.liveFollow) return await deps.liveFollow(from, to);
    const { runClaudeFollow, itemBindingKey } = await import(
      "../../auth/accounts/claude-follow.js"
    );
    const grant = await grantFor(deps, "write");
    const { approveBeforeSwitch } = await import("../../auth/claude-code-account-moves-sync.js");
    const handoff = await handoffDeps(deps);
    // As every other switch: Claude Code's account moves approved once the claim is taken.
    return await runClaudeFollow(
      { grant, from, to, item: itemBindingKey(grant.binding) },
      {
        ...handoff,
        beforeSwitch: async () =>
          approveBeforeSwitch({
            prepare: async () => undefined,
            sync: (signal, deadlineAt) => syncAccountMoves(deps, signal, deadlineAt),
            run: async () => ({}),
          }),
      }
    );
  } catch (err) {
    return { outcome: "refused", from, to, reason: errorText(err) };
  }
}

/**
 * The live switch view's source (`LiveAccounts`). Each refresh, in order:
 * adopts a login another program put into Claude Code's item, reads the usage
 * of every row whose reading is older than {@link LIVE_USAGE_FRESH_MS} (the
 * selector's own read, its grants and owner rule unchanged), decides with
 * `liveFollowStep`, runs the switch in this process when it says so, and
 * returns the rows with the `next` mark.
 *
 * One refresh runs at a time. A refused switch waits as the proxy's trigger
 * does (`FOLLOW_REFUSED_BACKOFF_MS`, doubling to the cap), and its line is
 * shown once until its reason changes.
 */
/**
 * Switch Claude Code's login to account `id` now, through this process's own write grant on the
 * item (the handoff): what `switch claude <account>` and the selector's ⏎ run.
 */
async function switchNow(deps: ClaudeBackendDeps, id: string, yes: boolean): Promise<string[]> {
  const { approveBeforeSwitch } = await import("../../auth/claude-code-account-moves-sync.js");
  return approveBeforeSwitch({
    // Claude Code's current login adopted first, so its pairs are written at this switch.
    prepare: () => followItemLogin(deps),
    sync: (signal, deadlineAt) => syncAccountMoves(deps, signal, deadlineAt),
    run: async (added) => {
      const { runClaudeHandoff } = await import("../../auth/accounts/claude-handoff.js");
      const handoff = await handoffDeps(deps);
      // One switcher for every session: while another session owns the switching, this one does
      // not switch behind it.
      const { otherSwitcher, realProcessIdentity } = await import(
        "../../auth/accounts/switcher.js"
      );
      const owner = otherSwitcher(
        await stateOf(handoff),
        (handoff.now ?? Date.now)(),
        realProcessIdentity,
        process.pid,
        process.ppid
      );
      if (owner) {
        const asked = await askSwitcher(handoff, id);
        if (asked !== null) return [...added, ...asked];
      }
      const grant = await grantFor(deps, "write");
      // The account Claude Code's item holds before the switch: the `from` of a real switch.
      const holderOfItem = async (): Promise<string | null> => {
        const { sameItemBinding } = await import("../../auth/accounts/claude-ownership.js");
        const snapshot = (await stateOf(handoff)).ownershipSnapshot({ force: true });
        if (!snapshot.readable) return null;
        const held = Object.entries(snapshot.accounts).find(
          ([, f]) =>
            f.owner === "claude-code" &&
            f.heldItem !== undefined &&
            sameItemBinding(f.heldItem, grant.binding)
        );
        return held?.[0] ?? null;
      };
      const from = await holderOfItem();
      const lines = await suspendOnUnknown(
        handoff,
        () => runClaudeHandoff({ to: { id, yes }, grant, deps: handoff }),
        { plain: true }
      );
      // An outcome only for a real switch: the item now holds `id` and held another before (not
      // a cancelled handoff, nor a target that was already Claude Code's).
      if (from !== id && (await holderOfItem()) === id) {
        const { recordSwitchOutcome } = await import(
          "../../auth/accounts/forecast-history-record.js"
        );
        await recordSwitchOutcome({
          at: (handoff.now ?? Date.now)(),
          from,
          to: id,
          kind: "manual",
          expected: null,
          env: handoff.env ?? process.env,
        });
      }
      await confirmAfterChange(deps, grant, importDepsOf(handoff));
      return [...added, ...lines];
    },
  });
}

/** How often a switch asked of another session reads that session's answer. */
const ASKED_SWITCH_POLL_MS = 1_000;

/**
 * Ask the session that switches for every session to switch Claude Code's login to `id`, and
 * wait for its answer, as the auto-switch screen does. Null when no other session switches by
 * the time the request is written: the caller then switches here. Every answer other than done
 * is an error, with the switching session's reason.
 */
async function askSwitcher(handoff: ClaudeHandoffDeps, id: string): Promise<string[] | null> {
  const { requestOutcomeOf, requestSwitch, sessionNameOf, SWITCH_REQUEST_TTL_MS } = await import(
    "../../auth/accounts/switcher.js"
  );
  const state = await stateOf(handoff);
  const now = handoff.now ?? Date.now;
  const asked = await requestSwitch({
    kind: "use",
    accountId: id,
    session: sessionNameOf(),
    state,
  });
  if (asked.kind === "run-here") return null;
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  const row = getAccountRegistry()
    .snapshot("native-anthropic")
    .accounts["native-anthropic"]?.find((r) => r.id === id);
  const name = row?.label ?? id;
  const owner = asked.owner.session;
  const until = now() + SWITCH_REQUEST_TTL_MS;
  while (now() < until) {
    await new Promise((resolve) => setTimeout(resolve, ASKED_SWITCH_POLL_MS));
    const answer = requestOutcomeOf(asked.id, state);
    if (answer === null) continue;
    if (answer.outcome === "done") return [`${owner} switched to ${name}.`];
    const why = answer.reason ? `: ${answer.reason}` : ".";
    throw new AccountCommandError(
      answer.outcome === "unknown" ? 3 : 1,
      `${owner} did not switch to ${name}${why}`
    );
  }
  throw new AccountCommandError(1, `${owner} did not answer the switch to ${name}.`);
}

/**
 * The auto-switch screen's side of the one switcher (`auth/accounts/switcher.ts`): a
 * `Switcher` of kind `autoswitch` whose executor runs a `use` through this process's own grant
 * ({@link switchNow}) and automatic switching on or off through {@link setFollow}; requests to
 * another owner go through `requestSwitch`, answers through `requestOutcomeOf`.
 */
/**
 * The auto-switch screen's side of the one switcher. `o` reaches the Switcher's options for tests
 * (a scratch state file, a process identity); production passes nothing.
 */
export function screenSwitcher(
  deps: ClaudeBackendDeps,
  o: Pick<
    import("../../auth/accounts/switcher.js").SwitcherOptions,
    "state" | "now" | "ident" | "pid" | "timers"
  > = {}
): ScreenSwitcher {
  let sw: import("../../auth/accounts/switcher.js").Switcher | null = null;
  let session: string | null = null;
  const mod = () => import("../../auth/accounts/switcher.js");
  const nameOfSession = async () => {
    session ??= (await mod()).sessionNameOf();
    return session;
  };
  return {
    async claim({ requests = true } = {}) {
      const { Switcher } = await mod();
      sw ??= new Switcher({
        ...o,
        kind: "autoswitch",
        session: await nameOfSession(),
        // The latest forecast every few minutes, for this screen and every other one.
        background: {
          everyMs: BACKGROUND_FORECAST_MS,
          run: async () => {
            const { getAllowanceService } = await import(
              "../../auth/accounts/allowance-service.js"
            );
            await runBackgroundForecast({
              env: deps.env ?? process.env,
              idle: () => getAllowanceService().idle(),
              report: () => buildPanelReport(deps),
            });
          },
        },
        execute: async (request) => {
          try {
            if (request.kind === "use") {
              if (request.accountId === undefined)
                return { outcome: "refused", reason: "the request names no account" };
              await translated(() => switchNow(deps, request.accountId as string, true));
            } else await setFollow(deps, request.kind === "follow-on" ? "on" : "off");
            return { outcome: "done" };
          } catch (err) {
            // Exit 3: the switch's outcome is unknown and needs `--resume`; never a plain refusal.
            const unknown = err instanceof AccountCommandError && err.exitCode === 3;
            return { outcome: unknown ? "unknown" : "refused", reason: errorText(err) };
          }
        },
      });
      const claiming = sw;
      await claiming.pauseRequests(!requests);
      return claiming.claim();
    },
    async stop() {
      // A stopped Switcher never claims again; the next claim builds a new one.
      const held = sw;
      sw = null;
      await held?.stop();
    },
    async request(kind, accountId) {
      const { requestSwitch } = await mod();
      // The same state, clock and process identity the switcher was built with.
      const asked = await requestSwitch({
        kind,
        ...(accountId === undefined ? {} : { accountId }),
        session: await nameOfSession(),
        ...(o.state ? { state: o.state } : {}),
        ...(o.now ? { now: o.now } : {}),
        ...(o.ident ? { ident: o.ident } : {}),
        ...(o.pid !== undefined ? { pid: o.pid } : {}),
      });
      return asked.kind === "queued"
        ? { kind: "queued", id: asked.id, owner: asked.owner.session }
        : { kind: "run-here" };
    },
    async outcome(id) {
      const found = (await mod()).requestOutcomeOf(id, ...(o.state ? [o.state] : []));
      return found === null
        ? null
        : { outcome: found.outcome, ...(found.reason ? { reason: found.reason } : {}) };
    },
  };
}

function liveAccounts(deps: ClaudeBackendDeps): LiveAccounts {
  const pending: string[] = [];
  let inFlight: Promise<LiveRefresh> | null = null;
  // The step the refresh in flight is at, for a screen waiting on it; null between refreshes.
  let phase: string | null = null;
  // The early forecast's report, once started: the full refresh builds its own only after it, so
  // the two reports never run at once. Only the first panel refresh is answered early.
  let earlyReport: Promise<unknown> | null = null;
  let earlyServed = false;
  // The current refresh's adoption of Claude Code's login: the early answer and the full refresh
  // both read only after it, so no frame draws a holder the item no longer names.
  let adoption: Promise<void> = Promise.resolve();
  // A change the screen runs while it stays open: no automatic switch starts beside it.
  let actingOn: Promise<unknown> | null = null;
  // A fresh forecast was asked for: the next panel built is one, not the latest stored.
  let wantFresh = false;
  // The switches seen: the account Claude Code's login held and the follow state's last switch,
  // as the last read saw them, and a change of the held account seen here (a switch by hand, or
  // one no follow recorded), with when it was seen.
  let seenHeld: string | null | undefined;
  let seenFollowAt: number | undefined;
  let heldChange: RealSwitch | undefined;
  /** Records what `facts` say; true when a switch happened since the last read. */
  const noteSwitches = (facts: Awaited<ReturnType<typeof readLiveFollow>>): boolean => {
    let changed = false;
    const held = facts.held?.id ?? null;
    if (seenHeld !== undefined && held !== null && held !== seenHeld) {
      heldChange = { to: held, at: Date.now() };
      changed = true;
    }
    if (held !== null || seenHeld === undefined) seenHeld = held;
    const followAt = facts.realSwitch?.at;
    if (followAt !== undefined) {
      if (seenFollowAt !== undefined && followAt > seenFollowAt) changed = true;
      seenFollowAt = Math.max(seenFollowAt ?? followAt, followAt);
    } else if (seenFollowAt === undefined) seenFollowAt = 0;
    if (changed) wantFresh = true;
    return changed;
  };
  /** `facts` with the latest real switch: the follow state's, or a held change seen here. */
  const withSeenSwitch = (
    facts: Awaited<ReturnType<typeof readLiveFollow>>
  ): Awaited<ReturnType<typeof readLiveFollow>> => {
    const follow = facts.realSwitch;
    const latest = heldChange && (!follow || heldChange.at > follow.at) ? heldChange : follow;
    return latest ? { ...facts, realSwitch: latest } : facts;
  };
  let switching = false;
  let refusals = 0;
  let retryAt = 0;
  let lastRefusal: string | undefined;

  const trySwitch = async (step: Extract<LiveFollowStep, { kind: "switch" }>) => {
    const { log } = await import("../../logger.js");
    switching = true;
    let result: FollowResult;
    try {
      result = await followInProcess(deps, step.from, step.to);
    } finally {
      switching = false;
    }
    const { FOLLOW_REFUSED_BACKOFF_CAP_MS, FOLLOW_REFUSED_BACKOFF_MS } = await import(
      "../../auth/accounts/claude-follow-trigger.js"
    );
    if (result.outcome === "refused") {
      const wait = Math.min(
        FOLLOW_REFUSED_BACKOFF_MS * 2 ** refusals,
        FOLLOW_REFUSED_BACKOFF_CAP_MS
      );
      refusals += 1;
      retryAt = Date.now() + wait;
    } else if (result.outcome === "switched") {
      refusals = 0;
      retryAt = 0;
      lastRefusal = undefined;
    }
    // A refusal's line is written by the follow itself, once per new reason or target.
    if (result.outcome !== "refused") {
      log(
        `[accounts] switch claude view: follow ${step.from} -> ${step.to}: ${result.outcome}` +
          (result.reason ? ` (${result.reason})` : "")
      );
    }
    return result;
  };

  /** The line a switch's result shows, or none (a skip, a refusal already shown). */
  const lineOf = async (
    result: FollowResult,
    step: Extract<LiveFollowStep, { kind: "switch" }>,
    rows: readonly AccountRow[]
  ): Promise<string | undefined> => {
    const { automaticSwitchLine, followWordsOf } = await import("../views/follow-view.js");
    const words = followWordsOf(rows, poolPercents(await sharedThresholds().catch(() => ({}))));
    const name = (id: string) => words.labels.get(id) ?? id;
    if (result.outcome === "switched") {
      const why = result.why ?? step.why;
      const window = result.window ?? step.window;
      return automaticSwitchLine(
        { from: result.from, to: result.to, why, ...(window ? { window } : {}) },
        words
      );
    }
    if (result.outcome === "unknown") {
      return (await import("../../auth/accounts/claude-handoff.js")).STOPPED_HALFWAY;
    }
    if (result.outcome === "refused") {
      const reason = result.reason ?? "no reason";
      if (reason === lastRefusal) return undefined;
      lastRefusal = reason;
      return `Automatic switch to ${name(result.to)} refused: ${reason}`;
    }
    return undefined;
  };

  /**
   * The early answer: the panel from the stored readings, with no usage read, no switch and no
   * line. Null when it could not be built; the full refresh then answers alone.
   */
  const early = async (): Promise<LiveRefresh | null> => {
    try {
      await adoption;
      const facts = await readLiveFollow(deps, Date.now());
      const rows = await inPriorityOrder(
        poolRows("native-anthropic", Date.now(), new Map(), await claudeCodeShown(deps)),
        deps.env ?? process.env
      );
      noteSwitches(facts);
      const startedAt = Date.now();
      // A report built here, on the stored readings, is stored as the latest forecast: the full
      // refresh, on fresh reads, builds its own rather than drawing this one again.
      const built = livePanel(deps, withSeenSwitch(facts)).then((p) => {
        if (p.kind === "view" && p.computedAt >= startedAt) wantFresh = true;
        return p;
      });
      earlyReport = built;
      const panel = await built;
      if (panel.kind !== "view") return null;
      const alert = await alertOf(facts);
      return {
        kind: "rows",
        rows,
        follow: liveFollowStateOf(facts),
        events: [],
        ...(alert ? { alert } : {}),
        panel,
        early: true,
      };
    } catch {
      return null;
    }
  };

  const run = async (panel: boolean): Promise<LiveRefresh> => {
    try {
      const { liveFollowStep } = await import("../../auth/accounts/claude-follow.js");
      phase = "Checking Claude Code's login";
      await adoption;
      const pick = needsUsageRead(Date.now(), LIVE_USAGE_FRESH_MS);
      const total = await usageReadCount(pick);
      let done = 0;
      const counted = () => {
        phase =
          total > 0
            ? `Reading usage · ${Math.min(done, total)} of ${total} accounts`
            : "Reading usage";
      };
      counted();
      const reads = await readUsages(deps, pick, () => {
        done++;
        counted();
      });
      let facts = await readLiveFollow(deps, Date.now());
      const step = liveFollowStep(facts);
      let switched:
        | { result: FollowResult; step: Extract<LiveFollowStep, { kind: "switch" }> }
        | undefined;
      if (step.kind === "switch" && Date.now() >= retryAt && actingOn === null) {
        switched = { result: await trySwitch(step), step };
        await refreshPoolCaches();
        facts = await readLiveFollow(deps, Date.now());
      }
      const rows = await inPriorityOrder(
        poolRows("native-anthropic", Date.now(), unavailableOf(reads), await claudeCodeShown(deps)),
        deps.env ?? process.env
      );
      const follow = liveFollowStateOf(facts);
      const target = follow === "on" && facts.held ? facts.target : null;
      const nextId = rows.some((row) => row.id === target && row.table.status === undefined)
        ? (target as string)
        : undefined;
      const marked = rows.map((row) =>
        row.id === nextId ? { ...row, table: { ...row.table, status: NEXT_STATUS } } : row
      );
      const line = switched ? await lineOf(switched.result, switched.step, rows) : undefined;
      if (line !== undefined) pending.push(line);
      const refused = switched?.result.outcome === "refused" ? switched.result : undefined;
      const alert = await alertOf(
        facts,
        refused
          ? {
              at: Date.now(),
              from: refused.from,
              to: refused.to,
              kind: refused.refusal ?? "other",
              reason: refused.reason ?? "",
            }
          : undefined
      );
      // The banner says a refusal; its line is still printed when the screen closes.
      const events = line === undefined || (refused && alert) ? [] : [line];
      // A switch since the last refresh: drawn now from the new account (the stored forecast under
      // the real switch), and a fresh forecast asked for at once.
      const changed = noteSwitches(facts);
      return {
        kind: "rows",
        rows: marked,
        follow,
        ...(nextId ? { nextId } : {}),
        events,
        ...(alert ? { alert } : {}),
        ...(panel ? { panel: await fullPanel(withSeenSwitch(facts), { defer: changed }) } : {}),
        ...(changed && panel ? { forecastWanted: true as const } : {}),
      };
    } catch (err) {
      return { kind: "failed", reason: errorText(err) };
    } finally {
      phase = null;
    }
  };

  /** The full refresh's panel, on fresh reads, built after the early report has ended. */
  const fullPanel = async (
    facts: Awaited<ReturnType<typeof readLiveFollow>>,
    o: { defer?: boolean } = {}
  ) => {
    if (earlyReport) await earlyReport.catch(() => {});
    // Deferred: this frame is drawn from the stored forecast at once; the next refresh builds one.
    const fresh = wantFresh && o.defer !== true;
    if (fresh) wantFresh = false;
    if (fresh) phase = "Building the forecast";
    return livePanel(deps, facts, { fresh });
  };

  return {
    intervalMs: LIVE_REFRESH_MS,
    refresh(o = {}) {
      if (!inFlight) {
        adoption = followItemLogin(deps).then(() => undefined);
        const started = run(o.panel === true);
        inFlight = started;
        void started.finally(() => {
          if (inFlight === started) inFlight = null;
        });
      }
      // The first panel refresh answers with whichever comes first: the early forecast from the
      // stored readings, or the full refresh. The early one is drawn and never acted on.
      if (o.panel === true && !earlyServed) {
        earlyServed = true;
        const full = inFlight;
        const first = early().then((r) => r ?? full);
        return Promise.race([full, first]);
      }
      return inFlight;
    },
    progress: () => phase,
    freshForecast() {
      wantFresh = true;
    },
    async switchSeen() {
      // A cheap read between refreshes: the follow state's last switch, against the last refresh's.
      try {
        const last = (await stateOf(await handoffDeps(deps))).followSnapshot({
          force: false,
        }).lastFollow;
        return last?.outcome === "switched" && seenFollowAt !== undefined && last.at > seenFollowAt;
      } catch {
        return false;
      }
    },
    async history(days) {
      const { readSwitchHistory } = await import("../../auth/accounts/switch-history.js");
      return readSwitchHistory(deps.env ?? process.env, {
        now: Date.now(),
        days,
      });
    },
    async settle() {
      if (inFlight) await inFlight;
    },
    switching: () => switching,
    async followState() {
      try {
        const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
        const snapshot = getAccountRegistry().snapshot("native-anthropic");
        const state = (await stateOf(await handoffDeps(deps))).followSnapshot({ force: true });
        return liveFollowStateOf({
          setting: snapshot.settings["native-anthropic"]?.follow,
          accounts: snapshot.accounts["native-anthropic"].length,
          suspended: state.followSuspended !== undefined,
        });
      } catch {
        return "single";
      }
    },
    drain: () => pending.splice(0, pending.length),
    acting(work) {
      actingOn = work;
      const clear = () => {
        if (actingOn === work) actingOn = null;
      };
      void work.then(clear, clear);
    },
  };
}

/**
 * `rows` in the priority order the switching rule uses: the pinned order (the account list's
 * `priority`), else the measured one (`measuredClaudePriority`, the last report's, no forecast
 * run), else as listed. The ids the order names come first in it, any other row after them as
 * listed; an unreadable list or measure keeps the rows as listed.
 */
export async function inPriorityOrder(
  rows: AccountRow[],
  env: NodeJS.ProcessEnv = process.env
): Promise<AccountRow[]> {
  let order: readonly string[] | null = null;
  try {
    const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
    const pinned =
      getAccountRegistry().snapshot("native-anthropic").settings["native-anthropic"]?.priority;
    if (pinned && pinned.length > 0) order = pinned;
    else order = (await import("../../auth/accounts/priority.js")).measuredClaudePriority(env);
  } catch {
    return rows;
  }
  if (order === null) return rows;
  const rank = new Map(order.map((id, i) => [id, i] as const));
  const at = (r: AccountRow) => rank.get(r.id) ?? Number.POSITIVE_INFINITY;
  return rows
    .map((row, i) => ({ row, i }))
    .sort((x, y) => at(x.row) - at(y.row) || x.i - y.i)
    .map((x) => x.row);
}

export function claudeBackend(deps: ClaudeBackendDeps = {}): AccountBackend {
  const rows = async () =>
    inPriorityOrder(
      poolRows("native-anthropic", Date.now(), new Map(), await claudeCodeShown(deps)),
      deps.env ?? process.env
    );
  return {
    rows,
    selectorRows: async () => {
      await followItemLogin(deps);
      const now = Date.now();
      const reads = await readUsages(deps, needsUsageRead(now));
      return inPriorityOrder(
        poolRows("native-anthropic", Date.now(), unavailableOf(reads), await claudeCodeShown(deps)),
        deps.env ?? process.env
      );
    },
    adoptLogin: async () => {
      await followItemLogin(deps, { first: true });
    },
    // The owned-accounts notice not accepted yet: the first switch asks it in the terminal.
    switchAsks: async () => {
      const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
      return (
        getAccountRegistry().snapshot("native-anthropic").settings["native-anthropic"]
          ?.noticeAcceptedAt === undefined
      );
    },
    loginDecidesAccount: true,
    signIn: (target, o) =>
      translated(async () => {
        if (o.fromHarness && !("ref" in target)) return adopt(deps, target.newLabel);
        // A named row or a new name alike: Claude Code's own login, then read.
        const label = "ref" in target ? undefined : target.newLabel;
        return harnessLogin(deps, label, o);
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
        return switchNow(deps, ref.id, o.yes);
      }),
    setFollow: (value) => setFollow(deps, value),
    setPriority: (order) => translated(() => setPriority(deps, order)),
    syncAccountMoves: async () => {
      const { BEFORE_SWITCH_WAIT_MS } = await import(
        "../../auth/claude-code-account-moves-sync.js"
      );
      await syncAccountMoves(
        deps,
        new AbortController().signal,
        Date.now() + BEFORE_SWITCH_WAIT_MS
      );
    },
    setSwitchAt: (change) => translated(() => setSwitchAt(deps, change)),
    live: () => ({ ...liveAccounts(deps), switcher: screenSwitcher(deps) }),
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
