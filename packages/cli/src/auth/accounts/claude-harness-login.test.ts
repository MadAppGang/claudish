/**
 * `add claude [name]` and `login claude [name]` run Claude Code's own login
 * (`claude auth login --claudeai`) and only read Claude Code's item: the login
 * it held before (H) is saved to claudish first, the one it holds after (N) is
 * recorded as held by Claude Code, and H becomes claudish's.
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
const { readFileSync, writeFileSync } = await import("node:fs");
const { H, H_TOKENS, T, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeGlobalConfigPath } = await import("../claude-code-facts.js");
const { readSavedConfigAccount } = await import("./claude-config-account.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeHarnessLogin, CLAUDE_CODE_LOGIN_ARGS } = await import("./claude-harness-login.js");
const { claudeOwnership } = await import("./claude-ownership.js");
const { fingerprintOf } = await import("./token-store.js");
const { LoginCancelledError } = await import("./errors.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
});

const NEW_ID = "eeeeeeeeeeee";
const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };
const T_LOGIN = { access: "sk-ant-oat-target-cc", refresh: "sk-ant-ort-target-cc" };
const U_TOKENS = { access: "sk-ant-oat-unknown", refresh: "sk-ant-ort-unknown" };

const PROFILES: Record<string, { accountUuid: string; email: string }> = {
  [H_TOKENS.access]: { accountUuid: `${H}-uuid`, email: "held@example.invalid" },
  [N_TOKENS.access]: { accountUuid: "ffffffff-new-uuid", email: "new@example.invalid" },
  [T_LOGIN.access]: { accountUuid: `${T}-uuid`, email: "target@example.invalid" },
  [U_TOKENS.access]: { accountUuid: "cccccccc-unknown-uuid", email: "other@example.invalid" },
};

interface Options {
  /** What Claude Code's login leaves in the item; null leaves no login. */
  logsIn?: { access: string; refresh: string } | null;
  exitCode?: number;
  /** The login is cancelled by the user (esc in the login dialog). */
  cancels?: boolean;
  interactive?: boolean;
  binary?: string | null;
  askLabel?: (defaultLabel: string) => Promise<string>;
  /** The item's other top-level keys after the login. */
  otherAfter?: Record<string, unknown>;
  /** The installed Claude Code fails the facts check on this fact (as 2.1.336 on account-bound keys). */
  factsMismatch?: boolean;
}

async function harness(opts: Options = {}) {
  const s = await switchSetup();
  setups.push(s);
  const runs: { binary: string; args: readonly string[] }[] = [];
  const asked: string[] = [];
  const warnings: string[] = [];
  const login = new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => NEW_ID,
    print: () => {},
    warn: (line) => warnings.push(line),
    profile: async (access) => {
      const profile = PROFILES[access];
      if (!profile) throw new Error("unexpected profile read");
      return profile;
    },
    interactive: opts.interactive ?? true,
    ...(opts.factsMismatch
      ? {
          checkFacts: () => [
            { group: "item" as const, name: "account-bound keys", expected: "a, b" },
          ],
        }
      : {}),
    findClaude: async () => (opts.binary === undefined ? "/opt/claude/bin/claude" : opts.binary),
    runLogin: async (binary, args) => {
      runs.push({ binary, args });
      if (opts.cancels) throw new LoginCancelledError();
      const tokens = opts.logsIn === undefined ? N_TOKENS : opts.logsIn;
      s.fake.setItem(
        tokens === null
          ? null
          : claudeCodeItemFor(tokens, opts.otherAfter ? { other: opts.otherAfter } : {})
      );
      return opts.exitCode ?? 0;
    },
    askLabel: async (defaultLabel) => {
      asked.push(defaultLabel);
      return opts.askLabel ? opts.askLabel(defaultLabel) : defaultLabel;
    },
  });
  const ref = (id: string, label: string) => ({ provider: "native-anthropic" as const, id, label });
  const rows = () =>
    JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"]
      .accounts as { id: string; label: string; identity: { email?: string } }[];
  return { s, login, runs, asked, warnings, ref, rows };
}

const MCP = { mcpOAuth: { "server|0123abcd": { accessToken: "mcp-secret-value" } } };

