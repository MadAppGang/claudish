/**
 * Runs one parsed account command against its provider's backend and returns
 * what to print and the exit code. It writes nothing itself, so every outcome
 * is testable without a terminal.
 *
 * Exit codes: 0 done or cancelled; 1 refused or failed, nothing written; 2 a
 * usage error or a missing account with no terminal to ask on; 3 the outcome
 * is unknown.
 */

import type { AccountBackend, AccountRef, AccountRow } from "./backend.js";
import { type AccountVerb, type ProviderAccounts, providersSupporting } from "./capabilities.js";
import { AccountCancelled, AccountCommandError } from "./errors.js";
import type { AccountCommand } from "./grammar.js";
import { accountHelp } from "./help.js";
import { openAccountSelector } from "./selector-gate.js";
import { RELOGIN_REQUIRED } from "./views/account-table.js";

export interface AccountCommandResult {
  stdout: string[];
  stderr: string[];
  exitCode: 0 | 1 | 2 | 3;
}

/** What the selector returns for one provider's rows. */
export type AccountChoice =
  | { kind: "row"; row: AccountRow }
  | { kind: "new"; label: string }
  | { kind: "cancel" };

export interface AccountDispatchDeps {
  backendFor(entry: ProviderAccounts): Promise<AccountBackend>;
  terminal: { stdinTTY: boolean; stdoutTTY: boolean };
  /** Opens the provider list; reached only with a terminal on both sides. */
  selectProvider?(verb: AccountVerb, entries: ProviderAccounts[]): Promise<ProviderAccounts | null>;
  /** Opens the account list; reached only with a terminal on both sides. */
  selectAccount?(input: {
    verb: AccountVerb;
    entry: ProviderAccounts;
    rows: AccountRow[];
  }): Promise<AccountChoice>;
}

const CANCELLED = "Cancelled; nothing was changed.";

/**
 * The row `name` names: its label or its email, case-insensitively. A label
 * wins; an email several rows carry names none of them, and throws a refusal
 * listing them, because a guess could point `remove` at the wrong account.
 */
export function findRow(
  rows: readonly AccountRow[],
  name: string,
  provider: string
): AccountRow | undefined {
  const lower = name.toLowerCase();
  const byLabel = rows.find((row) => row.label.toLowerCase() === lower);
  if (byLabel) return byLabel;
  const byEmail = rows.filter((row) => row.email?.toLowerCase() === lower);
  if (byEmail.length > 1) {
    const listed = byEmail.map((row) => `${row.label} (${row.id})`).join(", ");
    throw new AccountCommandError(
      1,
      `more than one ${provider} account has the email ${name}: ${listed}. ` +
        "Name one by label, or add --id <generated-id>."
    );
  }
  return byEmail[0];
}

const NO_ACCOUNTS = ["No accounts yet.", "Add one: claudish add claude, or claudish add codex"];

function ok(lines: string[]): AccountCommandResult {
  return { stdout: lines, stderr: [], exitCode: 0 };
}

function fail(exitCode: 1 | 2 | 3, line: string): AccountCommandResult {
  return { stdout: [], stderr: [line], exitCode };
}

function rendered(output: string[] | object): string[] {
  return Array.isArray(output) ? output : [JSON.stringify(output, null, 2)];
}

/** `claudish <verb> <provider>`, the prefix of every line this command prints on stderr. */
function head(command: AccountCommand): string {
  return `claudish ${command.verb}${command.provider ? ` ${command.provider.typed}` : ""}`;
}

function failure(command: AccountCommand, err: unknown): AccountCommandResult {
  if (err instanceof AccountCancelled) return ok([CANCELLED]);
  const message = err instanceof Error ? err.message : String(err);
  const exitCode = err instanceof AccountCommandError ? err.exitCode : 1;
  const result = fail(exitCode, `${head(command)}: ${message}`);
  return err instanceof AccountCommandError ? { ...result, stdout: [...err.stdout] } : result;
}

export async function runAccountCommand(
  command: AccountCommand,
  deps: AccountDispatchDeps
): Promise<AccountCommandResult> {
  if (command.help) return ok([accountHelp(command.verb)]);
  try {
    if (!command.provider) return await withoutProvider(command, deps);
    return await withProvider(command, command.provider.entry, deps);
  } catch (err) {
    return failure(command, err);
  }
}

