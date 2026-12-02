/**
 * The write step has one deadline, 4.5 s after the first lock, covering both
 * handing the line to the writer and the writer's exit. A writer that never
 * takes the line leaves the switch's outcome unknown: the journal and the lock
 * directories stay, the writer is left running, and the command exits 3.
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
const { existsSync, mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-submit-deadline-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { claudeCodeLockPaths } = await import("../claude-code-facts.js");
const { ClaudeHandoffError } = await import("./claude-handoff.js");
const { T, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(scratch, { recursive: true, force: true });
});

test("a writer that never takes the line: exit 3, journal and locks kept", async () => {
  const s = await switchSetup({ submitHangs: true });
  setups.push(s);
  const outcome = await Promise.race([
    runSwitch(s).then(
      () => "resolved" as const,
      (err: unknown) => err
    ),
    // Real time: the switch runs on the fake clock and ends at once when bounded.
    Bun.sleep(1_500).then(() => "still waiting" as const),
  ]);
  expect(outcome).toBeInstanceOf(ClaudeHandoffError);
  expect((outcome as InstanceType<typeof ClaudeHandoffError>).exitCode).toBe(3);
  expect((outcome as Error).message).toContain("outcome is unknown");
  expect(s.state.ownershipSnapshot({ force: true }).handoff?.to).toBe(T);
  const binding = s.fake.grant("read").binding;
  expect(claudeCodeLockPaths(binding.configDir).every((path) => existsSync(path))).toBe(true);
  // The writer was not killed: it is still in the process table.
  expect(s.fake.processes.size).toBeGreaterThan(1);
});