test("MCP logins kept by Claude Code's login: no warning, and the item is never written", async () => {
  const { s, login, warnings } = await harness({ otherAfter: MCP });
  s.fake.setItem(claudeCodeItemFor(H_TOKENS, { other: MCP }));
  await login.run({ label: "side" });
  expect(warnings).toEqual([]);
  expect(s.fake.item()?.mcpOAuth).toEqual(MCP.mcpOAuth);
  expect(s.fake.calls.some((call) => call.op === "add-generic-password")).toBe(false);
});

test("MCP logins dropped by Claude Code's login: one plain sentence on stderr; not put back", async () => {
  const { s, login, warnings } = await harness();
  s.fake.setItem(claudeCodeItemFor(H_TOKENS, { other: MCP }));
  const lines = await login.run({ label: "side" });
  expect(warnings).toEqual([
    "Your MCP logins are gone after this login. Log in to them again in Claude Code.",
  ]);
  expect([...warnings, ...lines].join("\n")).not.toContain("mcp-secret-value");
  expect(s.fake.item()?.mcpOAuth).toBeUndefined();
  expect(s.fake.calls.some((call) => call.op === "add-generic-password")).toBe(false);
});

test("runs `claude auth login --claudeai` with the resolved binary and no --email", async () => {
  const { login, runs } = await harness();
  await login.run({ label: "side" });
  expect(runs).toEqual([
    { binary: "/opt/claude/bin/claude", args: ["auth", "login", "--claudeai"] },
  ]);
  expect([...CLAUDE_CODE_LOGIN_ARGS]).toEqual(["auth", "login", "--claudeai"]);
});

test("a new account is added held by Claude Code; H is saved and becomes claudish's", async () => {
  const { s, login, ref, rows } = await harness();
  const lines = await login.run({ label: "side" });

  const added = rows().find((row) => row.id === NEW_ID);
  expect(added?.label).toBe("side");
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.accounts[NEW_ID]).toMatchObject({
    owner: "claude-code",
    heldItem: s.fake.grant("read").binding,
    boundAccess: fingerprintOf(N_TOKENS.access),
  });
  expect(claudeOwnership(snapshot, ref(H, "held")).kind).toBe("claudish");
  expect(snapshot.accounts[H]?.heldItem).toBeUndefined();
  expect((await s.store.read(ref(NEW_ID, "side"), { uncached: true }))?.accessToken).toBe(
    N_TOKENS.access
  );
  expect((await s.store.read(ref(H, "held"), { uncached: true }))?.refreshToken).toBe(
    H_TOKENS.refresh
  );
  expect(s.fake.calls.some((call) => call.op === "add-generic-password")).toBe(false);
  // One line, naming the account by its email; nothing about the previous account.
  expect(lines).toEqual(["Added new@example.invalid."]);
});

test("no name: asks for one with the profile's email as the default", async () => {
  const { login, asked, rows } = await harness({ askLabel: async () => "picked" });
  await login.run({});
  expect(asked).toEqual(["new@example.invalid"]);
  expect(rows().find((row) => row.id === NEW_ID)?.label).toBe("picked");
});

test("a registered account claudish held: its stored login is updated and Claude Code holds it", async () => {
  const { s, login, ref, rows } = await harness({ logsIn: T_LOGIN });
  await login.run({});
  expect(rows().map((row) => row.id)).toEqual([H, T]);
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.accounts[T]).toMatchObject({
    owner: "claude-code",
    boundAccess: fingerprintOf(T_LOGIN.access),
  });
  expect(claudeOwnership(snapshot, ref(H, "held")).kind).toBe("claudish");
  const record = await s.store.read(ref(T, "target"), { uncached: true });
  expect(record?.refreshToken).toBe(T_LOGIN.refresh);
  expect(record?.generation).toBe(2);
});

test("the same account again: it stays held by Claude Code with the new login stored", async () => {
  const fresh = { access: H_TOKENS.access, refresh: "sk-ant-ort-held-2" };
  const { s, login, ref } = await harness({ logsIn: fresh });
  await login.run({});
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.accounts[H]?.owner).toBe("claude-code");
  expect((await s.store.read(ref(H, "held"), { uncached: true }))?.refreshToken).toBe(
    fresh.refresh
  );
});

