/**
 * The usage ledger keeps rows for every provider of the account verb table: the
 * two pools by account id, each single-login provider as its one account
 * `default`. A row for a pair the table does not have is never built and never
 * parsed.
 */
import { setKeychainTestDeps } from "../../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, describe, expect, test } = await import("bun:test");
const { ACCOUNT_PROVIDERS_TABLE } = await import("../../../accounts-cli/capabilities.js");
const {
  LEDGER_PROVIDERS,
  SINGLE_LOGIN_ACCOUNT_ID,
  SINGLE_LOGIN_LEDGER_PROVIDERS,
  buildResponseRow,
  parseLedgerRow,
  serializeRow,
} = await import("./ledger-row.js");
type ResponseRowInput = import("./ledger-row.js").ResponseRowInput;

afterAll(() => setKeychainTestDeps(null));

const at = Date.UTC(2026, 11, 1, 12);

function input(provider: ResponseRowInput["provider"], accountId: string): ResponseRowInput {
  return {
    provider,
    requestId: "request-123",
    attempt: 0,
    at,
    accountId,
    label: null,
    planClass: null,
    session: "s-123",
    model: "grok-5",
    reason: undefined,
    outcome: "ok",
    tokens: { input: 120, cacheRead: 30, cacheWrite: 4, output: 50 },
    finalInput: 154,
  };
}

describe("ledger providers follow the account verb table", () => {
  test("every table provider is a ledger provider, and no other", () => {
    expect(([...LEDGER_PROVIDERS] as string[]).sort()).toEqual(
      ACCOUNT_PROVIDERS_TABLE.map((entry) => entry.provider).sort()
    );
    expect(([...SINGLE_LOGIN_LEDGER_PROVIDERS] as string[]).sort()).toEqual(
      ACCOUNT_PROVIDERS_TABLE.filter((entry) => entry.accounts === "single")
        .map((entry) => entry.provider)
        .sort()
    );
  });

  for (const provider of SINGLE_LOGIN_LEDGER_PROVIDERS) {
    test(`${provider}: a row of its one account round-trips with no label`, () => {
      const row = buildResponseRow(input(provider, SINGLE_LOGIN_ACCOUNT_ID));
      expect(row).toMatchObject({
        provider,
        accountId: "default",
        id: "request-123:0:default",
        label: null,
        inTok: 120,
        outTok: 50,
        windows: null,
      });
      const line = serializeRow(row!);
      expect(line).not.toBeNull();
      expect(parseLedgerRow(line!)).toEqual(row);
    });

    test(`${provider}: a pooled account id is refused`, () => {
      expect(buildResponseRow(input(provider, "a1b2c3d4e5f6"))).toBeNull();
      const forged = { ...buildResponseRow(input(provider, SINGLE_LOGIN_ACCOUNT_ID))! };
      forged.accountId = "a1b2c3d4e5f6";
      forged.id = "request-123:0:a1b2c3d4e5f6";
      expect(parseLedgerRow(JSON.stringify(forged))).toBeNull();
    });
  }

  for (const provider of ["native-anthropic", "openai-codex"] as const) {
    test(`${provider}: the single-login id is refused`, () => {
      expect(buildResponseRow(input(provider, SINGLE_LOGIN_ACCOUNT_ID))).toBeNull();
      const forged = { ...buildResponseRow(input(provider, "a1b2c3d4e5f6"))! };
      forged.accountId = SINGLE_LOGIN_ACCOUNT_ID;
      forged.id = "request-123:0:default";
      expect(parseLedgerRow(JSON.stringify(forged))).toBeNull();
    });
  }

  test("native-anthropic: a Claude account row with no label parses", () => {
    const row = buildResponseRow(input("native-anthropic", "a1b2c3d4e5f6"));
    expect(row).toMatchObject({ provider: "native-anthropic", label: null });
    expect(parseLedgerRow(serializeRow(row!)!)).toEqual(row);
  });

  test("a provider outside the table is never parsed", () => {
    const row = { ...buildResponseRow(input("grok-subscription", SINGLE_LOGIN_ACCOUNT_ID))! };
    expect(parseLedgerRow(JSON.stringify({ ...row, provider: "x-ai" }))).toBeNull();
  });
});
