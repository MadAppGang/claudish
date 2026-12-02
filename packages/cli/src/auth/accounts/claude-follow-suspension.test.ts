/**
 * Any switch of Claude Code's login whose outcome is unknown (exit 3), by hand
 * or automatic, suspends automatic follow; only `claudish switch claude
 * --resume` that settles clears the suspension.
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
// Restored at the end: one Bun process runs every test file.
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-suspension-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");

const { accountsCli } = await import("../../accounts-cli/run.js");
const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { switchSetup } = await import("./claude-handoff.test-helper.js");
const { getAccountRegistry } = await import("./registry.js");
const { resetAccountPoolsForTests } = await import("./pool.js");
const { setStateStoreForTests } = await import("./state-store.js");
type Setup = Awaited<ReturnType<typeof switchSetup>>;

const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  resetAccountPoolsForTests();
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

async function setup(opts: Parameters<typeof switchSetup>[0] = {}): Promise<Setup> {
  const s = await switchSetup(opts);
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

function cli(s: Setup, argv: string[]) {
  return accountsCli(argv, {
    backendFor: async () =>
      claudeBackend({ grantAccess: (_env, mode) => s.fake.grant(mode), handoff: s.deps }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
}

const suspended = (s: Setup) => s.state.followSnapshot({ force: true }).followSuspended;

test("a switch by hand that exits 3 suspends the follow", async () => {
  const s = await setup({ beforeWrite: (fake) => fake.setItem(null) });
  const result = await cli(s, ["switch", "claude", "target", "--yes"]);
  expect(result.exitCode).toBe(3);
  expect(suspended(s)?.reason).toContain("created");
});

test("a switch by hand that is refused (exit 1) does not suspend the follow", async () => {
  const s = await setup();
  const result = await cli(s, ["switch", "claude", "held", "--yes"]);
  expect(result.exitCode).toBe(0);
  const refused = await cli(s, ["switch", "claude", "--id", "zzzzzzzzzzzz", "--yes"]);
  expect(refused.exitCode).toBe(1);
  expect(suspended(s)).toBeUndefined();
});

test("--resume that cannot settle (exit 3) keeps the suspension", async () => {
  const s = await setup({ beforeWrite: (fake) => fake.setItem(null) });
  expect((await cli(s, ["switch", "claude", "target", "--yes"])).exitCode).toBe(3);
  const resumed = await cli(s, ["switch", "claude", "--resume"]);
  expect(resumed.exitCode).toBe(3);
  expect(suspended(s)).toBeDefined();
});

test("--resume with nothing open clears the suspension", async () => {
  const s = await setup();
  await s.state.commitFollow(() => ({ followSuspended: { at: Date.now(), reason: "test" } }));
  const resumed = await cli(s, ["switch", "claude", "--resume"]);
  expect(resumed.exitCode).toBe(0);
  expect(resumed.stdout.join("\n")).toContain("Automatic switching is on again");
  expect(suspended(s)).toBeUndefined();
});

test("a switch by hand that succeeds leaves the suspension in place", async () => {
  const s = await setup();
  await s.state.commitFollow(() => ({ followSuspended: { at: Date.now(), reason: "test" } }));
  const result = await cli(s, ["switch", "claude", "target", "--yes"]);
  expect(result.exitCode).toBe(0);
  expect(suspended(s)?.reason).toBe("test");
});
