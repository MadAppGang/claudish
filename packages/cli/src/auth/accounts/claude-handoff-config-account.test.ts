/**
 * A switch changes both places Claude Code reads its account from: the login
 * item (the token) and `oauthAccount` in its config file (the account it shows,
 * and the organization it sends with cloud-session requests). It succeeds only
 * when both name T, the way `claude auth status` reads them: `email` and
 * `orgId` from `oauthAccount`, the stored login's tokens from the item.
 *
 * Scratch HOME and CLAUDE_CONFIG_DIR with a fake `.claude.json`; the item is a
 * FakeClaudeCodeItem.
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
const ENV_KEYS = [
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_TEST_UPSTREAM",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const fs = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = fs.mkdtempSync(join(tmpdir(), "claudish-switch-config-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;
// A loopback listener: the only upstream a switch fault may be armed with.
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });

const { ClaudeHandoffError, resumeClaudeHandoff } = await import("./claude-handoff.js");
const { H, H_BLOCK, T, T_BLOCK, T_TOKENS, runSwitch, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { readSavedConfigAccount, saveConfigAccount } = await import("./claude-config-account.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => {
  upstream.stop(true);
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

const OTHER_KEYS = { numStartups: 7, projects: { "/w": { allowedTools: ["Bash"] } } };

async function setup(
  config: string | Record<string, unknown> | null = { ...OTHER_KEYS, oauthAccount: H_BLOCK },
  opts: Parameters<typeof switchSetup>[0] = {}
): Promise<Setup> {
  const s = await switchSetup(opts);
  setups.push(s);
  if (config !== null) {
    fs.writeFileSync(
      configPath(s),
      typeof config === "string" ? config : `${JSON.stringify(config, null, 2)}\n`
    );
  }
  return s;
}

function configPath(s: Setup): string {
  return claudeCodeGlobalConfigPath(s.env);
}

/** What `claude auth status` would print, rebuilt the way Claude Code 2.1.333 reads it. */
function authStatus(s: Setup): { email?: string; orgId?: string; storedAccess?: string } {
  const config = JSON.parse(fs.readFileSync(configPath(s), "utf8"));
  const login = (s.fake.item() as Record<string, Record<string, string>> | null)?.claudeAiOauth;
  return {
    email: config.oauthAccount?.emailAddress,
    orgId: config.oauthAccount?.organizationUuid,
    storedAccess: login?.accessToken,
  };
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

test("a switch puts T's block in place of H's; every other key is unchanged", async () => {
  const s = await setup();
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(authStatus(s)).toEqual({
    email: T_BLOCK.emailAddress,
    orgId: T_BLOCK.organizationUuid,
    storedAccess: T_TOKENS.access,
  });
  const { oauthAccount, ...rest } = JSON.parse(fs.readFileSync(configPath(s), "utf8"));
  expect(oauthAccount).toEqual(T_BLOCK);
  expect(rest).toEqual(OTHER_KEYS);
  // H's block, as the file showed it, is kept for the switch back.
  expect(readSavedConfigAccount(s.env, H)).toEqual(H_BLOCK);
  expect(fs.statSync(configPath(s)).mode & 0o777).toBe(0o600);
});

test("with no block kept for T, one profile read of T's own token builds it", async () => {
  const s = await setup(undefined, { savedTargetBlock: false });
  const reads: string[] = [];
  s.deps.profile = async (access) => {
    reads.push(access);
    return {
      accountUuid: `${T}-uuid`,
      email: "target@example.invalid",
      configAccount: { accountUuid: `${T}-uuid`, emailAddress: "target@example.invalid" },
    };
  };
  const before = Date.now();
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(reads).toEqual([T_TOKENS.access]);
  const written = JSON.parse(fs.readFileSync(configPath(s), "utf8")).oauthAccount;
  expect(written).toMatchObject({
    accountUuid: `${T}-uuid`,
    emailAddress: "target@example.invalid",
  });
  expect(written.profileFetchedAt).toBeGreaterThanOrEqual(before);
  expect(readSavedConfigAccount(s.env, T)).toEqual(written);
});

test("with no block kept for T and T's token expired: refused before any write", async () => {
  const s = await setup(undefined, { savedTargetBlock: false, targetExpiresAt: Date.now() - 1 });
  const item = s.fake.raw();
  const config = fs.readFileSync(configPath(s), "utf8");
  const err = await failure(runSwitch(s));
  expect(err.message).toBe(
    "claudish can't switch to target yet. Run: claudish login claude target"
  );
  expect(err.exitCode).toBe(1);
  expect(s.fake.raw()).toBe(item);
  expect(fs.readFileSync(configPath(s), "utf8")).toBe(config);
});

test("a profile read that names another account is refused before any write", async () => {
  const s = await setup(undefined, { savedTargetBlock: false });
  s.deps.profile = async () => ({
    accountUuid: "someone-else",
    configAccount: { accountUuid: "someone-else" },
  });
  const item = s.fake.raw();
  const err = await failure(runSwitch(s));
  expect(err.message).toContain("Nothing changed.");
  expect(s.fake.raw()).toBe(item);
});

test("Claude Code's config lock stays taken: the item is written back, exit 1, a rerun switches", async () => {
  const s = await setup();
  const item = s.fake.raw();
  fs.mkdirSync(`${configPath(s)}.lock`);
  const err = await failure(runSwitch(s));
  expect(err.exitCode).toBe(1);
  expect(err.message).toContain("the login from before was written back");
  expect(err.message).toContain("Claude Code's login didn't change");
  expect(err.message).not.toContain("Switched");
  expect(err.message).not.toContain("\n");
  // Claude Code holds H's login again, and H's block: ownership is as before the switch.
  expect(s.fake.raw()).toBe(item);
  expect(authStatus(s).email).toBe(H_BLOCK.emailAddress);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
  expect(s.state.ownershipSnapshot({ force: true }).handoff).toBeUndefined();

  fs.rmdirSync(`${configPath(s)}.lock`);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(authStatus(s).email).toBe(T_BLOCK.emailAddress);
});

test("an already active T whose block Claude Code shows: nothing is written", async () => {
  const s = await setup();
  await runSwitch(s);
  const config = fs.readFileSync(configPath(s), "utf8");
  expect(await runSwitch(s)).toEqual(["target is already active."]);
  expect(fs.readFileSync(configPath(s), "utf8")).toBe(config);
});

test("a config file that does not parse is copied aside and replaced", async () => {
  const s = await setup('{"numStartups": 7, "oauthAccount": {');
  const lines = await runSwitch(s);
  expect(lines[0]).toBe("Switched to target.");
  const copies = fs
    .readdirSync(join(configPath(s), ".."))
    .filter((name) => name.startsWith(".claude.json.unreadable-"));
  expect(copies).toHaveLength(1);
  expect(lines[1]).toBe(
    `Claude Code's settings file couldn't be read; it was saved as ${join(configPath(s), "..", copies[0])}.`
  );
  expect(authStatus(s).email).toBe(T_BLOCK.emailAddress);
});

test("a switch that stopped after the item write is finished by --resume, config included", async () => {
  const s = await setup();
  s.env.CLAUDISH_TEST_UPSTREAM = `http://127.0.0.1:${upstream.port}`;
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-item-write";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  expect(authStatus(s)).toMatchObject({
    email: H_BLOCK.emailAddress,
    storedAccess: T_TOKENS.access,
  });
  expect(await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps })).toEqual([
    "The switch is finished.",
  ]);
  expect(authStatus(s)).toEqual({
    email: T_BLOCK.emailAddress,
    orgId: T_BLOCK.organizationUuid,
    storedAccess: T_TOKENS.access,
  });
});