test("H not registered: it is adopted first, then becomes claudish's after the login", async () => {
  const { s, login, rows } = await harness({ logsIn: T_LOGIN });
  s.fake.setItem(claudeCodeItemFor(U_TOKENS));
  await login.run({});
  const adopted = rows().find((row) => row.identity.email === "other@example.invalid");
  expect(adopted).toBeDefined();
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.accounts[adopted?.id ?? ""]?.owner).toBe("claudish");
  expect(snapshot.accounts[T]?.owner).toBe("claude-code");
  const record = await s.store.read(
    { provider: "native-anthropic", id: adopted?.id ?? "", label: adopted?.label ?? "" },
    { uncached: true }
  );
  expect(record?.refreshToken).toBe(U_TOKENS.refresh);
});

test("a non-zero exit leaves H held by Claude Code: Login didn't finish", async () => {
  const { s, login, rows } = await harness({ logsIn: null, exitCode: 7 });
  s.fake.setItem(claudeCodeItemFor(H_TOKENS));
  const err = await login.run({ label: "side" }).then(
    () => null,
    (e) => e
  );
  expect(err?.exitCode).toBe(1);
  expect(String(err?.message)).toBe("Login didn't finish. Nothing changed.");
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
  expect(rows().map((row) => row.id)).toEqual([H, T]);
});

test("a login the user cancelled stays a cancel, not a failed login; H stays held", async () => {
  const { s, login, rows } = await harness({ cancels: true });
  s.fake.setItem(claudeCodeItemFor(H_TOKENS));
  const err = await login.run({ label: "side" }).then(
    () => null,
    (e) => e
  );
  expect(err).toBeInstanceOf(LoginCancelledError);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
  expect(rows().map((row) => row.id)).toEqual([H, T]);
});

test("exit 0 with no login in the item: exit 1, Login didn't finish", async () => {
  const { s, login } = await harness({ logsIn: null });
  const err = await login.run({ label: "side" }).then(
    () => null,
    (e) => e
  );
  expect(err?.exitCode).toBe(1);
  expect(String(err?.message)).toBe("Login didn't finish. Nothing changed.");
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
});

test("no terminal: exit 2 with a usage line; nothing is read or run", async () => {
  const { s, login, runs } = await harness({ interactive: false });
  const calls = s.fake.calls.length;
  const err = await login.run({ label: "side" }).then(
    () => null,
    (e) => e
  );
  expect(err?.exitCode).toBe(2);
  expect(String(err?.message)).toMatch(/terminal/);
  expect(String(err?.message)).toContain("claudish add claude");
  expect(runs).toEqual([]);
  expect(s.fake.calls.length).toBe(calls);
});

test("an open switch refuses before Claude Code's login runs", async () => {
  const { s, login, runs } = await harness();
  await s.state.commitOwnership((doc) => {
    doc.handoff = { version: 1, id: "open", provider: "native-anthropic", from: H, to: T };
  });
  await expect(login.run({ label: "side" })).rejects.toThrow(/resume/);
  expect(runs).toEqual([]);
});

test("a Claude Code that fails the facts check refuses BEFORE its login runs: the item is untouched", async () => {
  const { s, login, runs, rows } = await harness({ factsMismatch: true });
  const before = s.fake.raw();
  await expect(login.run({ label: "side" })).rejects.toThrow(
    /does not match what claudish relies on: item account-bound keys\. Nothing changed\./
  );
  // Claude Code's login never ran, so the item, the rows and the owners are as they were.
  expect(runs).toEqual([]);
  expect(s.fake.raw()).toBe(before);
  expect(rows().map((row) => row.id)).toEqual([H, T]);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
});

test("no Claude Code binary: refused before anything is saved", async () => {
  const { s, login, runs, rows } = await harness({ binary: null });
  await expect(login.run({ label: "side" })).rejects.toThrow(/Claude Code wasn't found/);
  expect(runs).toEqual([]);
  expect(rows().map((row) => row.id)).toEqual([H, T]);
  expect(s.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
});

test("claudish never refreshes either account during the login", async () => {
  const { s, login } = await harness({ logsIn: T_LOGIN });
  await login.run({});
  expect(s.state.ownershipSnapshot({ force: true }).accounts[T]?.owner).toBe("claude-code");
});

test("the account Claude Code's config file shows for H is kept before the login replaces it", async () => {
  const { s, login } = await harness();
  const block = { accountUuid: `${H}-uuid`, emailAddress: "held@example.invalid", seatTier: null };
  writeFileSync(claudeCodeGlobalConfigPath(s.env), JSON.stringify({ oauthAccount: block }));
  await login.run({ label: "side" });
  expect(readSavedConfigAccount(s.env, H)).toEqual(block);
});
