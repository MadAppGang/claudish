/**
 * The one retry after a quota rejection takes part in the pool on the same
 * conditions as the first send: a readable account list, and an inbound bearer
 * still attributed to the account Claude Code holds. When either is gone there
 * is no second send, and the first rejection is the answer.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});
// Restored at the end: one Bun process runs every test file.
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE", "CLAUDISH_ACCOUNTS_DIR"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-retry-checks-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { StateStore, claudeAccountNode } = await import("../../auth/accounts/state-store.js");
const { retryNativeAccount, selectNativeAccount } = await import("./native-account-swap.js");
const { H, T, T_ACCESS, inboundForward, nativeContext, nativePoolSetup } = await import(
  "./native-account-swap.test-helper.js"
);

const setups: { cleanup(): void }[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** The first send went out on T's stored login, and was rejected for quota. */
async function firstSendOnT() {
  const s = await nativePoolSetup({ spare: true });
  setups.push(s);
  const c = nativeContext(s.b1);
  const forward = inboundForward();
  const selected = await selectNativeAccount(c, forward);
  if (selected.kind !== "use") throw new Error(`first send not pooled: ${selected.kind}`);
  expect(selected.use.lease.account.id).toBe(T);
  expect(forward.headers.authorization).toBe(`Bearer ${T_ACCESS}`);
  return { s, c, forward, use: selected.use };
}

test("control: the retry signs with another account", async () => {
  const { c, forward, use } = await firstSendOnT();
  const retried = await retryNativeAccount(c, forward, use);
  expect(retried.kind).toBe("use");
  expect(forward.headers.authorization).not.toBe(`Bearer ${T_ACCESS}`);
});

test("the account list became unreadable: no second send", async () => {
  const { s, c, forward, use } = await firstSendOnT();
  writeFileSync(s.config, "{ not json");
  const retried = await retryNativeAccount(c, forward, use);
  expect(forward.headers.authorization).toBe(`Bearer ${T_ACCESS}`);
  expect(retried.kind).toBe("none");
});

test("the inbound bearer is no longer attributed: no second send", async () => {
  const { s, c, forward, use } = await firstSendOnT();
  // Claude Code in this config directory no longer holds H: it was switched
  // to the login of another Claude Code's item.
  await new StateStore({
    path: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.json"),
    lockPath: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.lock"),
  }).commitOwnership(
    (doc) => {
      claudeAccountNode(doc, H).heldItem = { ...s.b2 };
    },
    { deadline: Date.now() + 5_000 }
  );
  const retried = await retryNativeAccount(c, forward, use);
  expect(forward.headers.authorization).toBe(`Bearer ${T_ACCESS}`);
  expect(retried.kind).toBe("none");
});
