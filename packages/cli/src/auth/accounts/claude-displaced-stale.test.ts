/**
 * A switch writes a target's stored login into Claude Code's item without
 * refreshing it only when `state.json` records that login, at the store's
 * current generation, as the account's current one (`storedLoginVerified`).
 * Every other target (a row an adoption displaced from Claude Code, a row an
 * older claudish displaced, the row a `login claude` released) has its stored
 * login refreshed once, after the user agreed to the switch and only while
 * Claude Code's item still holds the login the switch began from. A refused
 * refresh marks the row for a new login and changes nothing; a failure with no
 * answer changes nothing; a refreshed login is what the item gets.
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
const { mkdirSync, readFileSync, rmdirSync, writeFileSync } = await import("node:fs");
const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, T_TOKENS, runSwitch, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { claudeCodeGlobalConfigPath, CLAUDE_CODE_OAUTH_ITEM_KEY } = await import(
  "../claude-code-facts.js"
);
const { ClaudeAccountImport, adoptItem } = await import("./claude-import.js");
const { ClaudeHarnessLogin } = await import("./claude-harness-login.js");
const { parseJournal, resumeClaudeHandoff, runClaudeHandoff } = await import("./claude-handoff.js");
const { itemBindingKey, runClaudeFollow } = await import("./claude-follow.js");
const { CLAUDE_NOTICE_DECLINED } = await import("./claude-management.js");
const { createClaudeTokenExchange } = await import("./exchange.js");
const { OwnershipNotPersistedError, claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
type Deps = Setup["deps"];
type HandoffTarget = Parameters<typeof runClaudeHandoff>[0]["to"];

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
const X_ID = "dddddddddddd";
/** What the token endpoint answers when it refreshes a stored login. */
const REFRESHED = { access: "sk-ant-oat-fresh", refresh: "sk-ant-ort-fresh" };
const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };

const PROFILES: Record<string, { accountUuid: string; organizationUuid?: string; email: string }> =
  {
    [T_CC.access]: {
      accountUuid: T_BLOCK.accountUuid,
      organizationUuid: T_BLOCK.organizationUuid,
      email: T_BLOCK.emailAddress,
    },
    [T_TOKENS.access]: {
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
    [N_TOKENS.access]: { accountUuid: "ffffffff-new-uuid", email: "new@example.invalid" },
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
          access_token: REFRESHED.access,
          refresh_token: REFRESHED.refresh,
          expires_in: 28_800,
          scope: "user:inference user:profile",
        }),
        { status: 200 }
      );
    },
  });
  return { exchange, presented };
}

const T_REF = { provider: "native-anthropic" as const, id: T, label: "target" };
const H_REF = { provider: "native-anthropic" as const, id: H, label: "held" };

function accountState(s: Setup, id: string) {
  return s.state.read(true).state.providers["native-anthropic"]?.accounts[id] ?? {};
}

function itemTokensOf(s: Setup): { accessToken?: unknown; refreshToken?: unknown } {
  const raw = s.fake.raw();
  const item = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return (item[CLAUDE_CODE_OAUTH_ITEM_KEY] ?? {}) as Record<string, unknown>;
}

/** Remove one row's `storedLoginVerified` from `state.json`, synchronously, as another process would. */
function dropVerified(s: Setup, id: string): void {
  const path = s.state.path();
  const doc = JSON.parse(readFileSync(path, "utf8"));
  delete doc.providers["native-anthropic"].accounts[id].storedLoginVerified;
  writeFileSync(path, JSON.stringify(doc));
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
  s.fake.setItem(claudeCodeItemFor(T_CC));
  writeFileSync(
    claudeCodeGlobalConfigPath(s.env),
    `${JSON.stringify({ numStartups: 2, oauthAccount: T_BLOCK }, null, 2)}\n`
  );
  await adopt(s, []);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[T]?.owner).toBe("claude-code");
  expect(accountState(s, T).needsReauth).toBeUndefined();

  s.fake.setItem(claudeCodeItemFor(X_TOKENS));
  await adopt(s, [X_ID]);
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts[X_ID]?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
  const stored = await s.store.read(T_REF, { uncached: true });
  expect(stored?.refreshToken).toBe(T_TOKENS.refresh);
  return { s, stored, itemBefore: s.fake.raw() };
}

