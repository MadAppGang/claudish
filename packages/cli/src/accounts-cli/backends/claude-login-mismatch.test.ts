/**
 * `usage claude` and the account selector mark a Claude row `active` only when
 * both places Claude Code takes its account from name it: the login item and
 * `oauthAccount` in its config file. When they disagree, both rows involved say
 * `checking Claude Code's login`: never a reason to log in. Scratch HOME and CLAUDE_CONFIG_DIR; FakeClaudeCodeItem.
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
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-login-mismatch-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { H, T, T_BLOCK, switchSetup } = await import(
  "../../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeBackend } = await import("./pool-claude.js");
const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { resetAccountPoolsForTests } = await import("../../auth/accounts/pool.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

async function statuses(s: Setup): Promise<Record<string, string | undefined>> {
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  return Object.fromEntries(rows.map((row) => [row.id, row.table.status]));
}

test("the item and the config file both name H: H is active", async () => {
  const s = await setup();
  expect(await statuses(s)).toEqual({ [H]: "active", [T]: undefined });
});

test("the active row can be picked: a switch to it changes nothing", async () => {
  const s = await setup();
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  expect(rows.find((row) => row.id === H)?.notSwitchable).toBeUndefined();
});

test("the config file names T while the item holds H: both rows say checking, never log in again", async () => {
  const s = await setup();
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: T_BLOCK }));
  const checking = "checking Claude Code's login";
  expect(await statuses(s)).toEqual({ [H]: checking, [T]: checking });
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  // The status is the action; no line under the row repeats it.
  for (const id of [H, T]) expect(rows.find((row) => row.id === id)?.problem).toBeUndefined();
});

test("a mismatched active row can still be picked, so a switch to it can repair it", async () => {
  const s = await setup();
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: T_BLOCK }));
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  expect(rows.find((row) => row.id === H)?.notSwitchable).toBeUndefined();
});
