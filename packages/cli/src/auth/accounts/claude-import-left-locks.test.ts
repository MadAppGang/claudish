/**
 * `add claude --from-claude-code` removes lock directories a stopped claudish left
 * behind only under the conditions recovery uses, read again under its gates:
 * no switch opened since its own check, and no writer of one still running.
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
const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { withClaudeCodeLocks } = await import("../claude-code-credentials.js");
const { claudeCodeLockPaths } = await import("../claude-code-facts.js");
const { claudeCodeLockLedger } = await import("./claude-handoff.js");
const { ClaudeAccountImport, ClaudeImportError } = await import("./claude-import.js");
const { H, T, switchSetup } = await import("./claude-handoff.test-helper.js");
const { StateStore } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const WRITER = { pid: 71_000, started: "Mon Dec  1 00:01:00 2026" };

test("a switch opened after import's check, its writer still running, keeps its left locks", async () => {
  const s = await switchSetup();
  setups.push(s);
  const grant = s.fake.grant("write");
  const statePath = s.state.path();
  // A switch that left its locks in place (leaveOpen), and whose claudish has ended.
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger: claudeCodeLockLedger(s.state) },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  s.fake.reusePid(process.pid);
  // Its detached writer still runs.
  s.fake.processes.set(WRITER.pid, WRITER.started);
  const journal = {
    version: 1,
    id: "journal-late",
    provider: "native-anthropic",
    from: H,
    to: T,
    writer: WRITER,
    target: { ...grant.binding },
    itemBefore: {
      access: fingerprintOf("sk-ant-oat-held"),
      refresh: fingerprintOf("sk-ant-ort-held"),
      otherKeys: {},
    },
    toAfter: { access: fingerprintOf("sk-ant-oat-x"), refresh: fingerprintOf("sk-ant-ort-x") },
  };
  // The switch commits its journal just after import's own check of the state.
  class OpenedMeanwhile extends StateStore {
    private forced = 0;
    override ownershipSnapshot(opts: { force: boolean }) {
      const answer = super.ownershipSnapshot(opts);
      if (opts.force && ++this.forced === 2) {
        const doc = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
        doc.handoff = journal;
        writeFileSync(statePath, JSON.stringify(doc));
      }
      return answer;
    }
  }
  const state = new OpenedMeanwhile({
    path: statePath,
    lockPath: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.lock"),
  });

  const run = new ClaudeAccountImport({
    grant,
    env: s.env,
    configPath: () => s.config,
    state,
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => ({ accountUuid: `${H}-uuid` }),
    print: () => {},
  }).run();

  await expect(run).rejects.toBeInstanceOf(ClaudeImportError);
  expect(claudeCodeLockPaths(grant.binding.configDir).every((path) => existsSync(path))).toBe(true);
});

test("with no switch open, import removes the left locks and adopts the login", async () => {
  const s = await switchSetup();
  setups.push(s);
  const grant = s.fake.grant("write");
  await withClaudeCodeLocks(
    grant,
    grant.binding,
    { firstWaitMs: 0, laterWaitMs: 0, ledger: claudeCodeLockLedger(s.state) },
    async (hold) => {
      hold.leaveLocks();
    }
  );
  s.fake.reusePid(process.pid);

  const lines = await new ClaudeAccountImport({
    grant,
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => ({ accountUuid: `${H}-uuid` }),
    print: () => {},
  }).run();

  expect(lines).toEqual(["held is already added (active)."]);
  expect(claudeCodeLockPaths(grant.binding.configDir).some((path) => existsSync(path))).toBe(false);
});
