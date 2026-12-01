/**
 * `translated`: a management error becomes the account command's outcome.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { translated } = await import("./pool-common.js");
const { AccountCancelled, AccountCommandError } = await import("../errors.js");
const { LoginCancelledError } = await import("../../auth/accounts/errors.js");
const { ClaudeHandoffError } = await import("../../auth/accounts/claude-handoff.js");
const { ClaudeImportError } = await import("../../auth/accounts/claude-import.js");

afterAll(() => {
  setKeychainTestDeps(null);
});

async function outcome(err: Error): Promise<unknown> {
  try {
    await translated(async () => {
      throw err;
    });
  } catch (thrown) {
    return thrown;
  }
  return null;
}

test("a cancelled login or prompt is a cancellation", async () => {
  expect(await outcome(new LoginCancelledError())).toBeInstanceOf(AccountCancelled);
  const prompt = new Error("User force closed the prompt");
  prompt.name = "ExitPromptError";
  expect(await outcome(prompt)).toBeInstanceOf(AccountCancelled);
});

test("an unknown handoff or adoption outcome is exit 3", async () => {
  for (const err of [
    new ClaudeHandoffError("journal open", 3),
    new ClaudeImportError("item changed", 3),
  ]) {
    const thrown = await outcome(err);
    expect(thrown).toBeInstanceOf(AccountCommandError);
    expect((thrown as InstanceType<typeof AccountCommandError>).exitCode).toBe(3);
    expect((thrown as Error).message).toBe(err.message);
  }
});

test("a refusal passes through unchanged", async () => {
  const refusal = new ClaudeHandoffError("locks held", 1);
  expect(await outcome(refusal)).toBe(refusal);
});
