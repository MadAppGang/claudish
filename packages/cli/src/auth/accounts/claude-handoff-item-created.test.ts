/**
 * `add-generic-password -U` updates the item it finds, and creates one when it
 * finds none. A switch whose item disappeared after the locked read would then
 * read back T's login in a NEW item, without Claude Code's access settings. The
 * item's creation date, read under the locks and again at read-back, tells an
 * update from a creation.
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
// Restored at the end: one Bun process runs every test file.
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE", "CLAUDISH_ACCOUNTS_DIR"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-item-created-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { ClaudeHandoffError, recoverClaudeHandoff } = await import("./claude-handoff.js");
const { T, T_TOKENS, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeOwnership } = await import("./claude-ownership.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(opts: Parameters<typeof switchSetup>[0] = {}) {
  const s = await switchSetup(opts);
  setups.push(s);
  return s;
}

test("a switch whose write updates the item commits both owners", async () => {
  const s = await setup();
  const lines = await runSwitch(s);
  expect(lines[0]).toContain("Switched to target (active).");
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.handoff).toBeUndefined();
  expect(
    claudeOwnership(snapshot, { provider: "native-anthropic", id: T, label: "target" }).kind
  ).toBe("claude-code");
});

test("an item deleted after the locked read and created by the write: exit 3, no owner commit", async () => {
  const s = await setup({
    beforeWrite: (fake) => fake.setItem(null),
  });
  let error: unknown;
  try {
    await runSwitch(s);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ClaudeHandoffError);
  expect((error as InstanceType<typeof ClaudeHandoffError>).exitCode).toBe(3);
  expect((error as Error).message).toContain("created");
  // The write did land: T's login is in a new item.
  const oauth = s.fake.item()?.claudeAiOauth as Record<string, unknown> | undefined;
  expect(oauth?.accessToken).toBe(T_TOKENS.access);
  // No owner was committed: the journal is still open.
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.handoff?.to).toBe(T);

  // Recovery does not settle a journal whose item was created anew as `completed`.
  const outcome = await recoverClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps });
  expect(outcome).toBe("other-item-state");
});
