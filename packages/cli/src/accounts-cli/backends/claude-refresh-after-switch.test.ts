/**
 * A switch H -> T went through, then a Claude Code that still held H in memory refreshed H and
 * wrote H's new login back into its item. Claude Code's refresh writes only the item, so its
 * config file still names T. The proxy then sees H's new bearer. claudish must not refresh or
 * sign from H, which Claude Code holds; the next read of the item adopts H as Claude Code's, T
 * becomes claudish's again with its stored login, and the next automatic switch from H to T
 * goes through.
 *
 * Scratch HOME and CLAUDE_CONFIG_DIR; FakeClaudeCodeItem; the Keychain stubs throw.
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
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-refresh-after-switch-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { H, T, H_BLOCK, T_BLOCK, T_TOKENS, switchSetup, runSwitch } = await import(
  "../../auth/accounts/claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../../auth/claude-code-item.test-helper.js");
const { claudeBackend } = await import("./pool-claude.js");
const { claudeCodeGlobalConfigPath } = await import("../../auth/claude-code-facts.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("../../auth/accounts/state-store.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { getAccountPool, resetAccountPoolsForTests } = await import("../../auth/accounts/pool.js");
const { fingerprintOf } = await import("../../auth/accounts/token-store.js");
const { runClaudeFollow, itemBindingKey } = await import("../../auth/accounts/claude-follow.js");
const { createClaudeTokenExchange } = await import("../../auth/accounts/exchange.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  resetAccountPoolsForTests();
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

/** H's login after Claude Code refreshed it: both tokens rotated. */
const H_NEW = { access: "sk-ant-oat-held-refreshed", refresh: "sk-ant-ort-held-refreshed" };
/** T's login as the vendor answers claudish's check of it before the next switch. */
const T_CHECKED = { access: "sk-ant-oat-target-checked", refresh: "sk-ant-ort-target-checked" };

function owners(s: Setup): Record<string, string | undefined> {
  const doc = JSON.parse(readFileSync(s.state.path(), "utf8"));
  const accounts = doc.providers["native-anthropic"].accounts as Record<string, { owner?: string }>;
  return Object.fromEntries(Object.entries(accounts).map(([id, row]) => [id, row.owner]));
}

/** Steps 1 to 3: the switch, Claude Code's refresh of H written back, H's bearer seen. */
async function refreshedAfterSwitch() {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();

  // Every refresh claudish sends, by the refresh token it presents.
  const presented: string[] = [];
  s.deps.exchange = createClaudeTokenExchange({
    fetch: async (_url, init) => {
      presented.push(JSON.parse(String(init.body)).refresh_token);
      return new Response(
        JSON.stringify({
          access_token: T_CHECKED.access,
          refresh_token: T_CHECKED.refresh,
          expires_in: 28_800,
          scope: "user:inference user:profile",
        }),
        { status: 200 }
      );
    },
  });
  const profiles: string[] = [];
  s.deps.profile = async (access: string) => {
    profiles.push(access);
    if (access === H_NEW.access) return { accountUuid: `${H}-uuid`, email: H_BLOCK.emailAddress };
    if (access === T_TOKENS.access || access === T_CHECKED.access) {
      return { accountUuid: `${T}-uuid`, email: T_BLOCK.emailAddress };
    }
    throw new Error(`unexpected profile read for ${access}`);
  };

  // 1. The switch H -> T: the item and oauthAccount name T.
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  // A switch the user made: T is their pick.
  expect(s.state.followSnapshot({ force: true }).manualPick?.id).toBe(T);
  const configFile = claudeCodeGlobalConfigPath(s.env);
  expect(JSON.parse(readFileSync(configFile, "utf8")).oauthAccount.accountUuid).toBe(
    T_BLOCK.accountUuid
  );
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  const tStored = await s.store.read({ provider: "native-anthropic", id: T, label: "target" });
  expect(tStored?.refreshToken).toBe(T_TOKENS.refresh);

  // 2. Claude Code refreshes H, which it still held in memory, and writes it into its item.
  //    A refresh writes the item only: the config file still names T.
  s.fake.setItem(claudeCodeItemFor(H_NEW));
  expect(JSON.parse(readFileSync(configFile, "utf8")).oauthAccount.accountUuid).toBe(
    T_BLOCK.accountUuid
  );

  // 3. Requests arrive with H's new bearer.
  const binding = s.fake.grant("read").binding;
  const pool = getAccountPool("native-anthropic");
  const inbound = { item: binding, inboundFingerprint: fingerprintOf(H_NEW.access) };
  expect(pool.attributeInbound(inbound)).toBeNull();
  const bound = await pool.bindInbound(inbound, { accountUuid: `${H}-uuid` });
  expect(bound.kind).toBe("elsewhere");
  // Claude Code holds H's login now: claudish gives H up and never refreshes or signs from it.
  expect(owners(s)[H]).toBeUndefined();

  return { s, binding, inbound, presented, profiles };
}

