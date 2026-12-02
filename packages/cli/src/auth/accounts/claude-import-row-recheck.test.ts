/**
 * `add claude --from-claude-code` adopts the row it registered only while that row is
 * still configured, with the same id, store and account: a row removed while
 * the import waited for its gates gets no ownership mark.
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
const { readFileSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { ClaudeAccountImport, ClaudeImportError } = await import("./claude-import.js");
const { H, switchSetup } = await import("./claude-handoff.test-helper.js");
const { StateStore } = await import("./state-store.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

test("a row removed while import waited for its gates is not adopted", async () => {
  const s = await switchSetup();
  setups.push(s);
  const grant = s.fake.grant("write");
  const statePath = s.state.path();
  const stateBefore = readFileSync(statePath, "utf8");
  // `remove` of H lands just after import's own check of the state.
  class RemovedMeanwhile extends StateStore {
    private forced = 0;
    override ownershipSnapshot(opts: { force: boolean }) {
      const answer = super.ownershipSnapshot(opts);
      if (opts.force && ++this.forced === 2) {
        const config = JSON.parse(readFileSync(s.config, "utf8"));
        const entry = config.subscriptionAccounts["native-anthropic"];
        entry.accounts = entry.accounts.filter((row: { id: string }) => row.id !== H);
        writeFileSync(s.config, JSON.stringify(config));
      }
      return answer;
    }
  }
  const state = new RemovedMeanwhile({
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
  expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
});
