/**
 * Logs in to the accounts that need it, one browser login after another, each asked for first.
 *
 * Which account a login reached is what the login itself reports (`onAccount`), never what the
 * rows look like afterwards: a browser that stayed signed in to another account logs that one in,
 * and a right login may still end soon. The asked account is asked again until its own login is
 * saved, or the user skips it or stops.
 *
 * Only a browser login starts a login's next term, and each one makes its account the active one.
 * So the active account comes last, and the account active at the start is made active again at
 * the end.
 */

import { printable } from "../auth/accounts/types.js";
import type { AccountBackend, AccountRow, LoginRunner, SignedInAccount } from "./backend.js";
import {
  AccountCancelled,
  AccountCommandError,
  errorTextOf,
  exitCodeOf,
  withLines,
} from "./errors.js";
import { LOG_IN_AGAIN } from "./views/account-table.js";

/** One account's screen: which one, its place in the run, and what the last login did. */
export interface LoginStep {
  step: number;
  total: number;
  /** `email` is the label when the account has none; `orgName` only where the email is not enough. */
  account: { email: string; orgName?: string };
  message?: { text: string; tone: "ok" | "warn" | "error" };
  /** Offers `s`. */
  skip: boolean;
}

/** The screens of a guided run (`picker/login-step-run.tsx`). */
export interface LoginSteps {
  ask(step: LoginStep): Promise<"login" | "skip" | "stop">;
  /** The closing screen, with its lines. */
  finished(lines: string[]): Promise<void>;
}

export interface RunLoginsOptions {
  /** This account only, and its first login starts at once, with no screen before it. */
  only?: string;
  runLogin?: LoginRunner;
  /** Absent without a terminal: nothing is asked, and the first cancel or failure ends the run. */
  steps?: LoginSteps;
}

const isActive = (row: AccountRow) => row.table.status === "active";

/** An enabled account whose login was rejected, has ended or ends soon. */
export function needsLogin(row: AccountRow): boolean {
  return (
    row.enabled !== false && (row.loginEnds !== undefined || row.table.status === LOG_IN_AGAIN)
  );
}

/** The rows that need a login: rejected ones, then the first to end, the active one last. */
export function rowsToLogIn(rows: readonly AccountRow[]): AccountRow[] {
  const endsAt = (row: AccountRow) =>
    row.table.status === LOG_IN_AGAIN ? 0 : (row.loginEnds?.at ?? 0);
  return rows
    .filter(needsLogin)
    .sort((a, b) => Number(isActive(a)) - Number(isActive(b)) || endsAt(a) - endsAt(b));
}

/** Logs in to every account that needs it, or to `only`; answers the lines to print. */
export async function runLogins(backend: AccountBackend, o: RunLoginsOptions): Promise<string[]> {
  const rows = await backend.rows();
  const due = rowsToLogIn(rows);
  const queue = o.only === undefined ? due : due.filter((row) => row.id === o.only);
  if (queue.length === 0) {
    return [o.only === undefined ? "No logins end soon." : "That account needs no login."];
  }
  return new LoginRun(backend, o, rows, queue).run();
}

type Named = Pick<AccountRow, "id" | "label" | "email" | "orgName">;

type RunEnd = { kind: "finished" } | { kind: "stopped" } | { kind: "failed"; err: unknown };

class LoginRun {
  private readonly start: AccountRow | undefined;
  private readonly done = new Set<string>();
  private readonly skipped = new Set<string>();
  /** Every known account's email, compared to tell two accounts with one email apart. */
  private readonly emails = new Map<string, string | undefined>();
  private readonly lines: string[] = [];
  /** Where the last login's own lines begin in `lines`. */
  private lastLoginAt = 0;
  /** The account the last login reached; undefined while there was none. */
  private lastId: string | undefined;
  /**
   * Why the last attempt whose login program ran to its end failed: the login may have moved, or
   * an account been added. Undefined once a later login reached its account.
   */
  private ranFailure: string | undefined;
  /** Why the last login failed; undefined when it did not, or was cancelled. */
  private failure: string | undefined;
  private message: LoginStep["message"];

  constructor(
    private readonly backend: AccountBackend,
    private readonly o: RunLoginsOptions,
    rows: readonly AccountRow[],
    private readonly queue: readonly AccountRow[]
  ) {
    this.start = rows.find(isActive);
    for (const row of rows) this.know(row);
  }

