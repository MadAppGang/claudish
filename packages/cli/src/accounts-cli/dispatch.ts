/**
 * Runs one parsed account command against its provider's backend and returns
 * what to print and the exit code. It writes nothing itself, so every outcome
 * is testable without a terminal.
 *
 * Exit codes: 0 done or cancelled; 1 refused or failed, nothing written; 2 a
 * usage error or a missing account with no terminal to ask on; 3 the outcome
 * is unknown.
 */

import type {
  AccountBackend,
  AccountRef,
  AccountRow,
  AutoSwitchChoice,
  LiveAccounts,
  LoginRunner,
  PendingSwitch,
  ScreenSwitchAsk,
  ScreenSwitchKind,
} from "./backend.js";
import { type AccountVerb, type ProviderAccounts, providersSupporting } from "./capabilities.js";
import { AccountCancelled, AccountCommandError } from "./errors.js";
import type { AccountCommand } from "./grammar.js";
import { accountHelp } from "./help.js";
import { type LoginSteps, runLogins } from "./login-renewal.js";
import { openAccountSelector } from "./selector-gate.js";
import { LOG_IN_AGAIN } from "./views/account-table.js";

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
  /** The `f` key of the live view: open the auto-switch screen. */
  | { kind: "auto" }
  /** `[` / `]`: the priority order with one account moved; `focus` is that account. */
  | { kind: "priority"; order: string[]; focus: string }
  | { kind: "cancel" };

/** The refusal of `autoswitch` with no terminal to draw on. */
export const AUTOSWITCH_NEEDS_TERMINAL = "autoswitch needs a terminal";