test("a config file naming neither account is replaced, and H's block is not taken from it", async () => {
  const s = await setup({ oauthAccount: { accountUuid: "stranger", emailAddress: "x@y.invalid" } });
  saveConfigAccount(s.env, H, H_BLOCK);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(authStatus(s).email).toBe(T_BLOCK.emailAddress);
  expect(readSavedConfigAccount(s.env, H)).toEqual(H_BLOCK);
});

// ---------------------------------------------------------------------------
// Refused switches: cleared by every verified completion, kept otherwise
// ---------------------------------------------------------------------------

/**
 * Claude Code's item holds T while its config file still shows H: a switch whose process ended
 * between the item write and the config write, then resumed without the config write.
 */
async function itemAheadOfConfig(s: Setup): Promise<void> {
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  const doc = JSON.parse(fs.readFileSync(configPath(s), "utf8"));
  doc.oauthAccount = H_BLOCK;
  fs.writeFileSync(configPath(s), JSON.stringify(doc));
  expect(authStatus(s)).toMatchObject({
    email: H_BLOCK.emailAddress,
    storedAccess: T_TOKENS.access,
  });
  // That switch completed before the refusals each test records next.
  await s.state.commitFollow((doc) => ({ ...doc, switchCompletedAt: Date.now() - 10_000 }));
}

