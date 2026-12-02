/**
 * Whether an account command may open the selector. Pure: the caller reads
 * `process.stdin.isTTY` and `process.stdout.isTTY` and passes them in.
 *
 * The selector draws on stdout and reads keys from stdin, so it needs a
 * terminal on both. With either side redirected (a pipe, a file, an agent's
 * shell) a command that names no account is refused with a line naming the
 * accounts instead, before any browser, lock or store.
 */

export interface SelectorGateInput {
  stdinTTY: boolean;
  stdoutTTY: boolean;
  accountGiven: boolean;
}

export function openAccountSelector(input: SelectorGateInput): boolean {
  return !input.accountGiven && input.stdinTTY && input.stdoutTTY;
}

/** The exact complement among commands that name no account. */
export function refuseWithoutAccount(input: SelectorGateInput): boolean {
  return !input.accountGiven && !(input.stdinTTY && input.stdoutTTY);
}
