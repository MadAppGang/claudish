/**
 * Another program (claude-swap) can put a different login into Claude Code's
 * item and config file. `usage claude`, the account selector and `switch
 * claude` notice it first: an account no row is becomes a new row Claude Code
 * holds; a registered account becomes the held row, and the row held before
 * becomes claudish's. Scratch HOME and CLAUDE_CONFIG_DIR; FakeClaudeCodeItem.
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
const scratch = mkdtempSync(join(tmpdir(), "claudish-item-change-"));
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
type ClaudeProfile = import("../../auth/claude-oauth.js").ClaudeProfile;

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

const NEW_TOKENS = { access: "sk-ant-oat-swapped", refresh: "sk-ant-ort-swapped" };
const NEW_PROFILE: ClaudeProfile = {
  accountUuid: "cccccccc-0000-4000-8000-000000000003",
  organizationUuid: "dddddddd-0000-4000-8000-000000000004",
  email: "swapped@example.invalid",
};
const NEW_BLOCK = {
  accountUuid: NEW_PROFILE.accountUuid,
  emailAddress: NEW_PROFILE.email,
  organizationUuid: NEW_PROFILE.organizationUuid,
  billingType: "stripe_subscription",
};

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  return s;
}

/** What another program leaves: both of Claude Code's records name another login. */
function swapTo(s: Setup, tokens: { access: string; refresh: string }, block: object): void {
  s.fake.setItem(claudeCodeItemFor(tokens));
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: block }));
}

function profileFake(answer: () => ClaudeProfile) {
  const calls: string[] = [];
  const profile = async (token: string) => {
    calls.push(token);
    return answer();
  };
  return { calls, profile };
}

function backend(s: Setup, profile: (token: string) => Promise<ClaudeProfile>) {
  return claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: { ...s.deps, profile },
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  });
}

async function usageLines(s: Setup, profile: (token: string) => Promise<ClaudeProfile>) {
  const out = await backend(s, profile).usage?.(undefined, { refresh: false, json: false });
  if (!Array.isArray(out)) throw new Error("usage claude returned no lines");
  return out as string[];
}

async function statuses(s: Setup): Promise<Record<string, string | undefined>> {
  const rows = await claudeBackend({ env: s.env, handoff: s.deps }).rows();
  return Object.fromEntries(rows.map((row) => [row.table.account, row.table.status]));
}

function owners(s: Setup): Record<string, string | undefined> {
  const doc = JSON.parse(readFileSync(s.state.path(), "utf8"));
  const accounts = doc.providers["native-anthropic"].accounts as Record<string, { owner?: string }>;
  return Object.fromEntries(Object.entries(accounts).map(([id, row]) => [id, row.owner]));
}

function rowIds(s: Setup): string[] {
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  return config.subscriptionAccounts["native-anthropic"].accounts.map((r: { id: string }) => r.id);
}

const ADDED = `Added ${NEW_PROFILE.email} from Claude Code.`;

test("an account no row is: a new row Claude Code holds, shown active, said once", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const { calls, profile } = profileFake(() => NEW_PROFILE);

  const first = await usageLines(s, profile);
  expect(first[0]).toBe(ADDED);
  expect(first.filter((line) => line === ADDED)).toHaveLength(1);
  expect(calls).toHaveLength(1);

  const ids = rowIds(s);
  expect(ids).toHaveLength(3);
  const added = ids.find((id) => id !== H && id !== T) as string;
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claudish", [added]: "claude-code" });
  expect(await statuses(s)).toEqual({
    held: undefined,
    target: undefined,
    [NEW_PROFILE.email as string]: "active",
  });

  // The next listing finds the item bound to that row: no line, no profile read.
  const second = await usageLines(s, profile);
  expect(second).not.toContain(ADDED);
  expect(calls).toHaveLength(1);
});

test("a registered account claudish held: the held row moves to it, nothing printed", async () => {
  const s = await setup();
  swapTo(s, T_TOKENS, T_BLOCK);
  const { calls, profile } = profileFake(() => ({
    accountUuid: `${T}-uuid`,
    email: T_BLOCK.emailAddress,
  }));

  const lines = await usageLines(s, profile);
  expect(lines.some((line) => line.startsWith("Added "))).toBe(false);
  expect(calls).toHaveLength(1);
  expect(rowIds(s)).toEqual([H, T]);
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  expect(await statuses(s)).toEqual({ held: undefined, [T_BLOCK.emailAddress]: "active" });
});

