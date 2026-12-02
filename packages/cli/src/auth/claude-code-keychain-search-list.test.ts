/**
 * A keychain file is reached only while the user's Keychain search list, as
 * `security` sees it under the grant's environment, is empty: `security` falls
 * back to that list when it cannot open the named file, and an empty list can
 * reach no other item.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, afterEach, expect, test } = await import("bun:test");
const {
  ClaudeCodeItemTargetRefusedError,
  readClaudeCodeItem,
  readClaudeCodeItemCreated,
  startItemWriter,
} = await import("./claude-code-credentials.js");
const { FakeClaudeCodeItem, claudeCodeItemFor } = await import("./claude-code-item.test-helper.js");

const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const HELD = claudeCodeItemFor({ access: "sk-ant-oat-held", refresh: "sk-ant-ort-held" });
const NEXT = claudeCodeItemFor({ access: "sk-ant-oat-next", refresh: "sk-ant-ort-next" });
const LOGIN = "/Users/someone/Library/Keychains/login.keychain-db";

function fakeItem(searchList: string[] = []) {
  const fake = new FakeClaudeCodeItem({ backend: "keychain-file", item: HELD, searchList });
  fakes.push(fake);
  return fake;
}

test("an empty search list is checked, and the item is read", async () => {
  const fake = fakeItem();
  const grant = fake.grant("read");

  expect((await readClaudeCodeItem(grant, grant.binding, 1_000))?.item).toEqual(HELD);
  expect(fake.searchListReads).toBeGreaterThan(0);
});

test("a search list that names a keychain refuses every read, before it runs", async () => {
  const fake = fakeItem([LOGIN]);
  const grant = fake.grant("write");

  await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
    ClaudeCodeItemTargetRefusedError
  );
  await expect(readClaudeCodeItemCreated(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
    ClaudeCodeItemTargetRefusedError
  );
  expect(fake.calls).toEqual([]);
});

test("a search list that names a keychain refuses the writer's start", async () => {
  const fake = fakeItem([LOGIN]);
  const grant = fake.grant("write");

  await expect(startItemWriter(grant, grant.binding, NEXT)).rejects.toBeInstanceOf(
    ClaudeCodeItemTargetRefusedError
  );
  expect(fake.calls).toEqual([]);
});

test("a search list that names a keychain by the send refuses the line", async () => {
  const fake = fakeItem();
  const grant = fake.grant("write");
  const writer = await startItemWriter(grant, grant.binding, NEXT);
  fake.knobs.searchList = [LOGIN];

  await expect(writer.send()).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
  expect(fake.calls.filter((call) => call.op === "add-generic-password")).toEqual([]);
  expect(fake.item()).toEqual(HELD);
});
