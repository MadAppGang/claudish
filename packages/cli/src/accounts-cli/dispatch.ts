/**
 * Runs one parsed account command against its provider's backend and returns
 * what to print and the exit code. It writes nothing itself, so every outcome
 * is testable without a terminal.
 *
 * Exit codes: 0 done or cancelled; 1 refused or failed, nothing written; 2 a
 * usage error or a missing account with no terminal to ask on; 3 the outcome
 * is unknown.
 */

import type { AccountMaximumChange } from "../auth/accounts/types.js";
import type { AccountBackend, AccountRef, AccountRow, LoginRunner } from "./backend.js";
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
  /** The `add` key: a login whose browser sign-in decides the account. */
  | { kind: "add" }
  /** The `remove` key, confirmed in the selector. */
  | { kind: "remove"; row: AccountRow }
  /** The `maximum` key: the account's own maximum, set or cleared per window. */
  | { kind: "maximum"; row: AccountRow; maximum: AccountMaximumChange }
  | { kind: "cancel" };

/** What the selector shows besides the rows. */
export interface SelectorExtras {
  /** The last action's result line, shown under the list. */
  notice?: string;
  /** The row the cursor starts on. */
  focusId?: string;
  /** Offers the `add` key. */
  add?: boolean;
  /** Offers the `remove` key. */
  remove?: boolean;
  /** Offers the `maximum` key: an account's own maximum per window. */
  maximum?: boolean;
}

export interface AccountDispatchDeps {
  backendFor(entry: ProviderAccounts): Promise<AccountBackend>;
  terminal: { stdinTTY: boolean; stdoutTTY: boolean };
  /** Opens the provider list; reached only with a terminal on both sides. */
  selectProvider?(verb: AccountVerb, entries: ProviderAccounts[]): Promise<ProviderAccounts | null>;
  /** Opens the account list; reached only with a terminal on both sides. */
  selectAccount?(
    input: {
      verb: AccountVerb;
      entry: ProviderAccounts;
      rows: AccountRow[];
    } & SelectorExtras
  ): Promise<AccountChoice>;
  /**
   * The runner that shows a provider's own login inside a dialog titled
   * `title`; used for a login started from a selector.
   */
  loginRunner?(title: string): LoginRunner;
}

/** The sign-in options of a login started from a selector: the dialog's runner, when there is one. */
function inDialog(
  deps: AccountDispatchDeps,
  verb: "login" | "add",
  entry: ProviderAccounts
): { fromHarness: false; runLogin?: LoginRunner } {
  const runLogin = deps.loginRunner?.(`${verb} ${entry.key}`);
  return runLogin ? { fromHarness: false, runLogin } : { fromHarness: false };
}

const CANCELLED = "Cancelled; nothing was changed.";

/** Leaving a selector with esc or Ctrl+C: nothing ran, so nothing is printed. */
const LEFT: AccountCommandResult = { stdout: [], stderr: [], exitCode: 0 };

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
  if (!entry) return LEFT;
  return withProvider({ ...command, provider: { typed: entry.key, entry } }, entry, deps, true);
}

