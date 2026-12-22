import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("the test reached security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, afterEach, describe, expect, test } = await import("bun:test");
const fs = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const {
  ClaudeCodeItemTargetRefusedError,
  grantClaudeCodeItemAccess,
  readClaudeCodeItem,
  startItemWriter,
} = await import("./claude-code-credentials.js");
const { claudeCodeItemBackend } = await import("./claude-code-facts.js");
const { claudeCodeItemFor } = await import("./claude-code-item.test-helper.js");
const { runClaudeHandoff } = await import("./accounts/claude-handoff.js");
const { StateStore, claudeAccountNode } = await import("./accounts/state-store.js");
const { FileTokenStore, fingerprintOf } = await import("./accounts/token-store.js");
const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, T_TOKENS } = await import(
  "./accounts/claude-handoff.test-helper.js"
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
afterAll(() => setKeychainTestDeps(null));

const mcpOAuth = { "example-server": { accessToken: "mcp-example" } };
const HELD = claudeCodeItemFor(H_TOKENS, { other: { mcpOAuth } });
const NEXT = claudeCodeItemFor(T_TOKENS);

function scratch(platform: NodeJS.Platform = "linux") {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "claudish-linux-login-")));
  roots.push(root);
  const accountHome = join(root, "account-home");
  const otherHome = join(root, "other-home");
  const configDir = join(accountHome, ".claude");
  const customDir = join(root, "custom-config");
  for (const dir of [configDir, otherHome, customDir]) fs.mkdirSync(dir, { recursive: true });

  const env = { HOME: accountHome, USER: "tester" };
  const file = join(configDir, ".credentials.json");
  const deps: NonNullable<Parameters<typeof grantClaudeCodeItemAccess>[2]> = {
    platform,
    realHome: () => accountHome,
    now: Date.now,
    sleep: async () => {
      throw new Error("the test waited for a lock");
    },
    runSecurity: noSecurity,
    startSecurityWriter: noSecurity,
    startArgvWriter: noSecurity,
    processAlive: (pid) => pid === process.pid,
    processStart: (pid) => (pid === process.pid ? "Mon Dec  1 00:00:00 2026" : null),
  };
  const grant = (values: NodeJS.ProcessEnv = env, mode: "read" | "write" = "read") =>
    grantClaudeCodeItemAccess(values, mode, deps, root);
  const seed = () => fs.writeFileSync(file, JSON.stringify(HELD), { mode: 0o600 });
  return { root, accountHome, otherHome, configDir, customDir, env, file, grant, seed };
}

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ClaudeCodeItemTargetRefusedError) return error.message;
    throw error;
  }
  throw new Error("the login grant was not refused");
}

async function readLogin(grant: ReturnType<typeof grantClaudeCodeItemAccess>) {
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  if (read === null) throw new Error("no login was read");
  return read;
}

describe("login backend", () => {
  const cases = [
    ["darwin default", "darwin", {}, "login-keychain"],
    ["darwin keychain file", "darwin", { CLAUDISH_KEYCHAIN_FILE: "/keychain" }, "keychain-file"],
    ["darwin empty keychain file", "darwin", { CLAUDISH_KEYCHAIN_FILE: "" }, "keychain-file"],
    [
      "darwin with Keychain disabled",
      "darwin",
      { CLAUDISH_DISABLE_KEYCHAIN: "1" },
      "credentials-file",
    ],
    ["linux default", "linux", {}, "credentials-file"],
    ["linux keychain file", "linux", { CLAUDISH_KEYCHAIN_FILE: "/keychain" }, null],
    ["linux empty keychain file", "linux", { CLAUDISH_KEYCHAIN_FILE: "" }, null],
    [
      "linux with Keychain disabled",
      "linux",
      { CLAUDISH_DISABLE_KEYCHAIN: "1" },
      "credentials-file",
    ],
    ["win32 default", "win32", {}, null],
    [
      "win32 with Keychain disabled",
      "win32",
      { CLAUDISH_DISABLE_KEYCHAIN: "1" },
      "credentials-file",
    ],
  ] as const;
  for (const [name, platform, env, backend] of cases) {
    test(name, () => expect(claudeCodeItemBackend(env, platform)).toBe(backend));
  }
});

