import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { AccountRow, SignedInAccount } from "../../accounts-cli/backend.js";
import { setKeychainTestDeps } from "../../providers/keychain.js";

function forbidden(): never {
  throw new Error("test reached the real network or Keychain");
}

const realFetch = globalThis.fetch;
function isolate() {
  setKeychainTestDeps({
    platform: () => "darwin",
    run: forbidden,
    runAsync: forbidden,
    spawnAsync: forbidden,
  });
  globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
}
isolate();
beforeEach(isolate);

const { H, H_BLOCK, H_TOKENS, T, T_BLOCK, switchSetup } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeProfileError } = await import("../claude-oauth.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { ClaudeHarnessLogin } = await import("./claude-harness-login.js");
const { claudeBackend } = await import("../../accounts-cli/backends/pool-claude.js");
const { runLogins } = await import("../../accounts-cli/login-renewal.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { setStateStoreForTests } = await import("./state-store.js");
const { AccountRegistry, getAccountRegistry, setAccountRegistryForTests } = await import(
  "./registry.js"
);
const { resetAccountPoolsForTests } = await import("./pool.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  resetAccountPoolsForTests();
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  setAccountRegistryForTests(null);
  for (const s of setups.splice(0)) s.fake.cleanup();
  setKeychainTestDeps(null);
  globalThis.fetch = realFetch;
});

const HELD = { access: "held-new-access", refresh: "held-new-refresh" };
const TARGET = { access: "target-new-access", refresh: "target-new-refresh" };
const NEW = { access: "new-access", refresh: "new-refresh" };
const FRESH_ID = "eeeeeeeeeeee";
const NEW_BLOCK = {
  accountUuid: "new-uuid",
  organizationUuid: "new-org",
  emailAddress: "Same@example.invalid",
};
/** The end date a browser login gives: later than the item's before it. */
const NEXT_TERM = { refreshTokenExpiresAt: 4_102_444_800_000 + 30 * 86_400_000 };
const profile = async (access: string) => {
  if (access === H_TOKENS.access || access === HELD.access)
    return { accountUuid: H_BLOCK.accountUuid, email: H_BLOCK.emailAddress };
  if (access === TARGET.access)
    return { accountUuid: T_BLOCK.accountUuid, email: T_BLOCK.emailAddress };
  if (access === NEW.access)
    return {
      accountUuid: NEW_BLOCK.accountUuid,
      organizationUuid: NEW_BLOCK.organizationUuid,
      email: NEW_BLOCK.emailAddress,
      plan: "max",
    };
  throw new Error("unexpected fake access token");
};

async function setup() {
  const s = await switchSetup();
  setups.push(s);
  setConfigFileOverride(s.config);
  setStateStoreForTests(s.state);
  setAccountRegistryForTests(new AccountRegistry({ configPath: () => s.config, env: s.env }));
  resetAccountPoolsForTests();
  return s;
}

function show(
  s: Setup,
  tokens: typeof TARGET,
  block: { accountUuid: string; emailAddress: string },
  oauth: Record<string, unknown> = {}
) {
  s.fake.setItem(claudeCodeItemFor(tokens, { oauth }));
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: block }));
}

const loginDeps = (s: Setup) => ({
  ...s.deps,
  newStore: () => s.store,
  newId: () => FRESH_ID,
  profile,
  warn: () => {},
  findClaude: async () => "/fake/claude",
});

function login(s: Setup, runLogin: (args: readonly string[]) => void) {
  return new ClaudeHarnessLogin({
    ...loginDeps(s),
    grant: s.fake.grant("read"),
    interactive: true,
    print: () => {},
    askLabel: async (label) => label,
    runLogin: async (_binary, args) => {
      runLogin(args);
      return 0;
    },
  });
}

function backend(
  s: Setup,
  settle: () => void = () => {},
  ownWarn = true,
  readProfile: typeof profile = profile
) {
  const { warn, ...deps } = { ...loginDeps(s), profile: readProfile };
  return claudeBackend({
    env: s.env,
    interactive: true,
    grantAccess: (_entry, mode) => s.fake.grant(mode),
    readUsage: async () => new Map(),
    handoff: { ...s.deps, profile: readProfile },
    login: ownWarn ? { ...deps, warn } : deps,
    check: {
      sleep: async () => settle(),
      claudeSwapPresent: async () => false,
    },
  });
}

test("unchanged item is not a login and does not report or adopt an account", async () => {
  const s = await setup();
  const before = readFileSync(s.config, "utf8");
  const reported: unknown[] = [];
  const run = login(s, () => {}).run({ onAccount: (account: unknown) => reported.push(account) });
  await expect(run).rejects.toThrow("Login didn't finish. Nothing changed.");
  expect(reported).toEqual([]);
  expect(readFileSync(s.config, "utf8")).toBe(before);
  expect(s.fake.calls.filter(({ op }) => op === "add-generic-password")).toEqual([]);
});