  async run(): Promise<string[]> {
    const end = await this.walk().catch((err: unknown): RunEnd => ({ kind: "failed", err }));
    // The outcome is unknown: no switch on top of it.
    if (end.kind === "failed" && exitCodeOf(end.err) === 3) throw withLines(end.err, this.lines);
    let switchedBack = false;
    let refused: { err: unknown } | undefined;
    try {
      switchedBack = await this.switchBack();
    } catch (err) {
      refused = { err };
    }
    if (end.kind === "finished" && this.o.only === undefined && this.done.size > 0) {
      await this.o.steps?.finished(this.closingLines());
    }
    if (refused) {
      const left = end.kind === "failed" ? stdoutOf(end.err) : [];
      const why = this.failure ?? this.ranFailure;
      throw withLines(refused.err, [...this.lines, ...left, ...(why === undefined ? [] : [why])]);
    }
    return this.result(end, switchedBack);
  }

  /** Asks and logs in, account by account, until each is done or skipped, or the run ends early. */
  private async walk(): Promise<RunEnd> {
    for (let row = this.next(); row; row = this.next()) {
      const answer = await this.ask(row);
      if (answer === "stop") return { kind: "stopped" };
      if (answer === "skip") {
        this.skipped.add(row.id);
        continue;
      }
      try {
        this.message = this.landed(row, await this.signIn(row));
      } catch (err) {
        const end = this.failed(err);
        if (end) return end;
      }
    }
    return { kind: "finished" };
  }

  /** The run's end after `err`; undefined when the next screen says it and asks again. */
  private failed(err: unknown): RunEnd | undefined {
    const { steps, only } = this.o;
    const cancelled = err instanceof AccountCancelled;
    this.failure = cancelled ? undefined : errorTextOf(err);
    if (!steps || only !== undefined || exitCodeOf(err) === 3) return { kind: "failed", err };
    this.lines.push(...stdoutOf(err));
    this.message = cancelled
      ? { text: "Login not finished.", tone: "warn" }
      : { text: errorTextOf(err), tone: "error" };
    return undefined;
  }

  /** The user's answer for `row`; `login` where nothing is asked. */
  private async ask(row: AccountRow): ReturnType<LoginSteps["ask"]> {
    const { steps, only } = this.o;
    if (!steps || (only !== undefined && !this.message)) return "login";
    const answer = await steps.ask(this.stepFor(row));
    this.message = undefined;
    return answer;
  }

  private next(): AccountRow | undefined {
    return this.queue.find((row) => !this.done.has(row.id) && !this.skipped.has(row.id));
  }

  private get place(): number {
    return this.done.size + this.skipped.size + 1;
  }

  private stepFor(row: AccountRow): LoginStep {
    return {
      step: this.place,
      total: this.queue.length,
      account: this.shown(row),
      ...(this.message ? { message: this.message } : {}),
      skip: this.o.only === undefined,
    };
  }

  /** One browser login; resolves to the account it reached. */
  private async signIn(row: AccountRow): Promise<SignedInAccount> {
    const total = this.queue.length;
    const count = total === 1 ? "" : ` (${this.place} of ${total})`;
    const { runLogin } = this.o;
    const reached: SignedInAccount[] = [];
    let ran = false;
    this.failure = undefined;
    try {
      const lines = await this.backend.signIn(
        { ref: { id: row.id } },
        {
          fromHarness: false,
          note: `Log in as ${this.nameOf(row)}${count}.`,
          ...(runLogin
            ? {
                runLogin: async (...call: Parameters<LoginRunner>) => {
                  const code = await runLogin(...call);
                  ran = true;
                  return code;
                },
              }
            : {}),
          onAccount: (account) => {
            reached.push(account);
            this.lastId = account.id;
            this.know(account);
          },
        }
      );
      const account = reached[0];
      if (!account) throw new Error("claudish couldn't tell which account logged in.");
      this.ranFailure = undefined;
      this.lastLoginAt = this.lines.length;
      this.lines.push(...lines);
      return account;
    } catch (err) {
      if (ran && !(err instanceof AccountCancelled) && exitCodeOf(err) !== 2) {
        this.ranFailure = errorTextOf(err);
      }
      throw err;
    }
  }

