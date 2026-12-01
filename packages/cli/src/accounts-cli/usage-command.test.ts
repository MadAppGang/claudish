/**
 * `claudish usage`: the pooled providers' account blocks from the account list
 * and `state.json`, never token material, and an unreadable account list
 * reported as such rather than as zero accounts.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, describe, expect, test } = await import("bun:test");
const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { accountsCli } = await import("./run.js");
const { codexBackend } = await import("./backends/pool-codex.js");
const { claudeBackend } = await import("./backends/pool-claude.js");
const { AccountPool, resetAccountPoolsForTests, setAccountPoolForTests } = await import(
  "../auth/accounts/pool.js"
);
const { AccountRegistry, setAccountRegistryForTests } = await import(
  "../auth/accounts/registry.js"
);
const { StateStore, setStateStoreForTests } = await import("../auth/accounts/state-store.js");
type TokenStore = import("../auth/accounts/token-store.js").TokenStore;

afterAll(() => {
  setKeychainTestDeps(null);
});

let dir = "";
let configPath = "";
let legacyPath = "";
let statePath = "";
let stateLockPath = "";

const displayStore: TokenStore = {
  kind: "file",
  read: async () => {
    throw new Error("usage must not read token material");
  },
  write: async () => {
    throw new Error("usage must not write token material");
  },
  delete: async () => {
    throw new Error("usage must not delete token material");
  },
  describe: () => "isolated test store",
};

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function installPools(now = Date.parse("2026-09-12T12:00:00.000Z")): void {
  const registry = new AccountRegistry({
    configPath: () => configPath,
    legacyCodexPath: () => legacyPath,
    env: { CLAUDISH_DISABLE_KEYCHAIN: "1" },
  });
  const state = new StateStore({
    path: statePath,
    lockPath: stateLockPath,
    now: () => now,
  });
  setAccountRegistryForTests(registry);
  setStateStoreForTests(state);
  for (const provider of ["native-anthropic", "openai-codex"] as const) {
    setAccountPoolForTests(
      provider,
      new AccountPool(provider, {
        registry,
        state,
        now: () => now,
        storeFactory: () => displayStore,
        env: { CLAUDISH_DISABLE_KEYCHAIN: "1" },
      })
    );
  }
}

/**
 * The old `list` is `usage`; the old `status` (detail lines for every pool) is
 * `usage claude --verbose` then `usage codex --verbose`; `--json` is the
 * overview's JSON.
 */
async function capture(args: string[]): Promise<string> {
  const json = args.includes("--json");
  const verb = args.find((a) => !a.startsWith("-"));
  const runs = json
    ? [["usage", "--json"]]
    : verb === "status"
      ? [
          ["usage", "claude", "--verbose"],
          ["usage", "codex", "--verbose"],
        ]
      : [["usage"]];
  const lines: string[] = [];
  for (const argv of runs) {
    const result = await accountsCli(argv, {
      backendFor: async (entry) =>
        entry.key === "codex"
          ? codexBackend({ liveUsage: async () => [] })
          : claudeBackend({ readUsage: async () => new Map() }),
      terminal: { stdinTTY: false, stdoutTTY: false },
    });
    lines.push(...result.stdout, ...result.stderr);
  }
  const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  return lines.join("\n").replace(sgr, "");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-account-command-test-"));
  configPath = join(dir, "config.json");
  legacyPath = join(dir, "codex-oauth.json");
  statePath = join(dir, "state.json");
  stateLockPath = join(dir, "state.lock");
  process.exitCode = 0;
});