describe("Linux login grant", () => {
  test("reads and replaces the default login file", async () => {
    const s = scratch();
    s.seed();
    const before = fs.statSync(s.file);
    const grant = s.grant(s.env, "write");
    expect(grant.binding).toMatchObject({
      backend: "credentials-file",
      configDir: fs.realpathSync(join(s.env.HOME, ".claude")),
    });
    const read = await readLogin(grant);
    expect(read.item).toEqual(HELD);

    const writer = await startItemWriter(grant, grant.binding, { ...read.item, ...NEXT }, read);
    await writer.send();

    expect(await writer.exited).toBe(0);
    expect(JSON.parse(fs.readFileSync(s.file, "utf8"))).toEqual({ ...NEXT, mcpOAuth });
    const after = fs.statSync(s.file);
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
  });

  test("allows a custom config directory with the account home", () => {
    const s = scratch();
    const grant = s.grant({ ...s.env, CLAUDE_CONFIG_DIR: s.customDir });
    expect(grant.binding).toMatchObject({ backend: "credentials-file", configDir: s.customDir });
  });

  test("allows the file override with a scratch home and a test marker", () => {
    const s = scratch();
    const grant = s.grant({
      ...s.env,
      HOME: s.otherHome,
      CLAUDE_CONFIG_DIR: s.customDir,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      NODE_ENV: "test",
    });
    expect(grant.binding).toMatchObject({ backend: "credentials-file", configDir: s.customDir });
  });

  test("refuses the file override for the account's default config", () => {
    const s = scratch();
    const message = refusal(() =>
      s.grant({ ...s.env, CLAUDE_CONFIG_DIR: s.configDir, CLAUDISH_DISABLE_KEYCHAIN: "1" })
    );
    expect(message).toContain("CLAUDISH_DISABLE_KEYCHAIN");
    expect(message).not.toMatch(/keeps its login (?:there|in the Keychain)/i);
  });

  for (const value of ["path", "empty"] as const) {
    test(`names macOS when the keychain file is ${value}`, () => {
      const s = scratch();
      const file = join(s.customDir, "test.keychain-db");
      fs.writeFileSync(file, "");
      const message = refusal(() =>
        s.grant({ ...s.env, CLAUDISH_KEYCHAIN_FILE: value === "empty" ? "" : file })
      );
      expect(message).toContain("CLAUDISH_KEYCHAIN_FILE");
      expect(message).toContain("macOS");
    });
  }

  for (const [marker, value] of [
    ["NODE_ENV", "test"],
    ["CLAUDISH_GUARD_RUN_HOME", ""],
    ["CLAUDISH_TEST_UPSTREAM", ""],
    ["CLAUDISH_ACCOUNTS_FAULT", ""],
  ]) {
    test(`names ${marker} when it refuses a test grant`, () => {
      const s = scratch();
      expect(refusal(() => s.grant({ ...s.env, [marker]: value }))).toContain(marker);
    });
  }

  for (const home of ["missing", "different"] as const) {
    for (const custom of [false, true]) {
      test(`refuses a ${home} home with ${custom ? "custom" : "default"} config`, () => {
        const s = scratch();
        fs.mkdirSync(join(s.otherHome, ".claude"));
        const env = {
          USER: s.env.USER,
          ...(home === "different" ? { HOME: s.otherHome } : {}),
          ...(custom ? { CLAUDE_CONFIG_DIR: s.customDir } : {}),
        };
        expect(() => s.grant(env)).toThrow(ClaudeCodeItemTargetRefusedError);
      });
    }
  }

  for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "USER"] as const) {
    test(`refuses a control character in ${key}`, () => {
      const s = scratch();
      const env = { ...s.env, CLAUDE_CONFIG_DIR: s.customDir };
      expect(refusal(() => s.grant({ ...env, [key]: `${env[key]}\n` }))).toContain(
        "control character"
      );
    });
  }

  test("refuses to read a symlinked login file", async () => {
    const s = scratch();
    s.seed();
    const target = join(s.root, "other-login.json");
    fs.renameSync(s.file, target);
    fs.symlinkSync(target, s.file);
    const grant = s.grant();
    await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
  });

  function linkedHome() {
    const s = scratch();
    s.seed();
    const homeLink = join(s.root, "home-link");
    fs.symlinkSync(s.accountHome, homeLink);
    const grant = s.grant({ ...s.env, HOME: homeLink }, "write");
    const repoint = () => {
      fs.unlinkSync(homeLink);
      fs.symlinkSync(s.otherHome, homeLink);
    };
    return { ...s, grant, repoint };
  }

  test("refuses a read after the home link moves", async () => {
    const { grant, repoint } = linkedHome();
    expect((await readLogin(grant)).item).toEqual(HELD);
    repoint();

    await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
  });

  test("refuses a pending write after the home link moves", async () => {
    const { file, grant, repoint } = linkedHome();
    const read = await readLogin(grant);
    const writer = await startItemWriter(grant, grant.binding, { ...read.item, ...NEXT }, read);
    repoint();

    try {
      await expect(writer.send()).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
    } finally {
      await writer.abandon();
    }
    expect(fs.readFileSync(file, "utf8")).toBe(read.raw);
  });
});

