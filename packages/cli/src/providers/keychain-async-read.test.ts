/**
 * The asynchronous Keychain read answers as the synchronous one does. `security` is
 * replaced in every test: no real Keychain is reached.
 */
import { afterEach, expect, test } from "bun:test";
import { KeychainTokenStore } from "../auth/accounts/token-store.js";
import { ACCOUNT_A, material, refOf } from "../test-helpers/codex-window.js";
import {
  type KeychainRunResult,
  invalidateKeychainCache,
  readKeychainItem,
  readKeychainItemAsync,
  setKeychainTestDeps,
} from "./keychain.js";

afterEach(() => setKeychainTestDeps(null));

function answerWith(result: KeychainRunResult): void {
  setKeychainTestDeps({
    platform: () => "darwin",
    run: () => result,
    runAsync: async () => result,
  });
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ value }),
    (err: Error) => ({ error: err.name, message: err.message })
  );

for (const [name, result] of [
  ["a stored login", { code: 0, stdout: `${JSON.stringify(material(ACCOUNT_A))}\n`, stderr: "" }],
  ["no item", { code: 44, stdout: "", stderr: "not found" }],
  ["a killed read", { code: -1, stdout: "", stderr: "security killed by SIGTERM" }],
  ["a refused read", { code: 36, stdout: "", stderr: 'security: unknown command "a-secret"' }],
  ["a record that is not JSON", { code: 0, stdout: "a-secret\n", stderr: "" }],
] as const) {
  test(`${name}: both reads of the token store agree`, async () => {
    const store = new KeychainTokenStore({ env: {} as NodeJS.ProcessEnv });
    const uncached = { uncached: true };
    answerWith(result);
    const sync = await outcome(store.read(refOf(ACCOUNT_A), uncached));
    const async = await outcome(store.readNonBlocking(refOf(ACCOUNT_A), uncached));
    expect(async).toEqual(sync);
    expect(JSON.stringify(async)).not.toContain("a-secret");
  });
}

test("a disabled Keychain is not reached", async () => {
  const refuse = (): never => {
    throw new Error("security was started");
  };
  setKeychainTestDeps({ platform: () => "darwin", run: refuse, runAsync: refuse });
  const store = new KeychainTokenStore({
    env: { CLAUDISH_DISABLE_KEYCHAIN: "1" } as unknown as NodeJS.ProcessEnv,
    fallback: {
      kind: "file",
      read: async () => material(ACCOUNT_A),
      write: async () => {},
      delete: async () => {},
      describe: () => "test",
    },
  });
  expect((await store.readNonBlocking(refOf(ACCOUNT_A)))?.accessToken).toBe(`access-${ACCOUNT_A}`);
});

test("a value read before a write is not remembered after it", async () => {
  const late = Promise.withResolvers<KeychainRunResult>();
  setKeychainTestDeps({
    platform: () => "darwin",
    run: () => ({ code: 0, stdout: "new\n", stderr: "" }),
    runAsync: () => late.promise,
  });
  const read = readKeychainItemAsync("service", "account");
  // What every write does before it runs.
  invalidateKeychainCache();
  late.resolve({ code: 0, stdout: "old\n", stderr: "" });
  expect(await read).toBe("old");
  expect(readKeychainItem("service", "account")).toBe("new");
});
