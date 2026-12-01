/**
 * After `switch claude` and `login claude`, claudish reads Claude Code's login
 * once more. When another program has put a different account back, the
 * command reports no success, records the account Claude Code's login really
 * holds, and exits 1 with one sentence; claude-swap is named only when its
 * Keychain item exists, found by attributes alone.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
const safeDeps = {
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
};
setKeychainTestDeps(safeDeps);
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-change-check-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, T_TOKENS, switchSetup } = await import(
  "../../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../../auth/claude-code-item.test-helper.js");
const { claudeBackend } = await import("./pool-claude.js");
const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
const { claudeOwnership } = await import("../../auth/accounts/claude-ownership.js");
const { CHANGED_BACK, CHANGED_BACK_BY_SWAP, CLAUDE_SWAP_SHARED, claudeSwapPresent } = await import(
  "../../auth/accounts/claude-change-check.js"
);
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  setKeychainTestDeps(safeDeps);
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

const T_LOGIN = { access: "sk-ant-oat-target-cc", refresh: "sk-ant-ort-target-cc" };
const PROFILES: Record<string, { accountUuid: string; email: string }> = {
  [H_TOKENS.access]: { accountUuid: `${H}-uuid`, email: "held@example.invalid" },
  [T_TOKENS.access]: { accountUuid: `${T}-uuid`, email: "target@example.invalid" },
  [T_LOGIN.access]: { accountUuid: `${T}-uuid`, email: "target@example.invalid" },
};
const profile = async (access: string) => {
  const found = PROFILES[access];
  if (!found) throw new Error("unexpected profile read");
  return found;
};

async function setup(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  return s;
}

/** The backend over the fake item; `settle` runs where the check waits. */
function backend(s: Setup, settle: () => void, swap = false, warnings: string[] = []) {
  return claudeBackend({
    warn: (line) => warnings.push(line),
    grantAccess: (_env, mode) => s.fake.grant(mode),
    env: s.env,
    interactive: true,
    handoff: { ...s.deps, profile },
    login: {
      ...s.deps,
      newStore: () => s.store,
      profile,
      warn: () => {},
      findClaude: async () => "/opt/claude/bin/claude",
      runLogin: async () => {
        // Claude Code's /login writes both: the item and oauthAccount.
        s.fake.setItem(claudeCodeItemFor(T_LOGIN));
        showInConfig(s, T_BLOCK);
        return 0;
      },
    },
    check: {
      sleep: async () => settle(),
      claudeSwapPresent: async () => swap,
    },
  });
}

const TARGET = { provider: "native-anthropic", id: T, label: "target" } as const;

function showInConfig(s: Setup, block: Record<string, unknown>): void {
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: block }));
}

function holderOf(s: Setup, id: string) {
  return claudeOwnership(s.state.ownershipSnapshot({ force: true }), {
    provider: "native-anthropic",
    id,
    label: id,
  }).kind;
}

test("a switch whose login stays put reports the switch", async () => {
  const s = await setup();
  const lines = await backend(s, () => {}).switchTo?.(TARGET, { yes: true });
  expect(lines).toEqual(["Switched to target."]);
  expect(holderOf(s, T)).toBe("claude-code");
});

test("a switch changed back right after fails and records the login Claude Code holds", async () => {
  const s = await setup();
  const run = backend(s, () => s.fake.setItem(claudeCodeItemFor(H_TOKENS))).switchTo?.(TARGET, {
    yes: true,
  });
  await expect(run).rejects.toThrow(CHANGED_BACK);
  expect(holderOf(s, H)).toBe("claude-code");
  expect(holderOf(s, T)).toBe("claudish");
});

test("a switch whose config file is changed back right after fails; the item stays T's", async () => {
  const s = await setup();
  const run = backend(s, () => showInConfig(s, H_BLOCK)).switchTo?.(TARGET, { yes: true });
  await expect(run).rejects.toThrow(CHANGED_BACK);
  expect(holderOf(s, T)).toBe("claude-code");
});

test("a login whose config file still shows the old account fails", async () => {
  const s = await setup();
  const run = backend(s, () => showInConfig(s, H_BLOCK)).signIn({ ref: TARGET }, {} as never);
  await expect(run).rejects.toThrow(CHANGED_BACK);
});

test("claude-swap is named when its Keychain item exists", async () => {
  const s = await setup();
  const run = backend(s, () => s.fake.setItem(claudeCodeItemFor(H_TOKENS)), true).switchTo?.(
    TARGET,
    { yes: true }
  );
  await expect(run).rejects.toThrow(CHANGED_BACK_BY_SWAP);
});

test("a login changed back right after fails and records the login Claude Code holds", async () => {
  const s = await setup();
  const run = backend(s, () => s.fake.setItem(claudeCodeItemFor(H_TOKENS))).signIn(
    { ref: TARGET },
    {} as never
  );
  await expect(run).rejects.toThrow(CHANGED_BACK);
  expect(holderOf(s, H)).toBe("claude-code");
  expect(holderOf(s, T)).toBe("claudish");
});

test("a login whose account stays put reports it", async () => {
  const s = await setup();
  const lines = await backend(s, () => {}).signIn({ ref: TARGET }, {} as never);
  expect(lines).toEqual(["Logged in again as target@example.invalid."]);
  expect(holderOf(s, T)).toBe("claude-code");
});

test("with claude-swap present, a switch warns once that the two share these logins", async () => {
  const s = await setup();
  const warnings: string[] = [];
  const lines = await backend(s, () => {}, true, warnings).switchTo?.(TARGET, { yes: true });
  expect(lines).toEqual(["Switched to target."]);
  expect(warnings).toStrictEqual([
    "claude-swap also keeps these logins. When one tool renews a login, the other's saved copy stops working.",
  ]);
  expect(warnings[0]).toBe(CLAUDE_SWAP_SHARED);
});

test("with claude-swap present, a login warns once", async () => {
  const s = await setup();
  const warnings: string[] = [];
  await backend(s, () => {}, true, warnings).signIn({ ref: TARGET }, {} as never);
  expect(warnings).toStrictEqual([
    "claude-swap also keeps these logins. When one tool renews a login, the other's saved copy stops working.",
  ]);
  expect(warnings[0]).toBe(CLAUDE_SWAP_SHARED);
});

test("without claude-swap, no warning", async () => {
  const s = await setup();
  const warnings: string[] = [];
  await backend(s, () => {}, false, warnings).switchTo?.(TARGET, { yes: true });
  expect(warnings).toEqual([]);
});

test("the claude-swap lookup reads attributes only, never a value", async () => {
  const calls: string[][] = [];
  setKeychainTestDeps({
    ...safeDeps,
    spawnAsync: (args: string[]) => {
      calls.push(args);
      return { done: Promise.resolve({ code: 0, stdout: "", stderr: "" }), pid: 1 };
    },
  });
  expect(await claudeSwapPresent()).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(0, 3)).toEqual(["find-generic-password", "-s", "claude-swap"]);
  expect(calls[0]).not.toContain("-w");

  setKeychainTestDeps({
    ...safeDeps,
    spawnAsync: () => ({ done: Promise.resolve({ code: 44, stdout: "", stderr: "" }), pid: 1 }),
  });
  expect(await claudeSwapPresent()).toBe(false);
});
