/**
 * `peekSelectedToken`: the token of the account the next request would lease, read
 * without selecting it. Each case compares it with what `acquire` then leases.
 */
import { afterEach, expect, test } from "bun:test";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  installCodexAccounts,
  material,
  refOf,
  uninstallCodexAccounts,
} from "../../test-helpers/codex-window.js";
import { AccountPool } from "./pool.js";
import { fingerprintOf } from "./token-store.js";

afterEach(uninstallCodexAccounts);

test("a healthy pool: the account acquire leases, with its token and account id", async () => {
  const { pool, state } = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  await state.markExhausted(refOf(ACCOUNT_A), Date.now() + 3_600_000);
  const peeked = await pool.peekSelectedToken();
  const lease = await pool.acquire();
  expect(lease.account.id).toBe(ACCOUNT_B);
  expect(peeked).toEqual({
    account: lease.account,
    accessToken: lease.accessToken,
    accountId: lease.accountId as string,
  });
});

test("an account logged in again since its mark is the one acquire leases", async () => {
  const { pool, state } = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  await state.setNeedsReauth(refOf(ACCOUNT_A), {
    since: Date.now() - 1_000,
    attempts: 1,
    lastReason: "invalid_grant",
    failedGeneration: 1,
    failedFingerprint: fingerprintOf("an-older-refresh-token"),
  });
  const peeked = await pool.peekSelectedToken();
  const lease = await pool.acquire();
  expect([peeked?.account.id, lease.account.id]).toEqual([ACCOUNT_A, ACCOUNT_A]);
});

test("an account whose login is gone is passed over, as acquire passes it over", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  accounts.onRead = (_store, id) => (id === ACCOUNT_A ? null : undefined);
  const peeked = await accounts.pool.peekSelectedToken();
  const lease = await accounts.pool.acquire();
  expect([peeked?.account.id, lease.account.id]).toEqual([ACCOUNT_B, ACCOUNT_B]);
});

test("a failed peek does not move the next request to another account", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  accounts.onRead = (_store, id) => (id === ACCOUNT_A ? null : undefined);
  expect((await accounts.pool.peekSelectedToken())?.account.id).toBe(ACCOUNT_B);
  accounts.onRead = undefined;
  expect((await accounts.pool.acquire()).account.id).toBe(ACCOUNT_A);
});

for (const [when, left] of [
  ["before its token is read", null],
  ["while its token is read", material(ACCOUNT_A)],
] as const) {
  test(`a login that moves to another store ${when} is read there`, async () => {
    const accounts = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
    accounts.onRead = (store, id) => {
      if (store !== "file" || id !== ACCOUNT_A) return undefined;
      accounts.writeAccounts([ACCOUNT_A, ACCOUNT_B], "keychain");
      return left;
    };
    expect((await accounts.pool.peekSelectedToken())?.account.id).toBe(ACCOUNT_A);
    expect(accounts.reads).toEqual([`file:${ACCOUNT_A}`, `keychain:${ACCOUNT_A}`]);
  });
}

test("it writes nothing: no active account, no mark", async () => {
  const { pool, state } = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  const before = state.read().state;
  expect(await pool.peekSelectedToken()).not.toBeNull();
  expect(state.read().state).toEqual(before);
  expect(state.activeId("openai-codex")).toBeUndefined();
});

test("no usable account answers null", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A]);
  accounts.onRead = () => null;
  expect(await accounts.pool.peekSelectedToken()).toBeNull();
});

test("a Claude pool answers null and reads no login", async () => {
  const { state } = installCodexAccounts([]);
  const pool = new AccountPool("native-anthropic", {
    state,
    storeFactory: () => {
      throw new Error("a Claude login was read");
    },
  });
  expect(await pool.peekSelectedToken()).toBeNull();
});

test("a due login retry the peek sent is not sent again by the next request", async () => {
  const { pool, state } = installCodexAccounts([ACCOUNT_A, ACCOUNT_B]);
  const { fingerprint, generation } = material(ACCOUNT_A);
  await state.setNeedsReauth(refOf(ACCOUNT_A), {
    since: Date.now() - 3_600_000,
    attempts: 1,
    lastReason: "invalid_grant",
    failedGeneration: generation,
    failedFingerprint: fingerprint,
  });
  const realFetch = globalThis.fetch;
  let exchanges = 0;
  globalThis.fetch = (async () => {
    exchanges++;
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }) as unknown as typeof fetch;
  try {
    expect((await pool.peekSelectedToken())?.account.id).toBe(ACCOUNT_B);
    expect(exchanges).toBe(1);
    expect((await pool.acquire()).account.id).toBe(ACCOUNT_B);
    expect(exchanges).toBe(1);
    expect(state.stateFor(refOf(ACCOUNT_A)).state.needsReauth?.attempts).toBe(2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a request beside a peek shares its one read of the login", async () => {
  const accounts = installCodexAccounts([ACCOUNT_A]);
  const answer = Promise.withResolvers<undefined>();
  accounts.onRead = () => answer.promise;
  const both = Promise.all([accounts.pool.peekSelectedToken(), accounts.pool.acquire()]);
  await Bun.sleep(5);
  answer.resolve(undefined);
  const [peeked, lease] = await both;
  expect(peeked?.accessToken).toBe(lease.accessToken);
  expect(accounts.reads).toEqual([`file:${ACCOUNT_A}`]);
});
