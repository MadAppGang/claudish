/**
 * A manual `/login` in Claude Code to an account claudish already has a row for, after the
 * proxy saw that account's bearer and cleared its owner: the row claudish still marks held
 * (`claude-code`) is not the account Claude Code now shows, and the logged-in one has no owner,
 * so both read "checking Claude Code's login". The next read of the item adopts the login: the logged-in
 * row becomes `claude-code`, the old holder `claudish`. Nothing reads Claude Code's binary,
 * which here is an ahead-of-time build with no JavaScript in it.
 *
 * Scratch HOME and CLAUDE_CONFIG_DIR; FakeClaudeCodeItem.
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
const scratch = mkdtempSync(join(tmpdir(), "claudish-manual-login-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { H, T, T_BLOCK, T_TOKENS, switchSetup } = await import(
  "../../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../../auth/claude-code-item.test-helper.js");
const { claudeBackend } = await import("./pool-claude.js");
const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { resetAccountPoolsForTests } = await import("../../auth/accounts/pool.js");
const { claudeAccountNode } = await import("../../auth/accounts/state-store.js");
const { itemBindingKey } = await import("../../auth/accounts/claude-follow.js");
const { warnReport } = await import("../../allowance-panel/test-views.js");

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

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  const binary = join(s.fake.root, "claude");
  writeFileSync(binary, Buffer.from("\0BUNAOT01\0machine code\0"));
  s.env.CLAUDE_PATH = binary;
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

function owners(s: Setup): Record<string, string | undefined> {
  const doc = JSON.parse(readFileSync(s.state.path(), "utf8"));
  const accounts = doc.providers["native-anthropic"].accounts as Record<string, { owner?: string }>;
  return Object.fromEntries(Object.entries(accounts).map(([id, row]) => [id, row.owner]));
}

async function statuses(s: Setup): Promise<Record<string, string | undefined>> {
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  return Object.fromEntries(rows.map((row) => [row.table.account, row.table.status]));
}

test("a manual /login to a registered row: it becomes held, the old holder claudish's", async () => {
  const s = await setup();
  // `/login` as T: Claude Code rewrote its item and oauthAccount.
  s.fake.setItem(claudeCodeItemFor(T_TOKENS));
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: T_BLOCK }));
  // The proxy then saw T's bearer on a row claudish held, and cleared T's owner.
  await s.state.commitOwnership(
    (doc) => {
      delete claudeAccountNode(doc, T).owner;
      delete claudeAccountNode(doc, T).storedLoginVerified;
    },
    { deadline: Date.now() + 5_000 }
  );
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: undefined });

  const profiles: string[] = [];
  const out = await claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: {
      ...s.deps,
      profile: async (token: string) => {
        profiles.push(token);
        return { accountUuid: `${T}-uuid`, email: T_BLOCK.emailAddress };
      },
    },
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  }).usage?.(undefined, { refresh: false, json: false });
  expect(Array.isArray(out)).toBe(true);

  expect(profiles).toEqual([T_TOKENS.access]);
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  // The account the user logged in to in Claude Code is their pick.
  expect(s.state.followSnapshot({ force: true }).manualPick?.id).toBe(T);
  const shown = await statuses(s);
  expect(shown[T_BLOCK.emailAddress]).toBe("active");
  expect(Object.values(shown)).not.toContain("log in again");
  expect(Object.values(shown)).not.toContain("checking Claude Code's login");
});

/** The proxy's follow child: `switch claude --id <to> --if-exhausted <from> --item <key>`. */
async function followChild(
  s: Setup,
  from: string,
  to: string,
  profile: (token: string) => Promise<unknown>
): Promise<{ outcome: string; from: string; to: string; reason?: string; refusal?: string }> {
  const backend = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    handoff: { ...s.deps, profile: profile as never },
  });
  const item = itemBindingKey(s.fake.grant("read").binding);
  try {
    const out = await backend.switchTo!({ id: to }, { yes: true, ifExhausted: from, item });
    return JSON.parse(out[0] ?? "{}");
  } catch (err) {
    const lines = (err as { stdout?: readonly string[] }).stdout ?? [];
    if (lines.length === 0) throw err;
    return JSON.parse(lines[0] as string);
  }
}

test("a manual /login, then only the proxy's follow runs: owners swap and it decides from T", async () => {
  const s = await setup();
  s.fake.setItem(claudeCodeItemFor(T_TOKENS));
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: T_BLOCK }));
  await s.state.commitOwnership(
    (doc) => {
      delete claudeAccountNode(doc, T).owner;
      delete claudeAccountNode(doc, T).storedLoginVerified;
    },
    { deadline: Date.now() + 5_000 }
  );
  // T, now in Claude Code's login, is spent: the follow moves away from it.
  await s.state.markExhausted(
    { provider: "native-anthropic", id: T, label: "target" },
    Date.now() + 3_600_000
  );
  const profiles: string[] = [];
  const result = await followChild(s, T, H, async (token) => {
    profiles.push(token);
    return { accountUuid: `${T}-uuid`, email: T_BLOCK.emailAddress };
  });

  // The item's login was adopted before anything was decided: one profile read, of T's token.
  expect(profiles).toEqual([T_TOKENS.access]);
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  // The decision starts from T, the account Claude Code holds. H has no stored login (Claude
  // Code's /login replaced it), so the switch to H asks for H's login.
  expect(result.from).toBe(T);
  expect(result.reason ?? "").not.toContain("is not the account Claude Code holds");
  expect(result).toMatchObject({ outcome: "refused", refusal: "relogin-required" });
});

test("an item the follow cannot read first: it decides on the state as it is, never refuses for that", async () => {
  const s = await setup();
  await s.state.markExhausted(
    { provider: "native-anthropic", id: H, label: "held" },
    Date.now() + 3_600_000
  );
  // Only the first read fails: the one made to follow Claude Code's login.
  let failedReads = 0;
  s.fake.knobs.beforeRead = (n, fake) => {
    fake.knobs.readExit = n === 1 ? 51 : undefined;
    if (n === 1) failedReads += 1;
  };
  const profiles: string[] = [];
  const result = await followChild(s, H, T, async (token) => {
    profiles.push(token);
    throw new Error("no profile read is expected");
  });
  // The failed read was the follow's first; the switch's own reads came after it and passed.
  expect(failedReads).toBe(1);
  expect(profiles).toEqual([]);
  expect(result).toMatchObject({ outcome: "switched", from: H, to: T });
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
});

test("the auto-switch screen's first frame comes after the item's login was adopted", async () => {
  const s = await setup();
  s.fake.setItem(claudeCodeItemFor(T_TOKENS));
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: T_BLOCK }));
  await s.state.commitOwnership(
    (doc) => {
      delete claudeAccountNode(doc, T).owner;
      delete claudeAccountNode(doc, T).storedLoginVerified;
    },
    { deadline: Date.now() + 5_000 }
  );
  const live = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    // The full refresh is slow, so the early frame is the first one drawn.
    readUsage: async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return new Map();
    },
    allowanceReport: async () => warnReport(),
    handoff: {
      ...s.deps,
      profile: async () => ({ accountUuid: `${T}-uuid`, email: T_BLOCK.emailAddress }) as never,
    },
  }).live!();
  const first = await live.refresh({ panel: true });
  await live.settle();
  expect(first.kind).toBe("rows");
  if (first.kind !== "rows") return;
  expect(first.early).toBe(true);
  const status = Object.fromEntries(first.rows.map((row) => [row.id, row.table.status]));
  expect(status[T]).toBe("active");
  expect(status[H]).not.toBe("active");
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
});
