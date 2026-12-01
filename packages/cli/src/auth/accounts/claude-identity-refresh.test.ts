/**
 * A row registered before claudish kept the organization name, the plan name
 * or the email gets them from the next profile read that names its login:
 * `add claude --from-claude-code`, a login, the switch's check and the usage
 * read. A profile of another login never changes a row.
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
const { H, H_TOKENS, T, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport, saveProfileIdentity } = await import("./claude-import.js");
const { accountOfItem, readClaudeCodeItem } = await import("../claude-code-credentials.js");
const { accountTable, segmentsText } = await import("../../accounts-cli/views/account-table.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const H_PROFILE = {
  accountUuid: `${H}-uuid`,
  email: "held@example.invalid",
  orgName: "Passflow",
  plan: "claude_max",
  planName: "Ultra",
};

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  return s;
}

function identityOf(s: Setup, id: string): Record<string, unknown> {
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  const row = (
    config.subscriptionAccounts["native-anthropic"].accounts as {
      id: string;
      identity: Record<string, unknown>;
    }[]
  ).find((r) => r.id === id);
  return row?.identity ?? {};
}

test("add --from-claude-code on an added row repairs its email, organization and plan name", async () => {
  const s = await setup();
  const lines = await new ClaudeAccountImport({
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
  expect(lines).toEqual(["held@example.invalid is already added (active)."]);
  expect(identityOf(s, H)).toMatchObject({
    accountUuid: `${H}-uuid`,
    email: "held@example.invalid",
    orgName: "Passflow",
    planName: "Ultra",
  });
});

test("a profile read names its row and saves the fields it gave", async () => {
  const s = await setup();
  const rows = JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
  saveProfileIdentity(s.config, rows, H_PROFILE, null);
  expect(identityOf(s, H)).toMatchObject({ email: "held@example.invalid", orgName: "Passflow" });
  expect(identityOf(s, T).orgName).toBeUndefined();
});

test("a profile of a login no row is changes nothing", async () => {
  const s = await setup();
  const before = readFileSync(s.config, "utf8");
  const rows = JSON.parse(before).subscriptionAccounts["native-anthropic"].accounts;
  saveProfileIdentity(s.config, rows, { ...H_PROFILE, accountUuid: "other-uuid" }, null);
  expect(readFileSync(s.config, "utf8")).toBe(before);
});

test("accountOfItem hands over the profile it read, and none on the fingerprint path", async () => {
  const s = await setup();
  const item = await readClaudeCodeItem(s.fake.grant("read"), s.fake.grant("read").binding, 5_000);
  const rows = JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
  const seen: unknown[] = [];
  // H is bound by its access fingerprint: no profile read.
  await accountOfItem(item, s.state.ownershipSnapshot({ force: true }), {
    rows,
    profile: async () => {
      throw new Error("profile read on the fingerprint path");
    },
    onProfile: (p) => seen.push(p),
  });
  expect(seen).toEqual([]);

  s.fake.setItem(claudeCodeItemFor({ access: "sk-ant-oat-held-new", refresh: "sk-ant-ort-held" }));
  const fresh = await readClaudeCodeItem(s.fake.grant("read"), s.fake.grant("read").binding, 5_000);
  await accountOfItem(fresh, s.state.ownershipSnapshot({ force: true }), {
    rows,
    profile: async () => H_PROFILE,
    onProfile: (p) => seen.push(p),
  });
  expect(seen).toEqual([H_PROFILE]);
});

test("the ORGANIZATION column shows when a row has an organization name", () => {
  const lines = accountTable([
    { account: "held@example.invalid", org: "Passflow", plan: "Claude Ultra", windows: [] },
    { account: "target@example.invalid", windows: [] },
  ]).map(segmentsText);
  expect(lines[0]).toBe("ACCOUNT                 ORGANIZATION  PLAN");
  expect(lines[1]).toBe("held@example.invalid    Passflow      Claude Ultra");
});
