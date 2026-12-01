/**
 * `claudish switch claude --follow on|off` writes
 * `subscriptionAccounts["native-anthropic"].follow` and touches nothing of
 * Claude Code's: no grant is asked for.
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

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-setting-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { accountsCli } = await import("../run.js");
const { claudeBackend } = await import("./pool-claude.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { StateStore, setStateStoreForTests } = await import("../../auth/accounts/state-store.js");

const row = (id: string, label: string) => ({
  id,
  label,
  identity: { accountUuid: `${id}-uuid` },
  store: "file",
  enabled: true,
  addedAt: "2026-12-01T00:00:00.000Z",
});

let dir = "";
let config = "";
let state: InstanceType<typeof StateStore>;
beforeEach(() => {
  dir = mkdtempSync(join(scratch, "case-"));
  process.env.CLAUDISH_ACCOUNTS_DIR = join(dir, "accounts");
  config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: [row("aaaaaaaaaaaa", "work"), row("bbbbbbbbbbbb", "side")],
        },
      },
    })
  );
  setConfigFileOverride(config);
  state = new StateStore({ path: join(dir, "state.json"), lockPath: join(dir, "state.lock") });
  setStateStoreForTests(state);
  getAccountRegistry().invalidate();
});
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

function follow(value: "on" | "off") {
  return accountsCli(["switch", "claude", "--follow", value], {
    backendFor: async () =>
      claudeBackend({
        grantAccess: () => {
          throw new Error("--follow asked for a grant");
        },
      }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
}

const setting = () =>
  JSON.parse(readFileSync(config, "utf8")).subscriptionAccounts["native-anthropic"].follow;

test("--follow off writes off, and --follow on writes on", async () => {
  const off = await follow("off");
  expect(off.exitCode).toBe(0);
  expect(off.stdout.join("\n")).toContain("off");
  expect(setting()).toBe("off");
  const on = await follow("on");
  expect(on.exitCode).toBe(0);
  expect(on.stdout.join("\n")).toContain("on");
  expect(setting()).toBe("on");
});

test("--follow on while suspended says --resume is still needed", async () => {
  await state.commitFollow(() => ({ followSuspended: { at: Date.now(), reason: "test" } }));
  const on = await follow("on");
  expect(on.exitCode).toBe(0);
  expect(on.stdout.join("\n")).toContain("claudish switch claude --resume");
});

test("--follow on with one Claude account says it starts at two", async () => {
  const doc = JSON.parse(readFileSync(config, "utf8"));
  doc.subscriptionAccounts["native-anthropic"].accounts.pop();
  writeFileSync(config, JSON.stringify(doc));
  getAccountRegistry().invalidate();
  const on = await follow("on");
  expect(on.stdout.join("\n")).toContain("a second Claude account");
});