afterEach(() => {
  resetAccountPoolsForTests();
  setAccountRegistryForTests(null);
  setStateStoreForTests(null);
  process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("account command usage window freshness", () => {
  beforeEach(() => {
    writeJson(configPath, {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "openai-codex": {
          generation: 1,
          accounts: [
            {
              id: "abc123def456",
              label: "codex-work",
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
      },
    });
  });

  for (const command of ["list", "status"]) {
    test(`${command} omits a reset window while retaining a current window`, async () => {
      const commandNow = Date.now();
      writeJson(statePath, {
        version: 1,
        providers: {
          "openai-codex": {
            accounts: {
              abc123def456: {
                usage: {
                  observedAt: commandNow - 27 * 3_600_000,
                  windows: [
                    {
                      slot: "primary",
                      displayId: "5h",
                      lengthMinutes: 300,
                      usedFraction: 0.91,
                      resetAt: commandNow - 26 * 3_600_000,
                    },
                    {
                      slot: "secondary",
                      displayId: "7d",
                      lengthMinutes: 10_080,
                      usedFraction: 0.14,
                      resetAt: commandNow + 5 * 24 * 3_600_000,
                    },
                  ],
                },
              },
            },
          },
        },
      });
      installPools(commandNow);

      const output = await capture([command]);

      expect(output).toContain("codex-work");
      expect(output).toMatch(/WEEK\s+RESETS IN/);
      expect(output).toMatch(/codex-work\s+14%\s+5d/);
      expect(output).not.toContain("91%");
      expect(output).not.toContain("SESSION");
      expect(output).not.toContain("have reset since");

      // Mutation caught: print an expired window or discard every window in an old reading.
    });

    test(`${command} retains future windows and windows without a reset time`, async () => {
      const commandNow = Date.now();
      writeJson(statePath, {
        version: 1,
        providers: {
          "openai-codex": {
            accounts: {
              abc123def456: {
                usage: {
                  observedAt: commandNow - 27 * 3_600_000,
                  windows: [
                    {
                      slot: "primary",
                      displayId: "5h",
                      lengthMinutes: 300,
                      usedFraction: 0.41,
                      resetAt: commandNow + 3_600_000,
                    },
                    {
                      slot: "secondary",
                      displayId: "7d",
                      lengthMinutes: 10_080,
                      usedFraction: 0.14,
                    },
                  ],
                },
              },
            },
          },
        },
      });
      installPools(commandNow);

      const output = await capture([command]);

      expect(output).toContain("codex-work");
      // The week has no reset time, and no row has one: its RESETS IN column is dropped.
      expect(output).toMatch(/SESSION\s+RESETS IN\s+WEEK$/m);
      expect(output).toMatch(/codex-work\s+41%\s+1h\s+14%$/m);
      expect(output).not.toContain("have reset since");
      expect(output).not.toContain("No usage seen");

      // Mutation caught: hide future windows or treat a missing reset time as expired.
    });

    test(`${command} reports refilled when every stored window has reset`, async () => {
      const commandNow = Date.now();
      writeJson(statePath, {
        version: 1,
        providers: {
          "openai-codex": {
            accounts: {
              abc123def456: {
                usage: {
                  observedAt: commandNow - 27 * 3_600_000,
                  windows: [
                    {
                      slot: "primary",
                      displayId: "5h",
                      lengthMinutes: 300,
                      usedFraction: 0.91,
                      resetAt: commandNow - 26 * 3_600_000,
                    },
                    {
                      slot: "secondary",
                      displayId: "7d",
                      lengthMinutes: 10_080,
                      usedFraction: 0.73,
                      resetAt: commandNow,
                    },
                  ],
                },
              },
            },
          },
        },
      });
      installPools(commandNow);

      const output = await capture([command]);

      expect(output).toContain("codex-work");
      if (command === "status") {
        expect(output).toContain("Its limits have reset since its last use.");
      }
      expect(output).not.toContain("No usage seen");
      expect(output).not.toContain("91%");
      expect(output).not.toContain("73%");
      expect(output).not.toContain("SESSION");
      expect(output).not.toContain("WEEK");

      // Mutation caught: label fully reset usage as unknown or keep a reset window's percentage.
    });
  }
});

describe("read-only account command", () => {
  test("list renders a legacy-only Codex account list without writing config", async () => {
    writeJson(legacyPath, {
      access_token: "legacy-access",
      refresh_token: "legacy-refresh",
      expires_at: 1,
      account_id: "acct-legacy",
    });
    installPools();

    const output = await capture(["list"]);

    expect(output).toContain("codex");
    expect(output).toMatch(/^acct-legacy\s+default$/m);
    expect(output).not.toContain("never contacted");
    expect(output).not.toContain("isolated test store");
    expect(() => readFileSync(configPath, "utf8")).toThrow();

    // Mutation caught: omit legacy synthesis from list, or persist it as a config
    // migration while rendering the read-only command.
  });

  test("status renders both vendors, usage, active state, and blockers", async () => {
    const commandNow = Date.now();
    writeJson(configPath, {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: [
            {
              id: "aaa111bbb222",
              label: "claude-work",
              identity: { plan: "max" },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
        "openai-codex": {
          generation: 2,
          switchAt: 0.9,
          switchAtByWindow: { primary: 0.8 },
          accounts: [
            {
              id: "abc123def456",
              label: "codex-work",
              identity: { plan: "pro" },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
            {
              id: "def456abc123",
              label: "codex-spare",
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
      },
    });
    writeJson(statePath, {
      version: 1,
      providers: {
        "openai-codex": {
          active: "abc123def456",
          accounts: {
            abc123def456: {
              usage: {
                observedAt: Date.parse("2026-09-12T11:55:00.000Z"),
                windows: [
                  {
                    slot: "primary",
                    displayId: "7d",
                    lengthMinutes: 10_080,
                    usedFraction: 0.81,
                  },
                ],
              },
            },
            def456abc123: {
              exhaustedUntil: commandNow + 3_600_000,
            },
          },
        },
      },
    });
    installPools(commandNow);

    const output = await capture(["status"]);

    expect(output).toContain("claude-work");
    expect(output).toMatch(/^codex-work\s+pro\s+81%\s+active$/m);
    expect(output).toMatch(/^codex-spare\s+-$/m);
    expect(output).toMatch(/Limit reached; resets .*\(in 1h 0m\)\./);
    expect(output).toContain("Moves to the next account when one is 90% used (primary 80%).");

    // Mutation caught: render only one-account/legacy shapes, omit blocker detail,
    // or key the displayed threshold by displayId instead of the primary slot.
  });

  test("status refuses to describe an invalid account list as zero accounts", async () => {
    writeFileSync(configPath, '{"subscriptionAccounts":', "utf8");
    installPools();

    const output = await capture(["status"]);

    expect(output).toContain("Invalid account list in");
    expect(output).toContain(configPath);
    expect(output).toContain("invalid JSON");
    expect(output).toContain("Repair the named config field");
    expect(output).not.toContain("No accounts yet");

    // Mutation caught: catch the registry error as an empty report, which prints
    // the reassuring but false `No subscription accounts` message.
  });

  test.skipIf(process.getuid?.() === 0)(
    "status refuses to describe an unreadable account list as zero accounts",
    async () => {
      writeJson(configPath, {});
      chmodSync(configPath, 0);
      try {
        installPools();
        const output = await capture(["status"]);

        expect(output).toContain("Could not read the");
        expect(output).toContain(configPath);
        expect(output).toContain("Refusing to treat an unreadable account list as an empty one");
        expect(output).not.toContain("No accounts yet");
      } finally {
        chmodSync(configPath, 0o600);
      }
    }
  );

  test("--json emits parseable legacy and multi-account facts without token material", async () => {
    writeJson(configPath, {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "openai-codex": {
          generation: 1,
          accounts: [
            {
              id: "abc123def456",
              label: "work",
              identity: { email: "work@example.test" },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
      },
    });
    installPools();

    const output = await capture(["status", "--json"]);
    const parsed = JSON.parse(output) as {
      providers: Array<{ provider: string; accounts?: Array<Record<string, unknown>> }>;
    };
    const codex = parsed.providers.find((provider) => provider.provider === "openai-codex");

    expect(codex?.accounts).toHaveLength(1);
    expect(codex?.accounts?.[0]).toMatchObject({
      id: "abc123def456",
      label: "work",
      identity: { email: "work@example.test" },
    });
    expect(output).not.toContain("access_token");
    expect(output).not.toContain("refresh_token");

    // Mutation caught: mix human decoration into --json or serialize token-store
    // records; JSON.parse fails or the forbidden credential keys appear.
  });
});

describe("account list shows each Codex account's identity", () => {
  test("a row holds the email, or the ChatGPT id when there is no email, and never repeats a label that is the email", async () => {
    writeJson(configPath, {
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        "openai-codex": {
          generation: 1,
          accounts: [
            {
              id: "abc123def456",
              label: "work",
              identity: {
                email: "work-owner@example.test",
                chatgptAccountId: "acct-work-0001",
                plan: "pro",
              },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
            {
              id: "def456abc123",
              label: "spare",
              identity: { chatgptAccountId: "acct-spare-0002" },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
            {
              id: "aaa111bbb222",
              label: "me@example.test",
              identity: { email: "me@example.test", chatgptAccountId: "acct-me-0003" },
              store: "file",
              addedAt: "2026-09-12T00:00:00.000Z",
            },
          ],
        },
      },
    });
    installPools();

    const output = await capture(["list"]);
    const rowOf = (account: string) =>
      output.split("\n").find((line) => line.startsWith(`${account} `) || line === account) ?? "";

    expect(rowOf("work-owner@example.test")).toMatch(/\swork$/);
    expect(rowOf("acct-spare-0002")).toMatch(/\sspare$/);
    const me = rowOf("me@example.test");
    expect(me).not.toBe("");
    expect(me.split("me@example.test")).toHaveLength(2);

    // Mutation caught: render only the plan after the label, or print the email
    // a second time when the label already is that email.
  });
});
