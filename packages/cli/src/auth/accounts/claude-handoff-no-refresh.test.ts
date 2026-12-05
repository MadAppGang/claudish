/**
 * A switch writes T's stored login into Claude Code's item as it is, when
 * that record is recorded as T's current login (`storedLoginVerified`). A refresh
 * would rotate T's refresh token, and every other saved copy of that login
 * (another account switcher's included) would stop working. Claude Code
 * refreshes the login itself once it holds it.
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
const ENV_KEYS = ["CLAUDISH_DISABLE_KEYCHAIN", "CLAUDISH_ACCOUNT_STORE", "CLAUDISH_ACCOUNTS_DIR"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-no-refresh-"));
process.env.CLAUDISH_ACCOUNTS_DIR = scratch;

const { T, runSwitch, switchSetup } = await import("./claude-handoff.test-helper.js");
const { claudeAccountNode } = await import("./state-store.js");

const setups: Awaited<ReturnType<typeof switchSetup>>[] = [];
afterEach(() => {
  for (const setup of setups.splice(0)) setup.fake.cleanup();
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const T_REF = { provider: "native-anthropic", id: T, label: "target" } as const;

async function setup(expiresAt: number) {
  const s = await switchSetup();
  setups.push(s);
  const record = await s.store.read(T_REF, { uncached: true });
  if (!record) throw new Error("no seeded record");
  await s.store.write(T_REF, {
    ...record,
    accessToken: "sk-ant-oat-stored",
    refreshToken: "sk-ant-ort-stored",
    expiresAt,
    generation: record.generation + 1,
    writeId: "stored",
  });
  // That record is T's current login, as a switch's save or verifying refresh records it.
  await s.state.commitOwnership(
    (doc) => {
      claudeAccountNode(doc, T).storedLoginVerified = { generation: record.generation + 1 };
    },
    { deadline: Date.now() + 5_000 }
  );
  return s;
}

function itemLogin(s: Awaited<ReturnType<typeof setup>>): Record<string, unknown> {
  const item = s.fake.item() as Record<string, unknown>;
  return item.claudeAiOauth as Record<string, unknown>;
}

test("a valid stored login is written as it is, with no exchange", async () => {
  const expiresAt = Date.now() + 3_600_000;
  const s = await setup(expiresAt);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  const login = itemLogin(s);
  expect(login.accessToken).toBe("sk-ant-oat-stored");
  expect(login.refreshToken).toBe("sk-ant-ort-stored");
  expect(login.expiresAt).toBe(expiresAt);
});

test("a stored login that is about to expire is written as it is, with no exchange", async () => {
  const expiresAt = Date.now() + 60_000;
  const s = await setup(expiresAt);
  expect(await runSwitch(s)).toEqual(["Switched to target."]);
  expect(itemLogin(s).refreshToken).toBe("sk-ant-ort-stored");
});
