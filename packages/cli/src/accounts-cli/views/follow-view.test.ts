/**
 * `usage claude` shows the last automatic follow and a suspension, from
 * `state.json`, with labels from the account list.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const ENV_KEYS = [
  "HOME",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-view-"));
process.env.HOME = join(scratch, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { followJson, followLines } = await import("./follow-view.js");
const { accountsCli } = await import("../run.js");
const { claudeBackend } = await import("../backends/pool-claude.js");
const { setConfigFileOverride } = await import("../../config-override.js");
const { getAccountRegistry } = await import("../../auth/accounts/registry.js");
const { resetAccountPoolsForTests } = await import("../../auth/accounts/pool.js");
const { StateStore, setStateStoreForTests } = await import("../../auth/accounts/state-store.js");

const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";
const labels = new Map([
  [H, "work"],
  [T, "side"],
]);
const AT = Date.parse("2026-12-01T14:02:00");
const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const stripped = (lines: string[]) => lines.map((line) => line.replace(sgr, ""));

afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

test("an automatic switch names both accounts and the limit; --verbose adds the time", () => {
  const state = { lastFollow: { at: AT, from: H, to: T, outcome: "switched" as const } };
  const limitOf = (id: string) => (id === H ? "weekly" : undefined);
  const lines = followLines(state, { labels, limitOf, setting: undefined, accounts: 2 });
  expect(stripped(lines)).toEqual(["Switched to side. work hit its weekly limit."]);
  const verbose = followLines(state, {
    labels,
    limitOf,
    setting: undefined,
    accounts: 2,
    verbose: true,
  });
  expect(stripped(verbose)).toEqual(["Switched to side. work hit its weekly limit. (14:02)"]);
});

test("an automatic switch that did not happen shows only under --verbose", () => {
  const state = {
    lastFollow: { at: AT, from: H, to: T, outcome: "refused" as const, reason: "locks held" },
  };
  expect(followLines(state, { labels, setting: undefined, accounts: 2 })).toEqual([]);
  const lines = followLines(state, { labels, setting: undefined, accounts: 2, verbose: true });
  expect(lines.join("\n")).toMatch(/refused.*locks held/);
});

test("a stopped switch says how to finish it; the cause only under --verbose", () => {
  const state = { followSuspended: { at: AT, reason: "the item was created" } };
  const lines = followLines(state, { labels, setting: undefined, accounts: 2 });
  expect(stripped(lines)).toEqual([
    "The switch stopped halfway. Finish it: claudish switch claude --resume",
  ]);
  const verbose = followLines(state, { labels, setting: undefined, accounts: 2, verbose: true });
  expect(verbose.join("\n")).toContain("the item was created");
});

test("a refused switch says switching is blocked, with the newest refusal's reason", () => {
  const refusal = (at: number, reason: string) => ({
    at,
    from: H,
    to: T,
    kind: "relogin-required" as const,
    reason,
  });
  const state = {
    followRefusals: [refusal(AT - 1, "older"), refusal(AT, "side needs a new login.")],
  };
  expect(stripped(followLines(state, { labels, setting: undefined, accounts: 2 }))).toEqual([
    "Claude switching is blocked: side needs a new login.",
  ]);
  expect(followLines({}, { labels, setting: undefined, accounts: 2 })).toEqual([]);
});

test("follow off is said; nothing at all with one account and no history", () => {
  expect(followLines({}, { labels, setting: "off", accounts: 2 }).join("\n")).toContain("off");
  expect(followLines({}, { labels, setting: undefined, accounts: 1 })).toEqual([]);
});

test("the JSON block carries the setting, the last follow and the suspension", () => {
  const json = followJson(
    {
      lastFollow: { at: AT, from: H, to: T, outcome: "switched" },
      followSuspended: { at: AT, reason: "x" },
    },
    { setting: undefined, accounts: 2 }
  );
  expect(json).toEqual({
    enabled: true,
    setting: "on",
    lastFollow: { at: AT, from: H, to: T, outcome: "switched" },
    followSuspended: { at: AT, reason: "x" },
  });
});

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(scratch, "case-"));
  process.env.CLAUDISH_ACCOUNTS_DIR = join(dir, "accounts");
});
afterEach(() => {
  setConfigFileOverride(null);
  setStateStoreForTests(null);
  resetAccountPoolsForTests();
  rmSync(dir, { recursive: true, force: true });
});

test("usage claude prints the last follow and the suspension", async () => {
  const row = (id: string, label: string) => ({
    id,
    label,
    identity: { accountUuid: `${id}-uuid` },
    store: "file",
    enabled: true,
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": { generation: 1, accounts: [row(H, "work"), row(T, "side")] },
      },
    })
  );
  setConfigFileOverride(config);
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  await state.commitFollow(() => ({
    lastFollow: { at: AT, from: H, to: T, outcome: "unknown", reason: "item created" },
    followSuspended: { at: AT, reason: "item created" },
  }));
  setStateStoreForTests(state);
  getAccountRegistry().invalidate();
  resetAccountPoolsForTests();
  const cli = (argv: string[]) =>
    accountsCli(argv, {
      backendFor: async () => claudeBackend({ readUsage: async () => new Map() }),
      terminal: { stdinTTY: false, stdoutTTY: false },
    });
  const text = (await cli(["usage", "claude"])).stdout.join("\n");
  expect(text).toContain("The switch stopped halfway. Finish it: claudish switch claude --resume");
  const verbose = (await cli(["usage", "claude", "--verbose"])).stdout.join("\n");
  expect(verbose).toMatch(
    /Automatic switch from work to side at \d\d:\d\d: unknown \(item created\)/
  );
  const json = JSON.parse((await cli(["usage", "claude", "--json"])).stdout.join("\n"));
  expect(json.follow.followSuspended.reason).toBe("item created");
});

test("a refusal's reason is printed without control characters, whatever state.json holds", () => {
  const state = {
    followRefusals: [
      { at: AT, from: H, to: T, kind: "other" as const, reason: "a\u0007b\u009bc\nd" },
    ],
  };
  const [line] = followLines(state, { labels, setting: undefined, accounts: 2 });
  for (const c of ["\u0007", "\u009b", "\n"]) expect(line).not.toContain(c);
  expect(stripped([line])).toEqual(["Claude switching is blocked: abc d"]);
});
