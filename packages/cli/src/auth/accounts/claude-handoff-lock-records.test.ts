/**
 * The record of lock directories a switch left in place belongs to its own
 * config directory and its own hold: a hold for another config directory, or a
 * later hold that could not take the locks, never overwrites or clears it.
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

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { ClaudeCodeLockHeldError, withClaudeCodeLocks } = await import(
  "../claude-code-credentials.js"
);
const { claudeCodeLockPaths } = await import("../claude-code-facts.js");
const { FakeClaudeCodeItem, claudeCodeItemFor } = await import(
  "../claude-code-item.test-helper.js"
);
const { claudeCodeLockLedger, recoverClaudeHandoff } = await import("./claude-handoff.js");
const { StateStore, claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");

const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";
const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

function newFake() {
  const fake = new FakeClaudeCodeItem({
    backend: "keychain-file",
    item: claudeCodeItemFor({ access: "sk-ant-oat-t", refresh: "sk-ant-ort-t" }),
  });
  fakes.push(fake);
  return fake;
}

/** An open switch in config directory X, whose writer has ended. */
async function setup() {
  const fake = newFake();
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
        "native-anthropic": { generation: 1, accounts: [row(H, "held"), row(T, "target")] },
      },
    })
  );
  const state = new StateStore({ path: join(accounts, "state.json") });
  const grant = fake.grant("write");
  const journal = {
    version: 1,
    id: "journal-1",
    provider: "native-anthropic",
    from: H,
    to: T,
    writer: { pid: 79_999, started: "Mon Dec  1 00:00:00 2026" },
    target: { ...grant.binding },
    itemBefore: {
      access: fingerprintOf("sk-ant-oat-h"),
      refresh: fingerprintOf("sk-ant-ort-h"),
      otherKeys: {},
    },
    toAfter: { access: fingerprintOf("sk-ant-oat-t"), refresh: fingerprintOf("sk-ant-ort-t") },
  };
  await state.commitOwnership(
    (doc) => {
      const h = claudeAccountNode(doc, H);
      h.owner = "claude-code";
      h.heldItem = { ...grant.binding };
      claudeAccountNode(doc, T).owner = "claudish";
      (doc as Record<string, unknown>).handoff = journal;
    },
    { deadline: Date.now() + 5_000 }
  );
  const ledger = claudeCodeLockLedger(state);
  // The switch's hold, left in place as leaveOpen leaves it.
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  return { fake, grant, state, env, config, ledger };
}

test("a hold for another config directory that ends does not clear X's record", async () => {
  const { fake, grant, state, env, config, ledger } = await setup();
  const other = newFake().grant("write");
  await withClaudeCodeLocks(
    other,
    other.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async () => {}
  );
  fake.reusePid(process.pid);

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("completed");
  expect(claudeCodeLockPaths(grant.binding.configDir).some((path) => existsSync(path))).toBe(false);
});

test("a hold for another config directory still held does not overwrite X's record", async () => {
  const { fake, grant, state, env, config, ledger } = await setup();
  const other = newFake().grant("write");
  await withClaudeCodeLocks(
    other,
    other.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  fake.reusePid(process.pid);

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("completed");
  // The other config directory's left locks are untouched.
  expect(claudeCodeLockPaths(other.binding.configDir).every((path) => existsSync(path))).toBe(true);
});

test("a later hold that cannot take X's locks leaves X's record in place", async () => {
  const { fake, grant, state, env, config, ledger } = await setup();
  // The claudish that made the locks has ended; this is a new one.
  fake.reusePid(process.pid);
  await expect(
    withClaudeCodeLocks(
      grant,
      grant.binding,
      { firstWaitMs: 0, laterWaitMs: 0, ledger },
      async () => {}
    )
  ).rejects.toBeInstanceOf(ClaudeCodeLockHeldError);

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("completed");
});
