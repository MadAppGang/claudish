/**
 * Lock directories a switch left in place (`leaveOpen`, a crash, Ctrl-C) do not
 * block recovery once their writer and the claudish that made them have ended:
 * recovery removes exactly the directories that still have the identity they
 * were made with.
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
const { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } = await import("node:fs");
const { hostname: osHostname } = await import("node:os");
const { join } = await import("node:path");
const { withClaudeCodeLocks } = await import("../claude-code-credentials.js");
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

async function setup() {
  const fake = new FakeClaudeCodeItem({
    backend: "keychain-file",
    item: claudeCodeItemFor({ access: "sk-ant-oat-t", refresh: "sk-ant-ort-t" }),
  });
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
    // A writer that has ended: no such pid in the fake's process table.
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
  return { fake, grant, state, env, config };
}

test("leaveOpen, the writer and the claudish that made the locks end, then --resume completes", async () => {
  const { fake, grant, state, env, config } = await setup();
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
  const paths = claudeCodeLockPaths(grant.binding.configDir);
  expect(paths.every((path) => existsSync(path))).toBe(true);
  // That claudish has ended.
  fake.reusePid(process.pid);

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("completed");
  expect(paths.some((path) => existsSync(path))).toBe(false);
  expect(ledger.read(grant.binding.configDir)).toEqual([]);
});

test("a directory Claude Code made at the same path since is never removed", async () => {
  const { fake, grant, state, env, config } = await setup();
  const ledger = claudeCodeLockLedger(state);
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  const [refreshLock] = claudeCodeLockPaths(grant.binding.configDir);
  if (!refreshLock) throw new Error("no refresh lock path");
  // Claude Code replaced the stale directory with its own.
  rmdirSync(refreshLock);
  mkdirSync(refreshLock);
  fake.reusePid(process.pid);

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("locks-held");
  expect(existsSync(refreshLock)).toBe(true);
});

test("a journal replaced before the gates are taken: the later switch's locks stay", async () => {
  const { fake, grant, state, env, config } = await setup();
  const ledger = claudeCodeLockLedger(state);
  // A later switch, journal-2, left its locks; the claudish that made them has
  // ended, but journal-2's writer may still write the item.
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  fake.reusePid(process.pid);
  const laterWriter = { pid: 79_998, started: "Wed Dec  3 00:00:00 2026" };
  fake.processes.set(laterWriter.pid, laterWriter.started);
  // Recovery has read journal-1 when it asks for the first gate; the later
  // switch's journal replaces it in that interval.
  let replaced = false;
  const replaceJournal = () => {
    if (replaced) return;
    replaced = true;
    const doc = JSON.parse(readFileSync(state.path(), "utf8"));
    doc.handoff = { ...doc.handoff, id: "journal-2", writer: laterWriter };
    writeFileSync(state.path(), `${JSON.stringify(doc, null, 2)}\n`);
  };

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: {
      configPath: () => config,
      state,
      env,
      gateOptions: {
        deps: {
          hostname: () => {
            replaceJournal();
            return osHostname();
          },
        },
      },
    },
  });

  expect(replaced).toBe(true);
  expect(outcome).toBe("writer-running");
  expect(claudeCodeLockPaths(grant.binding.configDir).every((path) => existsSync(path))).toBe(true);
});

test("nothing is removed while the claudish that made the locks still runs", async () => {
  const { grant, state, env, config } = await setup();
  const ledger = claudeCodeLockLedger(state);
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger },
    async (hold) => {
      hold.leaveLocks();
    }
  );

  const outcome = await recoverClaudeHandoff({
    grant,
    deps: { configPath: () => config, state, env },
  });

  expect(outcome).toBe("locks-held");
  expect(claudeCodeLockPaths(grant.binding.configDir).every((path) => existsSync(path))).toBe(true);
});
