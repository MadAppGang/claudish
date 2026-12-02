/**
 * Right after `login claude` (Claude Code's own login), the row Claude Code
 * now holds reads its usage through Claude Code's item, and the row it held
 * before reads through claudish's own login. Covers the item's login named by
 * the bound access fingerprint, and by a profile read once Claude Code has
 * refreshed its token since.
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
const { H, H_TOKENS, T, switchSetup } = await import(
  "../../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../../auth/claude-code-item.test-helper.js");
const { ClaudeHarnessLogin } = await import("../../auth/accounts/claude-harness-login.js");
const { claudeOwnership } = await import("../../auth/accounts/claude-ownership.js");
const { accountOfItem, readClaudeCodeItem, itemTokens } = await import(
  "../../auth/claude-code-credentials.js"
);
const { readClaudeUsages } = await import("./claude-usage-read.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const T_LOGIN = { access: "sk-ant-oat-target-cc", refresh: "sk-ant-ort-target-cc" };
const T_REFRESHED = { access: "sk-ant-oat-target-cc-2", refresh: "sk-ant-ort-target-cc-2" };
const PROFILES: Record<string, { accountUuid: string; email: string }> = {
  [H_TOKENS.access]: { accountUuid: `${H}-uuid`, email: "held@example.invalid" },
  [T_LOGIN.access]: { accountUuid: `${T}-uuid`, email: "target@example.invalid" },
  [T_REFRESHED.access]: { accountUuid: `${T}-uuid`, email: "target@example.invalid" },
};
const profile = async (access: string) => {
  const found = PROFILES[access];
  if (!found) throw new Error("unexpected profile read");
  return found;
};

/** H held by Claude Code; `login claude target` makes Claude Code log in to T. */
async function afterLogin(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  await new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    profile,
    print: () => {},
    warn: () => {},
    interactive: true,
    findClaude: async () => "/opt/claude/bin/claude",
    runLogin: async () => {
      s.fake.setItem(claudeCodeItemFor(T_LOGIN));
      return 0;
    },
  }).run();
  return s;
}

async function usages(s: Setup) {
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  const records = (
    config.subscriptionAccounts["native-anthropic"].accounts as {
      id: string;
      label: string;
      identity: { accountUuid?: string; organizationUuid?: string };
    }[]
  ).map((r) => ({ ...r, provider: "native-anthropic" as const }));
  const snapshot = s.state.ownershipSnapshot({ force: true });
  const grant = s.fake.grant("read");
  const fetched: string[] = [];
  const reads = await readClaudeUsages({
    rows: records.map((r) => ({
      ref: { provider: "native-anthropic" as const, id: r.id, label: r.label },
      record: { id: r.id, identity: r.identity },
      holder: claudeOwnership(snapshot, { provider: r.provider, id: r.id, label: r.label }),
    })),
    ownToken: async (ref) => `own-${ref.id}`,
    itemLogin: async () => {
      const item = await readClaudeCodeItem(grant, grant.binding, 1_000);
      const tokens = itemTokens(item);
      if (!tokens) return null;
      const key = await accountOfItem(item, snapshot, { rows: records, profile });
      return { key, accessToken: tokens.access, binding: grant.binding };
    },
    fetchUsage: async (token) => {
      fetched.push(token);
      return { ok: true, usage: { windows: [], observedAt: 1 } };
    },
    record: async () => {},
  });
  return { reads, fetched };
}

test("after login: the row Claude Code holds reads through the item", async () => {
  const s = await afterLogin();
  const { reads, fetched } = await usages(s);
  expect(reads.get(T)?.kind).toBe("read");
  expect(reads.get(H)?.kind).toBe("read");
  expect(fetched.sort()).toEqual([T_LOGIN.access, `own-${H}`].sort());
});

test("after login and a refresh by Claude Code: the profile read still names the row", async () => {
  const s = await afterLogin();
  s.fake.setItem(claudeCodeItemFor(T_REFRESHED));
  const { reads, fetched } = await usages(s);
  expect(reads.get(T)?.kind).toBe("read");
  expect(fetched).toContain(T_REFRESHED.access);
});
