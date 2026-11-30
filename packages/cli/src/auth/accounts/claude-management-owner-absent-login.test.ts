/**
 * `claudish login claude <label>` of an owner-absent row makes claudish its
 * owner. A row is owner-absent both with no `owner` and with `owner:
 * "claude-code"` but no item binding; the second must be taken over too,
 * rather than refused after the new login was already saved.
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
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-owner-absent-login-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { FakeClaudeCodeItem, claudeCodeItemFor } = await import(
  "../claude-code-item.test-helper.js"
);
const { ClaudeAccountManagement } = await import("./claude-management.js");
const { claudeOwnership } = await import("./claude-ownership.js");
const { StateStore, claudeAccountNode } = await import("./state-store.js");
const { FileTokenStore, fingerprintOf } = await import("./token-store.js");

const H = "aaaaaaaaaaaa";
const X = "dddddddddddd";
const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(xFields: (node: Record<string, unknown>) => void) {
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
        "native-anthropic": { generation: 1, accounts: [row(H, "held"), row(X, "spare")] },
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
      xFields(claudeAccountNode(doc, X) as Record<string, unknown>);
    },
    { deadline: Date.now() + 5_000 }
  );
  const store = new FileTokenStore({ env });
  const management = new ClaudeAccountManagement({
    grant,
    configPath: () => config,
    env,
    state,
    store: () => store,
    confirm: async () => true,
    print: () => {},
    invalidate: () => {},
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => {
      throw new Error("the test reached the profile read");
    },
    login: async () => ({
      oauth: {
        accessToken: "sk-ant-oat-spare-new",
        refreshToken: "sk-ant-ort-spare-new",
        expiresAt: Date.now() + 8 * 3_600_000,
        scopes: ["user:inference"],
        subscriptionType: "max",
      },
      profile: {
        accountUuid: `${X}-uuid`,
        subscriptionType: "max",
        rateLimitTier: null,
        requestId: true,
      },
    }),
  });
  return { state, store, management };
}

const xRef = { provider: "native-anthropic" as const, id: X, label: "spare" };

test("control: login of a row with no owner makes claudish its owner", async () => {
  const { state, management } = await setup(() => {});
  await management.run({ verb: "login", selector: "spare" });
  expect(claudeOwnership(state.ownershipSnapshot({ force: true }), xRef).kind).toBe("claudish");
});

test("login of a row owned by claude-code with no item binding makes claudish its owner", async () => {
  const { state, store, management } = await setup((node) => {
    node.owner = "claude-code";
  });
  await management.run({ verb: "login", selector: "spare" });
  const snapshot = state.ownershipSnapshot({ force: true });
  expect(claudeOwnership(snapshot, xRef).kind).toBe("claudish");
  expect(snapshot.accounts[X]?.heldItem).toBeUndefined();
  expect((await store.read(xRef))?.accessToken).toBe("sk-ant-oat-spare-new");
});
