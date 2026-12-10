/**
 * claudish treats Claude Code as a black box: a switch and an adoption never read Claude Code's
 * binary, so a build that holds no JavaScript text (a Bun ahead-of-time build) changes nothing.
 * What they check is the data: the item's login, read back after the write, and `oauthAccount`
 * in Claude Code's config file. A switch whose result does not read back as the target writes
 * the saved item back and restores `oauthAccount`.
 *
 * Scratch HOME and CLAUDE_CONFIG_DIR; the item is a FakeClaudeCodeItem.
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
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE", "CLAUDISH_ACCOUNTS_DIR"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const fs = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = fs.mkdtempSync(join(tmpdir(), "claudish-black-box-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { ClaudeHandoffError } = await import("./claude-handoff.js");
const { ClaudeAccountImport, ClaudeImportError } = await import("./claude-import.js");
const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, T_TOKENS, runSwitch, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

/**
 * A switch from H to T beside a Claude Code that is a Bun ahead-of-time build: its binary holds
 * machine code and a string pool, no JavaScript. Nothing is handed in that stands for the binary.
 */
async function setup(opts: Parameters<typeof switchSetup>[0] = {}): Promise<Setup> {
  const s = await switchSetup(opts);
  setups.push(s);
  const binary = join(s.fake.root, "claude");
  fs.writeFileSync(binary, Buffer.from("\0BUNAOT01\0À\u0003_Ömachine code\0"));
  s.env.CLAUDE_PATH = binary;
  return s;
}

function configPath(s: Setup): string {
  return claudeCodeGlobalConfigPath(s.env);
}

function shownAccount(s: Setup): unknown {
  return JSON.parse(fs.readFileSync(configPath(s), "utf8")).oauthAccount;
}

function owners(s: Setup): Record<string, string | undefined> {
  const snapshot = s.state.ownershipSnapshot({ force: true });
  return { [H]: snapshot.accounts[H]?.owner, [T]: snapshot.accounts[T]?.owner };
}

async function failure(run: Promise<unknown>): Promise<InstanceType<typeof ClaudeHandoffError>> {
  try {
    await run;
  } catch (err) {
    if (err instanceof ClaudeHandoffError) return err;
    throw err;
  }
  throw new Error("the switch succeeded");
}

test("a switch beside an ahead-of-time Claude Code build reads no binary and goes through", async () => {
  const s = await setup();
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(s.fake.item()).toMatchObject({ claudeAiOauth: { accessToken: T_TOKENS.access } });
  expect(shownAccount(s)).toEqual(T_BLOCK);
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
});

test("an item that reads back as another login: the saved item is written back, one line", async () => {
  const s = await setup();
  const before = s.fake.raw();
  let writes = 0;
  s.fake.knobs.wrongAccess = true;
  s.fake.knobs.beforeWrite = (fake) => {
    writes += 1;
    // Only the switch's own write stores the wrong token; the write that undoes it is faithful.
    if (writes > 1) fake.knobs.wrongAccess = false;
  };
  const err = await failure(runSwitch(s));
  expect(err.exitCode).toBe(1);
  expect(err.message.split("\n")).toHaveLength(1);
  expect(err.message).toContain("Claude Code's login didn't change");
  expect(writes).toBe(2);
  expect(s.fake.raw()).toBe(before);
  expect(shownAccount(s)).toEqual(H_BLOCK);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
  expect(s.state.ownershipSnapshot({ force: true }).handoff).toBeUndefined();
});

test("oauthAccount that cannot be written: the saved item is written back, one line", async () => {
  const s = await setup();
  const before = s.fake.raw();
  // Claude Code holds its config lock for the whole wait.
  fs.mkdirSync(`${configPath(s)}.lock`);
  const err = await failure(runSwitch(s));
  expect(err.exitCode).toBe(1);
  expect(err.message.split("\n")).toHaveLength(1);
  expect(err.message).toContain("Claude Code's login didn't change");
  expect(s.fake.raw()).toBe(before);
  expect(shownAccount(s)).toEqual(H_BLOCK);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
  expect(s.state.ownershipSnapshot({ force: true }).handoff).toBeUndefined();
  // Claude Code's lock is its own: left as it was.
  expect(fs.statSync(`${configPath(s)}.lock`).isDirectory()).toBe(true);

  fs.rmdirSync(`${configPath(s)}.lock`);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(shownAccount(s)).toEqual(T_BLOCK);
});

test("an adoption beside an ahead-of-time Claude Code build reads no binary", async () => {
  const s = await setup();
  s.fake.setItem(claudeCodeItemFor(T_TOKENS));
  const result = await new ClaudeAccountImport({
    grant: s.fake.grant("read"),
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    profile: async () => ({ accountUuid: `${T}-uuid`, email: T_BLOCK.emailAddress }),
    interactive: false,
    print: () => {},
  }).adopt({});
  expect(result.row.id).toBe(T);
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
});

test("an item without a refresh token is refused by the field it lacks", async () => {
  const s = await setup();
  const item = claudeCodeItemFor(H_TOKENS);
  delete (item.claudeAiOauth as Record<string, unknown>).refreshToken;
  s.fake.setItem(item);
  const run = new ClaudeAccountImport({
    grant: s.fake.grant("read"),
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    profile: async () => {
      throw new Error("the test reached the profile read");
    },
    interactive: false,
    print: () => {},
  }).adopt({});
  const err = await run.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(ClaudeImportError);
  const message = (err as Error).message;
  expect(message.split("\n")).toHaveLength(1);
  expect(message).toContain("claudeAiOauth.refreshToken");
});