async function withoutProvider(
  command: AccountCommand,
  deps: AccountDispatchDeps
): Promise<AccountCommandResult> {
  const entries = providersSupporting(command.verb);
  if (command.verb === "usage" || command.verb === "stats") {
    // The usage overview reads only what is stored locally: a single-login
    // provider's usage is a vendor call, made only when that provider is named.
    const read =
      command.verb === "usage" ? entries.filter((entry) => entry.accounts === "pool") : entries;
    const stdout: string[] = [];
    const json: object[] = [];
    for (const entry of read) {
      const backend = await deps.backendFor(entry);
      const output =
        command.verb === "usage"
          ? await backend.usage?.(undefined, {
              refresh: command.refresh,
              json: command.json,
              verbose: command.verbose,
              overview: true,
            })
          : await backend.stats(undefined, {
              json: command.json,
              ...(command.sinceMs === undefined ? {} : { sinceMs: command.sinceMs }),
            });
      if (output === undefined) continue;
      if (Array.isArray(output)) stdout.push(...output);
      else json.push({ provider: entry.provider, ...output });
    }
    if (command.json) return ok([JSON.stringify({ providers: json }, null, 2)]);
    if (command.verb === "usage" && stdout.length === 0) return ok(NO_ACCOUNTS);
    return ok(stdout);
  }
  if (!openAccountSelector({ ...deps.terminal, accountGiven: false }) || !deps.selectProvider) {
    const keys = entries.map((entry) => entry.key);
    return fail(
      2,
      `claudish ${command.verb} needs a provider: ${keys.join(", ")}. ` +
        `Example: claudish ${command.verb} ${keys[0]}.`
    );
  }
  const entry = await deps.selectProvider(command.verb, entries);
  if (!entry) return ok([CANCELLED]);
  return withProvider({ ...command, provider: { typed: entry.key, entry } }, entry, deps);
}

async function withProvider(
  command: AccountCommand,
  entry: ProviderAccounts,
  deps: AccountDispatchDeps
): Promise<AccountCommandResult> {
  const backend = await deps.backendFor(entry);

  if (entry.accounts === "single") {
    switch (command.verb) {
      case "login":
      case "add":
        return ok(await backend.signIn({}, { fromHarness: false }));
      case "remove":
        return ok(
          await backend.remove(undefined, { yes: command.yes, disable: false, deleteFile: false })
        );
      case "usage":
        return ok(rendered((await backend.usage?.(undefined, usageOptions(command))) ?? []));
      case "stats":
        return ok(rendered(await backend.stats(undefined, statsOptions(command))));
      case "switch":
        return fail(2, `${head(command)}: not supported`);
    }
  }

  if (command.verb === "switch" && command.resume)
    return ok(await need(backend.resume).call(backend));
  if (command.verb === "switch" && command.follow) {
    return ok(await need(backend.setFollow).call(backend, command.follow));
  }

  let rows: AccountRow[];
  try {
    rows = await backend.rows();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return fail(1, `the ${entry.key} account list could not be read: ${reason}`);
  }

  const named = command.account !== undefined || command.id !== undefined;
  const row = named ? lookup(rows, command, entry) : undefined;

  if (command.verb === "usage" || command.verb === "stats") {
    if (named && !row) return fail(1, `${head(command)}: ${noSuchAccount(entry, command)}`);
    const ref = row ? { id: row.id } : undefined;
    return ok(
      rendered(
        command.verb === "usage"
          ? ((await backend.usage?.(ref, usageOptions(command))) ?? [])
          : await backend.stats(ref, statsOptions(command))
      )
    );
  }

  if (command.verb === "login" || command.verb === "add") {
    if (command.fromClaudeCode) {
      return ok(
        await backend.signIn(command.account === undefined ? {} : { newLabel: command.account }, {
          fromHarness: true,
        })
      );
    }
    if (command.enable || command.rename !== undefined) {
      if (!row) return fail(1, `${head(command)}: ${noSuchAccount(entry, command)}`);
      const change = command.enable
        ? ({ enable: true } as const)
        : { rename: command.rename as string };
      return ok(await need(backend.edit).call(backend, { id: row.id }, change));
    }
    if (row) return ok(await backend.signIn({ ref: { id: row.id } }, { fromHarness: false }));
    if (command.id !== undefined)
      return fail(1, `${head(command)}: ${noSuchAccount(entry, command)}`);
    if (command.account !== undefined) {
      return ok(await backend.signIn({ newLabel: command.account }, { fromHarness: false }));
    }
    if (backend.loginDecidesAccount) return ok(await backend.signIn({}, { fromHarness: false }));
    if (rows.length === 0) {
      const first = command.verb === "login" ? { firstLogin: true } : {};
      return ok(await backend.signIn({}, { fromHarness: false, ...first }));
    }
    const choice = await choose(command, entry, rows, deps, backend);
    if ("result" in choice) return choice.result;
    if (choice.kind === "new") {
      return ok(await backend.signIn({ newLabel: choice.label }, { fromHarness: false }));
    }
    if (choice.kind !== "row") return ok([CANCELLED]);
    return ok(await backend.signIn({ ref: { id: choice.row.id } }, { fromHarness: false }));
  }

  // remove, switch: an existing account, named or chosen.
  let target = row;
  if (named && !target) return fail(1, `${head(command)}: ${noSuchAccount(entry, command)}`);
  if (!target) {
    const choice = await choose(command, entry, rows, deps, backend);
    if ("result" in choice) return choice.result;
    if (choice.kind !== "row") return ok([CANCELLED]);
    target = choice.row;
  }
  const ref = { id: target.id };
  if (command.verb === "remove") {
    return ok(
      await backend.remove(ref, {
        yes: command.yes,
        disable: command.disable,
        deleteFile: command.deleteFile,
      })
    );
  }
  // An account whose login was rejected cannot be switched to: log it in,
  // and the login makes it the active one.
  if (target.table.status === RELOGIN_REQUIRED) {
    return ok(await backend.signIn({ ref }, { fromHarness: false }));
  }
  return ok(
    await need(backend.switchTo).call(backend, ref, {
      yes: command.yes,
      ...(command.ifExhausted === undefined ? {} : { ifExhausted: command.ifExhausted }),
      ...(command.item === undefined ? {} : { item: command.item }),
    })
  );
}

