/**
 * `claudish login|add|remove|switch|usage|stats …`: parse, dispatch to the
 * provider's backend, print, exit. `index.ts` reaches this module only when
 * `isAccountVerbInvocation` says the argv is a verb, not a prompt.
 */

import { releaseScreenInput } from "../tui/runtime/screen-handover.js";
import type { AccountBackend } from "./backend.js";
import type { ProviderAccounts } from "./capabilities.js";
import {
  type AccountCommandResult,
  type AccountDispatchDeps,
  runAccountCommand,
} from "./dispatch.js";
import { parseAccountArgv } from "./grammar.js";

/** The backend of a table entry, loaded on use. */
export async function backendFor(entry: ProviderAccounts): Promise<AccountBackend> {
  if (entry.key === "claude") return (await import("./backends/pool-claude.js")).claudeBackend();
  if (entry.key === "codex") return (await import("./backends/pool-codex.js")).codexBackend();
  return (await import("./backends/single-login.js")).singleLoginBackend(entry);
}

/**
 * Runs one account command; `argv` starts at the verb. Prints nothing. The
 * terminal is back in its normal mode when it returns or throws: keys held
 * between two screens are dropped, so the lines printed next print as typed.
 */
export async function accountsCli(
  argv: readonly string[],
  deps: Partial<AccountDispatchDeps> = {}
): Promise<AccountCommandResult> {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) return { stdout: [], stderr: [parsed.stderr], exitCode: parsed.exitCode };
  try {
    return await runCommand(parsed.command, deps);
  } finally {
    releaseScreenInput();
  }
}

function runCommand(
  command: Parameters<typeof runAccountCommand>[0],
  deps: Partial<AccountDispatchDeps>
): Promise<AccountCommandResult> {
  return runAccountCommand(command, {
    backendFor,
    selectAccount: async (input) => (await import("./select.js")).selectAccount(input),
    autoSwitch: async (input) => (await import("./select.js")).openAutoSwitch(input),
    selectProvider: async (verb, entries) =>
      (await import("./select.js")).selectProvider(verb, entries),
    loginRunner:
      (title) =>
      async (...call) =>
        (await import("./select.js")).loginRunner(title)(...call),
    loginSteps: () => {
      const screens = async () => (await import("../picker/login-step-run.js")).loginSteps();
      return {
        ask: async (step) => (await screens()).ask(step),
        finished: async (lines) => (await screens()).finished(lines),
      };
    },
    terminal: {
      stdinTTY: process.stdin.isTTY === true,
      stdoutTTY: process.stdout.isTTY === true,
    },
    ...deps,
  });
}

/**
 * The account commands' process entry: the stats consent is read first (`initStats`), so the
 * allowance forecast and switch outcome events these commands record are kept when it is on.
 */
export async function accountsCliEntry(argv: readonly string[]): Promise<AccountCommandResult> {
  const { initStats } = await import("../stats.js");
  initStats({} as Parameters<typeof initStats>[0]);
  return accountsCli(argv);
}

/** Runs one account command, prints its lines and exits with its code. */
export async function runAccountsCliAndExit(argv: readonly string[]): Promise<never> {
  const result = await accountsCliEntry(argv);
  for (const line of result.stdout) console.log(line);
  for (const line of result.stderr) console.error(line);
  process.exit(result.exitCode);
}
