/**
 * A row Claude Code held, displaced by an adoption after Claude Code's item
 * moved to another account outside claudish: its stored login is the copy
 * claudish saved before Claude Code began refreshing it, so it may be one the
 * vendor has already rotated away. A switch to such a row refreshes the stored
 * login once before it is written into Claude Code's item: a refused refresh
 * marks the row for a new login and changes nothing, a network failure changes
 * nothing, and a refreshed login is what the item gets. A row displaced with a
 * copy saved from the item in the same operation switches without a refresh.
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
const { writeFileSync } = await import("node:fs");
const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, T_TOKENS, runSwitch, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath, CLAUDE_CODE_OAUTH_ITEM_KEY } = await import(
  "../claude-code-facts.js"
);
const { ClaudeAccountImport, adoptItem } = await import("./claude-import.js");
const { ClaudeHarnessLogin } = await import("./claude-harness-login.js");
const { runClaudeHandoff } = await import("./claude-handoff.js");
const { createClaudeTokenExchange } = await import("./exchange.js");
const { claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;

const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

/** T's login after Claude Code refreshed it: the stored T_TOKENS are rotated away. */
const T_CC = { access: "sk-ant-oat-target-cc", refresh: "sk-ant-ort-target-cc" };
/** A login of an account no row is, made outside claudish. */
const X_TOKENS = { access: "sk-ant-oat-outside", refresh: "sk-ant-ort-outside" };
const X_UUID = "cccccccc-outside-uuid";
/** What the token endpoint answers for T's stored refresh token, when it refreshes. */
const T_REFRESHED = { access: "sk-ant-oat-target-fresh", refresh: "sk-ant-ort-target-fresh" };

const PROFILES: Record<string, { accountUuid: string; organizationUuid: string; email: string }> = {
  [T_CC.access]: {
    accountUuid: T_BLOCK.accountUuid,
    organizationUuid: T_BLOCK.organizationUuid,
    email: T_BLOCK.emailAddress,
  },
  [X_TOKENS.access]: {
    accountUuid: X_UUID,
    organizationUuid: "outside-org",
    email: "outside@example.invalid",
  },
  [H_TOKENS.access]: {
    accountUuid: H_BLOCK.accountUuid,
    organizationUuid: H_BLOCK.organizationUuid,
    email: H_BLOCK.emailAddress,
  },
};
const profile = async (access: string) => {
  const found = PROFILES[access];
  if (!found) throw new Error("unexpected profile read");
  return found;
};

type Answer = "invalid_grant" | "refreshed" | "network";

/** A token endpoint that answers `answer` and records the refresh tokens presented to it. */
function tokenEndpoint(answer: Answer) {
  const presented: string[] = [];
  const exchange = createClaudeTokenExchange({
    fetch: async (_url, init) => {
      presented.push(JSON.parse(String(init.body)).refresh_token);
      if (answer === "network") throw new TypeError("fetch failed");
      if (answer === "invalid_grant") {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          access_token: T_REFRESHED.access,
          refresh_token: T_REFRESHED.refresh,
          expires_in: 28_800,
          scope: "user:inference user:profile",
        }),
        { status: 200 }
      );
    },
  });
  return { exchange, presented };
}

function accountState(s: Setup, id: string) {
  return s.state.read(true).state.providers["native-anthropic"]?.accounts[id] ?? {};
}

function itemTokensOf(s: Setup): { accessToken?: unknown; refreshToken?: unknown } {
  const raw = s.fake.raw();
  const item = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return (item[CLAUDE_CODE_OAUTH_ITEM_KEY] ?? {}) as Record<string, unknown>;
}

function adopt(s: Setup, ids: string[]) {
  let n = 0;
  return new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => ids[n++] as string,
    profile,
    print: () => {},
  }).run();
}

/**
 * T held by Claude Code after an adoption of the login Claude Code refreshed
 * (T_CC), with claudish's stored T_TOKENS untouched; then Claude Code's item
 * moves to X by a login made outside claudish, and the next adoption displaces
 * T to claudish. `rejected`: T's stored login was marked for a new login
 * before the first adoption recovered the row.
 */
async function displacedAfterOutsideLogin(opts: { rejected?: boolean } = {}) {
  const s = await switchSetup();
  setups.push(s);
  if (opts.rejected) {
    await s.state.commitOwnership(
      (doc) => {
        claudeAccountNode(doc, T).needsReauth = {
          since: 1_700_000_000_000,
          attempts: 1,
          lastReason: "invalid_grant",
          failedGeneration: 1,
          failedFingerprint: fingerprintOf(T_TOKENS.refresh),
        };
      },
      { deadline: Date.now() + 5_000 }
    );
  }
  // Claude Code's item holds T's login, refreshed by Claude Code.
  s.fake.setItem(claudeCodeItemFor(T_CC));
  writeFileSync(
    claudeCodeGlobalConfigPath(s.env),
    `${JSON.stringify({ numStartups: 2, oauthAccount: T_BLOCK }, null, 2)}\n`
  );
  await adopt(s, []);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[T]?.owner).toBe("claude-code");
  expect(accountState(s, T).needsReauth).toBeUndefined();

  // A login outside claudish: Claude Code's item now holds X.
  s.fake.setItem(claudeCodeItemFor(X_TOKENS));
  await adopt(s, ["dddddddddddd"]);
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts.dddddddddddd?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
  const ref = { provider: "native-anthropic" as const, id: T, label: "target" };
  const stored = await s.store.read(ref, { uncached: true });
  expect(stored?.refreshToken).toBe(T_TOKENS.refresh);
  return { s, ref, itemBefore: s.fake.raw() };
}

