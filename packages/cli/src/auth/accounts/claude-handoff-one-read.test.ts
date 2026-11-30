/**
 * The switch names the account in Claude Code's item from the same read whose
 * bytes it later proves unchanged under the locks and saves as H's login. A
 * second read for the account's name could see another login than the one the
 * switch saves and writes over.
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
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-one-read-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { H, H_TOKENS, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(scratch, { recursive: true, force: true });
});

const OTHER = { access: "sk-ant-oat-other", refresh: "sk-ant-ort-other" };

test("the login saved as H's is the one whose account was named H", async () => {
  // Reads of the item's value: from the third on, the login flips between
  // another account's and H's on every read.
  const s = await switchSetup({
    beforeRead: (n, fake) => {
      if (n >= 3) fake.setItem(claudeCodeItemFor(n % 2 === 1 ? OTHER : H_TOKENS));
    },
  });
  setups.push(s);
  s.deps.profile = async () => ({ accountUuid: "other-uuid" });

  let error: unknown;
  try {
    await runSwitch(s);
  } catch (err) {
    error = err;
  }
  const saved = await s.store.read({ provider: "native-anthropic", id: H, label: "held" });
  expect(saved?.accessToken).not.toBe(OTHER.access);
  expect(error).toBeInstanceOf(Error);
});
