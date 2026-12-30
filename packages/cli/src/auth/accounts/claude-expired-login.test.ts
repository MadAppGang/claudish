/**
 * Claude Code's saved login with an expired access token: Anthropic answers
 * the profile read 401, and the item's own account and organization ids name
 * the login instead. `add claude` always reaches the sign-in: a login that
 * cannot be named or saved gets a note, while a failed save or an open switch
 * still refuses. Claude Code's item is never written.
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
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, describe, expect, spyOn, test } = await import("bun:test");
const { readFileSync, writeFileSync } = await import("node:fs");
const { H, T, T_BLOCK, T_TOKENS, runSwitch, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { saveConfigAccount } = await import("./claude-config-account.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeProfileError } = await import("../claude-oauth.js");
const logger = await import("../../logger.js");
const harnessLogin = await import("./claude-harness-login.js");
const { ClaudeAccountImport } = await import("./claude-import.js");
const { LoginCancelledError } = await import("./errors.js");
const { claudeAccountNode } = await import("./state-store.js");
const { fingerprintOf } = await import("./token-store.js");
const { recordFollowRefusalAt } = await import("./claude-follow.js");
type ClaudeProfile = import("../claude-oauth.js").ClaudeProfile;
type AccountIdentity = import("./types.js").AccountIdentity;

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const NOTE = "Current login not saved. To keep it, cancel and open claude once.";
const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const H_IDS = { accountUuid: uuid(1), organizationUuid: uuid(2) };
const T_IDS = { accountUuid: uuid(3), organizationUuid: uuid(4) };
/** An account no row is. */
const U_IDS = { accountUuid: uuid(5), organizationUuid: uuid(6) };
const N_PROFILE = { accountUuid: uuid(7), organizationUuid: uuid(8), email: "new@example.invalid" };
/** The expired login in Claude Code's item; no row's access token is bound to it. */
const OLD = { access: "sk-ant-oat-old", refresh: "sk-ant-ort-old" };
/** The same login after Claude Code refreshed it. */
const RENEWED = { access: "sk-ant-oat-renewed", refresh: "sk-ant-ort-renewed" };
const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };
const EXPIRED_AT = Date.now() - 3_600_000;
const T_REF = { provider: "native-anthropic", id: T, label: "target" } as const;
const H_REF = { provider: "native-anthropic", id: H, label: "held" } as const;

interface Row {
  id: string;
  label: string;
  identity: AccountIdentity;
}

function rows(s: Setup): Row[] {
  return JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
}

/** H (held by Claude Code) and T (held by claudish) registered with uuid ids. */
async function setup(tIdentity: AccountIdentity = {}): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  const [h, t] = config.subscriptionAccounts["native-anthropic"].accounts;
  h.identity = H_IDS;
  t.identity = { ...T_IDS, ...tIdentity };
  writeFileSync(s.config, JSON.stringify(config));
  const stored = await s.store.read(T_REF, { uncached: true });
  if (!stored) throw new Error("T has no stored login");
  await s.store.write(T_REF, { ...stored, accountId: T_IDS.accountUuid });
  saveConfigAccount(s.env, T, { ...T_BLOCK, ...T_IDS });
  return s;
}

/** The expired login in the item, with `oauth` over its fields; an undefined field is absent. */
function expire(s: Setup, oauth: Record<string, unknown>): void {
  s.fake.setItem(claudeCodeItemFor({ ...OLD, expiresAt: EXPIRED_AT }, { oauth }));
}

const profile = async (access: string): Promise<ClaudeProfile> => {
  if (access === N_TOKENS.access) return N_PROFILE;
  throw new ClaudeProfileError("HTTP 401", 401);
};

const owner = (s: Setup, id: string) =>
  s.state.ownershipSnapshot({ force: true }).accounts[id]?.owner;