/** What the selector shows besides the rows. */
export interface SelectorExtras {
  /** The last action's result line, shown under the list. */
  notice?: string;
  /** That action failed: its line stays until the next key. */
  noticeFailed?: boolean;
  /** The row the cursor starts on. */
  focusId?: string;
  /** Offers the `add` key. */
  add?: boolean;
  /** Offers the `remove` key. */
  remove?: boolean;
  /** Offers `[` / `]`: the rows are the priority order, and a moved one is pinned. */
  reorder?: boolean;
  /** The live switch view's source: usage refreshed, automatic switching, the `f` key. */
  live?: LiveAccounts;
  /** Reads the rows again, for a choice whose row the selector's rows no longer list. */
  reread?: () => Promise<AccountRow[]>;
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
  /** Opens the auto-switch screen; reached only with a terminal on both sides. */
  autoSwitch?(input: {
    entry: ProviderAccounts;
    rows: AccountRow[];
    live: LiveAccounts;
    notice?: string;
    /** `notice` is a failed action's: it stays until the next key. */
    noticeFailed?: boolean;
    focusId?: string;
    /** A request this screen waits on the owner for; it shows the answer when it comes. */
    pending?: PendingSwitch;
    /** Offers the `a` key: a login decides the account, so one can be added. */
    add?: boolean;
    /** Keys typed before the screen is up are dropped; a Ctrl+C still counts. */
    fresh?: boolean;
  }): Promise<AutoSwitchChoice>;
  /**
   * The runner that shows a provider's own login inside a dialog titled
   * `title`; used for a login started from a selector.
   */
  loginRunner?(title: string): LoginRunner;
  /** The screens that ask before each login of a guided run; reached only with a terminal. */
  loginSteps?(): LoginSteps;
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

/** What a run of logins shows itself with: the dialog and the step screens, or nothing without a terminal. */
function guided(
  deps: AccountDispatchDeps,
  entry: ProviderAccounts
): { runLogin?: LoginRunner; steps?: LoginSteps } {
  if (!openAccountSelector({ ...deps.terminal, accountGiven: false })) return {};
  const { runLogin } = inDialog(deps, "login", entry);
  const steps = deps.loginSteps?.();
  return { ...(runLogin ? { runLogin } : {}), ...(steps ? { steps } : {}) };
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
  // `autoswitch` is `switch <provider>` opened on the auto-switch screen. With no provider named,
  // the provider selector lists the providers it covers.
  if (command.verb === "autoswitch") {
    if (command.provider)
      return runAccountCommand({ ...command, verb: "switch", auto: true }, deps);
    if (!openAccountSelector({ ...deps.terminal, accountGiven: false }) || !deps.selectProvider)
      return fail(2, AUTOSWITCH_NEEDS_TERMINAL);
    const entry = await deps.selectProvider("autoswitch", providersSupporting("autoswitch"));
    if (!entry) return LEFT;
    const provider = { typed: entry.key, entry };
    return runAccountCommand({ ...command, verb: "switch", auto: true, provider }, deps);
  }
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

  // The selector and the auto-switch screen open on the account the harness holds now: its login
  // is adopted before the rows their first frame draws are read. A named switch adopts in itself.
  if (
    command.verb === "switch" &&
    command.account === undefined &&
    command.id === undefined &&
    backend.adoptLogin &&
    openAccountSelector({ ...deps.terminal, accountGiven: false })
  ) {
    await backend.adoptLogin();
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
    if (command.ending) return ok(await runLogins(backend, guided(deps, entry)));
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
  if (command.verb === "switch" && command.auto) {
    const terminal = openAccountSelector({ ...deps.terminal, accountGiven: false });
    if (!terminal || !deps.autoSwitch || !deps.selectAccount || !backend.live) {
      return fail(2, AUTOSWITCH_NEEDS_TERMINAL);
    }
  }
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
  // An account whose own stored login was rejected cannot be switched to by hand: log it in,
  // and the login makes it the active one. Only that: a row whose Claude Code login item and
  // config file disagree is switched, which settles it, and never logged in.
  if (command.ifExhausted === undefined && target.table.status === LOG_IN_AGAIN) {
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

/** A chosen action other than a removal or the auto-switch screen, which the selector runs itself. */
type SelectorAction = Exclude<
  AccountChoice,
  { kind: "cancel" } | { kind: "remove" } | { kind: "auto" } | { kind: "priority" }
>;

/** An action's line as a reopened screen takes it; `noticeFailed` only when the action failed. */
type ActionLine = Pick<SelectorExtras, "notice" | "noticeFailed">;

function actionLine(ran: { notice: string | undefined; failed: boolean }): ActionLine {
  if (ran.notice === undefined) return {};
  return { notice: ran.notice, ...(ran.failed ? { noticeFailed: true } : {}) };
}

/** One chosen action's outcome, and the line the reopened selector shows for it. */
async function runChosen(
  command: AccountCommand,
  run: () => Promise<string[]>
): Promise<{
  result: AccountCommandResult;
  notice: string | undefined;
  cancelled: boolean;
  failed: boolean;
}> {
  try {
    const lines = await run();
    return { result: ok(lines), notice: resultLine(lines), cancelled: false, failed: false };
  } catch (err) {
    const cancelled = err instanceof AccountCancelled;
    const notice = cancelled ? CANCELLED : err instanceof Error ? err.message : String(err);
    return {
      result: failure(command, err),
      notice,
      cancelled,
      failed: !cancelled,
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
 *
 * In `switch` on a backend with a live view (Claude), the selector refreshes
 * usage and switches automatically while open (`LiveAccounts`). The refresh in
 * flight ends before any chosen action runs and before esc returns, and the
 * lines of the switches it made are printed with the actions' lines.
 *
 * `f` there opens the auto-switch screen ({@link inScreen}); esc there comes
 * back to the selector, Ctrl+C leaves the command. `claudish autoswitch` opens
 * the screen alone: no selector before or after it, and esc ends the command.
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
  // Built only when the selector can open: without a terminal nothing is read or switched.
  const live =
    command.verb === "switch" &&
    backend.live !== undefined &&
    openAccountSelector({ ...deps.terminal, accountGiven: false })
      ? backend.live()
      : undefined;
  const offered: SelectorExtras = {
    ...(add ? { add } : {}),
    ...(remove ? { remove } : {}),
    ...(live ? { live, reread: () => backend.rows() } : {}),
    ...(live && backend.setPriority ? { reorder: true } : {}),
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  let last: AccountCommandResult | undefined;
  let current = rows;
  let extras: SelectorExtras = offered;
  // The automatic switches the live view made, printed in the order they happened.
  const drained = async (): Promise<string[]> => {
    if (!live) return [];
    await live.settle();
    return live.drain();
  };
  const finished = (): AccountCommandResult =>
    stdout.length === 0 && stderr.length === 0 && !last
      ? LEFT
      : { stdout, stderr, exitCode: last?.exitCode ?? 0 };
  // The auto-switch screen until it is left; false when Ctrl+C leaves the command.
  const screen = async (): Promise<boolean> => {
    if (!live || !deps.autoSwitch) return true;
    const left = await inScreen(command, entry, current, deps, backend, live, act);
    stdout.push(...left.stdout);
    stderr.push(...left.stderr);
    if (left.last) last = left.last;
    try {
      current = await backend.rows();
    } catch {
      /* the selector shows the rows it had */
    }
    extras = { ...offered, ...(left.notice === undefined ? {} : { notice: left.notice }) };
    return left.kind === "back";
  };
  // `claudish autoswitch` is a screen of its own: no selector before it, and leaving it ends the
  // command. Only the selector's `f` comes back to the selector.
  if (command.auto) {
    await screen();
    return finished();
  }
  for (;;) {
    const choice = await choose(command, entry, current, deps, backend, extras);
    if ("result" in choice) {
      stdout.push(...(await drained()));
      if (!last && stdout.length === 0) return choice.result;
      return { stdout, stderr, exitCode: last?.exitCode ?? choice.result.exitCode };
    }
    if (choice.kind === "cancel") return LEFT;
    stdout.push(...(await drained()));
    if (choice.kind === "auto") {
      if (!(await screen())) return finished();
      continue;
    }
    if (choice.kind === "priority") {
      const order = choice.order;
      const ran = await runChosen(command, () => need(backend.setPriority).call(backend, order));
      last = ran.result;
      stderr.push(...last.stderr);
      try {
        current = await backend.rows();
      } catch {
        /* the selector shows the rows it had */
      }
      extras = {
        ...offered,
        ...actionLine(ran),
        focusId: choice.focus,
      };
      continue;
    }
    const ran = await runChosen(command, () =>
      choice.kind === "remove"
        ? backend.remove({ id: choice.row.id }, { yes: true, disable: false, deleteFile: false })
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
        : actedOn(choice, before, current, notice);
    extras = {
      ...offered,
      ...actionLine(ran),
      ...(focusId === undefined ? {} : { focusId }),
    };
  }
}

/** How the auto-switch screen was left, and what its changes printed. */
interface ScreenLeft {
  kind: "back" | "cancel";
  /** The line the selector shows when it opens again. */
  notice?: string;
  stdout: string[];
  stderr: string[];
  last?: AccountCommandResult;
}

/**
 * The auto-switch screen, kept open across the switch-at changes made in it:
 * automatic switching is turned on first when it is off; each change runs
 * with the screen closed, then the screen opens again at once with the
 * change's line and a fresh refresh. `f` turns switching off or on and the
 * screen stays open; esc goes back with the setting unchanged, Ctrl+C leaves
 * the command. The
 * lines of the automatic switches made while it was open are printed with
 * the changes' lines.
 */
async function inScreen(
  command: AccountCommand,
  entry: ProviderAccounts,
  rows: AccountRow[],
  deps: AccountDispatchDeps,
  backend: AccountBackend,
  live: LiveAccounts,
  act: (choice: SelectorAction) => Promise<string[]>
): Promise<ScreenLeft> {
  const out: ScreenLeft = { kind: "back", stdout: [], stderr: [] };
  const record = (ran: { result: AccountCommandResult; cancelled: boolean }) => {
    // The screen ran and closed normally: a refused action inside it is said on its notice line
    // (and in the amber lines) and printed when it closes, but the command exits 0.
    out.last = { ...ran.result, exitCode: 0 };
    if (!ran.cancelled) out.stdout.push(...ran.result.stdout);
    out.stderr.push(...ran.result.stderr);
  };
  const drain = async () => {
    await live.settle();
    out.stdout.push(...live.drain());
  };
  let line: ActionLine = {};
  const state = live.followState ? await live.followState().catch(() => undefined) : undefined;
  if (state === "off") {
    const ran = await runChosen(command, () => need(backend.setFollow).call(backend, "on"));
    record(ran);
    if (ran.result.exitCode !== 0) line = actionLine(ran);
  }
  let current = rows;
  let focusId: string | undefined;
  // The one switcher: this screen switches for every session while it is open and no other
  // session does; otherwise it asks the session that does.
  const switcher = live.switcher;
  await switcher?.claim().catch(() => false);
  const giveBack = () => switcher?.stop().catch(() => {});
  const holdForLogin = () => switcher?.claim({ requests: false }).catch(() => false);
  /**
   * The step screens of a guided run: while one waits for a key another session may switch, and
   * while a login runs this one holds the switching and runs no request.
   */
  const sharingSwitching = (steps: LoginSteps): LoginSteps => ({
    ask: async (step) => {
      await giveBack();
      const answer = await steps.ask(step);
      if (answer === "login") await holdForLogin();
      return answer;
    },
    finished: async (lines) => {
      await giveBack();
      await steps.finished(lines);
    },
  });
  /** The screen opens after a login: a key typed during it is not meant for the screen. */
  let dropTypedKeys = false;
  let pending: PendingSwitch | undefined;
  /** Ask the owner to run `kind`; the request this screen then waits on, or undefined to run it here. */
  const ask = async (
    kind: ScreenSwitchKind,
    accountId?: string,
    name?: string
  ): Promise<PendingSwitch | undefined> => {
    if (!switcher) return undefined;
    let asked: ScreenSwitchAsk;
    try {
      asked = await switcher.request(kind, accountId);
    } catch (err) {
      // Fail closed: the session that switches could not be asked, so nothing runs here either.
      const reason = `the switching session could not be asked: ${err instanceof Error ? err.message : String(err)}`;
      return {
        id: "unreachable",
        owner: "the switching session",
        kind,
        ...(name === undefined ? {} : { name }),
        outcome: async () => ({ outcome: "refused", reason }),
      };
    }
    if (asked.kind === "run-here") return undefined;
    return {
      id: asked.id,
      owner: asked.owner,
      kind,
      ...(name === undefined ? {} : { name }),
      outcome: (id) => switcher.outcome(id),
    };
  };
  // An action run with the screen open (a switch by hand, automatic switching on or off): the
  // screen opens again at once with it as a local pending, says it is running, and shows its
  // result line when it settles. Its lines are recorded, and the rows read again, as before.
  let running: Promise<void> | undefined;
  const runOpen = (
    o: { kind: ScreenSwitchKind; name?: string; running: string },
    action: () => Promise<string[]>,
    after: (ran: Awaited<ReturnType<typeof runChosen>>) => Promise<void>
  ) => {
    const settled = runChosen(command, action).then(async (ran) => {
      record(ran);
      line = actionLine(ran);
      await after(ran);
      try {
        current = await backend.rows();
      } catch {
        /* the screen keeps the rows it had until its refresh reads them */
      }
      return ran;
    });
    running = settled.then(() => undefined);
    live.acting?.(running);
    line = { notice: o.running };
    pending = {
      id: "here",
      owner: "this session",
      kind: o.kind,
      ...(o.name === undefined ? {} : { name: o.name }),
      local: true,
      outcome: async () => {
        const ran = await settled;
        return {
          outcome: ran.result.exitCode === 0 ? "done" : "refused",
          ...(ran.notice === undefined ? {} : { notice: ran.notice }),
        };
      },
    };
  };
  try {
    for (;;) {
      // At each opening, while automatic switching is on: an account added since gets its pairs
      // approved. Never awaited by the screen: a refusal only means Claude Code asks.
      void backend.syncAccountMoves?.().catch(() => undefined);
      const choice = await need(deps.autoSwitch).call(deps, {
        entry,
        rows: current,
        live,
        ...line,
        ...(focusId === undefined ? {} : { focusId }),
        ...(pending === undefined ? {} : { pending }),
        ...(backend.loginDecidesAccount === true ? { add: true } : {}),
        ...(dropTypedKeys ? { fresh: true } : {}),
      });
      dropTypedKeys = false;
      // A wait goes with the screen that showed it. An action run here has settled before the
      // screen answered; it is awaited again so its lines are recorded before the next one.
      pending = undefined;
      if (running) {
        await running;
        running = undefined;
      }
      await drain();
      if (choice.kind === "cancel") return { ...out, kind: "cancel" };
      if (choice.kind === "back") return out;
      if (choice.kind === "stop" || choice.kind === "start") {
        const on = choice.kind === "start";
        const queued = await ask(on ? "follow-on" : "follow-off");
        if (queued) {
          pending = queued;
          line = { notice: askedNotice(queued) };
          continue;
        }
        runOpen(
          {
            kind: on ? "follow-on" : "follow-off",
            running: `Turning auto-switch ${on ? "on" : "off"}…`,
          },
          () => need(backend.setFollow).call(backend, on ? "on" : "off"),
          async (ran) => {
            // The screen stays open either way. Off gives the switching back, so another session
            // may take it; on takes it again when nobody holds it. A refused change keeps what was held.
            if (ran.result.exitCode === 0) {
              if (on) await switcher?.claim().catch(() => false);
              else await switcher?.stop().catch(() => {});
            }
          }
        );
        continue;
      }
      if (choice.kind === "priority") {
        // `[` / `]` pin the order shown; `r` goes back to the measured one.
        const order = choice.order;
        const ran = await runChosen(command, async () => {
          if (!backend.setPriority) {
            throw new AccountCommandError(1, `a priority order is not supported for ${entry.key}.`);
          }
          return backend.setPriority(order);
        });
        record(ran);
        line = actionLine(ran);
        if (choice.focus !== undefined) focusId = choice.focus;
        try {
          current = await backend.rows();
        } catch {
          /* the screen keeps the rows it had until its refresh reads them */
        }
        continue;
      }
      if (choice.kind === "add") {
        // The selector's own `a`: the login runs in its dialog with the screen closed, then the
        // screen opens again on the account it added.
        const before = current;
        const ran = await runChosen(command, () => act({ kind: "add" }));
        record(ran);
        line = actionLine(ran);
        try {
          current = await backend.rows();
        } catch {
          /* the screen keeps the rows it had until its refresh reads them */
        }
        const fresh = current.find((r) => !before.some((b) => b.id === r.id));
        if (fresh) focusId = fresh.id;
        continue;
      }
      if (choice.kind === "login" || choice.kind === "login-all") {
        // The logins run in their dialog with the screen closed, one after another.
        const only = choice.kind === "login" ? { only: choice.id } : {};
        if (choice.kind === "login") focusId = choice.id;
        const { runLogin, steps } = guided(deps, entry);
        await holdForLogin();
        const ran = await runChosen(command, () =>
          runLogins(backend, {
            ...(runLogin ? { runLogin } : {}),
            ...(steps ? { steps: sharingSwitching(steps) } : {}),
            ...only,
          })
        );
        record(ran);
        line = actionLine(ran);
        try {
          current = await backend.rows();
        } catch {
          /* the screen keeps the rows it had until its refresh reads them */
        }
        // Read now: `f` here, or another session, may have turned it on or off since.
        const follow = await live.followState?.().catch(() => undefined);
        if (follow === "off") await giveBack();
        else await switcher?.claim().catch(() => false);
        dropTypedKeys = true;
        continue;
      }
      if (choice.kind === "use") {
        // The selector's own switch: the same path, grant, result lines and refusals as its ⏎.
        // Resolved against the rows as they are now (another session may have switched since the
        // screen opened); a failed read keeps the rows it had.
        try {
          current = await backend.rows();
        } catch {
          /* the rows it had */
        }
        const row = current.find((r) => r.id === choice.id);
        focusId = choice.id;
        if (!row) {
          line = { notice: `no ${entry.key} account has the id ${choice.id}.` };
          continue;
        }
        if (row.table.status === "active") {
          line = { notice: `${row.table.account} is already active.` };
          continue;
        }
        const queued = await ask("use", row.id, row.table.account);
        if (queued) {
          pending = queued;
          line = { notice: askedNotice(queued) };
          continue;
        }
        // A login (a row to log in again) or a question runs in this terminal: the screen closes
        // for it, as before. Any other switch runs with the screen open.
        const asks =
          row.table.status === LOG_IN_AGAIN ||
          (await backend.switchAsks?.().catch(() => true)) === true;
        if (!asks) {
          runOpen(
            { kind: "use", name: row.table.account, running: `Switching to ${row.table.account}…` },
            () => act({ kind: "row", row }),
            async () => {}
          );
          continue;
        }
        const ran = await runChosen(command, () => act({ kind: "row", row }));
        record(ran);
        line = actionLine(ran);
        try {
          current = await backend.rows();
        } catch {
          /* the screen keeps the rows it had until its refresh reads them */
        }
        continue;
      }
      const ran = await runChosen(command, () =>
        choice.scope === "all"
          ? need(backend.setSwitchAt).call(backend, choice.change)
          : need(backend.setMaximum).call(backend, { id: choice.id }, choice.change)
      );
      record(ran);
      line = actionLine(ran);
      focusId = choice.scope === "account" ? choice.id : focusId;
      try {
        current = await backend.rows();
      } catch {
        /* the screen keeps the rows it had until its refresh reads them */
      }
    }
  } finally {
    // An action still running ends before the screen gives the switching back.
    if (running) await running.catch(() => {});
    // Every way out of the screen, Ctrl+C included, gives the switching back.
    await switcher?.stop().catch(() => {});
  }
}

/** The notice while the screen waits on the owner: `Asked <owner> to switch to <name>.` */
export function askedNotice(p: Pick<PendingSwitch, "owner" | "kind" | "name">): string {
  if (p.kind === "use") return `Asked ${p.owner} to switch to ${p.name ?? "the account"}.`;
  return `Asked ${p.owner} to turn auto-switch ${p.kind === "follow-on" ? "on" : "off"}.`;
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
  // The selector's rows may carry a usage read; a failed read shows the plain rows. A live
  // selector reads usage itself as soon as it is open, so it opens at once (at start and after an
  // action such as a login) instead of over an empty screen while the same read runs first.
  const shown =
    backend.selectorRows && !extras.live ? await backend.selectorRows().catch(() => rows) : rows;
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
