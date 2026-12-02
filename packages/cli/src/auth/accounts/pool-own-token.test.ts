/**
 * `ownAccessToken`: a Claude row's stored login, for a read of its own usage,
 * only while claudish holds it. A row Claude Code holds is answered null before
 * claudish's store is read, so it is never refreshed; nothing about selection
 * (the active account) changes.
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
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { H, T, T_TOKENS, switchSetup } = await import("./claude-handoff.test-helper.js");
const { AccountRegistry } = await import("./registry.js");
const { AccountPool } = await import("./pool.js");

type Setup = Awaited<ReturnType<typeof switchSetup>>;
const setups: Setup[] = [];
afterEach(() => {
  for (const s of setups.splice(0)) s.fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

async function poolOver(touched: string[]) {
  const s = await switchSetup();
  setups.push(s);
  const registry = new AccountRegistry({ configPath: () => s.config, env: s.env });
  const pool = new AccountPool("native-anthropic", {
    state: s.state,
    registry,
    env: s.env,
    storeFactory: (record) => {
      if (record.id === H) {
        return new Proxy(s.store, {
          get(target, key) {
            touched.push(`${record.id}.${String(key)}`);
            if (key === "read" || key === "write" || key === "delete") {
              return () => {
                throw new Error("the store of a row Claude Code holds was used");
              };
            }
            return Reflect.get(target, key);
          },
        });
      }
      return s.store;
    },
  });
  return { s, pool };
}

test("a row Claude Code holds gets no token and its store is never used", async () => {
  const touched: string[] = [];
  const { pool } = await poolOver(touched);
  expect(await pool.ownAccessToken(H)).toBeNull();
  expect(touched.filter((t) => /\.(read|write|delete)$/.test(t))).toEqual([]);
});

test("a row claudish holds gets its stored token, and the active account is unchanged", async () => {
  const { s, pool } = await poolOver([]);
  const before = s.state.activeId("native-anthropic");
  expect(await pool.ownAccessToken(T)).toBe(T_TOKENS.access);
  expect(s.state.activeId("native-anthropic")).toBe(before);
});

test("an unknown id gets no token", async () => {
  const { pool } = await poolOver([]);
  expect(await pool.ownAccessToken("zzzzzzzzzzzz")).toBeNull();
});
