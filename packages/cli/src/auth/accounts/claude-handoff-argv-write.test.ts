/**
 * `switch claude` of an item whose `security -i` line would exceed the limit
 * (MCP logins share the item) writes it as an argument, as Claude Code does,
 * keeping every other key; journal, locks and read-back are unchanged.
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
const { H, H_TOKENS, T, T_TOKENS, switchSetup, runSwitch } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { ITEM_LINE_LIMIT, itemLineBytes } = await import("../claude-code-credentials.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
});

/** About 52 KB of MCP logins, as measured on a real item. */
const MCP: Record<string, unknown> = {};
for (let i = 0; i < 102; i++) {
  MCP[`server-${i}|${i.toString(16).padStart(8, "0")}`] = { accessToken: "m".repeat(480) };
}

test("a switch over the line limit writes through argv and keeps the MCP logins", async () => {
  const s = await switchSetup({ item: claudeCodeItemFor(H_TOKENS, { other: { mcpOAuth: MCP } }) });
  setups.push(s);
  const binding = s.fake.grant("read").binding;
  expect(itemLineBytes(binding, s.fake.item() ?? {})).toBeGreaterThan(ITEM_LINE_LIMIT);
  const warnings: string[] = [];
  s.deps.warn = (line) => warnings.push(line);

  await runSwitch(s);

  const item = s.fake.item() as Record<string, Record<string, unknown>>;
  expect(item.claudeAiOauth?.accessToken).toBe(T_TOKENS.access);
  expect(item.mcpOAuth).toEqual(MCP);
  expect(s.fake.argvWrites).toHaveLength(1);
  expect(warnings).toEqual([
    "Claude Code's login item exceeds the security -i line limit; writing it as an argument, as Claude Code does",
  ]);
  const snapshot = s.state.ownershipSnapshot({ force: true });
  expect(snapshot.handoff).toBeUndefined();
  expect(snapshot.accounts[T]?.owner).toBe("claude-code");
  expect(snapshot.accounts[H]?.owner).toBe("claudish");
});
