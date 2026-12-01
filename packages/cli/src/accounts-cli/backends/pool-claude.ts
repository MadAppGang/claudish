/**
 * The Claude pool behind the account verbs: adoption of Claude Code's login,
 * row management, and the switch of Claude Code's login.
 *
 * This module is the one place a grant to Claude Code's login item is made
 * (`grantClaudeCodeItemAccess`). Only the verbs that read the item (adoption,
 * add, login) get a read grant, and only `switch` gets a write grant, so a
 * refused grant never blocks a row verb.
 */

import type { ClaudeHandoffDeps } from "../../auth/accounts/claude-handoff.js";
import type { ClaudeHarnessLoginDeps } from "../../auth/accounts/claude-harness-login.js";
import type { ClaudeManagementCommand } from "../../auth/accounts/claude-management.js";
import type { ClaudeCodeItemGrant } from "../../auth/claude-code-credentials.js";
import type { AccountBackend, AccountRef, AccountRow } from "../backend.js";
import { AccountCommandError } from "../errors.js";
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
}

async function handoffDeps(deps: ClaudeBackendDeps): Promise<ClaudeHandoffDeps> {
  return { configPath: await configPath(), ...deps.handoff };
}

async function stateOf(handoff: ClaudeHandoffDeps) {
  return handoff.state ?? (await import("../../auth/accounts/state-store.js")).getStateStore();
}

/** A switch or `--resume` whose outcome is unknown (exit 3) suspends automatic follow. */
async function suspendOnUnknown(
  handoff: ClaudeHandoffDeps,
  work: () => Promise<string[]>
): Promise<string[]> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Error && (err as { exitCode?: unknown }).exitCode === 3) {
      const { suspendFollow } = await import("../../auth/accounts/claude-follow.js");
      await suspendFollow(await stateOf(handoff), err.message, (handoff.now ?? Date.now)());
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
  rows: () => Promise<AccountRow[]>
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
  const labels = new Map(list.map((row) => [row.id, row.label]));
  return [...output, ...followLines(state, { ...context, labels })];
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
    return [
      "Automatic follow of Claude Code's login is off; a follow that has not written Claude " +
        "Code's login yet stops before it does. `claudish switch claude` still works.",
    ];
  }
  const lines = [
    "Automatic follow of Claude Code's login is on: when the account Claude Code holds is " +
      "exhausted, claudish switches it to a Claude account it holds.",
  ];
  if (accounts < 2) lines.push("It starts once two or more Claude accounts are added.");
  const suspended = (await stateOf(await handoffDeps(deps))).followSnapshot({
    force: true,
  }).followSuspended;
  if (suspended) {
    lines.push(
      "It is suspended since a switch's outcome was unknown; run `claudish switch claude --resume`."
    );
  }
  return lines;
}

/** `switch claude --id <T> --if-exhausted <H> --item <key>`: one JSON line, exit 0, 1 or 3. */
async function follow(deps: ClaudeBackendDeps, to: string, from: string, item: string) {
  const { runClaudeFollow } = await import("../../auth/accounts/claude-follow.js");
  const result = await runClaudeFollow(
    { grant: await grantFor(deps, "write"), from, to, item },
    await handoffDeps(deps)
  );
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
async function harnessLogin(deps: ClaudeBackendDeps, label: string | undefined) {
  const interactive =
    deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const { ClaudeHarnessLogin, ClaudeHarnessLoginError, NEEDS_TERMINAL } = await import(
    "../../auth/accounts/claude-harness-login.js"
  );
  if (!interactive) throw new ClaudeHarnessLoginError(NEEDS_TERMINAL, 2);
  const grant = await grantFor(deps, "read").catch((err: unknown) => {
    throw new ClaudeHarnessLoginError(err instanceof Error ? err.message : String(err));
  });
  return new ClaudeHarnessLogin({
    grant,
    configPath: await configPath(),
    interactive,
    ...(deps.env ? { env: deps.env } : {}),
    ...deps.login,
  }).run(label === undefined ? {} : { label });
}

/** Adopts the login Claude Code holds as a new account. */
async function adopt(deps: ClaudeBackendDeps, label: string | undefined) {
  const { ClaudeAccountImport } = await import("../../auth/accounts/claude-import.js");
  const grant = await grantFor(deps, "read");
  return new ClaudeAccountImport({ grant, configPath: await configPath() }).run(
    label === undefined ? {} : { label }
  );
}

export function claudeBackend(deps: ClaudeBackendDeps = {}): AccountBackend {
  const rows = async () => poolRows("native-anthropic");
  return {
    rows,
    signIn: (target, o) =>
      translated(async () => {
        if (o.fromHarness && !("ref" in target)) return adopt(deps, target.newLabel);
        // A named row or a new name alike: Claude Code's own login, then read.
        return harnessLogin(deps, "ref" in target ? undefined : target.newLabel);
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
        const { runClaudeHandoff } = await import("../../auth/accounts/claude-handoff.js");
        const handoff = await handoffDeps(deps);
        return suspendOnUnknown(handoff, async () =>
          runClaudeHandoff({
            to: { id: ref.id, yes: o.yes },
            grant: await grantFor(deps, "write"),
            deps: handoff,
          })
        );
      }),
    setFollow: (value) => setFollow(deps, value),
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
          return cleared ? [...lines, "Automatic follow is on again."] : lines;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          return [...lines, `Automatic follow stays suspended: ${reason}`];
        }
      }),
    usage: async (ref, o) => {
      if (o.refresh) await refreshPoolCaches();
      const output = poolUsage("native-anthropic", ref, { json: o.json, detailed: !o.overview });
      return withFollow(output, rows);
    },
    stats: (ref, o) => poolStats("native-anthropic", ref, o),
  };
}
