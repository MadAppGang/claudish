/**
 * A Claude row's plan and organization as Claude Code shows them: the
 * profile's `organization.plan_display_name` (kept as `planName`) and
 * `organization.name` (kept as `orgName`) are stored on an adopted row and
 * updated by every later profile read; the item's `subscriptionType` stands in
 * for a plan the profile did not give.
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
const { readFileSync } = await import("node:fs");
const { switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { fetchClaudeProfile } = await import("../claude-oauth.js");
const { checkClaudeCodeFacts } = await import("../claude-code-facts-check.js");
const { claudePlanName } = await import("./claude-plan.js");
type ClaudeProfile = import("../claude-oauth.js").ClaudeProfile;

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const NEW_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };

function answer(organization: Record<string, unknown>) {
  return async () =>
    new Response(
      JSON.stringify({
        account: { uuid: ACCOUNT, email: "i@example.invalid" },
        organization: { uuid: ORG, organization_type: "claude_max", ...organization },
      }),
      { status: 200 }
    );
}

function identityOf(s: Setup, label: string): Record<string, string> | undefined {
  const rows = JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts as { label: string; identity: Record<string, string> }[];
  return rows.find((row) => row.label === label)?.identity;
}

function importer(s: Setup, profile: () => ClaudeProfile) {
  return new ClaudeAccountImport({
    grant: s.fake.grant("read"),
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => profile(),
    print: () => {},
  });
}

test("the profile's organization.plan_display_name is read as planName", async () => {
  const profile = await fetchClaudeProfile("sk-ant-oat-x", {
    fetch: answer({ plan_display_name: "Ultra" }),
  });
  expect(profile.planName).toBe("Ultra");
});

test("a plan display name Claude Code rejects is not read", async () => {
  for (const name of [" Ultra", "Ultra!", "x".repeat(41), "sk-ant-oat-x", 7]) {
    const profile = await fetchClaudeProfile("sk-ant-oat-x", {
      fetch: answer({ plan_display_name: name }),
    });
    expect(profile.planName).toBeUndefined();
  }
});

test("the facts name Claude Code's plan display name code", () => {
  const names = checkClaudeCodeFacts("// @bun\nvar x=1;\0").map((m) => m.name);
  expect(names).toEqual(
    expect.arrayContaining([
      "plan display name",
      "plan display name source",
      "plan display name pattern",
    ])
  );
});

test("an adopted row keeps the organization's name and plan display name", async () => {
  const s = await switchSetup();
  setups.push(s);
  s.fake.setItem(claudeCodeItemFor(NEW_TOKENS));
  await importer(s, () => ({
    accountUuid: ACCOUNT,
    organizationUuid: ORG,
    orgName: "Jack Rudenko",
    email: "i@example.invalid",
    plan: "claude_max",
    planName: "Ultra",
  })).run();
  const identity = identityOf(s, "i@example.invalid");
  expect(identity).toMatchObject({ orgName: "Jack Rudenko", planName: "Ultra" });
  expect(claudePlanName(identity?.planName)).toBe("Claude Ultra");
});

test("a profile with no plan: the item's subscriptionType and rateLimitTier stand in", async () => {
  const s = await switchSetup();
  setups.push(s);
  s.fake.setItem(
    claudeCodeItemFor(NEW_TOKENS, { oauth: { rateLimitTier: "default_claude_max_20x" } })
  );
  await importer(s, () => ({ accountUuid: ACCOUNT, email: "i@example.invalid" })).run();
  const identity = identityOf(s, "i@example.invalid");
  expect(identity).toMatchObject({ plan: "max", rateLimitTier: "default_claude_max_20x" });
  // Stored for the record; with no plan name saved, no plan is shown.
  expect(claudePlanName(identity?.planName)).toBeNull();
});

test("a later profile read updates the organization's name and plan of a registered row", async () => {
  const s = await switchSetup();
  setups.push(s);
  s.fake.setItem(claudeCodeItemFor(NEW_TOKENS));
  let profile: ClaudeProfile = {
    accountUuid: ACCOUNT,
    organizationUuid: ORG,
    orgName: "Old name",
    email: "i@example.invalid",
    plan: "claude_pro",
  };
  await importer(s, () => profile).run();
  profile = { ...profile, orgName: "Jack Rudenko", plan: "claude_max", planName: "Ultra" };
  await importer(s, () => profile).run();
  expect(identityOf(s, "i@example.invalid")).toMatchObject({
    organizationUuid: ORG,
    orgName: "Jack Rudenko",
    plan: "claude_max",
    planName: "Ultra",
  });
});
