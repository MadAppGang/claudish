import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../../providers/keychain.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-renewal-test-"));
const saved = new Map<string, string | undefined>();
for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"]) {
  saved.set(key, process.env[key]);
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected network or Keychain access");
}
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
setKeychainTestDeps({
  platform: () => "darwin",
  run: forbidden,
  runAsync: forbidden,
  spawnAsync: forbidden,
});
afterAll(() => {
  setKeychainTestDeps(null);
  globalThis.fetch = fetchBefore;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { H, H_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
const { setAccountRegistryForTests, AccountRegistry } = await import("./registry.js");
const { setStateStoreForTests } = await import("./state-store.js");
const { resetAccountPoolsForTests } = await import("./pool.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  resetAccountPoolsForTests();
  setStateStoreForTests(null);
  setAccountRegistryForTests(null);
  for (const s of setups.splice(0)) s.fake.cleanup();
});

const EARLIER = Date.UTC(2030, 0, 12);
const LATER = Date.UTC(2030, 0, 26);
const profile = {
  accountUuid: `${H}-uuid`,
  organizationUuid: "linden-org",
  email: "linden@example.com",
};
const replacement = { access: "test-replacement-access", refresh: "test-replacement-refresh" };

function itemWithDate(tokens: typeof replacement, at?: number) {
  const item = claudeCodeItemFor(tokens);
  const oauth = item.claudeAiOauth as Record<string, unknown>;
  if (at === undefined) delete oauth.refreshTokenExpiresAt;
  else oauth.refreshTokenExpiresAt = at;
  return item;
}

type RowState = { owner?: string; loginEndsAt?: number };
function readRow(s: Setup): RowState {
  const doc = JSON.parse(readFileSync(s.state.path(), "utf8"));
  return doc.providers["native-anthropic"].accounts[H];
}

async function setup(oldDate?: number) {
  const s = await switchSetup();
  setups.push(s);
  writeFileSync(
    claudeCodeGlobalConfigPath(s.env),
    JSON.stringify({
      oauthAccount: {
        accountUuid: profile.accountUuid,
        organizationUuid: profile.organizationUuid,
        emailAddress: profile.email,
      },
    })
  );
  if (oldDate !== undefined) {
    const doc = JSON.parse(readFileSync(s.state.path(), "utf8"));
    doc.providers["native-anthropic"].accounts[H].loginEndsAt = oldDate;
    writeFileSync(s.state.path(), JSON.stringify(doc));
  }
  setAccountRegistryForTests(new AccountRegistry({ configPath: () => s.config, env: s.env }));
  setStateStoreForTests(s.state);
  resetAccountPoolsForTests();
  return s;
}

async function adopt(s: Setup) {
  await new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    profile: async (access) => {
      expect(access).toBe(replacement.access);
      return profile;
    },
    print: () => {},
  }).run();
}

test("E: adopting a login writes its refresh-token end date to the held row", async () => {
  const s = await setup();
  expect(readRow(s)).not.toHaveProperty("loginEndsAt");
  s.fake.setItem(itemWithDate(replacement, EARLIER));
  await adopt(s);
  expect(readRow(s)).toMatchObject({ owner: "claude-code", loginEndsAt: EARLIER });
});

test("E: a different login for the same account can replace its end date with an earlier date", async () => {
  const s = await setup(LATER);
  expect(readRow(s).loginEndsAt).toBe(LATER);
  s.fake.setItem(itemWithDate(replacement, EARLIER));
  await adopt(s);
  expect(readRow(s).loginEndsAt).toBe(EARLIER);
});

test("E: adopting a different login with no end date clears the older date", async () => {
  const s = await setup(LATER);
  expect(readRow(s).loginEndsAt).toBe(LATER);
  s.fake.setItem(itemWithDate(replacement));
  await adopt(s);
  expect(readRow(s)).not.toHaveProperty("loginEndsAt");
});

test("E: usage saves the date from the unchanged Claude Code login without signing in", async () => {
  const s = await setup();
  expect(readRow(s)).not.toHaveProperty("loginEndsAt");
  s.fake.setItem(itemWithDate(H_TOKENS, EARLIER));

  const backend = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: { ...s.deps },
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  });
  const result = await backend.usage?.(undefined, { refresh: false, json: false });
  expect(Array.isArray(result)).toBe(true);
  expect(readRow(s)).toMatchObject({ owner: "claude-code", loginEndsAt: EARLIER });
});
