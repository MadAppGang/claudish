/**
 * The Codex backend names the synthesized legacy login by its label: the
 * management takes only generated ids with `--id`, and the legacy row has none.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, beforeEach, describe, expect, test } = await import("bun:test");
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

const ENV = [
  "HOME",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
] as const;
const saved: Record<string, string | undefined> = {};
for (const name of ENV) saved[name] = process.env[name];
const home = mkdtempSync(join(tmpdir(), "claudish-pool-codex-"));
process.env.HOME = home;
process.env.CLAUDISH_ACCOUNTS_DIR = join(home, "accounts");
process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { codexBackend } = await import("./pool-codex.js");
const { LEGACY_CODEX_ACCOUNT_ID, LEGACY_CODEX_LABEL, getAccountRegistry } = await import(
  "../../auth/accounts/registry.js"
);
const { setConfigFileOverride } = await import("../../config-override.js");
const { parseAccountArgv } = await import("../grammar.js");
const { runAccountCommand } = await import("../dispatch.js");
type Command = import("../../auth/accounts/management.js").CodexManagementCommand;

afterAll(() => {
  setConfigFileOverride(null);
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(home, { recursive: true, force: true });
});

function recorder() {
  const seen: Command[] = [];
  const firstLogins: number[] = [];
  const backend = codexBackend({
    run: async (command) => {
      seen.push(command);
      return [];
    },
    firstLogin: async () => {
      firstLogins.push(1);
    },
  });
  return { seen, firstLogins, backend };
}

async function dispatchOnEmptyPool(argv: string[]) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  const { seen, firstLogins, backend } = recorder();
  const result = await runAccountCommand(parsed.command, {
    backendFor: async () => ({ ...backend, rows: async () => [] }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  return { result, seen, firstLogins };
}

describe("an empty Codex pool", () => {
  test("login codex runs the single-account Codex login", async () => {
    const { result, seen, firstLogins } = await dispatchOnEmptyPool(["login", "codex"]);
    expect(result.exitCode).toBe(0);
    expect(firstLogins).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  test("add codex adds a pool account", async () => {
    const { result, seen, firstLogins } = await dispatchOnEmptyPool(["add", "codex"]);
    expect(result.exitCode).toBe(0);
    expect(firstLogins).toHaveLength(0);
    expect(seen).toEqual([{ verb: "add" }]);
  });
});

const legacy = { id: LEGACY_CODEX_ACCOUNT_ID };

describe("the legacy Codex row", () => {
  test("login names it by its label", async () => {
    const { seen, backend } = recorder();
    await backend.signIn({ ref: legacy }, { fromHarness: false });
    expect(seen).toEqual([{ verb: "login", selector: LEGACY_CODEX_LABEL }]);
  });

  test("enable and rename name it by its label", async () => {
    const { seen, backend } = recorder();
    await backend.edit?.(legacy, { enable: true });
    await backend.edit?.(legacy, { rename: "home" });
    expect(seen).toEqual([
      { verb: "enable", selector: LEGACY_CODEX_LABEL },
      { verb: "rename", selector: LEGACY_CODEX_LABEL, newLabel: "home" },
    ]);
  });

  test("remove and disable name it by its label", async () => {
    const { seen, backend } = recorder();
    await backend.remove(legacy, { yes: true, disable: false, deleteFile: true });
    await backend.remove(legacy, { yes: true, disable: true, deleteFile: false });
    expect(seen).toEqual([
      { verb: "remove", selector: LEGACY_CODEX_LABEL, yes: true, deleteFile: true },
      { verb: "disable", selector: LEGACY_CODEX_LABEL },
    ]);
  });

  test("switch names it by its label", async () => {
    const { seen, backend } = recorder();
    await backend.switchTo?.(legacy, { yes: true });
    expect(seen).toEqual([{ verb: "use", selector: LEGACY_CODEX_LABEL }]);
  });

  test("a generated id is still sent as --id", async () => {
    const { seen, backend } = recorder();
    await backend.switchTo?.({ id: "aaaaaaaaaaaa" }, { yes: true });
    expect(seen).toEqual([{ verb: "use", id: "aaaaaaaaaaaa" }]);
  });
});

describe("the legacy Codex row against the account management", () => {
  const legacyFile = join(home, ".claudish", "codex-oauth.json");
  const config = join(home, "config.json");

  beforeEach(() => {
    mkdirSync(join(home, ".claudish"), { recursive: true });
    writeFileSync(
      config,
      JSON.stringify({ version: "1.0.0", defaultProfile: "default", profiles: {} })
    );
    writeFileSync(
      legacyFile,
      JSON.stringify({
        access_token: "legacy-access-marker",
        refresh_token: "legacy-refresh-marker",
        expires_at: Date.now() + 3_600_000,
        account_id: "legacy-owned",
      })
    );
    setConfigFileOverride(config);
    getAccountRegistry().invalidate();
  });

  test("remove --delete-file removes the legacy login", async () => {
    const backend = codexBackend();
    const rows = await backend.rows();
    const row = rows.find((r) => r.id === LEGACY_CODEX_ACCOUNT_ID);
    expect(row?.label).toBe(LEGACY_CODEX_LABEL);
    await backend.remove(
      { id: LEGACY_CODEX_ACCOUNT_ID },
      {
        yes: true,
        disable: false,
        deleteFile: true,
      }
    );
    expect(existsSync(legacyFile)).toBe(false);
  });
});
