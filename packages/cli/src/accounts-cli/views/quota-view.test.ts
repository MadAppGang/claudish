/**
 * `usage <provider>` when the provider is not logged in: under `--json` the
 * answer is a JSON object on stdout and exit 0; without it, the refusal names
 * the login command with the provider.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, describe, expect, test } = await import("bun:test");
const { quotaLines, quotaReading } = await import("./quota-view.js");
const { AccountCommandError } = await import("../errors.js");
type QuotaAdapter = import("../../auth/quota/adapter.js").QuotaAdapter;

afterAll(() => setKeychainTestDeps(null));

const loggedOut: QuotaAdapter = {
  providerId: "grok-subscription",
  label: "SuperGrok",
  capability: () => ({ kind: "endpoint" }),
  isAvailable: () => false,
  poll: async () => {
    throw new Error("a logged-out provider must not be read");
  },
};
const resolve = (id: string | undefined) => (id === "grok-subscription" ? loggedOut : undefined);

describe("usage of a provider that is not logged in", () => {
  test("--json answers with loggedIn false and the login command", async () => {
    const reading = await quotaReading("grok-subscription", { loginName: "grok", resolve });
    expect(reading).toEqual({
      provider: "grok-subscription",
      loggedIn: false,
      login: "claudish login grok",
    });
  });

  test("without --json the refusal names the login command with the provider", async () => {
    const err = await quotaLines("grok-subscription", { loginName: "grok", resolve }).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(AccountCommandError);
    expect((err as InstanceType<typeof AccountCommandError>).exitCode).toBe(1);
    expect((err as Error).message).toContain("`claudish login grok`");
  });
});

describe("usage of a logged-in provider", () => {
  const resetsSoon = new Date(Date.now() + (2 * 60 + 10) * 60_000 - 1_000).toISOString();
  const loggedIn: QuotaAdapter = {
    providerId: "antigravity",
    label: "Antigravity",
    capability: () => ({ kind: "endpoint" }),
    isAvailable: () => true,
    poll: async () => ({
      label: "Antigravity Pro",
      source: "provider",
      observed_at: new Date().toISOString(),
      windows: [
        { id: "claude-opus-4-6-thinking", used_pct: 12, resets_at: resetsSoon },
        { id: "gemini-3", used_pct: 85 },
      ],
    }),
  };

  test("one plain table: WINDOW, USED, RESETS IN; no boxes, bars or legend", async () => {
    const lines = await quotaLines("antigravity", {
      resolve: (id) => (id === "antigravity" ? loggedIn : undefined),
    });
    const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    expect(lines.map((line) => line.replace(sgr, ""))).toEqual([
      "",
      "Antigravity Pro",
      "WINDOW                    USED  RESETS IN",
      "claude-opus-4-6-thinking  12%   2h 10m",
      "gemini-3                  85%   -",
    ]);
  });
});