function switchTo(s: Setup, exchange: ReturnType<typeof tokenEndpoint>["exchange"]) {
  return runClaudeHandoff({
    to: { selector: "target", yes: true },
    grant: s.fake.grant("write"),
    deps: { ...s.deps, profile, exchange },
  });
}

test("adoption marks the displaced row's stored login as unverified, and not the adopted row's", async () => {
  const { s } = await displacedAfterOutsideLogin();
  expect(accountState(s, T).storedLoginUnverified).toBe(true);
  expect(accountState(s, "dddddddddddd").storedLoginUnverified).toBeUndefined();
});

test("switch to a displaced row whose stored login the vendor refuses: refused, nothing written", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("invalid_grant");

  await expect(switchTo(s, endpoint.exchange)).rejects.toThrow(
    /needs a new login\. Nothing changed\. Log in again: claudish login claude target/
  );

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
  expect(itemTokensOf(s).accessToken).toBe(X_TOKENS.access);
  expect(accountState(s, T).needsReauth).toBeDefined();
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts.dddddddddddd?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
});

test("switch to a displaced row whose stored login still refreshes: the item gets the refreshed login", async () => {
  const { s, ref } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");

  const lines = await switchTo(s, endpoint.exchange);

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(itemTokensOf(s).accessToken).toBe(T_REFRESHED.access);
  expect(itemTokensOf(s).refreshToken).toBe(T_REFRESHED.refresh);
  expect((await s.store.read(ref, { uncached: true }))?.refreshToken).toBe(T_REFRESHED.refresh);
  expect(accountState(s, T).storedLoginUnverified).toBeUndefined();
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts[T]?.owner).toBe("claude-code");
  expect(snap.accounts.dddddddddddd?.owner).toBe("claudish");
});

test("a network failure on the verifying refresh: refused, nothing changed", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("network");

  await expect(switchTo(s, endpoint.exchange)).rejects.toThrow(/Nothing changed\./);

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
  expect(accountState(s, T).needsReauth).toBeUndefined();
  expect(accountState(s, T).storedLoginUnverified).toBe(true);
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts.dddddddddddd?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
});

test("a row recovered from relogin required, then displaced by an outside login: the switch is refused", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin({ rejected: true });
  const endpoint = tokenEndpoint("invalid_grant");

  await expect(switchTo(s, endpoint.exchange)).rejects.toThrow(/Nothing changed\./);

  expect(s.fake.raw()).toBe(itemBefore);
  expect(accountState(s, T).needsReauth).toBeDefined();
});

test("the held row a switch saved from the item switches back with no refresh", async () => {
  const s = await switchSetup();
  setups.push(s);
  const endpoint = tokenEndpoint("invalid_grant");
  s.deps = { ...s.deps, profile, exchange: endpoint.exchange };
  expect((await runSwitch(s))[0]).toMatch(/^Switched to /);
  expect(accountState(s, H).storedLoginUnverified).toBeUndefined();

  const lines = await runClaudeHandoff({
    to: { selector: "held", yes: true },
    grant: s.fake.grant("write"),
    deps: s.deps,
  });

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([]);
  expect(itemTokensOf(s).accessToken).toBe(H_TOKENS.access);
});

test("login claude: the released row, saved from the item, carries no mark", async () => {
  const s = await switchSetup();
  setups.push(s);
  const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };
  const profiles: Record<string, { accountUuid: string; email: string }> = {
    [H_TOKENS.access]: { accountUuid: `${H}-uuid`, email: "held@example.invalid" },
    [N_TOKENS.access]: { accountUuid: "ffffffff-new-uuid", email: "new@example.invalid" },
  };
  await new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
    profile: async (access: string) => {
      const found = profiles[access];
      if (!found) throw new Error("unexpected profile read");
      return found;
    },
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
  expect(snap.accounts[H]?.owner).toBe("claudish");
  expect(accountState(s, H).storedLoginUnverified).toBeUndefined();
});

test("adoptItem: every displaced row is marked, the adopted row is not", () => {
  const binding = {
    backend: "keychain-file" as const,
    service: "Claude Code-credentials",
    keychainAccount: "u",
    configDir: "/c",
  };
  const doc: Record<string, unknown> = {
    version: 1,
    providers: {
      "native-anthropic": {
        accounts: {
          [H]: { owner: "claude-code", heldItem: { ...binding } },
          [T]: { owner: "claudish", storedLoginUnverified: true },
        },
      },
    },
  };
  const gone = adoptItem(doc, binding, T, new Set([H, T]), "fp");
  expect(gone).toEqual([H]);
  expect(claudeAccountNode(doc, H).storedLoginUnverified).toBe(true);
  expect(claudeAccountNode(doc, T).storedLoginUnverified).toBeUndefined();
});
