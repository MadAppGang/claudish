/**
 * `claudish login|add|remove|switch|usage|stats …`: parse, dispatch to the
 * provider's backend, print, exit. `index.ts` reaches this module only when
 * `isAccountVerbInvocation` says the argv is a verb, not a prompt.
 */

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

/** Runs one account command; `argv` starts at the verb. Prints nothing. */
export async function accountsCli(
  argv: readonly string[],
  deps: Partial<AccountDispatchDeps> = {}
): Promise<AccountCommandResult> {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) return { stdout: [], stderr: [parsed.stderr], exitCode: parsed.exitCode };
  return runAccountCommand(parsed.command, {
    backendFor,
    selectAccount: async (input) => (await import("./select.js")).selectAccount(input),
    selectProvider: async (verb, entries) =>
      (await import("./select.js")).selectProvider(verb, entries),
    loginRunner: (title) => async (binary, args, env) =>
      (await import("./select.js")).loginRunner(title)(binary, args, env),
    terminal: {
      stdinTTY: process.stdin.isTTY === true,
      stdoutTTY: process.stdout.isTTY === true,
    },
    ...deps,
  });
}

/** Runs one account command, prints its lines and exits with its code. */
export async function runAccountsCliAndExit(argv: readonly string[]): Promise<never> {
  const result = await accountsCli(argv);
  for (const line of result.stdout) console.log(line);
  for (const line of result.stderr) console.error(line);
  process.exit(result.exitCode);
}