/** Stores a login of H that differs from the item's; returns it as read back. */
async function storeH(s: Setup, expiresAt: number) {
  const template = await s.store.read(T_REF, { uncached: true });
  if (!template) throw new Error("T has no stored login");
  const accountId = H_IDS.accountUuid;
  await s.store.write(H_REF, { ...template, accountId, refreshToken: "sk-ant-ort-h", expiresAt });
  return s.store.read(H_REF, { uncached: true });
}
const itemReads = (s: Setup) =>
  s.fake.calls.filter((call) => call.op === "find-generic-password").length;
/** Waits until the item was read `times` more during the sign-in; fails when it never is. */
async function letWatchRead(s: Setup, times = 1): Promise<void> {
  const wanted = itemReads(s) + times;
  for (let i = 0; i < 500 && itemReads(s) < wanted; i++) await Bun.sleep(1);
  if (itemReads(s) < wanted) throw new Error("the item was not read during the sign-in");
  await Bun.sleep(3);
}
/** Forgets who holds the row. */
const dropOwner = (s: Setup, id: string) =>
  s.state.commitOwnership((doc) => {
    const node = claudeAccountNode(doc, id);
    node.owner = undefined;
    node.heldItem = undefined;
  });
const writes = (s: Setup) => s.fake.calls.filter((call) => call.op === "add-generic-password");
const failure = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => null,
    (err) => err
  );

interface SignIn {
  cancels?: boolean;
  during?: () => Promise<void>;
  /** The item the sign-in leaves; N's login by default. */
  leaves?: Record<string, unknown>;
  profile?: typeof profile;
  onAccount?: (login: { rejected?: boolean }) => void;
}

/** `add claude new`; the runner runs `during`, then signs in as N, or is cancelled. */
function adding(s: Setup, opts: SignIn = {}) {
  /** Each sign-in's 4th argument, and the item as it was when the sign-in began. */
  const signIns: { note: string | undefined; raw: string | null }[] = [];
  let ids = 0;
  const login = new harnessLogin.ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => `eeeeeeeeeee${++ids}`,
    print: () => {},
    warn: () => {},
    profile: opts.profile ?? profile,
    interactive: true,
    sleep: () => Bun.sleep(1),
    findClaude: async () => "/opt/claude/bin/claude",
    runLogin: async (_binary, _args, _env, note?: string) => {
      signIns.push({ note, raw: s.fake.raw() });
      await opts.during?.();
      if (opts.cancels) throw new LoginCancelledError();
      s.fake.setItem(opts.leaves ?? claudeCodeItemFor(N_TOKENS));
      return 0;
    },
  });
  return { signIns, run: () => login.run({ label: "new", onAccount: opts.onAccount }) };
}

function adopting(s: Setup, read = profile) {
  return new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    print: () => {},
    profile: read,
  }).adopt({});
}

describe("add: the item's ids name the current login", () => {
  test.each([
    ["registered", H_IDS],
    ["unregistered", U_IDS],
  ])("%s: saved, then the sign-in runs with no note", async (_name, ids) => {
    const s = await setup();
    expire(s, ids);
    const { signIns, run } = adding(s);
    expect(await failure(run())).toBeNull();

    expect(signIns.map((signIn) => signIn.note)).toEqual([undefined]);
    const current = rows(s).find((row) => row.identity.accountUuid === ids.accountUuid);
    const added = rows(s).find((row) => row.identity.accountUuid === N_PROFILE.accountUuid);
    expect(current?.identity.organizationUuid).toBe(ids.organizationUuid);
    const id = current?.id ?? "";
    const saved = await s.store.read(
      { provider: "native-anthropic", id, label: current?.label ?? "" },
      { uncached: true }
    );
    expect(saved?.refreshToken).toBe(OLD.refresh);
    expect(owner(s, id)).toBe("claudish");
    expect(added?.label).toBe("new");
    expect(owner(s, added?.id ?? "")).toBe("claude-code");
    expect(writes(s)).toEqual([]);
  });
});

