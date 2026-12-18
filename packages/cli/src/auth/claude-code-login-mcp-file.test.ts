import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, mock, test } = await import("bun:test");
const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { claudeCodeStartupCredential, hasClaudeCodeLogin } = await import("./claude-code-login.js");
const { claudeCodeSecureStorageServices } = await import("./claude-code-facts.js");
type KeychainPresence = import("./claude-code-login.js").KeychainPresence;

let dir: string;
let env: NodeJS.ProcessEnv;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-startup-login-"));
  env = { HOME: dir, CLAUDE_CONFIG_DIR: dir, CLAUDISH_DISABLE_KEYCHAIN: "1" };
  file = join(dir, ".credentials.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
afterAll(() => setKeychainTestDeps(null));

const MCP_ONLY = '{"mcpOAuth":{"example":{"configured":true}}}';

function startupProbe(oauth: KeychainPresence, apiKey: KeychainPresence = "absent") {
  const services = claudeCodeSecureStorageServices("-credentials", env, dir);
  return mock((service: string) => (services.includes(service) ? oauth : apiKey));
}

for (const found of [false, true]) {
  const state = found ? "found" : "absent";
  test(`MCP-only readiness follows the Keychain probe: ${state}`, () => {
    writeFileSync(file, MCP_ONLY);
    const keychainProbe = mock(() => found);

    expect(hasClaudeCodeLogin({ env, cwd: dir, keychainProbe })).toBe(found);
    expect(keychainProbe).toHaveBeenCalledTimes(1);
  });

  test(`MCP-only startup follows the Keychain OAuth probe: ${state}`, () => {
    writeFileSync(file, MCP_ONLY);
    const keychainPresence = startupProbe(state);

    expect(claudeCodeStartupCredential({ env, cwd: dir, keychainPresence })).toEqual({
      kind: found ? "login" : "none",
    });
    expect(keychainPresence).toHaveBeenCalled();
  });
}

test("MCP-only startup uses the Console key in the config when OAuth is absent", () => {
  writeFileSync(file, MCP_ONLY);
  const config = join(dir, ".claude.json");
  writeFileSync(config, JSON.stringify({ primaryApiKey: ["fake", "console", "key"].join("-") }));

  expect(
    claudeCodeStartupCredential({ env, cwd: dir, keychainPresence: startupProbe("absent") })
  ).toEqual({ kind: "api-key", where: config });
});

test("MCP-only startup uses the Keychain API key when OAuth is absent", () => {
  writeFileSync(file, MCP_ONLY);

  expect(
    claudeCodeStartupCredential({
      env,
      cwd: dir,
      keychainPresence: startupProbe("absent", "found"),
    })
  ).toEqual({ kind: "api-key", where: "the macOS Keychain" });
});

test("MCP-only startup reports unknown when the Keychain OAuth probe fails", () => {
  writeFileSync(file, MCP_ONLY);

  expect(
    claudeCodeStartupCredential({
      env,
      cwd: dir,
      keychainPresence: startupProbe("failed", "found"),
    })
  ).toEqual({ kind: "unknown" });
});

test.each([
  ["a file with a Claude key", '{"claudeAiOauth":null}'],
  ["an unreadable file", '{"claudeAiOauth":'],
])("%s still counts as a login", (_label, content) => {
  writeFileSync(file, content);
  const keychainProbe = mock(() => false);
  const keychainPresence = startupProbe("absent");

  expect(hasClaudeCodeLogin({ env, cwd: dir, keychainProbe })).toBe(true);
  expect(claudeCodeStartupCredential({ env, cwd: dir, keychainPresence })).toEqual({
    kind: "login",
  });
  expect(keychainProbe).not.toHaveBeenCalled();
  expect(keychainPresence).not.toHaveBeenCalled();
});

test("default readiness counts a dangling credentials symlink as a login", () => {
  symlinkSync(join(dir, "missing.json"), file);
  const keychainProbe = mock(() => false);

  expect(hasClaudeCodeLogin({ env, cwd: dir, keychainProbe })).toBe(true);
  expect(keychainProbe).not.toHaveBeenCalled();
});

test("default startup counts a dangling credentials symlink as a login", () => {
  symlinkSync(join(dir, "missing.json"), file);
  const keychainPresence = startupProbe("absent");

  expect(claudeCodeStartupCredential({ env, cwd: dir, keychainPresence })).toEqual({
    kind: "login",
  });
  expect(keychainPresence).not.toHaveBeenCalled();
});

test("a nonexistent file reported by injected fileExists still counts as a login", () => {
  const fileExists = (path: string) => path === file;
  const keychainProbe = mock(() => false);
  const keychainPresence = startupProbe("absent");

  expect(hasClaudeCodeLogin({ env, cwd: dir, fileExists, keychainProbe })).toBe(true);
  expect(claudeCodeStartupCredential({ env, cwd: dir, fileExists, keychainPresence })).toEqual({
    kind: "login",
  });
  expect(keychainProbe).not.toHaveBeenCalled();
  expect(keychainPresence).not.toHaveBeenCalled();
});