function switchTo(
  s: Setup,
  exchange: ReturnType<typeof tokenEndpoint>["exchange"],
  change: Partial<Deps> = {},
  to: HandoffTarget = { selector: "target", yes: true }
) {
  return runClaudeHandoff({
    to,
    grant: s.fake.grant("write"),
    deps: { ...s.deps, profile, exchange, ...change },
  });
}

// ---------------------------------------------------------------------------
// The verified record
// ---------------------------------------------------------------------------

test("adoption gives no displaced or adopted row a verified record", async () => {
  const { s } = await displacedAfterOutsideLogin();
  expect(accountState(s, T).storedLoginVerified).toBeUndefined();
  expect(accountState(s, X_ID).storedLoginVerified).toBeUndefined();
});

test("adoptItem drops the verified record of every displaced row and of the adopted row", () => {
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
          [H]: {
            owner: "claude-code",
            heldItem: { ...binding },
            storedLoginVerified: { generation: 4 },
          },
          [T]: { owner: "claudish", storedLoginVerified: { generation: 2 } },
        },
      },
    },
  };
  expect(adoptItem(doc, binding, T, new Set([H, T]), "fp")).toEqual([H]);
  expect(claudeAccountNode(doc, H).storedLoginVerified).toBeUndefined();
  expect(claudeAccountNode(doc, T).storedLoginVerified).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Rows with no verified record refresh first
// ---------------------------------------------------------------------------

test("a displaced row whose stored login the vendor refuses: refused, nothing written", async () => {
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
  expect(snap.accounts[X_ID]?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
});

test("a displaced row whose stored login still refreshes: the item gets the refreshed login", async () => {
  const { s } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");

  const lines = await switchTo(s, endpoint.exchange);

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(itemTokensOf(s).accessToken).toBe(REFRESHED.access);
  expect(itemTokensOf(s).refreshToken).toBe(REFRESHED.refresh);
  expect((await s.store.read(T_REF, { uncached: true }))?.refreshToken).toBe(REFRESHED.refresh);
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts[T]?.owner).toBe("claude-code");
  expect(snap.accounts[X_ID]?.owner).toBe("claudish");
});

test("a legacy row (claudish-held, no verified record) is refreshed before the switch writes it", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const endpoint = tokenEndpoint("refreshed");

  const lines = await switchTo(s, endpoint.exchange);

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(itemTokensOf(s).accessToken).toBe(REFRESHED.access);
});

test("a verified record of an older generation does not count: the switch refreshes first", async () => {
  const s = await switchSetup();
  setups.push(s);
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, T).storedLoginVerified = { generation: 0 };
    },
    { deadline: Date.now() + 5_000 }
  );
  const endpoint = tokenEndpoint("refreshed");

  await switchTo(s, endpoint.exchange);

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
});

test("a network failure on the verifying refresh: refused; only the refresh journal is left", async () => {
  const { s, stored, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("network");

  await expect(switchTo(s, endpoint.exchange)).rejects.toThrow(
    /claudish couldn't check .*saved login: .*Nothing changed\./
  );

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.journal?.state).toBe("unknown");
  expect(after?.accessToken).toBe(stored?.accessToken);
  expect(after?.refreshToken).toBe(stored?.refreshToken);
  expect(after?.generation).toBe(stored?.generation);
  expect(accountState(s, T).needsReauth).toBeUndefined();
  expect(accountState(s, T).storedLoginVerified).toBeUndefined();
  const snap = s.state.ownershipSnapshot({ force: true });
  expect(snap.accounts[X_ID]?.owner).toBe("claude-code");
  expect(snap.accounts[T]?.owner).toBe("claudish");
  expect(snap.handoff).toBeUndefined();
});

