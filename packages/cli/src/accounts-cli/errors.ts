/**
 * The outcomes a backend reports by throwing. Anything else thrown is a
 * refusal or failure, exit 1.
 */

/** Exit 1 (refused, nothing written), 2 (usage) or 3 (the outcome is unknown). */
export class AccountCommandError extends Error {
  constructor(
    readonly exitCode: 1 | 2 | 3,
    message: string,
    /** Lines for stdout beside the refusal, such as a follow's JSON outcome. */
    readonly stdout: readonly string[] = []
  ) {
    super(message);
    this.name = "AccountCommandError";
  }
}

/** The user declined a prompt or closed the selector: exit 0, nothing changed. */
export class AccountCancelled extends Error {
  constructor() {
    super("Cancelled. Nothing changed.");
    this.name = "AccountCancelled";
  }
}

export function exitCodeOf(err: unknown): 1 | 2 | 3 {
  return err instanceof AccountCommandError ? err.exitCode : 1;
}

export function errorTextOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `err` with the lines printed before it; a cancel stays a cancel. */
export function withLines(err: unknown, lines: readonly string[]): unknown {
  if (err instanceof AccountCancelled || lines.length === 0) return err;
  const own = err instanceof AccountCommandError ? err.stdout : [];
  return new AccountCommandError(exitCodeOf(err), errorTextOf(err), [...lines, ...own]);
}