async function refusedBefore(s: Setup): Promise<void> {
  const { recordFollowRefusalAt } = await import("./claude-follow.js");
  await recordFollowRefusalAt(s.state, {
    at: Date.now() - 1_000,
    from: H,
    to: T,
    kind: "locked",
    reason: "Claude Code is refreshing.",
  });
}

test("--resume that finishes a switch clears the refused switches before it", async () => {
  const s = await setup();
  s.env.CLAUDISH_TEST_UPSTREAM = `http://127.0.0.1:${upstream.port}`;
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-item-write";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  await refusedBefore(s);
  expect(await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps })).toEqual([
    "The switch is finished.",
  ]);
  expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
});

test("--resume that undoes a switch keeps the refused switches", async () => {
  const s = await setup();
  s.env.CLAUDISH_TEST_UPSTREAM = `http://127.0.0.1:${upstream.port}`;
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-before-send";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  // The writer that never got its line has ended.
  s.fake.endProcess(70_000);
  await refusedBefore(s);
  const lines = await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps });
  expect(lines.join(" ")).toMatch(/undone/u);
  expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
});

test("the already-active repair that writes the config file clears the refused switches", async () => {
  const s = await setup();
  await itemAheadOfConfig(s);
  await refusedBefore(s);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
});

test("--resume that finishes the item but cannot write the config file keeps the refused switches", async () => {
  const s = await setup();
  s.env.CLAUDISH_TEST_UPSTREAM = `http://127.0.0.1:${upstream.port}`;
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-item-write";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  await refusedBefore(s);
  fs.mkdirSync(`${configPath(s)}.lock`);
  try {
    await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps });
  } finally {
    fs.rmdirSync(`${configPath(s)}.lock`);
  }
  expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
});

test("the already-active repair whose item now holds another account writes nothing and clears nothing", async () => {
  const s = await setup();
  await itemAheadOfConfig(s);
  await refusedBefore(s);
  // Another tool logged Claude Code in to U after the failed config write.
  const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
  s.fake.setItem(claudeCodeItemFor({ access: "sk-ant-oat-u", refresh: "sk-ant-ort-u" }));
  s.deps.profile = async () => ({ accountUuid: "u-uuid", email: "u@example.invalid" });
  const before = fs.readFileSync(configPath(s), "utf8");
  await expect(runSwitch(s)).rejects.toThrow(/logged in to/u);
  expect(fs.readFileSync(configPath(s), "utf8")).toBe(before);
  expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
});

test("the already-active repair whose item read under the locks passes its cap writes nothing and releases the locks", async () => {
  const s = await setup();
  await itemAheadOfConfig(s);
  await refusedBefore(s);
  const { claudeCodeLockPaths } = await import("../claude-code-facts.js");
  const locks = claudeCodeLockPaths(s.fake.grant("read").binding.configDir);
  // A read made while Claude Code's locks are held answers only after 1.5 s: past the locked cap.
  s.fake.knobs.beforeRead = (_n, fake) => {
    fake.knobs.delayMs = locks.some((path) => fs.existsSync(path)) ? 1_500 : 0;
  };
  const before = fs.readFileSync(configPath(s), "utf8");
  await expect(runSwitch(s)).rejects.toThrow(/Nothing changed\./u);
  expect(fs.readFileSync(configPath(s), "utf8")).toBe(before);
  expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
  expect(locks.some((path) => fs.existsSync(path))).toBe(false);
});