describe("macOS login refusals", () => {
  test("names the wrong home", () => {
    const s = scratch("darwin");
    fs.mkdirSync(join(s.otherHome, ".claude"));
    expect(refusal(() => s.grant({ ...s.env, HOME: s.otherHome }))).toBe(
      `HOME (${s.otherHome}) is not this user's home directory (${s.accountHome}), so the login keychain is not touched.`
    );
  });

  test("names the test marker", () => {
    const s = scratch("darwin");
    expect(refusal(() => s.grant({ ...s.env, NODE_ENV: "test" }))).toBe(
      "NODE_ENV is set: a test never touches the login keychain."
    );
  });

  test("names the login file beside the Keychain", () => {
    const s = scratch("darwin");
    s.seed();
    expect(refusal(() => s.grant())).toBe(
      `${s.file} holds a Claude login: Claude Code may be using that file, and the Keychain copy may be stale.`
    );
  });
});

test("switches Linux accounts through the default login file", async () => {
  const s = scratch();
  s.seed();
  const grant = s.grant(s.env, "write");

  const accounts = join(s.root, "accounts");
  fs.mkdirSync(accounts);
  const env = { ...s.env, CLAUDISH_ACCOUNTS_DIR: accounts, CLAUDISH_ACCOUNT_STORE: "file" };
  const state = new StateStore({
    path: join(accounts, "state.json"),
    lockPath: join(accounts, "state.lock"),
  });
  const store = new FileTokenStore({ env });
  const config = join(s.root, "claudish-config.json");
  const claudeConfig = join(s.accountHome, ".claude.json");
  const row = (id: string, label: string, block: typeof H_BLOCK) => ({
    id,
    label,
    identity: { accountUuid: block.accountUuid, organizationUuid: block.organizationUuid },
    store: "file",
    enabled: true,
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  fs.writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          noticeAcceptedAt: "2026-12-01T00:00:00.000Z",
          accounts: [row(H, "held", H_BLOCK), row(T, "target", T_BLOCK)],
        },
      },
    })
  );
  fs.writeFileSync(claudeConfig, JSON.stringify({ oauthAccount: H_BLOCK }));

  const generation = 1;
  const now = Date.now();
  await store.write(
    { provider: "native-anthropic", id: T, label: "target" },
    {
      accessToken: T_TOKENS.access,
      refreshToken: T_TOKENS.refresh,
      expiresAt: now + 8 * 3_600_000,
      accountId: T_BLOCK.accountUuid,
      harness: {
        refreshTokenExpiresAt: 4_102_444_800_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
        rateLimitTier: null,
      },
      generation,
      fingerprint: fingerprintOf(T_TOKENS.refresh),
      journal: null,
      updatedAt: now,
      writeId: "seed",
    }
  );
  await state.commitOwnership(
    (doc) => {
      const held = claudeAccountNode(doc, H);
      held.owner = "claude-code";
      held.heldItem = { ...grant.binding };
      held.boundAccess = fingerprintOf(H_TOKENS.access);
      const target = claudeAccountNode(doc, T);
      target.owner = "claudish";
      target.storedLoginVerified = { generation };
    },
    { deadline: now + 5_000 }
  );

  const lines = await runClaudeHandoff({
    to: { selector: "target", yes: true },
    grant,
    deps: {
      configPath: () => config,
      env,
      state,
      store: () => store,
      profile: async (access) => {
        const block =
          access === H_TOKENS.access ? H_BLOCK : access === T_TOKENS.access ? T_BLOCK : null;
        if (!block) throw new Error("unexpected login in the profile read");
        return {
          accountUuid: block.accountUuid,
          organizationUuid: block.organizationUuid,
          email: block.emailAddress,
          configAccount: block,
        };
      },
      exchange: {
        refresh: async () => {
          throw new Error("the test reached the token exchange");
        },
      },
    },
  });

  expect(lines).toEqual(["Switched to target."]);
  expect(JSON.parse(fs.readFileSync(s.file, "utf8"))).toMatchObject({
    claudeAiOauth: { accessToken: T_TOKENS.access, refreshToken: T_TOKENS.refresh },
  });
  expect(JSON.parse(fs.readFileSync(s.file, "utf8")).mcpOAuth).toEqual(mcpOAuth);
  expect(JSON.parse(fs.readFileSync(claudeConfig, "utf8")).oauthAccount).toMatchObject({
    accountUuid: T_BLOCK.accountUuid,
  });
});
