/**
 * A Claude login is an account in an organization: one person in a personal
 * Max organization and in a Team organization has one account uuid and two
 * organization uuids, and those are two subscriptions, so two rows.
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
const { readFileSync, writeFileSync } = await import("node:fs");
const { H, H_TOKENS, T, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { saveConfigAccount } = await import("./claude-config-account.js");
const { findClaudeRow, sameClaudeAccount } = await import("./claude-identity.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const PERSON = "11111111-2222-4333-8444-555555555555";
const PERSONAL = "aaaaaaaa-0000-4000-8000-000000000001";
const TEAM = "bbbbbbbb-0000-4000-8000-000000000002";

interface Row {
  id: string;
  label: string;
  identity: { accountUuid?: string; organizationUuid?: string; orgName?: string };
}

function rowsOf(s: Setup): Row[] {
  return JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
}

function setIdentities(s: Setup, identities: Record<string, Row["identity"]>): void {
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  for (const row of config.subscriptionAccounts["native-anthropic"].accounts as Row[]) {
    if (identities[row.id]) row.identity = identities[row.id];
  }
  writeFileSync(s.config, JSON.stringify(config));
}

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  return s;
}

function importer(s: Setup, profile: { accountUuid: string; organizationUuid?: string }) {
  return new ClaudeAccountImport({
    grant: s.fake.grant("read"),
    env: s.env,
    configPath: () => s.config,
    state: s.state,
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
    claudeCodeBinary: async () => "claude code",
    checkFacts: () => [],
    profile: async () => profile,
    print: () => {},
  });
}

describe("sameClaudeAccount and findClaudeRow", () => {
  test("one account in two organizations is two logins", () => {
    expect(
      sameClaudeAccount(
        { accountUuid: PERSON, organizationUuid: PERSONAL },
        { accountUuid: PERSON, organizationUuid: TEAM }
      )
    ).toBe(false);
    expect(
      sameClaudeAccount(
        { accountUuid: PERSON, organizationUuid: TEAM },
        { accountUuid: PERSON.toUpperCase(), organizationUuid: TEAM.toUpperCase() }
      )
    ).toBe(true);
  });

  test("a row naming no organization is the login only while it is the account's one row", () => {
    const legacy = { id: "a", identity: { accountUuid: PERSON } };
    const team = { id: "b", identity: { accountUuid: PERSON, organizationUuid: TEAM } };
    const key = { accountUuid: PERSON, organizationUuid: PERSONAL };
    expect(findClaudeRow([legacy], key)?.id).toBe("a");
    expect(findClaudeRow([legacy, team], key)).toBeUndefined();
    expect(findClaudeRow([legacy, team], { accountUuid: PERSON, organizationUuid: TEAM })?.id).toBe(
      "b"
    );
  });
});

test("adding the Team login of an account registered for its personal organization adds a row", async () => {
  const s = await setup();
  setIdentities(s, { [H]: { accountUuid: PERSON, organizationUuid: PERSONAL } });
  const teamTokens = { access: "sk-ant-oat-team", refresh: "sk-ant-ort-team" };
  s.fake.setItem(claudeCodeItemFor(teamTokens, { oauth: { organizationUuid: TEAM } }));
  const hStored = await s.store.read({ provider: "native-anthropic", id: H, label: "held" });

  await importer(s, { accountUuid: PERSON, organizationUuid: TEAM }).run({ label: "team" });

  const rows = rowsOf(s);
  expect(rows.map((row) => row.label).sort()).toEqual(["held", "target", "team"]);
  expect(rows.find((row) => row.label === "team")?.identity).toMatchObject({
    accountUuid: PERSON,
    organizationUuid: TEAM,
  });
  expect(rows.find((row) => row.id === H)?.identity.organizationUuid).toBe(PERSONAL);
  expect(await s.store.read({ provider: "native-anthropic", id: H, label: "held" })).toEqual(
    hStored
  );
});

test("a row with no organization gets it from the next profile read", async () => {
  const s = await setup();
  setIdentities(s, { [H]: { accountUuid: PERSON } });
  s.fake.setItem(claudeCodeItemFor(H_TOKENS));

  await importer(s, { accountUuid: PERSON, organizationUuid: PERSONAL }).run();

  const rows = rowsOf(s);
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.id === H)?.identity.organizationUuid).toBe(PERSONAL);
});

test("the switch tells the two organizations of one account apart", async () => {
  const s = await setup();
  setIdentities(s, {
    [H]: { accountUuid: PERSON, organizationUuid: PERSONAL },
    [T]: { accountUuid: PERSON, organizationUuid: TEAM },
  });
  // The item holds a login nobody bound, whose profile is T's organization.
  s.fake.setItem(claudeCodeItemFor({ access: "sk-ant-oat-unbound", refresh: "sk-ant-ort-x" }));
  s.deps.profile = async () => ({ accountUuid: PERSON, organizationUuid: TEAM });

  await expect(runSwitch(s)).rejects.toThrow(/logged in to target now/);
});

test("the switch between two organizations of one account goes through", async () => {
  const s = await setup();
  setIdentities(s, {
    [H]: { accountUuid: PERSON, organizationUuid: PERSONAL },
    [T]: { accountUuid: PERSON, organizationUuid: TEAM },
  });
  saveConfigAccount(s.env, T, { accountUuid: PERSON, organizationUuid: TEAM });

  await runSwitch(s);

  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.accounts[T]?.owner).toBe("claude-code");
  expect(snapshot.accounts[H]?.owner).toBe("claudish");
});
