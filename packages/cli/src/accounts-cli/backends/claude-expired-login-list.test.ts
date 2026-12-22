/**
 * The account selector with no Claude rows and Claude Code's access token
 * expired (the profile read answers 401): the login is listed by the ids in
 * Claude Code's item. The email in Claude Code's config file is shown only
 * when that file names the same account and organization. Scratch HOME and
 * CLAUDE_CONFIG_DIR; FakeClaudeCodeItem.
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
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-expired-login-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { switchSetup } = await import("../../auth/accounts/claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../../auth/claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
const { ClaudeProfileError } = await import("../../auth/claude-oauth.js");
const { claudeBackend } = await import("./pool-claude.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { resetAccountPoolsForTests } = await import("../../auth/accounts/pool.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const ACCOUNT = "cccccccc-0000-4000-8000-000000000003";
const ORGANIZATION = "dddddddd-0000-4000-8000-000000000004";
const EMAIL = "expired@example.invalid";

/** No Claude rows, the notice accepted, and an expired login in the item. */
async function setup(oauthAccount: object | undefined): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  s.fake.setItem(
    claudeCodeItemFor(
      { access: "sk-ant-oat-old", refresh: "sk-ant-ort-old", expiresAt: Date.now() - 3_600_000 },
      { oauth: { accountUuid: ACCOUNT, organizationUuid: ORGANIZATION } }
    )
  );
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount }));
  const entry = { generation: 1, noticeAcceptedAt: "2026-12-01T00:00:00.000Z", accounts: [] };
  writeFileSync(s.config, JSON.stringify({ subscriptionAccounts: { "native-anthropic": entry } }));
  rmSync(s.state.path(), { force: true });
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

/** The selector's adoption, then the rows it lists. */
async function listed(s: Setup) {
  const backend = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: {
      ...s.deps,
      profile: async () => {
        throw new ClaudeProfileError("HTTP 401", 401);
      },
    },
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  });
  await backend.adoptLogin?.();
  return (await backend.rows()).map((row) => row.table);
}

/** The one registered row's identity, and who holds it. */
function registered(s: Setup) {
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  const [row] = config.subscriptionAccounts["native-anthropic"].accounts;
  const { accounts } = s.state.ownershipSnapshot({ force: true });
  return { identity: row?.identity, owner: accounts[row?.id]?.owner };
}

test("the config file names the same login: listed active by its email", async () => {
  const s = await setup({
    accountUuid: ACCOUNT,
    organizationUuid: ORGANIZATION,
    emailAddress: EMAIL,
  });
  const rows = await listed(s);
  expect(rows.map(({ account, status }) => ({ account, status }))).toEqual([
    { account: EMAIL, status: "active" },
  ]);
});

test.each([
  [
    "another organization",
    {
      accountUuid: ACCOUNT,
      organizationUuid: "eeeeeeee-0000-4000-8000-000000000005",
      emailAddress: EMAIL,
    },
  ],
  ["no organization", { accountUuid: ACCOUNT, emailAddress: EMAIL }],
  ["no account", undefined],
])("the config file names %s: listed without its email", async (_name, oauthAccount) => {
  const s = await setup(oauthAccount);
  const rows = await listed(s);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.account).not.toContain(EMAIL);
  const { identity, owner } = registered(s);
  expect(identity).toMatchObject({ accountUuid: ACCOUNT, organizationUuid: ORGANIZATION });
  expect(identity.email).toBeUndefined();
  expect(owner).toBe("claude-code");
});