test("add: a new login whose profile read fails is registered by the item's ids", async () => {
  const s = await setup();
  expire(s, H_IDS);
  const { accountUuid, organizationUuid } = N_PROFILE;
  const leaves = claudeCodeItemFor(N_TOKENS, { oauth: { accountUuid, organizationUuid } });
  const fails = async (): Promise<never> => {
    throw new ClaudeProfileError("HTTP 401", 401);
  };
  expect(await failure(adding(s, { leaves, profile: fails }).run())).toBeNull();
  const added = rows(s).find((row) => row.label === "new");
  expect(added?.identity).toMatchObject({ accountUuid, organizationUuid });
  expect([owner(s, added?.id ?? ""), owner(s, H)]).toEqual(["claude-code", "claudish"]);
});

test("add: a later stored login of a row with no recorded owner is kept", async () => {
  const s = await setup();
  const stored = await storeH(s, EXPIRED_AT + 1);
  await dropOwner(s, H);
  expire(s, H_IDS);
  const { signIns, run } = adding(s);
  expect(await failure(run())).toBeNull();

  expect(signIns.map((signIn) => signIn.note)).toEqual([undefined]);
  expect(await s.store.read(H_REF, { uncached: true })).toEqual(stored);
  expect(owner(s, H)).toBe("claudish");
});

