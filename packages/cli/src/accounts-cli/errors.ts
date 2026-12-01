/**
 * The outcomes a backend reports by throwing. Anything else thrown is a
 * refusal or failure, exit 1.
 */

/** Exit 1 (refused, nothing written) or 3 (the outcome is unknown). */
export class AccountCommandError extends Error {
  constructor(
    readonly exitCode: 1 | 3,
    message: string
  ) {
    super(message);
    this.name = "AccountCommandError";
  }
}

/** The user declined a prompt or closed the selector: exit 0, nothing changed. */
export class AccountCancelled extends Error {
  constructor() {
    super("Cancelled; nothing was changed.");
    this.name = "AccountCancelled";
  }
}