  /** Records the account a login reached, and says what that means for the asked one. */
  private landed(asked: AccountRow, account: SignedInAccount): LoginStep["message"] {
    const { id } = account;
    if (account.rejected) {
      const text = "Login not accepted.";
      // With nobody to ask, the run ends here.
      if (!this.o.steps) throw new AccountCommandError(1, text);
      // Its own line says it logged in: the printed lines must not end on that.
      this.lines.push(text);
      return { text, tone: "error" };
    }
    if (this.done.has(id) || !this.queue.some((row) => row.id === id)) {
      const added = account.added ? " Added to your accounts." : "";
      const text = `Wrong account: ${this.nameOf(account)}.${added}`;
      // With nobody to ask, the same browser would reach the same account again.
      if (!this.o.steps) throw new AccountCommandError(1, text);
      return { text, tone: "warn" };
    }
    this.skipped.delete(id);
    this.done.add(id);
    const left = this.queue.length - this.done.size - this.skipped.size;
    const said = id === asked.id ? "Outstanding!" : `${this.nameOf(account)} is done.`;
    return { text: `${said} ${left} left.`, tone: "ok" };
  }

  /** Makes the account active at the start active again; false when nothing had to be switched. */
  private async switchBack(): Promise<boolean> {
    const { start, backend, lastId } = this;
    if (!start || !backend.switchTo || (lastId === undefined && this.ranFailure === undefined)) {
      return false;
    }
    const rows = await backend.rows().catch(() => undefined);
    // Without the rows, the account the last login reached is the one active now.
    if ((rows ? rows.find(isActive)?.id : lastId) === start.id) return false;
    const printed = await backend.switchTo({ id: start.id }, { yes: true });
    // One account: its own login's line stays the last one.
    const oneDone = this.o.only !== undefined && this.done.has(this.o.only);
    this.lines.splice(oneDone ? this.lastLoginAt : this.lines.length, 0, ...printed);
    return true;
  }

  private closingLines(): string[] {
    const total = this.queue.length;
    if (this.done.size === total) {
      return [total === 1 ? "Outstanding!" : `Outstanding! All ${total} done.`];
    }
    const skipped = this.queue.filter((row) => this.skipped.has(row.id));
    return [
      `${this.done.size} of ${total} done.`,
      `Skipped: ${skipped.map((row) => this.nameOf(row)).join(", ")}.`,
    ];
  }

  /** What the run throws instead of returning its lines: a failure, or a cancel with no lines. */
  private thrown(end: RunEnd, switchedBack: boolean): unknown {
    const { only, steps } = this.o;
    const { lines, queue } = this;
    const loggedIn = this.lastId !== undefined;
    if (end.kind === "failed") {
      const cancelled = end.err instanceof AccountCancelled && lines.length > 0;
      // One account, asked again after another one logged in: the lines say what failed.
      const said = only !== undefined && steps !== undefined && loggedIn;
      return cancelled || said ? undefined : withLines(end.err, lines);
    }
    const nothing = !loggedIn && !switchedBack && lines.length === 0;
    return nothing && (end.kind === "stopped" || queue.length === 1)
      ? new AccountCancelled()
      : undefined;
  }

  private result(end: RunEnd, switchedBack: boolean): string[] {
    const { only } = this.o;
    const { lines, queue, done } = this;
    const total = queue.length;
    // The run ends without a login after that failure, which may have changed something.
    const gaveUp = end.kind !== "failed" || end.err instanceof AccountCancelled;
    if (gaveUp && this.ranFailure !== undefined) lines.push(this.ranFailure);
    const thrown = this.thrown(end, switchedBack);
    if (thrown) throw thrown;
    const asked = queue[0];
    if (only !== undefined && asked && !done.has(asked.id)) {
      if (end.kind === "failed" && !(end.err instanceof AccountCancelled)) {
        lines.push(...stdoutOf(end.err), errorTextOf(end.err));
      }
      lines.push(`${this.nameOf(asked)} still needs a login.`);
    }
    if (end.kind === "finished" && total > 1) {
      const count = done.size === total ? `${total}` : `${done.size} of ${total}`;
      lines.push(`${count} accounts logged in.`);
    }
    return lines;
  }

  private know(account: Named): void {
    this.emails.set(account.id, account.email && printable(account.email).toLowerCase());
  }

  /** The account's email, with its organization when another known account has the same email. */
  private shown(account: Named): LoginStep["account"] {
    const email = printable(account.email || account.label);
    const orgName = printable(account.orgName ?? "");
    const same = [...this.emails].some(
      ([id, other]) => id !== account.id && other === email.toLowerCase()
    );
    return same && orgName !== "" ? { email, orgName } : { email };
  }

  private nameOf(account: Named): string {
    return accountName(this.shown(account));
  }
}

/** `<email>`, or `<email> (<organization>)`. */
export function accountName(account: LoginStep["account"]): string {
  return account.orgName ? `${account.email} (${account.orgName})` : account.email;
}

/** The lines printed before `err`. */
function stdoutOf(err: unknown): readonly string[] {
  return err instanceof AccountCommandError ? err.stdout : [];
}