describe("add: Claude Code refreshes the current login during the sign-in", () => {
  /** The item as Claude Code's refresh, or another login, leaves it. */
  const change = (s: Setup, oauth: Record<string, unknown>) =>
    s.fake.setItem(
      claudeCodeItemFor({ ...RENEWED, expiresAt: Date.now() + 8 * 3_600_000 }, { oauth })
    );
  /** The current login's stored refresh token and its row's state once N is added. */
  async function heldAfter(s: Setup, ids: AccountIdentity) {
    const row = rows(s).find((r) => r.identity.accountUuid === ids.accountUuid);
    const ref = { ...H_REF, id: row?.id ?? "" };
    const stored = await s.store.read(ref, { uncached: true });
    const state = s.state.ownershipSnapshot({ force: true }).accounts[ref.id];
    return {
      refresh: stored?.refreshToken,
      owner: state?.owner,
      boundAccess: state?.boundAccess,
    };
  }

  test.each([
    ["registered", H_IDS],
    ["unregistered", U_IDS],
  ])("%s: the refreshed login is the one kept", async (_name, ids) => {
    const s = await setup();
    expire(s, ids);
    const during = async () => {
      change(s, ids);
      await letWatchRead(s);
    };
    expect(await failure(adding(s, { during }).run())).toBeNull();
    expect(await heldAfter(s, ids)).toEqual({
      refresh: RENEWED.refresh,
      owner: "claudish",
      boundAccess: fingerprintOf(RENEWED.access),
    });
    expect(writes(s)).toEqual([]);
  });

  test("a refresh alone is not a new login, and the refreshed login stays saved", async () => {
    const s = await setup();
    expire(s, H_IDS);
    const leaves = claudeCodeItemFor(
      { ...RENEWED, expiresAt: Date.now() + 8 * 3_600_000 },
      { oauth: H_IDS }
    );
    const during = async () => {
      s.fake.setItem(leaves);
      await letWatchRead(s);
    };
    expect(await failure(adding(s, { during, leaves }).run())).toMatchObject({
      message: "Login didn't finish. Nothing changed.",
    });
    expect(await heldAfter(s, H_IDS)).toMatchObject({
      refresh: RENEWED.refresh,
      owner: "claude-code",
    });
  });

  const ENDS = Date.now() + 2 * 86_400_000;
  test.each([
    ["the same date", ENDS, ENDS, false, false],
    ["the same date but for a second", ENDS, ENDS + 1_000, false, false],
    ["a later date", ENDS, ENDS + 28 * 86_400_000, false, true],
    ["a date that was missing", undefined, ENDS, false, true],
    ["a date that was missing, its change seen", undefined, ENDS, true, true],
    ["no date, its change seen", undefined, undefined, true, false],
    ["no date, its change not seen", undefined, undefined, false, true],
  ] as const)("the same account with %s", async (_name, was, is, seen, isNew) => {
    const s = await setup();
    expire(s, { ...H_IDS, refreshTokenExpiresAt: was });
    const leaves = claudeCodeItemFor(
      { ...RENEWED, expiresAt: Date.now() + 8 * 3_600_000 },
      { oauth: { ...H_IDS, refreshTokenExpiresAt: is } }
    );
    const during = async () => {
      if (!seen) return;
      s.fake.setItem(leaves);
      await letWatchRead(s);
    };
    const reported: unknown[] = [];
    const onAccount = (login: unknown) => reported.push(login);
    const err = await failure(adding(s, { during, leaves, onAccount }).run());
    if (isNew) expect(err).toBeNull();
    else expect(err).toMatchObject({ message: "Login didn't finish. Nothing changed." });
    expect(reported).toHaveLength(isNew ? 1 : 0);
  });

  test("a login with hours left is not refreshed: a second one 20 s later is new", async () => {
    const s = await setup();
    const hours = Date.now() + 8 * 3_600_000;
    const oauth = (ends: number) => ({ oauth: { ...H_IDS, refreshTokenExpiresAt: ends } });
    s.fake.setItem(claudeCodeItemFor({ ...OLD, expiresAt: hours }, oauth(ENDS)));
    const leaves = claudeCodeItemFor({ ...RENEWED, expiresAt: hours }, oauth(ENDS + 20_000));
    const reported: unknown[] = [];
    const onAccount = (login: unknown) => reported.push(login);
    expect(await failure(adding(s, { leaves, onAccount }).run())).toBeNull();
    expect(reported).toHaveLength(1);
    expect((await heldAfter(s, H_IDS)).refresh).toBe(RENEWED.refresh);
  });

  test.each([
    [401, true],
    [503, undefined],
  ])("a profile read answered %i: rejected is %p", async (status, rejected) => {
    const s = await setup();
    const reported: { rejected?: boolean }[] = [];
    const fails = async (): Promise<never> => {
      throw new ClaudeProfileError(`HTTP ${status}`, status);
    };
    const leaves = claudeCodeItemFor(N_TOKENS, { oauth: T_IDS });
    const onAccount = (login: { rejected?: boolean }) => reported.push(login);
    expire(s, H_IDS);
    expect(await failure(adding(s, { leaves, profile: fails, onAccount }).run())).toBeNull();
    expect(reported.map((login) => login.rejected)).toEqual([rejected]);
    expect(owner(s, T)).toBe("claude-code");
  });

  test("a browser login to the same account, seen during the sign-in, is a new login", async () => {
    const s = await setup();
    const ends = Date.now();
    expire(s, { ...H_IDS, refreshTokenExpiresAt: ends });
    const leaves = claudeCodeItemFor(
      { ...RENEWED, expiresAt: ends + 8 * 3_600_000 },
      { oauth: { ...H_IDS, refreshTokenExpiresAt: ends + 30 * 86_400_000 } }
    );
    const during = async () => {
      s.fake.setItem(leaves);
      await letWatchRead(s);
    };
    const fails = async (): Promise<never> => {
      throw new ClaudeProfileError("HTTP 401", 401);
    };
    expect(await failure(adding(s, { during, leaves, profile: fails }).run())).toBeNull();
    expect(await heldAfter(s, H_IDS)).toMatchObject({
      refresh: RENEWED.refresh,
      owner: "claude-code",
    });
  });

  test("a failed read is tried again", async () => {
    const s = await setup();
    expire(s, H_IDS);
    const during = async () => {
      let first = true;
      s.fake.knobs.beforeRead = () => {
        s.fake.knobs.readExit = first ? 1 : undefined;
        first = false;
      };
      change(s, H_IDS);
      await letWatchRead(s, 2);
    };
    expect(await failure(adding(s, { during }).run())).toBeNull();
    expect((await heldAfter(s, H_IDS)).refresh).toBe(RENEWED.refresh);
  });

  /** Runs `work` and returns the lines it logged about a watch that saw no new login. */
  async function unseenLines(work: () => Promise<unknown>): Promise<number> {
    const spy = spyOn(logger, "log");
    try {
      await work();
      return spy.mock.calls.filter(([line]) => String(line).includes("saw no new login")).length;
    } finally {
      spy.mockRestore();
    }
  }

  test("an unchanged item is read ten times, then one line is logged", async () => {
    const s = await setup();
    expire(s, H_IDS);
    let reads = 0;
    const during = async () => {
      const before = itemReads(s);
      await letWatchRead(s, 10);
      await Bun.sleep(10);
      reads = itemReads(s) - before;
    };
    const run = async () => expect(await failure(adding(s, { during }).run())).toBeNull();
    expect(await unseenLines(run)).toBe(1);
    expect(reads).toBe(10);
  });

  test("a sign-in that ends first logs no such line", async () => {
    const s = await setup();
    expire(s, H_IDS);
    expect(await unseenLines(() => adding(s).run())).toBe(0);
  });

  test("an item whose ids disagree with the profile is not saved as the current login", async () => {
    const s = await setup();
    expire(s, U_IDS);
    const leaves = claudeCodeItemFor(RENEWED, { oauth: U_IDS });
    const read = async (access: string) => (access === OLD.access ? H_IDS : U_IDS);
    const during = async () => {
      s.fake.setItem(leaves);
      await Bun.sleep(10);
    };
    expect(await failure(adding(s, { during, leaves, profile: read }).run())).toBeNull();
    expect(await heldAfter(s, H_IDS)).toEqual({
      refresh: OLD.refresh,
      owner: "claudish",
      boundAccess: fingerprintOf(OLD.access),
    });
  });

  test("reads that always fail stop after three", async () => {
    const s = await setup();
    expire(s, H_IDS);
    let reads = 0;
    const during = async () => {
      const before = itemReads(s);
      s.fake.knobs.readExit = 1;
      await letWatchRead(s, 3);
      await Bun.sleep(10);
      s.fake.knobs.readExit = undefined;
      reads = itemReads(s) - before;
    };
    const run = async () => expect(await failure(adding(s, { during }).run())).toBeNull();
    expect(await unseenLines(run)).toBe(1);
    expect(reads).toBe(3);
  });

  test("a cancel leaves Claude Code its login, with the refreshed copy stored", async () => {
    const s = await setup();
    expire(s, H_IDS);
    const during = async () => {
      change(s, H_IDS);
      await letWatchRead(s);
    };
    const err = await failure(adding(s, { during, cancels: true }).run());
    expect(err).toBeInstanceOf(LoginCancelledError);
    const { refresh, owner: holder } = await heldAfter(s, H_IDS);
    expect([refresh, holder]).toEqual([RENEWED.refresh, "claude-code"]);
  });

  test("a row stored without its organization is recognised by the item's ids", async () => {
    const s = await setup();
    const config = JSON.parse(readFileSync(s.config, "utf8"));
    const { accountUuid } = H_IDS;
    config.subscriptionAccounts["native-anthropic"].accounts[0].identity = { accountUuid };
    writeFileSync(s.config, JSON.stringify(config));
    await s.state.commitOwnership((doc) => {
      claudeAccountNode(doc, H).boundAccess = fingerprintOf(OLD.access);
    });
    expire(s, H_IDS);
    const during = async () => {
      change(s, H_IDS);
      await letWatchRead(s);
    };
    expect(await failure(adding(s, { during }).run())).toBeNull();
    expect((await heldAfter(s, H_IDS)).refresh).toBe(RENEWED.refresh);
  });

  test("another account's login is not saved as the current one", async () => {
    const s = await setup();
    expire(s, H_IDS);
    const during = async () => {
      change(s, U_IDS);
      await letWatchRead(s);
    };
    expect(await failure(adding(s, { during }).run())).toBeNull();
    expect(await heldAfter(s, H_IDS)).toEqual({
      refresh: OLD.refresh,
      owner: "claudish",
      boundAccess: fingerprintOf(OLD.access),
    });
  });

  test("a login that has not expired is not read again", async () => {
    const s = await setup();
    expire(s, { ...H_IDS, expiresAt: Date.now() + 3_600_000 });
    let extra = -1;
    const during = async () => {
      const before = itemReads(s);
      await Bun.sleep(10);
      extra = itemReads(s) - before;
    };
    expect(await failure(adding(s, { during }).run())).toBeNull();
    expect(extra).toBe(0);
  });
});

