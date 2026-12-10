import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { SubscriptionAccountSchema } = await import("../../config-schema.js");
const { setClaudeAccountMaximum, setClaudeSwitchAt } = await import("./claude-management.js");
const { AccountRegistry } = await import("./registry.js");

const provider = "native-anthropic";
const work = { id: "aaaaaaaaaaaa", label: "work", store: "file", addedAt: "2026-12-01T00:00:00Z" };
const side = { ...work, id: "bbbbbbbbbbbb", label: "side", maxUsageByWindow: { "7d": 0.8 } };

afterAll(() => setKeychainTestDeps(null));

function withConfig(testBody: (config: ReturnType<typeof scratchConfig>) => void): void {
  const root = mkdtempSync(join(tmpdir(), "claudish-maximum-"));
  try {
    testBody(scratchConfig(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function scratchConfig(root: string) {
  const config = join(root, "config.json");
  const home = join(root, "home");
  const claudeConfig = join(root, "claude-config");
  mkdirSync(home);
  mkdirSync(claudeConfig);
  const configPath = () => config;
  writeFileSync(
    config,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: { [provider]: { generation: 4, accounts: [work, side] } },
    })
  );
  const contents = () => readFileSync(config, "utf8");
  const reload = () =>
    new AccountRegistry({
      configPath,
      legacyCodexPath: () => join(root, "codex-oauth.json"),
      env: { HOME: home, CLAUDE_CONFIG_DIR: claudeConfig, CLAUDISH_DISABLE_KEYCHAIN: "1" },
    }).snapshot(provider).accounts[provider];
  return { configPath, contents, reload };
}

test("REQ-7: both saved maximums survive a fresh account-list read", () => {
  withConfig(({ configPath, contents, reload }) => {
    const result = setClaudeAccountMaximum(configPath, work.id, { "5h": 75, "7d": 60 });

    expect(result.changed).toBe(true);
    expect(JSON.parse(contents()).subscriptionAccounts[provider].generation).toBe(5);
    const rows = reload();
    expect(rows.find((row) => row.id === work.id)?.maxUsageByWindow).toEqual({
      "5h": 0.75,
      "7d": 0.6,
    });
    expect(rows.find((row) => row.id === side.id)?.maxUsageByWindow).toEqual({ "7d": 0.8 });
  });
});

test("REQ-7, REQ-10: clearing the week preserves the session maximum; repeating it is a no-op", () => {
  withConfig(({ configPath, contents, reload }) => {
    setClaudeAccountMaximum(configPath, work.id, { "5h": 100, "7d": 60 });

    expect(setClaudeAccountMaximum(configPath, work.id, { "7d": null }).changed).toBe(true);
    expect(reload().find((row) => row.id === work.id)?.maxUsageByWindow).toEqual({ "5h": 0.99 });
    const saved = contents();
    expect(setClaudeAccountMaximum(configPath, work.id, { "7d": null }).changed).toBe(false);
    expect(contents()).toBe(saved);
  });
});

test("REQ-7: the account schema preserves both maximums and rejects out-of-range fractions", () => {
  const maximum = { "5h": 1, "7d": 0.6 };
  expect(
    SubscriptionAccountSchema.parse({ ...work, maxUsageByWindow: maximum }).maxUsageByWindow
  ).toEqual(maximum);
  for (const fraction of [0, 1.01]) {
    expect(() =>
      SubscriptionAccountSchema.parse({ ...work, maxUsageByWindow: { "7d": fraction } })
    ).toThrow();
  }
});

test("REQ-7: invalid percentages leave the config bytes unchanged", () => {
  withConfig(({ configPath, contents }) => {
    const before = contents();
    for (const percent of [0, 60.5, 101]) {
      expect(() => setClaudeAccountMaximum(configPath, work.id, { "7d": percent })).toThrow();
      expect(contents()).toBe(before);
    }
  });
});

test("the switch-at for all accounts is written per window and an empty answer clears it", () => {
  withConfig(({ configPath, contents }) => {
    const first = setClaudeSwitchAt(configPath, { "5h": 80, "7d": null });
    expect(first.changed).toBe(true);
    expect(first.lines).toEqual(["Default threshold: 80% (5 hours) · 100% (7 days)."]);
    const entry = () => JSON.parse(contents()).subscriptionAccounts[provider];
    expect(entry().switchAtByWindow).toEqual({ "5h": 0.8 });
    expect(entry().switchAt).toBeUndefined();

    const cleared = setClaudeSwitchAt(configPath, { "5h": null, "7d": null });
    expect(cleared.changed).toBe(true);
    expect(cleared.lines).toEqual(["Default threshold: 100% (5 hours) · 100% (7 days)."]);
    expect(entry().switchAtByWindow).toBeUndefined();
  });
});

test("an account's own switch-at line names the value for all accounts where it has none", () => {
  withConfig(({ configPath }) => {
    setClaudeSwitchAt(configPath, { "5h": 70, "7d": 90 });
    const result = setClaudeAccountMaximum(configPath, work.id, { "5h": 50, "7d": null });
    expect(result.lines).toEqual(["work usage threshold: 50% (5 hours) · 90% (7 days)."]);
    const none = setClaudeAccountMaximum(configPath, work.id, { "5h": null, "7d": null });
    expect(none.lines).toEqual(["work uses the default threshold."]);
  });
});

test("an out-of-range switch-at for all accounts leaves the config bytes unchanged", () => {
  withConfig(({ configPath, contents }) => {
    const before = contents();
    for (const percent of [0, 60.5, 101]) {
      expect(() => setClaudeSwitchAt(configPath, { "5h": percent })).toThrow(
        "A threshold is a whole percent from 1 to 100"
      );
      expect(contents()).toBe(before);
    }
  });
});