test("a row recovered from relogin required, then displaced by an outside login: the switch is refused", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin({ rejected: true });
  const endpoint = tokenEndpoint("invalid_grant");

  await expect(switchTo(s, endpoint.exchange)).rejects.toThrow(/Nothing changed\./);

  expect(s.fake.raw()).toBe(itemBefore);
  expect(accountState(s, T).needsReauth).toBeDefined();
});

test("login claude: the released row has no verified record, and its first switch refreshes it", async () => {
  const s = await switchSetup();
  setups.push(s);
  await new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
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
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claudish");
  expect(accountState(s, H).storedLoginVerified).toBeUndefined();
  const endpoint = tokenEndpoint("refreshed");

  const lines = await switchTo(s, endpoint.exchange, {}, { selector: "held", yes: true });

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([H_TOKENS.refresh]);
  expect(itemTokensOf(s).accessToken).toBe(REFRESHED.access);
});

// ---------------------------------------------------------------------------
// Rows with a current verified record switch with no refresh
// ---------------------------------------------------------------------------

test("the held row a switch saved at step 8 switches back with no refresh", async () => {
  const s = await switchSetup();
  setups.push(s);
  const endpoint = tokenEndpoint("invalid_grant");
  s.deps = { ...s.deps, profile, exchange: endpoint.exchange };
  expect((await runSwitch(s))[0]).toMatch(/^Switched to /);
  const saved = await s.store.read(H_REF, { uncached: true });
  expect(accountState(s, H).storedLoginVerified).toEqual({
    generation: saved?.generation as number,
  });

  const lines = await switchTo(s, endpoint.exchange, {}, { selector: "held", yes: true });

  expect(lines[0]).toMatch(/^Switched to /);
  expect(endpoint.presented).toEqual([]);
  expect(itemTokensOf(s).accessToken).toBe(H_TOKENS.access);
});

test("a successful verifying refresh records the refreshed generation as verified", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const endpoint = tokenEndpoint("refreshed");
  const seen: unknown[] = [];

  await switchTo(
    s,
    endpoint.exchange,
    {},
    {
      selector: "target",
      yes: true,
      recheck: () => {
        seen.push(accountState(s, T).storedLoginVerified);
        return null;
      },
    }
  );

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  // The first ask is before the refresh; the last, under Claude Code's locks, after it.
  expect(seen[0]).toBeUndefined();
  expect(seen.at(-1)).toEqual({ generation: 2 });
});

// ---------------------------------------------------------------------------
// Consent, ownership and the item, before the refresh
// ---------------------------------------------------------------------------

