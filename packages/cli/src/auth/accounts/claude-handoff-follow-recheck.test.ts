/**
 * A switch with a recheck (automatic follow) asks it once more after its
 * locked read, immediately before the writer starts: `switch claude --follow
 * off` made while the switch waited for Claude Code's locks stops it, and
 * Claude Code's login is not changed.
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
const savedEnv = {
  CLAUDISH_DISABLE_KEYCHAIN: process.env.CLAUDISH_DISABLE_KEYCHAIN,
  CLAUDISH_ACCOUNT_STORE: process.env.CLAUDISH_ACCOUNT_STORE,
  CLAUDISH_ACCOUNTS_DIR: process.env.CLAUDISH_ACCOUNTS_DIR,
};
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-recheck-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ClaudeHandoffSkipped, runClaudeHandoff } = await import("./claude-handoff.js");
const { H_TOKENS, T_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** A recheck that answers `reason` from its `at`-th call on. */
function recheckFrom(at: number, reason: string) {
  let calls = 0;
  return {
    calls: () => calls,
    recheck: () => {
      calls++;
      return calls >= at ? reason : null;
    },
  };
}

test("follow off after the locked read: the switch stops before the write", async () => {
  const s = await switchSetup();
  setups.push(s);
  // Step 3 and the account gates pass; the third ask, after the locked read, says no.
  const { calls, recheck } = recheckFrom(3, "follow is off");
  let error: unknown;
  try {
    await runClaudeHandoff({
      to: { selector: "target", yes: true, recheck },
      grant: s.fake.grant("write"),
      deps: s.deps,
    });
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(ClaudeHandoffSkipped);
  expect(calls()).toBe(3);
  expect(s.fake.item()).toEqual(claudeCodeItemFor(H_TOKENS));
  expect(s.state.ownershipSnapshot({ force: true }).handoff).toBeUndefined();
});

test("a recheck that never objects: the switch writes T's login", async () => {
  const s = await switchSetup();
  setups.push(s);
  const { calls, recheck } = recheckFrom(Number.POSITIVE_INFINITY, "unused");
  await runClaudeHandoff({
    to: { selector: "target", yes: true, recheck },
    grant: s.fake.grant("write"),
    deps: s.deps,
  });
  expect(calls()).toBe(3);
  const oauth = (s.fake.item() as { claudeAiOauth: { accessToken: string } }).claudeAiOauth;
  expect(oauth.accessToken).toBe(T_TOKENS.access);
});
