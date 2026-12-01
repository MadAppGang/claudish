/**
 * `disable` and `remove` of a Claude row depend on who holds it: a row an open
 * switch names, or the row Claude Code holds, is refused. When `state.json`
 * cannot be read, who holds it is unknown, so both are refused and nothing
 * changes. `enable` and `rename` do not depend on it.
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
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-unreadable-state-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { ClaudeAccountManagement } = await import("./claude-management.js");
const { StateStore } = await import("./state-store.js");
const { FileTokenStore } = await import("./token-store.js");

const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";

let dir = "";
let config = "";
let management: InstanceType<typeof ClaudeAccountManagement>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-unreadable-rows-"));
  const accounts = join(dir, "accounts");
  mkdirSync(accounts, { recursive: true });
  config = join(dir, "config.json");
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
  // A state.json that cannot be understood.
  writeFileSync(join(accounts, "state.json"), '{"providers": {"native-anthropic": ');
  const env = { CLAUDISH_ACCOUNTS_DIR: accounts, CLAUDISH_DISABLE_KEYCHAIN: "1" };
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

function rows(): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(config, "utf8")).subscriptionAccounts["native-anthropic"].accounts;
}

test("disable is refused while state.json cannot be read", async () => {
  await expect(management.run({ verb: "disable", selector: "held" })).rejects.toThrow(
    /couldn't read its account file/
  );
  expect(rows().every((row) => row.enabled === true)).toBe(true);
});

test("remove is refused while state.json cannot be read", async () => {
  await expect(management.run({ verb: "remove", selector: "held", yes: true })).rejects.toThrow(
    /couldn't read its account file/
  );
  expect(rows()).toHaveLength(2);
});

test("rename still works while state.json cannot be read", async () => {
  await management.run({ verb: "rename", selector: "target", newLabel: "other" });
  expect(rows().map((row) => row.label)).toEqual(["held", "other"]);
});