test("a declined switch never refreshes T", async () => {
  const { s, stored, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");

  const lines = await switchTo(
    s,
    endpoint.exchange,
    { confirm: async () => false },
    { selector: "target" }
  );

  expect(lines).toEqual([CLAUDE_NOTICE_DECLINED]);
  expect(endpoint.presented).toEqual([]);
  expect(await s.store.read(T_REF, { uncached: true })).toEqual(stored);
  expect(s.fake.raw()).toBe(itemBefore);
});

test("another tool restores T into the item while the user is asked: no refresh, nothing changed", async () => {
  const { s, stored } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");
  const restored = claudeCodeItemFor(T_CC);

  await expect(
    switchTo(
      s,
      endpoint.exchange,
      {
        confirm: async () => {
          s.fake.setItem(restored);
          return true;
        },
      },
      { selector: "target" }
    )
  ).rejects.toThrow(/Claude Code's login changed\. Nothing changed\. Run this again\./);

  expect(endpoint.presented).toEqual([]);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.refreshToken).toBe(stored?.refreshToken);
  expect(after?.generation).toBe(stored?.generation);
  expect(after?.journal ?? null).toBeNull();
  expect(itemTokensOf(s).accessToken).toBe(T_CC.access);
});

test("the item no longer holds the login the switch began from: no refresh, nothing changed", async () => {
  const { s } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");

  await expect(
    switchTo(
      s,
      endpoint.exchange,
      {
        confirm: async () => {
          s.fake.setItem(claudeCodeItemFor(N_TOKENS));
          return true;
        },
      },
      { selector: "target" }
    )
  ).rejects.toThrow(/Nothing changed\. Run this again\./);

  expect(endpoint.presented).toEqual([]);
});

test("T stops being claudish's after the prompt: the refresh gate's check refuses, no refresh", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");
  let armed = false;
  const store = new Proxy(s.store, {
    get(target, prop, receiver) {
      if (prop === "read") {
        return async (...args: Parameters<typeof target.read>) => {
          if (armed) {
            armed = false;
            await s.state.commitOwnership(
              (doc) => {
                delete claudeAccountNode(doc, T).owner;
              },
              { deadline: Date.now() + 5_000 }
            );
          }
          return target.read(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await expect(
    switchTo(
      s,
      endpoint.exchange,
      {
        store: () => store,
        confirm: async () => {
          armed = true;
          return true;
        },
      },
      { selector: "target" }
    )
  ).rejects.toThrow(/changed while switching\. Nothing changed/);

  expect(endpoint.presented).toEqual([]);
  expect(s.fake.raw()).toBe(itemBefore);
});

test("the verified record cannot be saved: refused, the item unchanged, the store refreshed", async () => {
  const { s, itemBefore } = await displacedAfterOutsideLogin();
  const endpoint = tokenEndpoint("refreshed");
  let armed = false;
  const state = new Proxy(s.state, {
    get(target, prop, receiver) {
      if (prop === "commitOwnership") {
        return (...args: Parameters<typeof target.commitOwnership>) => {
          if (armed) {
            armed = false;
            return Promise.reject(new OwnershipNotPersistedError("state.lock is held"));
          }
          return target.commitOwnership(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await expect(
    switchTo(
      s,
      endpoint.exchange,
      {
        state,
        confirm: async () => {
          armed = true;
          return true;
        },
      },
      { selector: "target" }
    )
  ).rejects.toThrow(
    /state\.lock is held\. target@example\.invalid's saved login in claudish was renewed\. Run this again\./
  );

  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
  expect((await s.store.read(T_REF, { uncached: true }))?.refreshToken).toBe(REFRESHED.refresh);
  expect(accountState(s, T).storedLoginVerified).toBeUndefined();
  expect(s.state.ownershipSnapshot({ force: true }).accounts[T]?.owner).toBe("claudish");
});

// ---------------------------------------------------------------------------
// The write fails closed
// ---------------------------------------------------------------------------

test("step 7 refuses a target whose verified record is gone", async () => {
  const s = await switchSetup();
  setups.push(s);
  const itemBefore = s.fake.raw();
  let calls = 0;

  await expect(
    runClaudeHandoff({
      to: {
        selector: "target",
        yes: true,
        recheck: () => {
          // The second ask runs under the account gates, before step 7.
          if (++calls === 2) dropVerified(s, T);
          return null;
        },
      },
      grant: s.fake.grant("write"),
      deps: s.deps,
    })
  ).rejects.toThrow(/login changed while switching\. Nothing changed\./);

  expect(s.fake.raw()).toBe(itemBefore);
});

test("step 11's commit refuses a target whose verified record is gone", async () => {
  const s = await switchSetup();
  setups.push(s);
  const itemBefore = s.fake.raw();
  let calls = 0;

  await expect(
    runClaudeHandoff({
      to: {
        selector: "target",
        yes: true,
        recheck: () => {
          // The third ask runs under Claude Code's locks, just before step 11.
          if (++calls === 3) dropVerified(s, T);
          return null;
        },
      },
      grant: s.fake.grant("write"),
      deps: s.deps,
    })
  ).rejects.toThrow(/could not be recorded.*Claude Code's login didn't change/);

  expect(s.fake.raw()).toBe(itemBefore);
  expect(s.state.ownershipSnapshot({ force: true }).handoff).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Automatic follow
// ---------------------------------------------------------------------------

test("automatic follow refreshes a target with no verified record, and stops on a refusal", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, H).exhaustedUntil = Date.now() + 3_600_000;
    },
    { deadline: Date.now() + 5_000 }
  );
  const itemBefore = s.fake.raw();
  const endpoint = tokenEndpoint("invalid_grant");
  const grant = s.fake.grant("write");

  const result = await runClaudeFollow(
    { grant, from: H, to: T, item: itemBindingKey(grant.binding) },
    { ...s.deps, profile, exchange: endpoint.exchange }
  );

  expect(result.outcome).toBe("refused");
  expect(result.reason).toMatch(/needs a new login/);
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
  expect(accountState(s, T).needsReauth).toBeDefined();
});

// ---------------------------------------------------------------------------
// Recovery, the checks before each send, and what the user is told
// ---------------------------------------------------------------------------

/** A store whose first read after `arm()` runs `act` first. */
function storeActingOnRead(s: Setup, act: () => Promise<void> | void) {
  let armed = false;
  const store = new Proxy(s.store, {
    get(target, prop, receiver) {
      if (prop === "read") {
        return async (...args: Parameters<typeof target.read>) => {
          if (armed) {
            armed = false;
            await act();
          }
          return target.read(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    store,
    arm: () => {
      armed = true;
    },
  };
}

/** Change the live account list, as another `claudish` command would. */
function editConfig(s: Setup, edit: (entry: Record<string, unknown>) => void): void {
  const doc = JSON.parse(readFileSync(s.config, "utf8"));
  edit(doc.subscriptionAccounts["native-anthropic"]);
  writeFileSync(s.config, JSON.stringify(doc));
}

test("recovery that finishes a switch does not record H's saved login as verified", async () => {
  const s = await switchSetup();
  setups.push(s);
  s.env.CLAUDISH_TEST_UPSTREAM = "http://127.0.0.1:9";
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-item-write";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  delete s.env.CLAUDISH_TEST_UPSTREAM;
  expect(await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps })).toEqual([
    "The switch is finished.",
  ]);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claudish");
  expect(accountState(s, H).storedLoginVerified).toBeUndefined();
  const endpoint = tokenEndpoint("refreshed");

  await switchTo(s, endpoint.exchange, {}, { selector: "held", yes: true });

  expect(endpoint.presented).toEqual([H_TOKENS.refresh]);
});

test("the item changes while the refresh journal is written: nothing is sent, the journal is settled", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const endpoint = tokenEndpoint("refreshed");
  const store = new Proxy(s.store, {
    get(target, prop, receiver) {
      if (prop === "write") {
        return async (...args: Parameters<typeof target.write>) => {
          if (args[1].journal?.state === "refreshing") s.fake.setItem(claudeCodeItemFor(T_CC));
          return target.write(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  await expect(switchTo(s, endpoint.exchange, { store: () => store })).rejects.toThrow(
    /^Claude Code's login changed\. Nothing changed\. Run this again\.$/
  );

  expect(endpoint.presented).toEqual([]);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.journal ?? null).toBeNull();
  expect(after?.refreshToken).toBe(T_TOKENS.refresh);
  expect(after?.generation).toBe(1);
});

test("the item changes before the invalid_scope retry: no second send", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const presented: string[] = [];
  const exchange = createClaudeTokenExchange({
    fetch: async (_url, init) => {
      presented.push(JSON.parse(String(init.body)).scope);
      if (presented.length === 1) {
        s.fake.setItem(claudeCodeItemFor(T_CC));
        return new Response(JSON.stringify({ error: "invalid_scope" }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          access_token: REFRESHED.access,
          refresh_token: REFRESHED.refresh,
          expires_in: 28_800,
        }),
        { status: 200 }
      );
    },
  });

  await expect(switchTo(s, exchange)).rejects.toThrow(
    /Claude Code's login changed\. Nothing changed\. Run this again\./
  );

  expect(presented).toHaveLength(1);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.journal ?? null).toBeNull();
  expect(after?.refreshToken).toBe(T_TOKENS.refresh);
});

test("T is turned off while the switch waits for T's refresh gate: nothing is sent", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const endpoint = tokenEndpoint("refreshed");
  const itemBefore = s.fake.raw();
  const acting = storeActingOnRead(s, () =>
    editConfig(s, (entry) => {
      const rows = entry.accounts as { id: string; enabled: boolean }[];
      for (const row of rows) if (row.id === T) row.enabled = false;
    })
  );

  await expect(
    switchTo(
      s,
      endpoint.exchange,
      {
        store: () => acting.store,
        confirm: async () => {
          acting.arm();
          return true;
        },
      },
      { selector: "target" }
    )
  ).rejects.toThrow(/changed while switching\. Nothing changed\./);

  expect(endpoint.presented).toEqual([]);
  expect(s.fake.raw()).toBe(itemBefore);
});

test("automatic follow turned off while the switch waits: nothing is sent, the outcome is skipped", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, H).exhaustedUntil = Date.now() + 3_600_000;
    },
    { deadline: Date.now() + 5_000 }
  );
  const itemBefore = s.fake.raw();
  const endpoint = tokenEndpoint("refreshed");
  const acting = storeActingOnRead(s, () =>
    editConfig(s, (entry) => {
      entry.follow = "off";
    })
  );
  acting.arm();
  const grant = s.fake.grant("write");

  const result = await runClaudeFollow(
    { grant, from: H, to: T, item: itemBindingKey(grant.binding) },
    { ...s.deps, store: () => acting.store, profile, exchange: endpoint.exchange }
  );

  expect(result.outcome).toBe("skipped");
  expect(endpoint.presented).toEqual([]);
  expect(s.fake.raw()).toBe(itemBefore);
});

test("the question says the check renews T's saved login and other copies stop working", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  const asked: string[] = [];
  const endpoint = tokenEndpoint("refreshed");

  await switchTo(
    s,
    endpoint.exchange,
    {
      confirm: async (message) => {
        asked.push(message);
        return false;
      },
    },
    { selector: "target" }
  );

  expect(asked).toEqual([
    "Switch every Claude Code on this computer from held to target? claudish first checks " +
      "target's saved login with Anthropic; this renews it, and other saved copies of it stop working.",
  ]);
  expect(endpoint.presented).toEqual([]);
});

test("a failure after the renewal says T's saved login was renewed", async () => {
  const s = await switchSetup({ targetVerified: false, savedTargetBlock: false });
  setups.push(s);
  const itemBefore = s.fake.raw();
  const endpoint = tokenEndpoint("refreshed");
  const failing = async (access: string) => {
    if (access === REFRESHED.access) throw new Error("profile read timed out");
    return profile(access);
  };

  const err = await switchTo(s, endpoint.exchange, { profile: failing }).catch((e: Error) => e);

  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(
    "claudish couldn't read target's account details: profile read timed out. " +
      "target's saved login in claudish was renewed."
  );
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
});

/** What the profile endpoint answers for T's renewed login. */
const TARGET_PROFILE = {
  accountUuid: T_BLOCK.accountUuid,
  organizationUuid: T_BLOCK.organizationUuid,
  email: T_BLOCK.emailAddress,
  configAccount: T_BLOCK,
};

/** H used up, so automatic follow would move Claude Code from H to T. */
async function followReady(s: Setup): Promise<void> {
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, H).exhaustedUntil = Date.now() + 3_600_000;
    },
    { deadline: Date.now() + 5_000 }
  );
}

function follow(s: Setup, change: Partial<Deps>) {
  const grant = s.fake.grant("write");
  return runClaudeFollow(
    { grant, from: H, to: T, item: itemBindingKey(grant.binding) },
    { ...s.deps, profile, ...change }
  );
}

test("automatic follow turned off during the item read before the send: nothing is sent, skipped", async () => {
  let turnOffOnRead = false;
  const s = await switchSetup({
    targetVerified: false,
    beforeRead: () => {
      if (!turnOffOnRead) return;
      turnOffOnRead = false;
      editConfig(s, (entry) => {
        entry.follow = "off";
      });
    },
  });
  setups.push(s);
  await followReady(s);
  const itemBefore = s.fake.raw();
  const endpoint = tokenEndpoint("refreshed");
  // The refresh journal is written just before the send; the next item read
  // is the one the send waits for.
  const store = new Proxy(s.store, {
    get(target, prop, receiver) {
      if (prop === "write") {
        return async (...args: Parameters<typeof target.write>) => {
          await target.write(...args);
          if (args[1].journal?.state === "refreshing") turnOffOnRead = true;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const result = await follow(s, { store: () => store, exchange: endpoint.exchange });

  expect(result.outcome).toBe("skipped");
  expect(endpoint.presented).toEqual([]);
  expect(s.fake.raw()).toBe(itemBefore);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.refreshToken).toBe(T_TOKENS.refresh);
  expect(after?.journal ?? null).toBeNull();
});

test("automatic follow turned off during the item read before the invalid_scope retry: no second send", async () => {
  let turnOffOnRead = false;
  const s = await switchSetup({
    targetVerified: false,
    beforeRead: () => {
      if (!turnOffOnRead) return;
      turnOffOnRead = false;
      editConfig(s, (entry) => {
        entry.follow = "off";
      });
    },
  });
  setups.push(s);
  await followReady(s);
  const presented: string[] = [];
  const exchange = createClaudeTokenExchange({
    fetch: async (_url, init) => {
      presented.push(JSON.parse(String(init.body)).scope);
      turnOffOnRead = true;
      return new Response(JSON.stringify({ error: "invalid_scope" }), { status: 400 });
    },
  });

  const result = await follow(s, { exchange });

  expect(result.outcome).toBe("skipped");
  expect(presented).toHaveLength(1);
  const after = await s.store.read(T_REF, { uncached: true });
  expect(after?.refreshToken).toBe(T_TOKENS.refresh);
  expect(after?.journal ?? null).toBeNull();
});

test("automatic follow: a target turned off before the send is skipped, not refused", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  await followReady(s);
  const endpoint = tokenEndpoint("refreshed");
  // T is turned off once the refresh journal is written, just before the send.
  const store = new Proxy(s.store, {
    get(target, prop, receiver) {
      if (prop === "write") {
        return async (...args: Parameters<typeof target.write>) => {
          await target.write(...args);
          if (args[1].journal?.state !== "refreshing") return;
          editConfig(s, (entry) => {
            const rows = entry.accounts as { id: string; enabled: boolean }[];
            for (const row of rows) if (row.id === T) row.enabled = false;
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const result = await follow(s, { store: () => store, exchange: endpoint.exchange });

  expect(result.outcome).toBe("skipped");
  expect(endpoint.presented).toEqual([]);
});

test("automatic follow stopped after the renewal says T's saved login was renewed", async () => {
  const s = await switchSetup({ targetVerified: false, savedTargetBlock: false });
  setups.push(s);
  await followReady(s);
  const itemBefore = s.fake.raw();
  const endpoint = tokenEndpoint("refreshed");
  // The renewed login's profile read builds T's block; follow is turned off meanwhile.
  const turningOff = async (access: string) => {
    if (access === REFRESHED.access) {
      editConfig(s, (entry) => {
        entry.follow = "off";
      });
      return TARGET_PROFILE;
    }
    return profile(access);
  };

  const result = await follow(s, { profile: turningOff, exchange: endpoint.exchange });

  expect(result.outcome).toBe("skipped");
  expect(result.reason).toContain("target's saved login in claudish was renewed.");
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(s.fake.raw()).toBe(itemBefore);
});

test("logged out after the renewal: the message reports the renewal, not an unchanged login", async () => {
  const s = await switchSetup({ targetVerified: false, savedTargetBlock: false });
  setups.push(s);
  const endpoint = tokenEndpoint("refreshed");
  const loggingOut = async (access: string) => {
    if (access === REFRESHED.access) s.fake.setItem(null);
    return access === REFRESHED.access ? TARGET_PROFILE : profile(access);
  };

  const err = await switchTo(s, endpoint.exchange, { profile: loggingOut }).catch((e: Error) => e);

  expect(err).toBeInstanceOf(Error);
  const message = (err as Error).message;
  expect(message).toContain("target's saved login in claudish was renewed.");
  expect(message).not.toContain("Claude Code's login didn't change");
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
});

test("a journal whose fromGeneration is not a positive integer is not read", () => {
  const journal = {
    version: 1,
    id: "0123456789abcdef",
    provider: "native-anthropic",
    from: H,
    to: T,
    writer: { pid: 1, started: "x" },
    target: {
      backend: "keychain-file",
      service: "Claude Code-credentials",
      keychainAccount: "u",
      configDir: "/c",
    },
    itemBefore: { refresh: "r", access: "a", otherKeys: {} },
    toAfter: { refresh: "r2", access: "a2" },
  };
  expect(parseJournal({ ...journal, fromGeneration: 3 })?.fromGeneration).toBe(3);
  expect(parseJournal({ ...journal, fromGeneration: 0 })).toBeNull();
  expect(parseJournal({ ...journal, fromGeneration: -2 })).toBeNull();
  expect(parseJournal(journal)?.fromGeneration).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Step 5a's refusals, by kind
// ---------------------------------------------------------------------------

test("step 5a's refusals carry their kind: a refused login needs a new login, no answer is other", async () => {
  const { ClaudeHandoffError } = await import("./claude-handoff.js");
  const { refusalKindOf } = await import("./claude-follow.js");
  const refused = await displacedAfterOutsideLogin();
  const grantErr = await switchTo(refused.s, tokenEndpoint("invalid_grant").exchange).catch(
    (e: unknown) => e
  );
  expect(grantErr).toBeInstanceOf(ClaudeHandoffError);
  expect(refusalKindOf(grantErr)).toBe("relogin-required");

  const silent = await displacedAfterOutsideLogin();
  const netErr = await switchTo(silent.s, tokenEndpoint("network").exchange).catch(
    (e: unknown) => e
  );
  expect(netErr).toBeInstanceOf(ClaudeHandoffError);
  expect(refusalKindOf(netErr)).toBe("other");
  // A switch by hand records no refusal.
  expect(silent.s.state.followSnapshot({ force: true }).followRefusals).toBeUndefined();
});

test("automatic follow refused by step 5a's refused login is recorded as relogin-required", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  await followReady(s);
  const result = await follow(s, { exchange: tokenEndpoint("invalid_grant").exchange });
  expect(result).toMatchObject({ outcome: "refused", refusal: "relogin-required" });
  const recorded = s.state.followSnapshot({ force: true }).followRefusals;
  expect(recorded).toHaveLength(1);
  expect(recorded?.[0]).toMatchObject({ from: H, to: T, kind: "relogin-required" });
  expect(recorded?.[0]?.reason).toContain("needs a new login");
});

test("a follow that renewed T, whose config write then failed: the item is written back, T's renewal kept", async () => {
  const s = await switchSetup({ targetVerified: false });
  setups.push(s);
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, H).exhaustedUntil = Date.now() + 3_600_000;
    },
    { deadline: Date.now() + 5_000 }
  );
  const endpoint = tokenEndpoint("refreshed");
  const grant = s.fake.grant("write");
  const lock = `${claudeCodeGlobalConfigPath(s.env)}.lock`;
  mkdirSync(lock);
  let result: Awaited<ReturnType<typeof runClaudeFollow>>;
  try {
    result = await runClaudeFollow(
      { grant, from: H, to: T, item: itemBindingKey(grant.binding) },
      { ...s.deps, profile, exchange: endpoint.exchange }
    );
  } finally {
    rmdirSync(lock);
  }
  expect(endpoint.presented).toEqual([T_TOKENS.refresh]);
  expect(result.outcome).toBe("refused");
  expect(result.reason).toContain("the login from before was written back");
  expect(result.reason).toContain("was renewed");
  expect(s.state.followSnapshot({ force: true }).followRefusals).toHaveLength(1);
  // Claude Code holds H again; T's rotated login is claudish's, so nothing is lost.
  expect((await s.store.read(T_REF, { uncached: true }))?.refreshToken).toBe(REFRESHED.refresh);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[T]?.owner).toBe("claudish");
});