test.each([
  ["before it is read to be saved", 2],
  ["while it is being saved", 3],
])("an old login restored %s is not reported or adopted", async (_when, nth) => {
  const s = await setup();
  const reported: unknown[] = [];
  const run = login(s, () => {
    show(s, TARGET, T_BLOCK);
    let reads = 0;
    s.fake.knobs.beforeRead = () => {
      reads++;
      if (reads === nth) show(s, H_TOKENS, H_BLOCK);
    };
  }).run({ onAccount: (account: unknown) => reported.push(account) });
  await expect(run).rejects.toThrow("Login didn't finish. Nothing changed.");
  expect(reported).toEqual([]);
  const { accounts } = s.state.ownershipSnapshot({ force: true });
  expect([accounts[H]?.owner, accounts[T]?.owner]).toEqual(["claude-code", "claudish"]);
});

test("a new account added before the login changed is not called unchanged", async () => {
  const s = await setup();
  const reported: unknown[] = [];
  const run = login(s, () => {
    show(s, NEW, NEW_BLOCK);
    let reads = 0;
    s.fake.knobs.beforeRead = () => {
      reads++;
      if (reads === 3) show(s, H_TOKENS, H_BLOCK);
    };
  }).run({ onAccount: (account: unknown) => reported.push(account) });
  const err = await run.catch((e: unknown) => e);
  expect(err).toMatchObject({
    message: "Claude Code's login changed while adding. Run this again.",
    exitCode: 1,
  });
  expect(reported).toEqual([]);
  expect(readFileSync(s.config, "utf8")).toContain(FRESH_ID);
});

test("the held account's refreshed login is not a new one when only its profile names it", async () => {
  const s = await setup();
  // Its access token has ended, so Claude Code refreshes it when the login starts.
  s.fake.setItem(claudeCodeItemFor({ ...H_TOKENS, expiresAt: Date.now() - 1 }));
  const reported: unknown[] = [];
  const run = login(s, () => show(s, HELD, H_BLOCK)).run({
    onAccount: (account: unknown) => reported.push(account),
  });
  await expect(run).rejects.toThrow("Login didn't finish. Nothing changed.");
  expect(reported).toEqual([]);
});

/** The account list as a run reads it: H active, `due` in need of a login. */
const listed = (due: string): AccountRow[] =>
  [H, T].map((id) => ({
    id,
    label: id,
    enabled: true,
    table: { account: id, windows: [], ...(id === H ? { status: "active" } : {}) },
    ...(id === due ? { loginEnds: { at: 0, text: "ends" } } : {}),
  }));

test.each([
  ["another account", T, ["Wrong account", "Wrong account"], "still needs a login."],
  ["the asked account", H, [], "Logged in again as"],
] as const)(
  "logins to the active account 20 s apart, asked for %s, each count",
  async (_name, asked, said, last) => {
    const s = await setup();
    let ends = 4_102_444_800_000;
    const messages: string[] = [];
    const lines = await runLogins(
      { ...backend(s), rows: async () => listed(asked) },
      {
        only: asked,
        runLogin: async () => {
          ends += 20_000;
          show(s, { ...HELD, refresh: `held-${ends}` }, H_BLOCK, { refreshTokenExpiresAt: ends });
          return 0;
        },
        steps: {
          ask: async ({ message }) => {
            messages.push(message?.text ?? "");
            return messages.length === 1 ? "login" : "stop";
          },
          finished: async () => {},
        },
      }
    );
    expect(messages).toEqual(said.map((text) => expect.stringContaining(text)));
    expect(lines.at(-1)).toContain(last);
  }
);

test("the backend reports a login Anthropic answered 401 to as rejected", async () => {
  const s = await setup();
  const ids = {
    accountUuid: "77777777-0000-4000-8000-000000000000",
    organizationUuid: "88888888-0000-4000-8000-000000000000",
  };
  const reported: SignedInAccount[] = [];
  const rejects = async (access: string) => {
    if (access === NEW.access) throw new ClaudeProfileError("HTTP 401", 401);
    return profile(access);
  };
  await backend(s, undefined, undefined, rejects).signIn(
    { ref: { id: T } },
    {
      fromHarness: false,
      runLogin: async () => {
        show(s, NEW, { ...NEW_BLOCK, ...ids }, ids);
        return 0;
      },
      onAccount: (account: SignedInAccount) => reported.push(account),
    }
  );
  expect(reported).toEqual([expect.objectContaining({ id: FRESH_ID, rejected: true })]);
});

