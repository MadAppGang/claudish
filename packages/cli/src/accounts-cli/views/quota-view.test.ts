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