test("Claude Code writes H's refreshed login back after a switch to T: usage adopts it", async () => {
  const { s, binding, inbound, presented, profiles } = await refreshedAfterSwitch();

  // 4. The next read of Claude Code's item (the switch view's, the selector's, usage's)
  //    adopts H as Claude Code's, and T is claudish's again with its stored login.
  const out = await claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: s.deps,
    check: { settleMs: 0, claudeSwapPresent: async () => false },
  }).usage?.(undefined, { refresh: false, json: false });
  expect(Array.isArray(out)).toBe(true);
  expect(profiles).toContain(H_NEW.access);
  expect(owners(s)).toEqual({ [H]: "claude-code", [T]: "claudish" });
  // Claude Code put H back by itself: the follow takes H as the pick.
  expect(s.state.followSnapshot({ force: true }).manualPick?.id).toBe(H);
  const tAfter = await s.store.read(
    { provider: "native-anthropic", id: T, label: "target" },
    { uncached: true }
  );
  expect(tAfter?.refreshToken).toBe(T_TOKENS.refresh);
  expect(tAfter?.accessToken).toBe(T_TOKENS.access);
  // The proxy now attributes H's bearer to H, the held row.
  resetAccountPoolsForTests();
  getAccountRegistry().invalidate();
  const bindAgain = await getAccountPool("native-anthropic").bindInbound(inbound, {
    accountUuid: `${H}-uuid`,
  });
  expect(bindAgain.kind).toBe("bound");

  // 5. H spent: the next automatic switch from H to T is decided and goes through.
  await s.state.markExhausted(
    { provider: "native-anthropic", id: H, label: "held" },
    Date.now() + 3_600_000
  );
  const lines: string[] = [];
  const result = await runClaudeFollow(
    { grant: s.fake.grant("write"), from: H, to: T, item: itemBindingKey(binding) },
    { ...s.deps, now: () => Date.now() + 120_000, logLine: (l) => lines.push(l) }
  );
  expect(result.reason ?? "").not.toContain("is not the account Claude Code holds");
  expect(result.outcome).toBe("switched");
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  // A switch claudish made on its own, for H's limit: no pick is left.
  expect(s.state.followSnapshot({ force: true }).manualPick).toBeUndefined();
  // Claude Code held T between the two switches, so T's stored login is checked once before it
  // is written; H, which Claude Code held, was never refreshed by claudish.
  expect(presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toContain(T_CHECKED.access);
  // H's login Claude Code refreshed is the one claudish keeps for H, untouched.
  const hStored = await s.store.read(
    { provider: "native-anthropic", id: H, label: "held" },
    { uncached: true }
  );
  expect(hStored?.refreshToken).toBe(H_NEW.refresh);
});

test("the same case with only the proxy's follow running: it adopts H, then switches H -> T", async () => {
  const { s, binding, presented, profiles } = await refreshedAfterSwitch();
  await s.state.markExhausted(
    { provider: "native-anthropic", id: H, label: "held" },
    Date.now() + 3_600_000
  );
  const backend = claudeBackend({
    env: s.env,
    grantAccess: (_env, mode) => s.fake.grant(mode),
    handoff: s.deps,
  });
  let line: string;
  try {
    line =
      (
        await backend.switchTo!(
          { id: T },
          { yes: true, ifExhausted: H, item: itemBindingKey(binding) }
        )
      )[0] ?? "";
  } catch (err) {
    line = (err as { stdout?: readonly string[] }).stdout?.[0] ?? String(err);
  }
  const result = JSON.parse(line);
  expect(profiles).toContain(H_NEW.access);
  expect(result.reason ?? "").not.toContain("is not the account Claude Code holds");
  expect(result).toMatchObject({ outcome: "switched", from: H, to: T });
  expect(owners(s)).toEqual({ [H]: "claudish", [T]: "claude-code" });
  expect(s.state.followSnapshot({ force: true }).manualPick).toBeUndefined();
  // Only T was refreshed (checked once before it was written); never H.
  expect(presented).toEqual([T_TOKENS.refresh]);
  const hStored = await s.store.read(
    { provider: "native-anthropic", id: H, label: "held" },
    { uncached: true }
  );
  expect(hStored?.refreshToken).toBe(H_NEW.refresh);
});