describe("add: the current login cannot be named or saved", () => {
  const NO_IDS = {};
  const CASES: [string, Record<string, unknown>][] = [
    ["no ids", NO_IDS],
    ["only accountUuid", { accountUuid: U_IDS.accountUuid }],
    ["ids that are not uuids", { accountUuid: "account", organizationUuid: "organization" }],
    ["no expiresAt", { ...U_IDS, expiresAt: undefined }],
    ["no expiresAt, registered", { ...H_IDS, expiresAt: undefined }],
    ["another app's clientId", { ...U_IDS, clientId: "another-app" }],
  ];

  test("the note's exact text", () => {
    expect((harnessLogin as Record<string, unknown>).CURRENT_LOGIN_NOT_SAVED).toBe(NOTE);
  });

  test.each(CASES)("%s: the sign-in gets the note; a cancel changes nothing", async (_n, oauth) => {
    const s = await setup();
    expire(s, oauth);
    const raw = s.fake.raw();
    const { signIns, run } = adding(s, { cancels: true });
    const err = await failure(run());

    expect(signIns).toEqual([{ note: NOTE, raw }]);
    expect(err).toBeInstanceOf(LoginCancelledError);
    expect(s.fake.raw()).toBe(raw);
    expect(writes(s)).toEqual([]);
    expect(rows(s).map((row) => row.id)).toEqual([H, T]);
    expect(owner(s, H)).toBe("claude-code");
  });

  test("another app's clientId, registered: the stored login is unchanged", async () => {
    const s = await setup();
    const stored = await storeH(s, EXPIRED_AT);
    expire(s, { ...H_IDS, clientId: "another-app" });
    const { signIns, run } = adding(s, { cancels: true });
    expect(await failure(run())).toBeInstanceOf(LoginCancelledError);
    expect(signIns.map((signIn) => signIn.note)).toEqual([NOTE]);
    expect(await s.store.read(H_REF, { uncached: true })).toEqual(stored);
  });

  test("a finished sign-in adds the new account, held by Claude Code", async () => {
    const s = await setup();
    expire(s, NO_IDS);
    const { signIns, run } = adding(s);
    expect(await failure(run())).toBeNull();
    expect(signIns).toHaveLength(1);
    const added = rows(s).find((row) => row.label === "new");
    expect(owner(s, added?.id ?? "")).toBe("claude-code");
    expect(owner(s, H)).toBe("claudish");
  });
});