/** `viaSelector`: the provider was chosen in the provider selector. */
async function withProvider(
  command: AccountCommand,
  entry: ProviderAccounts,
  deps: AccountDispatchDeps,
  viaSelector = false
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
    const shown = inDialog(deps, command.verb, entry);
    const direct = viaSelector ? shown : { fromHarness: false };
    if (backend.loginDecidesAccount) return ok(await backend.signIn({}, direct));
    if (rows.length === 0) {
      const first = command.verb === "login" ? { firstLogin: true } : {};
      return ok(await backend.signIn({}, { ...direct, ...first }));
    }
    return inSelector(command, entry, rows, deps, backend, async (choice) => {
      if (choice.kind === "new") return backend.signIn({ newLabel: choice.label }, shown);
      if (choice.kind === "add") return backend.signIn({}, shown);
      return backend.signIn({ ref: { id: choice.row.id } }, shown);
    });
  }

  // remove, switch: an existing account, named or chosen.
  if (named && !row) return fail(1, `${head(command)}: ${noSuchAccount(entry, command)}`);
  if (command.verb === "switch") {
    if (row) return ok(await switchOrLogin(command, backend, row));
    return inSelector(command, entry, rows, deps, backend, async (choice) => {
      if (choice.kind === "add") return backend.signIn({}, inDialog(deps, "add", entry));
      if (choice.kind !== "row") return [CANCELLED];
      // Choosing the row is the answer: a switch from the selector asks no
      // question. Only the destructive action, remove, asks in the selector.
      return switchOrLogin(
        { ...command, yes: true },
        backend,
        choice.row,
        inDialog(deps, "login", entry)
      );
    });
  }
  let target = row;
  if (!target) {
    const choice = await choose(command, entry, rows, deps, backend);
    if ("result" in choice) return choice.result;
    if (choice.kind !== "row") return ok([CANCELLED]);
    target = choice.row;
  }
  return ok(
    await backend.remove(
      { id: target.id },
      {
        yes: command.yes,
        disable: command.disable,
        deleteFile: command.deleteFile,
      }
    )
  );
}

async function switchOrLogin(
  command: AccountCommand,
  backend: AccountBackend,
  target: AccountRow,
  signIn: { fromHarness: false; runLogin?: LoginRunner } = { fromHarness: false }
): Promise<string[]> {
  const ref = { id: target.id };
  // An automatic switch (`--if-exhausted`, a detached child) always runs the follow, which answers
  // with its one JSON line; it never starts an interactive login.
  // An account whose login was rejected cannot be switched to by hand: log it in,
  // and the login makes it the active one.
  if (command.ifExhausted === undefined && target.table.status === RELOGIN_REQUIRED) {
    return backend.signIn({ ref }, signIn);
  }
  return need(backend.switchTo).call(backend, ref, {
    yes: command.yes,
    ...(command.ifExhausted === undefined ? {} : { ifExhausted: command.ifExhausted }),
    ...(command.item === undefined ? {} : { item: command.item }),
  });
}

/** The last line an action printed that says something. */
function resultLine(lines: readonly string[]): string | undefined {
  return [...lines].reverse().find((line) => line.trim() !== "");
}

/**
 * The account an action took: the chosen row, the row a new name now names,
 * or for `add` the row that was not listed before, else the row whose email
 * or label the result line names.
 */
function actedOn(
  choice: SelectorAction,
  before: readonly AccountRow[],
  after: readonly AccountRow[],
  line: string | undefined
): string | undefined {
  if (choice.kind === "row") return choice.row.id;
  if (choice.kind === "new") {
    const label = choice.label.toLowerCase();
    return after.find((r) => r.label.toLowerCase() === label)?.id;
  }
  const known = new Set(before.map((r) => r.id));
  const added = after.find((r) => !known.has(r.id));
  if (added) return added.id;
  if (line === undefined) return undefined;
  const lower = line.toLowerCase();
  return (
    after.find((r) => r.email !== undefined && lower.includes(r.email.toLowerCase())) ??
    after.find((r) => lower.includes(r.label.toLowerCase()))
  )?.id;
}

/**
 * After a removal, the row that was next to the removed one, or the one
 * before it when it was last; the removed row itself when it is still listed.
 */
function neighbourOf(
  removed: AccountRow,
  before: readonly AccountRow[],
  after: readonly AccountRow[]
): string | undefined {
  const kept = new Set(after.map((r) => r.id));
  if (kept.has(removed.id)) return removed.id;
  const at = before.findIndex((r) => r.id === removed.id);
  const next = before.slice(at + 1).find((r) => kept.has(r.id));
  const previous = before
    .slice(0, Math.max(0, at))
    .reverse()
    .find((r) => kept.has(r.id));
  return (next ?? previous ?? after[0])?.id;
}

