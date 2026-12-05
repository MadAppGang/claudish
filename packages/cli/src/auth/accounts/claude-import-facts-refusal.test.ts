/**
 * A Claude Code that does not match the facts claudish relies on is refused,
 * and the refusal tells the user what that means for their accounts: switching
 * is off until claudish is updated, Claude Code's /login replaces the held
 * account's login, and which command brings that login back to claudish.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, expect, test } = await import("bun:test");
const { requireClaudeCodeFacts } = await import("./claude-import.js");

afterAll(() => {
  setKeychainTestDeps(null);
});

async function refusalOf(promise: Promise<void>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected a refusal");
}

test("a facts mismatch says switching is off and how to recover the held login", async () => {
  const message = await refusalOf(
    requireClaudeCodeFacts(["item", "locks"], {
      env: {},
      claudeCodeBinary: async () => "x",
      checkFacts: () => [{ group: "item", name: "account-bound keys", expected: "a" }],
    })
  );
  expect(message).toContain(
    "does not match what claudish relies on: item account-bound keys. Nothing changed."
  );
  expect(message).toContain(
    "Switching Claude accounts is off until claudish is updated for this Claude Code version"
  );
  expect(message).toContain(
    "Claude Code's /login replaces the login of the account claudish holds"
  );
  expect(message).toContain("claudish add claude --from-claude-code");
  expect(message).toContain("not `claudish login claude`");
});

test("a mismatch only in a group not requested is not refused", async () => {
  await expect(
    requireClaudeCodeFacts(["item", "locks"], {
      env: {},
      claudeCodeBinary: async () => "x",
      checkFacts: () => [{ group: "usage", name: "usage endpoint", expected: "a" }],
    })
  ).resolves.toBeUndefined();
});

test("a binary text handed in with its path: the refusal names that path", async () => {
  const message = await refusalOf(
    requireClaudeCodeFacts(["item"], {
      env: {},
      claudeCodeBinary: async () => "x",
      claudeCodePath: "/opt/claude/versions/9.9.9",
      checkFacts: () => [{ group: "item", name: "account-bound keys", expected: "a" }],
    })
  );
  expect(message).toContain("Claude Code at /opt/claude/versions/9.9.9");
});
