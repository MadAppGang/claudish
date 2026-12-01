/**
 * An adoption that moves Claude Code's item to another account leaves the row
 * that Claude Code held before with claudish as its owner, its stored login
 * untouched: Claude Code no longer holds that login, so claudish may use it.
 * Covers `add claude --from-claude-code` and `login claude` (Claude Code's own
 * login), whose first step adopts an unregistered login found in the item.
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

const { afterAll, expect, test } = await import("bun:test");
const { H, H_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { ClaudeHarnessLogin } = await import("./claude-harness-login.js");
const { fingerprintOf } = await import("./token-store.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
});

const U_TOKENS = { access: "sk-ant-oat-other", refresh: "sk-ant-ort-other" };
const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };
const PROFILES: Record<string, { accountUuid: string; email: string }> = {
  [H_TOKENS.access]: { accountUuid: `${H}-uuid`, email: "held@example.invalid" },
  [U_TOKENS.access]: { accountUuid: "cccccccc-other-uuid", email: "other@example.invalid" },
  [N_TOKENS.access]: { accountUuid: "ffffffff-new-uuid", email: "new@example.invalid" },
};
const profile = async (access: string) => {
  const found = PROFILES[access];
  if (!found) throw new Error("unexpected profile read");
  return found;
};

/** H held by Claude Code with a stored login; the item now holds another, unregistered, login. */
async function heldThenReplaced() {
  const s = await switchSetup();
  setups.push(s);
  const ref = { provider: "native-anthropic" as const, id: H, label: "held" };
  await s.store.write(ref, {
    accessToken: H_TOKENS.access,
    refreshToken: H_TOKENS.refresh,
    expiresAt: Date.now() + 3_600_000,
    accountId: `${H}-uuid`,
    generation: 3,
    fingerprint: fingerprintOf(H_TOKENS.refresh),
    journal: null,
    updatedAt: 1,
    writeId: "held-seed",
  });
  const stored = await s.store.read(ref, { uncached: true });
  s.fake.setItem(claudeCodeItemFor(U_TOKENS));
  let n = 0;
  const newId = () => ["dddddddddddd", "eeeeeeeeeeee"][n++] as string;
  return { s, ref, stored, newId };
}

test("--from-claude-code: the row Claude Code held before becomes claudish's, its login untouched", async () => {
  const { s, ref, stored, newId } = await heldThenReplaced();
  await new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId,
    profile,
    print: () => {},
  }).run();

  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts.dddddddddddd?.owner).toBe("claude-code");
  expect(snap.accounts[H]?.owner).toBe("claudish");
  expect(snap.accounts[H]?.heldItem).toBeUndefined();
  expect(await s.store.read(ref, { uncached: true })).toEqual(stored);
});

test("login claude: the row Claude Code held before the adopted login becomes claudish's", async () => {
  const { s, ref, stored, newId } = await heldThenReplaced();
  await new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId,
    profile,
    print: () => {},
    warn: () => {},
    interactive: true,
    findClaude: async () => "/opt/claude/bin/claude",
    runLogin: async () => {
      s.fake.setItem(claudeCodeItemFor(N_TOKENS));
      return 0;
    },
    askLabel: async (defaultLabel) => defaultLabel,
  }).run({ label: "side" });

  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts.eeeeeeeeeeee?.owner).toBe("claude-code");
  expect(snap.accounts.dddddddddddd?.owner).toBe("claudish");
  expect(snap.accounts[H]?.owner).toBe("claudish");
  expect(await s.store.read(ref, { uncached: true })).toEqual(stored);
});
