/**
 * `add claude` and `login claude <label>` check Claude Code's item under the
 * account gate, immediately before anything is saved: a Claude Code `/login`
 * to the same account that lands after the browser login and before the gate
 * is refused, and nothing is saved.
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
const savedEnv = {
  CLAUDISH_DISABLE_KEYCHAIN: process.env.CLAUDISH_DISABLE_KEYCHAIN,
  CLAUDISH_ACCOUNT_STORE: process.env.CLAUDISH_ACCOUNT_STORE,
  CLAUDISH_ACCOUNTS_DIR: process.env.CLAUDISH_ACCOUNTS_DIR,
};
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { hostname, tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-item-under-gate-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { FakeClaudeCodeItem, claudeCodeItemFor } = await import(
  "../claude-code-item.test-helper.js"
);
const { ClaudeAccountManagement } = await import("./claude-management.js");
const { StateStore, claudeAccountNode } = await import("./state-store.js");
const { FileTokenStore, fingerprintOf } = await import("./token-store.js");

const H = "aaaaaaaaaaaa";
const X = "dddddddddddd";
const NEW_ID = "eeeeeeeeeeee";
const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** The login the browser returns, and the one Claude Code `/login`s to meanwhile. */
const browser = (uuid: string) => ({
  oauth: {
    accessToken: `sk-ant-oat-${uuid}-claudish`,
    refreshToken: `sk-ant-ort-${uuid}-claudish`,
    expiresAt: Date.now() + 8 * 3_600_000,
    scopes: ["user:inference"],
    subscriptionType: "max",
  },
  profile: { accountUuid: uuid, subscriptionType: "max", rateLimitTier: null, requestId: true },
});

async function setup(loginUuid: string) {
  const held = { access: "sk-ant-oat-held", refresh: "sk-ant-ort-held" };
  const fake = new FakeClaudeCodeItem({ backend: "keychain-file", item: claudeCodeItemFor(held) });
  fakes.push(fake);
  const accounts = join(fake.root, "accounts");
  mkdirSync(accounts, { recursive: true });
  const env = { ...fake.env, CLAUDISH_ACCOUNTS_DIR: accounts };
  const config = join(fake.root, "config.json");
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
        "native-anthropic": {
          generation: 1,
          noticeAcceptedAt: "2026-12-01T00:00:00.000Z",
          accounts: [row(H, "held"), row(X, "spare")],
        },
      },
    })
  );
  const state = new StateStore({
    path: join(accounts, "state.json"),
    lockPath: join(accounts, "state.lock"),
  });
  const grant = fake.grant("read");
  await state.commitOwnership(
    (doc) => {
      const h = claudeAccountNode(doc, H);
      h.owner = "claude-code";
      h.heldItem = { ...grant.binding };
      h.boundAccess = fingerprintOf(held.access);
      claudeAccountNode(doc, X).owner = "claudish";
    },
    { deadline: Date.now() + 5_000 }
  );
  // Claude Code logs in to the same account while the gate is being taken.
  const ccAccess = `sk-ant-oat-${loginUuid}-claude-code`;
  let loggedIn = false;
  const store = new FileTokenStore({ env });
  const management = new ClaudeAccountManagement({
    grant,
    configPath: () => config,
    env,
    state,
    store: () => store,
    newStore: () => store,
    newId: () => NEW_ID,
    confirm: async () => true,
    print: () => {},
    invalidate: () => {},
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async (accessToken) => {
      if (accessToken !== ccAccess) throw new Error("unexpected profile read");
      return { accountUuid: loginUuid };
    },
    login: async () => browser(loginUuid),
    gateOptions: {
      deps: {
        hostname: () => {
          if (!loggedIn) {
            loggedIn = true;
            fake.setItem(claudeCodeItemFor({ access: ccAccess, refresh: "sk-ant-ort-cc" }));
          }
          return hostname();
        },
      },
    },
  });
  return { state, store, management, config, loggedIn: () => loggedIn };
}

test("login: a Claude Code /login to the account before the gate is refused; nothing saved", async () => {
  const { store, management, loggedIn } = await setup(`${X}-uuid`);
  await expect(management.run({ verb: "login", selector: "spare" })).rejects.toThrow(
    "Claude Code is logged in to spare"
  );
  expect(loggedIn()).toBe(true);
  const xRef = { provider: "native-anthropic" as const, id: X, label: "spare" };
  expect(await store.read(xRef, { uncached: true })).toBeNull();
});

test("add: a Claude Code /login to the new account before the gate is refused; no owner, no row", async () => {
  const { state, management, config, loggedIn } = await setup("ffffffff-new-uuid");
  await expect(management.run({ verb: "add" })).rejects.toThrow("Claude Code is logged in to");
  expect(loggedIn()).toBe(true);
  expect(state.ownershipSnapshot({ force: true }).accounts[NEW_ID]?.owner).toBeUndefined();
  const rows = JSON.parse(readFileSync(config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts as { id: string }[];
  expect(rows.map((r) => r.id)).toEqual([H, X]);
});
