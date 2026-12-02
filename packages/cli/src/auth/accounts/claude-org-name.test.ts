/**
 * The organization's name (`organization.name` of the profile read, which
 * `claude auth status` prints as `orgName`) is kept in a row's identity as
 * `orgName`: set when a row is added, filled in by the next profile read for a
 * row that lacks it. The organization's uuid is never a name.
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

const { afterAll, afterEach, describe, expect, test } = await import("bun:test");
const { readFileSync } = await import("node:fs");
const { H, H_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { fetchClaudeProfile } = await import("../claude-oauth.js");
const { checkClaudeCodeFacts } = await import("../claude-code-facts-check.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const ACCOUNT = "11111111-2222-4333-8444-555555555555";
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";

function profileAnswer(organization: Record<string, unknown>) {
  return async () =>
    new Response(
      JSON.stringify({
        account: { uuid: ACCOUNT, email: "jack@example.invalid" },
        organization: { uuid: ORG, organization_type: "claude_max", ...organization },
      }),
      { status: 200 }
    );
}

describe("the profile read's organization name", () => {
  test("organization.name is read as orgName", async () => {
    const profile = await fetchClaudeProfile("sk-ant-oat-x", {
      fetch: profileAnswer({ name: "Passflow" }),
    });
    expect(profile).toMatchObject({
      accountUuid: ACCOUNT,
      organizationUuid: ORG,
      orgName: "Passflow",
    });
  });

  test("a name with control characters, too long, or carrying the token is not read", async () => {
    for (const name of ["Pass\u001b[31mflow", "x".repeat(300), "sk-ant-oat-x", 42]) {
      const profile = await fetchClaudeProfile("sk-ant-oat-x", { fetch: profileAnswer({ name }) });
      expect(profile.orgName).toBeUndefined();
    }
  });

  test("the facts name the profile's organization name", () => {
    const names = checkClaudeCodeFacts("// @bun\nvar x=1;\0").map((m) => m.name);
    expect(names).toContain("profile organization name");
  });
});

function rowsOf(s: Setup) {
  return JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts as { id: string; label: string; identity: Record<string, string> }[];
}

function importer(s: Setup) {
  return new ClaudeAccountImport({
    grant: s.fake.grant("read"),
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => ({
      accountUuid: ACCOUNT,
      organizationUuid: ORG,
      orgName: "Passflow",
      plan: "claude_max",
      rateLimitTier: "default_claude_max_20x",
    }),
    print: () => {},
  });
}

test("a new row keeps the organization's name", async () => {
  const s = await switchSetup();
  setups.push(s);
  s.fake.setItem(claudeCodeItemFor({ access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" }));
  await importer(s).run({ label: "work" });
  expect(rowsOf(s).find((row) => row.label === "work")?.identity).toMatchObject({
    accountUuid: ACCOUNT,
    organizationUuid: ORG,
    orgName: "Passflow",
    plan: "claude_max",
    rateLimitTier: "default_claude_max_20x",
  });
});

test("the profile's rate-limit tier is read verbatim", async () => {
  const profile = await fetchClaudeProfile("sk-ant-oat-x", {
    fetch: profileAnswer({ rate_limit_tier: "default_claude_max_20x" }),
  });
  expect(profile.rateLimitTier).toBe("default_claude_max_20x");
});

test("a row without the name gets it from the next profile read", async () => {
  const s = await switchSetup();
  setups.push(s);
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  config.subscriptionAccounts["native-anthropic"].accounts[0].identity = {
    accountUuid: ACCOUNT,
    organizationUuid: ORG,
  };
  await Bun.write(s.config, JSON.stringify(config));
  s.fake.setItem(claudeCodeItemFor(H_TOKENS));
  await importer(s).run();
  expect(rowsOf(s).find((row) => row.id === H)?.identity.orgName).toBe("Passflow");
});
