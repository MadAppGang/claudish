/**
 * `subscriptionAccounts["native-anthropic"].follow` is `"on"` or `"off"`,
 * accepted for the Claude accounts only, read by the account list, and kept by
 * a global config save.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const ENV_KEYS = [
  "HOME",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-config-follow-"));
process.env.HOME = join(scratch, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { parseAccountsBlock } = await import("./config-validation.js");
const { AccountRegistry } = await import("./registry.js");
const { loadConfig, saveConfig, setConfigFileOverride } = await import("../../profile-config.js");

afterAll(() => {
  setConfigFileOverride(null);
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const entry = (extra: Record<string, unknown>) => ({ generation: 1, accounts: [], ...extra });

test("follow on and off are accepted for the Claude accounts", () => {
  for (const follow of ["on", "off"] as const) {
    const block = parseAccountsBlock({ "native-anthropic": entry({ follow }) });
    expect(block["native-anthropic"]?.follow).toBe(follow);
  }
});

test("any other follow value is refused", () => {
  expect(() => parseAccountsBlock({ "native-anthropic": entry({ follow: "yes" }) })).toThrow(
    /follow/
  );
});

test("follow is refused for the Codex accounts", () => {
  expect(() => parseAccountsBlock({ "openai-codex": entry({ follow: "off" }) })).toThrow(
    /follow.*Claude/
  );
});

test("the account list carries follow in its settings", () => {
  const config = join(scratch, "registry.json");
  writeFileSync(
    config,
    JSON.stringify({ subscriptionAccounts: { "native-anthropic": entry({ follow: "off" }) } })
  );
  const registry = new AccountRegistry({ configPath: () => config, env: process.env });
  expect(registry.snapshot("native-anthropic").settings["native-anthropic"]?.follow).toBe("off");
});

test("a global save keeps follow", () => {
  const config = join(scratch, "global.json");
  writeFileSync(
    config,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: { "native-anthropic": entry({ follow: "off" }) },
    })
  );
  setConfigFileOverride(config);
  saveConfig(loadConfig());
  const saved = JSON.parse(readFileSync(config, "utf8"));
  expect(saved.subscriptionAccounts["native-anthropic"].follow).toBe("off");
});
