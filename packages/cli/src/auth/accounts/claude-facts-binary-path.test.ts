/**
 * The facts check reads one Claude Code binary; its refusal names which one,
 * so a user with several builds knows what was checked. The binary is read as
 * data, never run.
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

const { afterAll, expect, test } = await import("bun:test");
const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { requireClaudeCodeFacts } = await import("./claude-import.js");

const dir = realpathSync(mkdtempSync(join(tmpdir(), "claudish-facts-path-")));
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(dir, { recursive: true, force: true });
});

test("a facts mismatch names the path of the Claude Code it checked", async () => {
  const binary = join(dir, "claude");
  writeFileSync(binary, "not the Claude Code claudish measured");
  await expect(
    requireClaudeCodeFacts(["item", "locks"], {
      env: { CLAUDE_PATH: binary },
      checkFacts: () => [{ group: "locks", name: "refresh-lock" }] as never,
    })
  ).rejects.toThrow(binary);
});
