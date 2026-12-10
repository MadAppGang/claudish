/**
 * Claude Code's account moves through the Claude backend: while automatic switching is on, every
 * ordered pair of the pool's accounts approved in a scratch config file, whatever the installed
 * Claude Code's binary holds (it is never read); nothing with follow off, and nothing thrown.
 * Scratch state, HOME and CLAUDE_CONFIG_DIR; the Keychain stubs throw.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { claudeBackend } = await import("./pool-claude.js");
const { AccountPool, resetAccountPoolsForTests, setAccountPoolForTests } = await import(
  "../../auth/accounts/pool.js"
);
const { AccountRegistry, setAccountRegistryForTests } = await import(
  "../../auth/accounts/registry.js"
);
const { StateStore, setStateStoreForTests } = await import("../../auth/accounts/state-store.js");

afterAll(() => setKeychainTestDeps(null));

let dir = "";
const IDS = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-live-early-"));
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: IDS.map((id, i) => ({
            id,
            label: `acct${i + 1}`,
            identity: { accountUuid: `${id}-uuid`, email: `acct${i + 1}@example.invalid` },
            store: "file",
            addedAt: "2026-12-01T00:00:00.000Z",
          })),
        },
      },
    })
  );
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "native-anthropic": {
          accounts: Object.fromEntries(IDS.map((id) => [id, { owner: "claudish" }])),
        },
      },
    })
  );
  const env = { CLAUDISH_DISABLE_KEYCHAIN: "1" };
  const registry = new AccountRegistry({ configPath: () => config, env });
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  setAccountRegistryForTests(registry);
  setStateStoreForTests(state);
  setAccountPoolForTests(
    "native-anthropic",
    new AccountPool("native-anthropic", {
      registry,
      state,
      env,
      storeFactory: () => ({
        kind: "file",
        read: async () => {
          throw new Error("the test read a token store");
        },
        write: async () => {
          throw new Error("the test wrote a token store");
        },
        delete: async () => {
          throw new Error("the test deleted from a token store");
        },
        describe: () => "isolated test store",
      }),
    })
  );
});

afterEach(() => {
  resetAccountPoolsForTests();
  setAccountRegistryForTests(null);
  setStateStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

// On a scratch CLAUDE_CONFIG_DIR and HOME.
const { readFileSync: readText, mkdirSync: makeDir } = await import("node:fs");

function movesEnv() {
  const home = join(dir, "home");
  const config = join(dir, "claude-config");
  makeDir(home, { recursive: true });
  makeDir(config, { recursive: true });
  const file = join(config, ".claude.json");
  // acct1 → acct2 is already approved.
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        numStartups: 3,
        approvedAccountMoves: {
          "login:aaaaaaaaaaaa-uuid:>login:bbbbbbbbbbbb-uuid:": true,
        },
      },
      null,
      2
    )}\n`
  );
  // An ahead-of-time Claude Code build: machine code, no JavaScript text.
  const binary = join(dir, "claude");
  writeFileSync(binary, Buffer.from("\0BUNAOT01\0machine code\0"));
  return { env: { HOME: home, CLAUDE_CONFIG_DIR: config, CLAUDE_PATH: binary }, file };
}

/** The scratch config's `approvedAccountMoves` now. */
const approvedIn = (file: string): Record<string, unknown> =>
  JSON.parse(readText(file, "utf8")).approvedAccountMoves ?? {};

test("follow on: the backend approves every missing pair, keeps the file's other keys", async () => {
  const { env, file } = movesEnv();
  const backend = claudeBackend({ env });
  await backend.syncAccountMoves!();
  // 3 accounts: 6 ordered pairs, 1 already approved, 5 added.
  expect(Object.keys(approvedIn(file))).toHaveLength(6);
  expect(Object.values(approvedIn(file)).every((v) => v === true)).toBe(true);
  expect(JSON.parse(readText(file, "utf8")).numStartups).toBe(3);
});

