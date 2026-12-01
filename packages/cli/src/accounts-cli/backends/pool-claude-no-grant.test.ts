/**
 * The Claude row verbs touch only claudish's own files, so they work when no
 * grant to Claude Code's login item can be made.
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

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { accountsCli } = await import("../run.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");

const ROW = {
  id: "aaaaaaaaaaaa",
  label: "work",
  identity: { accountUuid: "11111111-2222-3333-4444-555555555555", email: "w@example.com" },
  store: "file",
  enabled: true,
  addedAt: "2026-12-01T00:00:00.000Z",
};

let dir = "";
let config = "";
const saved: Record<string, string | undefined> = {};
const ENV = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"] as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-claude-rows-"));
  config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: { "native-anthropic": { generation: 1, accounts: [ROW] } },
    })
  );
  for (const name of ENV) saved[name] = process.env[name];
  // The grant refuses: no Keychain, and no CLAUDE_CONFIG_DIR for the file backend.
  process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDISH_ACCOUNTS_DIR = join(dir, "accounts");
  setConfigFileOverride(config);
  getAccountRegistry().invalidate();
});

afterEach(() => {
  setConfigFileOverride(null);
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  setKeychainTestDeps(null);
});

function rows(): Array<Record<string, unknown>> {
  const doc = JSON.parse(readFileSync(config, "utf8"));
  return doc.subscriptionAccounts["native-anthropic"].accounts;
}

async function run(argv: string[]): Promise<void> {
  const result = await accountsCli(argv, { terminal: { stdinTTY: false, stdoutTTY: false } });
  expect(result.stderr).toEqual([]);
  expect(result.exitCode).toBe(0);
}

test("remove --disable claude works with no grant to Claude Code's item", async () => {
  await run(["remove", "claude", "work", "--disable"]);
  expect(rows()[0]?.enabled).toBe(false);
});

test("login --enable claude works with no grant to Claude Code's item", async () => {
  await run(["remove", "claude", "work", "--disable"]);
  await run(["login", "claude", "work", "--enable"]);
  expect(rows()[0]?.enabled).toBe(true);
});

test("login --rename claude works with no grant to Claude Code's item", async () => {
  await run(["login", "claude", "work", "--rename", "home"]);
  expect(rows()[0]?.label).toBe("home");
});

test("remove claude works with no grant to Claude Code's item", async () => {
  await run(["remove", "claude", "work", "--yes"]);
  expect(rows()).toHaveLength(0);
});

test("add claude with no terminal: exit 2 before any grant, read or login", async () => {
  const { claudeBackend } = await import("./pool-claude.js");
  const result = await accountsCli(["add", "claude", "side"], {
    terminal: { stdinTTY: false, stdoutTTY: false },
    backendFor: async () =>
      claudeBackend({
        interactive: false,
        grantAccess: () => {
          throw new Error("unexpected grant");
        },
      }),
  });
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toEqual([
    "claudish add claude: needs a terminal: it runs Claude Code's browser login " +
      "(claude auth login --claudeai). Usage: claudish add claude [<account>], in a terminal.",
  ]);
  expect(rows()).toHaveLength(1);
});