const MCP_GONE = "Your MCP logins are gone after this login. Log in to them again in Claude Code.";
/** A login in the dialog that drops the item's MCP logins, and what it wrote to stderr. */
async function dropsMcp(s: Setup, settle?: () => void) {
  s.fake.setItem(claudeCodeItemFor(H_TOKENS, { other: { mcpOAuth: { server: {} } } }));
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const ended = await backend(s, settle, false)
      .signIn(
        { ref: { id: T } },
        {
          fromHarness: false,
          runLogin: async () => {
            show(s, TARGET, T_BLOCK);
            return 0;
          },
        }
      )
      .then(
        (lines) => ({ lines, err: undefined }),
        (err: unknown) => ({ lines: undefined, err })
      );
    return { ...ended, stderr: stderr.mock.calls.flat() };
  } finally {
    stderr.mockRestore();
  }
}

test("a login in the dialog returns its warnings before its own line, not on stderr", async () => {
  const { lines, stderr } = await dropsMcp(await setup());
  expect(lines).toEqual([MCP_GONE, expect.stringContaining("Logged in again as")]);
  expect(stderr).toEqual([]);
});

test("a login in the dialog that then fails keeps its warnings", async () => {
  const s = await setup();
  const { err, stderr } = await dropsMcp(s, () => show(s, H_TOKENS, H_BLOCK));
  expect(err).toMatchObject({
    message: "Another program changed Claude Code's login back. Run this again.",
    stdout: [MCP_GONE],
  });
  expect(stderr).toEqual([]);
});

test("a new login to the held account reports the saved id, without passing an email to the program", async () => {
  const s = await setup();
  const reported: unknown[] = [];
  const argv: Array<readonly string[]> = [];
  await login(s, (args) => {
    argv.push(args);
    show(s, HELD, H_BLOCK, NEXT_TERM);
  }).run({ onAccount: (account: unknown) => reported.push(account) });
  expect(argv).toEqual([["auth", "login", "--claudeai"]]);
  expect(reported).toEqual([
    expect.objectContaining({ row: expect.objectContaining({ id: H }), added: false }),
  ]);
  expect(s.fake.calls.filter(({ op }) => op === "add-generic-password")).toEqual([]);
});

test("an empty prior item does not prevent adopting a new login", async () => {
  const s = await setup();
  s.fake.setItem(null);
  const reported: unknown[] = [];
  await login(s, () => show(s, NEW, NEW_BLOCK)).run({
    onAccount: (account: unknown) => reported.push(account),
  });
  expect(reported).toEqual([
    expect.objectContaining({ row: expect.objectContaining({ id: FRESH_ID }), added: true }),
  ]);
});

test("the backend reports the adopted target even when the requested id was different", async () => {
  const s = await setup();
  const reported: SignedInAccount[] = [];
  await backend(s).signIn(
    { ref: { id: H } },
    {
      fromHarness: false,
      runLogin: async () => {
        show(s, TARGET, T_BLOCK);
        return 0;
      },
      onAccount: (account: SignedInAccount) => reported.push(account),
    }
  );
  expect(reported).toEqual([expect.objectContaining({ id: T, added: false })]);
});

test("the backend does not report a login when the check sees the old account again", async () => {
  const s = await setup();
  const reported: SignedInAccount[] = [];
  const b = backend(s, () => show(s, H_TOKENS, H_BLOCK));
  await expect(
    b.signIn(
      { ref: { id: T } },
      {
        fromHarness: false,
        runLogin: async () => {
          show(s, TARGET, T_BLOCK);
          return 0;
        },
        onAccount: (account: SignedInAccount) => reported.push(account),
      }
    )
  ).rejects.toThrow("Another program changed Claude Code's login back. Run this again.");
  expect(reported).toEqual([]);
});

test("a newly registered login gets a free label when its email is taken", async () => {
  const s = await setup();
  const cfg = JSON.parse(readFileSync(s.config, "utf8"));
  const accounts = cfg.subscriptionAccounts["native-anthropic"].accounts;
  accounts[1].label = "same@example.invalid";
  writeFileSync(s.config, JSON.stringify(cfg));
  getAccountRegistry().invalidate();
  const reported: SignedInAccount[] = [];
  const b = backend(s);
  await b.signIn(
    { ref: { id: T } },
    {
      fromHarness: false,
      runLogin: async () => {
        show(s, NEW, NEW_BLOCK);
        return 0;
      },
      onAccount: (account: SignedInAccount) => reported.push(account),
    }
  );
  expect(reported).toEqual([
    expect.objectContaining({
      id: FRESH_ID,
      label: "same@example.invalid-max",
      email: NEW_BLOCK.emailAddress,
      added: true,
    }),
  ]);
  const saved = JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
    .accounts;
  expect(saved).toContainEqual(expect.objectContaining({ id: T, label: "same@example.invalid" }));
  expect(saved).toContainEqual(
    expect.objectContaining({ id: FRESH_ID, label: "same@example.invalid-max" })
  );
});