describe("add still refuses before the sign-in", () => {
  test.each([
    ["registered", H_IDS],
    ["unregistered", U_IDS],
  ])("the current login's store write fails, %s", async (_name, ids) => {
    const s = await setup();
    expire(s, ids);
    s.store.write = async () => {
      throw new Error("disk full");
    };
    const { signIns, run } = adding(s);
    const err = await failure(run());
    expect(String(err)).toContain("disk full");
    expect(signIns).toEqual([]);
    expect(rows(s).map((row) => row.id)).toEqual([H, T]);
  });

  test("a switch is open", async () => {
    const s = await setup();
    expire(s, H_IDS);
    await s.state.commitOwnership((doc) => {
      doc.handoff = { version: 1, id: "open", provider: "native-anthropic", from: H, to: T };
    });
    const { signIns, run } = adding(s);
    expect(String(await failure(run()))).toContain("--resume");
    expect(signIns).toEqual([]);
  });
});

describe("adopting a login by the item's ids", () => {
  const AGES: [string, number, "claudish" | "claude-code"][] = [
    ["older than", -1, "claudish"],
    ["as old as", 0, "claude-code"],
    ["newer than", 1, "claude-code"],
  ];
  test.each(AGES)(
    "the item's login is %s the one claudish holds",
    async (_name, offset, expected) => {
      const s = await setup();
      const stored = await s.store.read(T_REF, { uncached: true });
      if (!stored) throw new Error("T has no stored login");
      expire(s, { ...T_IDS, expiresAt: stored.expiresAt + offset });
      const err = await failure(adopting(s));

      expect(err === null).toBe(expected === "claude-code");
      expect(owner(s, T)).toBe(expected);
      expect(owner(s, H)).toBe(expected === "claudish" ? "claude-code" : "claudish");
      expect(await s.store.read(T_REF, { uncached: true })).toEqual(stored);
    }
  );

  test("an older copy of a row with no recorded owner is refused", async () => {
    const s = await setup();
    const stored = await s.store.read(T_REF, { uncached: true });
    if (!stored) throw new Error("T has no stored login");
    await dropOwner(s, T);
    expire(s, { ...T_IDS, expiresAt: stored.expiresAt - 1 });
    expect(String(await failure(adopting(s)))).toContain("didn't accept");
    expect(owner(s, T)).toBeUndefined();
    expect(owner(s, H)).toBe("claude-code");
    expect(await s.store.read(T_REF, { uncached: true })).toEqual(stored);
  });

  test("a request for a new login stays", async () => {
    const s = await setup();
    const refusal = { from: H, to: T, kind: "relogin-required", reason: "log in" } as const;
    await recordFollowRefusalAt(s.state, { ...refusal, at: Date.now() - 1_000 });
    expire(s, { ...T_IDS, expiresAt: Date.now() + 86_400_000 });
    expect(await failure(adopting(s))).toBeNull();
    const { followRefusals } = s.state.followSnapshot({ force: true });
    expect(followRefusals?.map((r) => [r.to, r.kind])).toEqual([[T, "relogin-required"]]);
  });

  test("a profile read that gets no answer falls back like a 401", async () => {
    const s = await setup();
    expire(s, U_IDS);
    const { row, added } = await adopting(s, async () => {
      throw new ClaudeProfileError("no answer within 10000 ms");
    });
    expect(added).toBe(true);
    expect(row.identity).toMatchObject(U_IDS);
  });

  test("a profile read that works wins over the item's ids", async () => {
    const s = await setup();
    expire(s, T_IDS);
    const { row, added } = await adopting(s, async () => N_PROFILE);
    expect(added).toBe(true);
    expect(row.identity).toMatchObject(N_PROFILE);
    expect(owner(s, T)).toBe("claudish");
  });

  test("a registered row keeps its display fields", async () => {
    const shown = { email: "kept@example.invalid", orgName: "Kept", plan: "pro", planName: "Pro" };
    const s = await setup(shown);
    expire(s, { ...T_IDS, expiresAt: Date.now() + 86_400_000 });
    const block = { ...T_IDS, emailAddress: "other@example.invalid", organizationName: "Other" };
    writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: block }));
    expect(await failure(adopting(s))).toBeNull();
    expect(owner(s, T)).toBe("claude-code");
    expect(rows(s).find((row) => row.id === T)?.identity).toEqual({ ...T_IDS, ...shown });
  });
});

test("a direct switch does not take the item's ids as proof of the current login", async () => {
  const s = await setup();
  expire(s, H_IDS);
  const raw = s.fake.raw();
  s.deps.profile = profile;
  expect(String(await failure(runSwitch(s)))).toContain("not accepted");
  expect(s.fake.raw()).toBe(raw);
  expect(writes(s)).toEqual([]);
  expect([owner(s, H), owner(s, T)]).toEqual(["claude-code", "claudish"]);
  expect((await s.store.read(T_REF, { uncached: true }))?.accessToken).toBe(T_TOKENS.access);
});
