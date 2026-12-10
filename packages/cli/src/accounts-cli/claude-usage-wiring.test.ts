/**
 * Where the Claude usage read is made: `usage claude` reads the rows with no
 * fresh reading, or with no plan or organization name saved (only the named
 * one when an account is named), the overview
 * reads none, and the selector's rows carry a read only once the selector
 * opens. A failed read says "usage unavailable".
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { accountsCli } = await import("./run.js");
const { claudeBackend } = await import("./backends/pool-claude.js");
const { codexBackend } = await import("./backends/pool-codex.js");
const { AccountPool, resetAccountPoolsForTests, setAccountPoolForTests } = await import(
  "../auth/accounts/pool.js"
);
const { AccountRegistry, setAccountRegistryForTests } = await import(
  "../auth/accounts/registry.js"
);
const { StateStore, setStateStoreForTests } = await import("../auth/accounts/state-store.js");
type AccountDescription = import("../auth/accounts/pool.js").AccountDescription;
type ClaudeRowUsage = import("./backends/claude-usage-read.js").ClaudeRowUsage;
type AccountRow = import("./backend.js").AccountRow;

afterAll(() => setKeychainTestDeps(null));

let dir = "";
const NOW = Date.now();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-claude-usage-wiring-"));
  const config = join(dir, "config.json");
  const row = (id: string, label: string, shown: Record<string, string> = {}) => ({
    id,
    label,
    identity: { accountUuid: `${id}-uuid`, email: `${label}@example.invalid`, ...shown },
    store: "file",
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: [
            row("aaaaaaaaaaaa", "fresh", { orgName: "Acme", planName: "Max" }),
            row("bbbbbbbbbbbb", "stale"),
          ],
        },
      },
    })
  );
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "native-anthropic": {
          accounts: {
            aaaaaaaaaaaa: {
              owner: "claudish",
              usage: {
                observedAt: NOW - 60_000,
                windows: [
                  { slot: "5h", displayId: "5h", usedFraction: 0.2, resetAt: NOW + 3_600_000 },
                ],
              },
            },
            bbbbbbbbbbbb: { owner: "claudish" },
          },
        },
      },
    })
  );
  const env = { CLAUDISH_DISABLE_KEYCHAIN: "1" };
  const registry = new AccountRegistry({ configPath: () => config, env });
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  setAccountRegistryForTests(registry);
  setStateStoreForTests(state);
  setAccountPoolForTests(
    "native-anthropic",
    new AccountPool("native-anthropic", {
      registry,
      state,
      env,
      storeFactory: () => ({
        kind: "file",
        read: async () => {
          throw new Error("the wiring test read a token store");
        },
        write: async () => {
          throw new Error("the wiring test wrote a token store");
        },
        delete: async () => {
          throw new Error("the wiring test deleted from a token store");
        },
        describe: () => "isolated test store",
      }),
    })
  );
});

afterEach(() => {
  resetAccountPoolsForTests();
  setAccountRegistryForTests(null);
  setStateStoreForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

function reader(answer: ClaudeRowUsage) {
  const asked: string[][] = [];
  const readUsage = async (pick: (row: AccountDescription) => boolean) => {
    const { getAccountPool } = await import("../auth/accounts/pool.js");
    const ids = getAccountPool("native-anthropic")
      .describe()
      .accounts.filter(pick)
      .map((row) => row.ref.id);
    asked.push(ids);
    return new Map(ids.map((id) => [id, answer] as const));
  };
  return { asked, readUsage };
}

const UNAVAILABLE: ClaudeRowUsage = { kind: "unavailable", reason: "HTTP 401" };

test("usage claude reads only the rows with no fresh reading, and says unavailable", async () => {
  const { asked, readUsage } = reader(UNAVAILABLE);
  const result = await accountsCli(["usage", "claude"], {
    backendFor: async () => claudeBackend({ readUsage }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(asked).toEqual([["bbbbbbbbbbbb"]]);
  const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const text = result.stdout.join("\n").replace(sgr, "");
  expect(text).toMatch(/^stale@example\.invalid\s+usage not available\s+stale$/m);
  // The reason is a detail: only --verbose prints it.
  expect(text).not.toContain("HTTP 401");

  const verbose = await accountsCli(["usage", "claude", "--verbose"], {
    backendFor: async () => claudeBackend({ readUsage: reader(UNAVAILABLE).readUsage }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(verbose.stdout.join("\n").replace(sgr, "")).toMatch(/^ {2}HTTP 401$/m);
});

test("a fresh reading without its plan or organization name is read again, to fill them", async () => {
  const config = join(dir, "config.json");
  const saved = JSON.parse(readFileSync(config, "utf8"));
  const fresh = saved.subscriptionAccounts["native-anthropic"].accounts[0];
  delete fresh.identity.planName;
  writeFileSync(config, JSON.stringify(saved));
  const { asked, readUsage } = reader(UNAVAILABLE);
  await accountsCli(["usage", "claude"], {
    backendFor: async () => claudeBackend({ readUsage }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(asked).toEqual([["aaaaaaaaaaaa", "bbbbbbbbbbbb"]]);
});

test("usage claude <account> reads that account only", async () => {
  const { asked, readUsage } = reader(UNAVAILABLE);
  await accountsCli(["usage", "claude", "fresh"], {
    backendFor: async () => claudeBackend({ readUsage }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(asked).toEqual([[]]);
});

test("the usage overview makes no read", async () => {
  const { asked, readUsage } = reader(UNAVAILABLE);
  const result = await accountsCli(["usage"], {
    backendFor: async (entry) =>
      entry.key === "claude"
        ? claudeBackend({ readUsage })
        : codexBackend({ liveUsage: async () => [] }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(result.stdout.join("\n")).toContain("stale");
  expect(asked).toEqual([]);
});

test("a selector without a live view shows rows with the read; without a terminal nothing is read", async () => {
  // `switch` opens the live selector, which reads usage itself once open; `remove` reads first.
  const { asked, readUsage } = reader(UNAVAILABLE);
  let shown: AccountRow[] = [];
  const result = await accountsCli(["remove", "claude"], {
    backendFor: async () => claudeBackend({ readUsage }),
    terminal: { stdinTTY: true, stdoutTTY: true },
    selectAccount: async (input) => {
      shown = input.rows;
      return { kind: "cancel" };
    },
  });
  expect(result.exitCode).toBe(0);
  expect(asked).toEqual([["bbbbbbbbbbbb"]]);
  expect(shown.find((row) => row.label === "stale")?.table.usageNote).toBe("usage not available");
  expect(shown.find((row) => row.label === "fresh")?.table.windows).toEqual([
    expect.objectContaining({ name: "session", usedPercent: 20, resetsIn: expect.any(String) }),
  ]);

  const quiet = reader(UNAVAILABLE);
  await accountsCli(["switch", "claude"], {
    backendFor: async () => claudeBackend({ readUsage: quiet.readUsage }),
    terminal: { stdinTTY: false, stdoutTTY: false },
  });
  expect(quiet.asked).toEqual([]);
});
