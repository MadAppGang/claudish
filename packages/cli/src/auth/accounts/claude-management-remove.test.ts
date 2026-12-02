/**
 * `remove claude` takes away everything claudish kept for the account: its row,
 * its stored login, and its copy of Claude Code's `oauthAccount` block.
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

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-remove-block-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { ClaudeAccountManagement } = await import("./claude-management.js");
const { StateStore } = await import("./state-store.js");
const { FileTokenStore } = await import("./token-store.js");
const { readSavedConfigAccount, saveConfigAccount } = await import("./claude-config-account.js");

const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";

let dir = "";
let env: NodeJS.ProcessEnv = {};
let management: InstanceType<typeof ClaudeAccountManagement>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-remove-rows-"));
  const accounts = join(dir, "accounts");
  mkdirSync(accounts, { recursive: true });
  const config = join(dir, "config.json");
  const row = (id: string, label: string) => ({
    id,
    label,
    identity: { accountUuid: `${id}-uuid` },
    store: "file",
    enabled: true,
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": { generation: 1, accounts: [row(H, "held"), row(T, "target")] },
      },
    })
  );
  writeFileSync(
    join(accounts, "state.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "native-anthropic": {
          accounts: { [H]: { owner: "claude-code" }, [T]: { owner: "claudish" } },
        },
      },
    })
  );
  env = { CLAUDISH_ACCOUNTS_DIR: accounts, CLAUDISH_DISABLE_KEYCHAIN: "1" };
  const store = new FileTokenStore({ env });
  management = new ClaudeAccountManagement({
    configPath: () => config,
    env,
    state: new StateStore({
      path: join(accounts, "state.json"),
      lockPath: join(accounts, "state.lock"),
    }),
    store: () => store,
    confirm: async () => true,
    invalidate: () => {},
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(scratch, { recursive: true, force: true });
});

test("remove deletes the account's saved oauthAccount block", async () => {
  saveConfigAccount(env, T, { accountUuid: `${T}-uuid`, emailAddress: "t@example.invalid" });
  const blockFile = join(env.CLAUDISH_ACCOUNTS_DIR as string, "claude-config-account", `${T}.json`);
  expect(existsSync(blockFile)).toBe(true);

  const lines = await management.run({ verb: "remove", id: T, yes: true });

  expect(lines[0]).toBe("Removed target.");
  expect(readSavedConfigAccount(env, T)).toBeNull();
  expect(existsSync(blockFile)).toBe(false);
});

test("remove of an account with no saved block still succeeds", async () => {
  const lines = await management.run({ verb: "remove", id: T, yes: true });
  expect(lines).toEqual(["Removed target."]);
});