/** A chosen action other than a removal or a maximum, which the selector runs itself. */
type SelectorAction = Exclude<
  AccountChoice,
  { kind: "cancel" } | { kind: "remove" } | { kind: "maximum" }
>;

/** One chosen action's outcome, and the line the reopened selector shows for it. */
async function runChosen(
  command: AccountCommand,
  run: () => Promise<string[]>
): Promise<{ result: AccountCommandResult; notice: string | undefined; cancelled: boolean }> {
  try {
    const lines = await run();
    return { result: ok(lines), notice: resultLine(lines), cancelled: false };
  } catch (err) {
    const notice =
      err instanceof AccountCancelled
        ? CANCELLED
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      result: failure(command, err),
      notice,
      cancelled: err instanceof AccountCancelled,
    };
  }
}

/**
 * The selector, kept open across the actions chosen in it: each action runs
 * with the selector closed, then the selector opens again on a fresh read of
 * the account list, with the action's result line under it and the cursor on
 * the account it took. Esc ends it; the result is every action's lines, and
 * the exit code of the last one.
 *
 * In `switch`, a removal confirmed in the selector runs what `remove <account>
 * --yes` runs, and the cursor comes back on the row next to the removed one.
 */
async function inSelector(
  command: AccountCommand,
  entry: ProviderAccounts,
  rows: AccountRow[],
  deps: AccountDispatchDeps,
  backend: AccountBackend,
  act: (choice: SelectorAction) => Promise<string[]>
): Promise<AccountCommandResult> {
  const add = command.verb === "switch" && backend.loginDecidesAccount === true;
  const remove = command.verb === "switch";
  const maximum = command.verb === "switch" && backend.setMaximum !== undefined;
  const offered: SelectorExtras = {
    ...(add ? { add } : {}),
    ...(remove ? { remove } : {}),
    ...(maximum ? { maximum } : {}),
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let last: AccountCommandResult | undefined;
  let current = rows;
  let extras: SelectorExtras = offered;
  for (;;) {
    const choice = await choose(command, entry, current, deps, backend, extras);
    if ("result" in choice) {
      if (!last) return choice.result;
      return { stdout, stderr, exitCode: last.exitCode };
    }
    if (choice.kind === "cancel") return LEFT;
    const ran = await runChosen(command, () =>
      choice.kind === "remove"
        ? backend.remove({ id: choice.row.id }, { yes: true, disable: false, deleteFile: false })
        : choice.kind === "maximum"
          ? need(backend.setMaximum).call(backend, { id: choice.row.id }, choice.maximum)
          : act(choice)
    );
    last = ran.result;
    const notice = ran.notice;
    // An action cancelled inside the selector says so there, and prints nothing.
    if (!ran.cancelled) stdout.push(...last.stdout);
    stderr.push(...last.stderr);
    const before = current;
    try {
      current = await backend.rows();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        stdout,
        stderr: [...stderr, `the ${entry.key} account list could not be read: ${reason}`],
        exitCode: 1,
      };
    }
    const focusId =
      choice.kind === "remove"
        ? neighbourOf(choice.row, before, current)
        : choice.kind === "maximum"
          ? choice.row.id
          : actedOn(choice, before, current, notice);
    extras = {
      ...offered,
      ...(notice === undefined ? {} : { notice }),
      ...(focusId === undefined ? {} : { focusId }),
    };
  }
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
  backend: AccountBackend,
  extras: SelectorExtras = {}
): Promise<AccountChoice | { result: AccountCommandResult }> {
  if (!openAccountSelector({ ...deps.terminal, accountGiven: false }) || !deps.selectAccount) {
    return { result: fail(2, refusalWithoutAccount(command, entry, rows)) };
  }
  // The selector's rows may carry a usage read; a failed read shows the plain rows.
  const shown = backend.selectorRows ? await backend.selectorRows().catch(() => rows) : rows;
  const choice = await deps.selectAccount({ verb: command.verb, entry, rows: shown, ...extras });
  if (choice.kind === "cancel") return { result: LEFT };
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