test("the item still holds the held row's login: no profile read, nothing changes", async () => {
  const s = await setup();
  const { calls, profile } = profileFake(() => {
    throw new Error("unreachable");
  });
  const lines = await usageLines(s, profile);
  expect(calls).toHaveLength(0);
  expect(lines.some((line) => line.startsWith("Added "))).toBe(false);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
});

test("the profile read fails: nothing changes and usage still renders", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const { calls, profile } = profileFake(() => {
    throw new Error("offline");
  });
  const lines = await usageLines(s, profile);
  expect(calls).toHaveLength(1);
  expect(lines.some((line) => line.startsWith("Added "))).toBe(false);
  expect(lines.some((line) => line.includes("held"))).toBe(true);
  expect(rowIds(s)).toEqual([H, T]);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
});

test("a switch left open: nothing is read or changed", async () => {
  const s = await setup();
  await s.state.commitOwnership(
    (doc) => {
      doc.handoff = { id: "open-switch", from: H, to: T };
    },
    { deadline: Date.now() + 5_000 }
  );
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const { calls, profile } = profileFake(() => NEW_PROFILE);
  await usageLines(s, profile);
  expect(calls).toHaveLength(0);
  expect(rowIds(s)).toEqual([H, T]);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
});

test("an unreadable state file: nothing is read or changed", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const before = readFileSync(s.state.path(), "utf8");
  writeFileSync(s.state.path(), "{ native-anthropic, not json");
  const { calls, profile } = profileFake(() => NEW_PROFILE);
  await usageLines(s, profile);
  expect(calls).toHaveLength(0);
  expect(rowIds(s)).toEqual([H, T]);
  expect(readFileSync(s.state.path(), "utf8")).toBe("{ native-anthropic, not json");
  writeFileSync(s.state.path(), before);
});

test("the account selector adds the new row before it lists the rows", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const { profile } = profileFake(() => NEW_PROFILE);
  const rows = (await backend(s, profile).selectorRows?.()) ?? [];
  const byAccount = Object.fromEntries(rows.map((row) => [row.table.account, row.table.status]));
  expect(byAccount).toEqual({
    held: undefined,
    target: undefined,
    [NEW_PROFILE.email as string]: "active",
  });
});

test("switch claude follows the item first, then says the row it added", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  const { profile } = profileFake(() => NEW_PROFILE);
  const lines = await backend(s, profile).switchTo?.({ id: T, label: "target" } as never, {
    yes: true,
  });
  expect(lines?.[0]).toBe(ADDED);
  expect(owners(s)[T]).toBe("claude-code");
});

/** claudish with no Claude rows yet: the account list is empty and no state names a row. */
function noRows(s: Setup, notice: boolean): void {
  writeFileSync(
    s.config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          ...(notice ? { noticeAcceptedAt: "2026-12-01T00:00:00.000Z" } : {}),
          accounts: [],
        },
      },
    })
  );
  rmSync(s.state.path(), { force: true });
  getAccountRegistry().invalidate();
}

function noRowsBackend(s: Setup, answer: boolean) {
  const asked: string[] = [];
  const { profile } = profileFake(() => NEW_PROFILE);
  const b = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: {
      ...s.deps,
      profile,
      confirm: async (message: string) => {
        asked.push(message);
        return answer;
      },
    },
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  });
  return { asked, b };
}

test("no Claude rows: the selector's adoption asks the notice, then adds Claude Code's login", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  noRows(s, false);
  const { asked, b } = noRowsBackend(s, true);
  await b.adoptLogin?.();
  expect(asked).toHaveLength(1);
  expect(await statuses(s)).toEqual({ [NEW_PROFILE.email as string]: "active" });
});

test("no Claude rows and the notice declined: nothing is added", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  noRows(s, false);
  const { asked, b } = noRowsBackend(s, false);
  await b.adoptLogin?.();
  expect(asked).toHaveLength(1);
  expect(await statuses(s)).toEqual({});
});

test("no Claude rows, the notice accepted before: added without asking", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  noRows(s, true);
  const { asked, b } = noRowsBackend(s, true);
  await b.adoptLogin?.();
  expect(asked).toEqual([]);
  expect(await statuses(s)).toEqual({ [NEW_PROFILE.email as string]: "active" });
});

test("no Claude rows: usage claude still adds nothing", async () => {
  const s = await setup();
  swapTo(s, NEW_TOKENS, NEW_BLOCK);
  noRows(s, true);
  const { asked, b } = noRowsBackend(s, true);
  await b.usage?.(undefined, { refresh: false, json: false });
  expect(asked).toEqual([]);
  expect(await statuses(s)).toEqual({});
});
