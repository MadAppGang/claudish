/**
 * The owned-accounts notice is asked once for Claude accounts: accepted on one
 * verb, no later verb asks or prints it. Without a terminal an unaccepted
 * notice refuses; declined, nothing changes.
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
const { readFileSync, writeFileSync } = await import("node:fs");
const { H_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeAccountImport, ClaudeImportError } = await import("./claude-import.js");
const { ClaudeHarnessLogin } = await import("./claude-harness-login.js");
const { CLAUDE_OWNED_ACCOUNTS_NOTICE, CLAUDE_NOTICE_NEEDS_TERMINAL } = await import(
  "./claude-management.js"
);
const { LoginCancelledError } = await import("./errors.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const N_TOKENS = { access: "sk-ant-oat-new", refresh: "sk-ant-ort-new" };
const PROFILES: Record<string, { accountUuid: string; email: string }> = {
  [H_TOKENS.access]: { accountUuid: "aaaaaaaaaaaa-uuid", email: "held@example.invalid" },
  [N_TOKENS.access]: { accountUuid: "ffffffff-new-uuid", email: "new@example.invalid" },
};

/** A setup whose Claude entry has no accepted notice. */
async function unaccepted(): Promise<Setup> {
  const s = await switchSetup();
  setups.push(s);
  const config = JSON.parse(readFileSync(s.config, "utf8"));
  delete config.subscriptionAccounts["native-anthropic"].noticeAcceptedAt;
  writeFileSync(s.config, JSON.stringify(config));
  return s;
}

function login(s: Setup, asked: string[], printed: string[], tokens = N_TOKENS) {
  return new ClaudeHarnessLogin({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    newId: () => "eeeeeeeeeeee",
    profile: async (access) => PROFILES[access] as { accountUuid: string; email: string },
    print: (line) => printed.push(line),
    warn: () => {},
    interactive: true,
    findClaude: async () => "/opt/claude/bin/claude",
    runLogin: async () => {
      s.fake.setItem(claudeCodeItemFor(tokens));
      return 0;
    },
    askLabel: async (defaultLabel) => defaultLabel,
    confirm: async (message) => {
      asked.push(message);
      return true;
    },
  });
}

function importer(s: Setup, asked: string[], printed: string[], interactive: boolean) {
  return new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    newStore: () => s.store,
    profile: async (access) => PROFILES[access] as { accountUuid: string; email: string },
    print: (line) => printed.push(line),
    interactive,
    confirm: async (message) => {
      asked.push(message);
      return true;
    },
  });
}

test("accepted on login: a later login and an import neither ask nor print it", async () => {
  const s = await unaccepted();
  const asked: string[] = [];
  const printed: string[] = [];
  await login(s, asked, printed).run({ label: "side" });
  expect(asked).toEqual([CLAUDE_OWNED_ACCOUNTS_NOTICE]);

  await login(s, asked, printed, { ...N_TOKENS, refresh: "new-refresh-second" }).run({
    label: "side",
  });
  await importer(s, asked, printed, false).run();
  expect(asked).toHaveLength(1);
  expect(printed.join("\n")).not.toContain("own and pay for");
});

test("an import asks it on a terminal once, and records the acceptance", async () => {
  const s = await unaccepted();
  const asked: string[] = [];
  const printed: string[] = [];
  await importer(s, asked, printed, true).run();
  await importer(s, asked, printed, true).run();
  expect(asked).toEqual([CLAUDE_OWNED_ACCOUNTS_NOTICE]);
  expect(printed.join("\n")).not.toContain("own and pay for");
});

test("an import without a terminal refuses an unaccepted notice", async () => {
  const s = await unaccepted();
  const run = importer(s, [], [], false).run();
  await expect(run).rejects.toBeInstanceOf(ClaudeImportError);
  await expect(run).rejects.toThrow(CLAUDE_NOTICE_NEEDS_TERMINAL);
});

test("declined: cancelled, and nothing is recorded", async () => {
  const s = await unaccepted();
  const run = new ClaudeAccountImport({
    ...s.deps,
    grant: s.fake.grant("read"),
    interactive: true,
    confirm: async () => false,
    print: () => {},
  }).run();
  await expect(run).rejects.toBeInstanceOf(LoginCancelledError);
  const entry = JSON.parse(readFileSync(s.config, "utf8")).subscriptionAccounts["native-anthropic"];
  expect(entry.noticeAcceptedAt).toBeUndefined();
});

test("the notice and its refusal are the plain text", () => {
  expect(CLAUDE_OWNED_ACCOUNTS_NOTICE).toBe("Use only accounts you own and pay for. Continue?");
  expect(CLAUDE_NOTICE_NEEDS_TERMINAL).toBe(
    "Use only accounts you own and pay for. Run this in a terminal once to accept."
  );
});
