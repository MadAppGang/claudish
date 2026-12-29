/**
 * A running Claude Code session reads its login again once `.credentials.json`
 * has a new date. Claude Code keeps MCP logins in that file on macOS, so a switch
 * that writes the Keychain item gives the file a new date and changes nothing else.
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
const { existsSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } = await import(
  "node:fs"
);
const { join } = await import("node:path");
const { H_TOKENS, T_TOKENS, switchSetup, runSwitch } = await import(
  "./claude-handoff.test-helper.js"
);
const { claudeCodeItemFor } = await import("../claude-code-item.test-helper.js");
const { resumeClaudeHandoff } = await import("./claude-handoff.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterAll(() => {
  for (const s of setups) s.fake.cleanup();
  setKeychainTestDeps(null);
});

const MCP_ONLY = '{ "mcpOAuth": {"example|1": {"accessToken": "m"}} }\n';
const OLD = new Date("2026-12-01T00:00:00Z");

async function setupWith(options: Parameters<typeof switchSetup>[0] = {}) {
  const s = await switchSetup(options);
  setups.push(s);
  return { s, file: join(s.fake.grant("read").binding.configDir, ".credentials.json") };
}

function loginOf(s: Setup): unknown {
  return (s.fake.item() as Record<string, Record<string, unknown>>).claudeAiOauth?.accessToken;
}

const LARGE = { mcpOAuth: { "large|1": { accessToken: "m".repeat(9_000) } } };
for (const [writer, options] of [
  ["stdin", {}],
  ["argv", { item: claudeCodeItemFor(H_TOKENS, { other: LARGE }) }],
] as const) {
  test(`a switch written through ${writer} gives the MCP-only file a new date`, async () => {
    const { s, file } = await setupWith(options);
    writeFileSync(file, MCP_ONLY, { mode: 0o600 });
    utimesSync(file, OLD, OLD);
    const before = statSync(file);

    await runSwitch(s);

    expect(loginOf(s)).toBe(T_TOKENS.access);
    expect(s.fake.argvWrites).toHaveLength(writer === "argv" ? 1 : 0);
    const after = statSync(file);
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
    expect(readFileSync(file, "utf8")).toBe(MCP_ONLY);
  });
}

test("a switch does not create the file", async () => {
  const { s, file } = await setupWith();

  await runSwitch(s);

  expect(loginOf(s)).toBe(T_TOKENS.access);
  expect(existsSync(file)).toBe(false);
});

test("a switch leaves the target of a symbolic link alone", async () => {
  const { s, file } = await setupWith();
  const target = join(s.fake.root, "elsewhere.json");
  writeFileSync(target, MCP_ONLY);
  utimesSync(target, OLD, OLD);
  symlinkSync(target, file);

  await runSwitch(s);

  expect(loginOf(s)).toBe(T_TOKENS.access);
  expect(statSync(target).mtimeMs).toBe(OLD.getTime());
});

test("finishing a switch whose process ended after the write gives the file a new date", async () => {
  const { s, file } = await setupWith();
  writeFileSync(file, MCP_ONLY, { mode: 0o600 });
  // A fault is honoured only beside a test upstream; nothing connects to it.
  s.env.CLAUDISH_TEST_UPSTREAM = "http://127.0.0.1:9";
  s.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-item-write";
  await expect(runSwitch(s)).rejects.toThrow(/crashed with/);
  delete s.env.CLAUDISH_ACCOUNTS_FAULT;
  utimesSync(file, OLD, OLD);

  expect(await resumeClaudeHandoff({ grant: s.fake.grant("write"), deps: s.deps })).toEqual([
    "The switch is finished.",
  ]);

  expect(statSync(file).mtimeMs).toBeGreaterThan(OLD.getTime());
});
