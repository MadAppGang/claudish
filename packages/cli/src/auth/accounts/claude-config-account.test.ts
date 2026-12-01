/**
 * claudish keeps each Claude account's `oauthAccount` block, the account
 * Claude Code's config file shows, so a switch can put T's in place of H's.
 * The block is taken from the config file while it names the account, else
 * built from the profile read the add already made. Scratch HOME only.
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
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { writeFileSync } = await import("node:fs");
const { H, H_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { readSavedConfigAccount, blockNamesAccount } = await import("./claude-config-account.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { fetchClaudeProfile } = await import("../claude-oauth.js");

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
});

const H_BLOCK = {
  accountUuid: `${H}-uuid`,
  emailAddress: "held@example.invalid",
  organizationUuid: "held-org",
  billingType: "stripe_subscription",
  profileFetchedAt: 1,
};

const H_PROFILE = {
  accountUuid: `${H}-uuid`,
  organizationUuid: "held-org",
  email: "held@example.invalid",
  configAccount: {
    accountUuid: `${H}-uuid`,
    emailAddress: "held@example.invalid",
    organizationUuid: "held-org",
    seatTier: null,
  },
};

async function setup(config: Record<string, unknown> | null): Promise<Setup> {
  const s = await switchSetup({ configShowsHeld: false });
  setups.push(s);
  if (config) writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify(config));
  return s;
}

function adopt(s: Setup) {
  return new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    profile: async (access) => {
      if (access !== H_TOKENS.access) throw new Error("unexpected profile read");
      return H_PROFILE;
    },
    print: () => {},
    interactive: false,
  }).run();
}

test("an add keeps the config file's block while the file names the account", async () => {
  const s = await setup({ numStartups: 3, oauthAccount: H_BLOCK });
  await adopt(s);
  expect(readSavedConfigAccount(s.env, H)).toEqual(H_BLOCK);
});

test("an add whose config file names another account keeps the profile's block", async () => {
  const s = await setup({ oauthAccount: { accountUuid: "someone-else", organizationUuid: "x" } });
  const before = Date.now();
  await adopt(s);
  const saved = readSavedConfigAccount(s.env, H);
  expect(saved).toMatchObject(H_PROFILE.configAccount);
  expect(saved?.profileFetchedAt).toBeGreaterThanOrEqual(before);
});

test("an add with no config file keeps the profile's block", async () => {
  const s = await setup(null);
  await adopt(s);
  expect(readSavedConfigAccount(s.env, H)).toMatchObject(H_PROFILE.configAccount);
});

test("a block names an account by its account and, when both know it, its organization", () => {
  expect(blockNamesAccount(H_BLOCK, { accountUuid: `${H}-uuid` })).toBe(true);
  expect(
    blockNamesAccount(H_BLOCK, { accountUuid: `${H}-uuid`, organizationUuid: "held-org" })
  ).toBe(true);
  expect(blockNamesAccount(H_BLOCK, { accountUuid: `${H}-uuid`, organizationUuid: "other" })).toBe(
    false
  );
  expect(blockNamesAccount(H_BLOCK, { accountUuid: "other" })).toBe(false);
  expect(blockNamesAccount(null, { accountUuid: `${H}-uuid` })).toBe(false);
});

const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const ORG = "66666666-7777-4888-8999-aaaaaaaaaaaa";

test("a profile read builds the block Claude Code writes from the same answer", async () => {
  const answer = {
    account: {
      uuid: ACCOUNT,
      email: "t@example.invalid",
      display_name: "T",
      full_name: "",
      created_at: "2025-01-01T00:00:00Z",
    },
    organization: {
      uuid: ORG,
      name: "MadAppGang",
      organization_type: "claude_max",
      billing_type: "stripe_subscription",
      subscription_created_at: "2025-02-01T00:00:00Z",
      has_extra_usage_enabled: true,
      cc_onboarding_flags: { a: 1 },
      seat_tier: null,
      plan_display_name: "Ultra",
    },
  };
  const profile = await fetchClaudeProfile("sk-ant-oat-x", {
    fetch: async () => new Response(JSON.stringify(answer), { status: 200 }),
  });
  expect(profile.configAccount).toEqual({
    accountUuid: ACCOUNT,
    emailAddress: "t@example.invalid",
    organizationUuid: ORG,
    displayName: "T",
    organizationName: "MadAppGang",
    hasExtraUsageEnabled: true,
    billingType: "stripe_subscription",
    accountCreatedAt: "2025-01-01T00:00:00Z",
    subscriptionCreatedAt: "2025-02-01T00:00:00Z",
    ccOnboardingFlags: { a: 1 },
    claudeCodeTrialEndsAt: null,
    claudeCodeTrialDurationDays: null,
    seatTier: null,
    planDisplayName: "Ultra",
  });
});