test("follow off: nothing is written", async () => {
  const { env, file } = movesEnv();
  const config = join(dir, "config.json");
  const doc = JSON.parse(readText(config, "utf8"));
  doc.subscriptionAccounts["native-anthropic"].follow = "off";
  writeFileSync(config, JSON.stringify(doc));
  const backend = claudeBackend({ env });
  await backend.syncAccountMoves!();
  expect(Object.keys(approvedIn(file))).toHaveLength(1);
});

test("with no environment under bun test, nothing is read: never the user's own config", async () => {
  const backend = claudeBackend({});
  await backend.syncAccountMoves!();
});

test("rows in priority order: the pin, else the measured order, else the list's", async () => {
  const { inPriorityOrder } = await import("./pool-claude.js");
  const { writeMeasuredPriority } = await import("../../auth/accounts/priority.js");
  const accountsEnv = { CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts") };
  makeDir(accountsEnv.CLAUDISH_ACCOUNTS_DIR, { recursive: true });
  const rows = IDS.map((id, i) => ({
    id,
    label: `acct${i + 1}`,
    table: { account: `acct${i + 1}`, windows: [] },
  }));
  const order = async () => (await inPriorityOrder(rows, accountsEnv)).map((r) => r.id);
  // Neither: the list's order.
  expect(await order()).toEqual(IDS);
  // Measured, nothing pinned: the measured order.
  writeMeasuredPriority(accountsEnv, "native-anthropic", {
    at: Date.now(),
    order: [IDS[1]!, IDS[2]!, IDS[0]!],
    weeklyTokens: {},
  });
  expect(await order()).toEqual([IDS[1], IDS[2], IDS[0]]);
  // Pinned: the pin wins over the measured order.
  const config = join(dir, "config.json");
  const doc = JSON.parse(readText(config, "utf8"));
  doc.subscriptionAccounts["native-anthropic"].priority = [IDS[2], IDS[0], IDS[1]];
  writeFileSync(config, JSON.stringify(doc));
  const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
  getAccountRegistry().invalidate();
  expect(await order()).toEqual([IDS[2], IDS[0], IDS[1]]);
});

test("end to end through the backend: measured order, pin, back to measured", async () => {
  const { writeMeasuredPriority } = await import("../../auth/accounts/priority.js");
  const config = join(dir, "config.json");
  const env = {
    CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts"),
    HOME: join(dir, "home"),
    CLAUDE_CONFIG_DIR: join(dir, "claude-config"),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
  };
  for (const d of [env.CLAUDISH_ACCOUNTS_DIR, env.HOME, env.CLAUDE_CONFIG_DIR])
    makeDir(d, { recursive: true });
  // The backend writes only the scratch account list, never the user's.
  const backend = claudeBackend({ env, handoff: { configPath: () => config } });
  const ids = async () => (await backend.rows()).map((r) => r.id);
  writeMeasuredPriority(env, "native-anthropic", {
    at: Date.now(),
    order: [IDS[2]!, IDS[1]!, IDS[0]!],
    weeklyTokens: {},
  });
  expect(await ids()).toEqual([IDS[2], IDS[1], IDS[0]]);
  const pinned = await backend.setPriority!([IDS[0]!, IDS[2]!, IDS[1]!]);
  expect(pinned.join(" ")).not.toMatch(/Cannot save/u);
  expect(
    JSON.parse(readText(config, "utf8")).subscriptionAccounts["native-anthropic"].priority
  ).toEqual([IDS[0], IDS[2], IDS[1]]);
  expect(await ids()).toEqual([IDS[0], IDS[2], IDS[1]]);
  await backend.setPriority!(null);
  expect(
    JSON.parse(readText(config, "utf8")).subscriptionAccounts["native-anthropic"].priority
  ).toBeUndefined();
  expect(await ids()).toEqual([IDS[2], IDS[1], IDS[0]]);
  // An order that is not a permutation of the enabled accounts is refused, the pin unchanged.
  await expect(backend.setPriority!([IDS[0]!])).rejects.toThrow(/Cannot save this priority order/u);
});
