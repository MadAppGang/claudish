/**
 * A lock of Claude Code's that stays taken is reported with its age, measured
 * on the grant's own clock like every other wait of the lock functions.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, statSync } = await import("node:fs");
const { ClaudeCodeLockHeldError, withClaudeCodeLocks } = await import(
  "./claude-code-credentials.js"
);
const { claudeCodeLockPaths } = await import("./claude-code-facts.js");
const { FakeClaudeCodeItem } = await import("./claude-code-item.test-helper.js");

const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

test("the age of a taken lock is read on the grant's clock", async () => {
  const fake = new FakeClaudeCodeItem({ backend: "keychain-file" });
  fakes.push(fake);
  const grant = fake.grant("read");
  const [refreshLock] = claudeCodeLockPaths(grant.binding.configDir);
  if (!refreshLock) throw new Error("no refresh lock path");
  mkdirSync(refreshLock);
  // Claude Code took it 40 s ago, on the grant's clock.
  fake.clock = statSync(refreshLock).mtimeMs + 40_000;

  let error: unknown;
  try {
    await withClaudeCodeLocks(
      grant,
      grant.binding,
      { firstWaitMs: 0, laterWaitMs: 0 },
      async () => {
        throw new Error("the lock was taken over");
      }
    );
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ClaudeCodeLockHeldError);
  expect((error as InstanceType<typeof ClaudeCodeLockHeldError>).ageMs).toBe(40_000);
});