/** `--id` narrows the rows first, so a name is matched only against that row. */
function lookup(
  rows: AccountRow[],
  command: AccountCommand,
  entry: ProviderAccounts
): AccountRow | undefined {
  const candidates = command.id === undefined ? rows : rows.filter((r) => r.id === command.id);
  if (command.account === undefined) return candidates[0];
  return findRow(candidates, command.account, entry.key);
}

function noSuchAccount(entry: ProviderAccounts, command: AccountCommand): string {
  const name = command.account ?? command.id;
  return `no ${entry.key} account is named ${name}${
    command.account !== undefined && command.id !== undefined ? ` with id ${command.id}` : ""
  }.`;
}

async function choose(
  command: AccountCommand,
  entry: ProviderAccounts,
  rows: AccountRow[],
  deps: AccountDispatchDeps,
  backend: AccountBackend
): Promise<AccountChoice | { result: AccountCommandResult }> {
  if (!openAccountSelector({ ...deps.terminal, accountGiven: false }) || !deps.selectAccount) {
    return { result: fail(2, refusalWithoutAccount(command, entry, rows)) };
  }
  // The selector's rows may carry a usage read; a failed read shows the plain rows.
  const shown = backend.selectorRows ? await backend.selectorRows().catch(() => rows) : rows;
  const choice = await deps.selectAccount({ verb: command.verb, entry, rows: shown });
  if (choice.kind === "cancel") return { result: ok([CANCELLED]) };
  return choice;
}

/** The line printed when no account is named and there is no terminal to ask on. */
export function refusalWithoutAccount(
  command: AccountCommand,
  entry: ProviderAccounts,
  rows: AccountRow[]
): string {
  const labels = rows.map((row) => row.label);
  const typed = command.provider?.typed ?? entry.key;
  const line = `Name the account: claudish ${command.verb} ${typed} <account>`;
  return labels.length > 0 ? `${line}\nAccounts: ${labels.join(", ")}` : line;
}

function usageOptions(command: AccountCommand) {
  return {
    refresh: command.refresh,
    json: command.json,
    verbose: command.verbose,
    ...(command.forecast ? { forecastMs: command.horizonMs ?? 168 * 3_600_000 } : {}),
  };
}

function statsOptions(command: AccountCommand) {
  return {
    json: command.json,
    ...(command.sinceMs === undefined ? {} : { sinceMs: command.sinceMs }),
  };
}

function need<T>(method: T | undefined): T {
  if (method === undefined) throw new AccountCommandError(1, "not available for this provider.");
  return method;
}

export type { AccountRef };
