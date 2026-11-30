/**
 * The keychain-file backend's recheck before each `security` call: it holds
 * after `security` replaces the keychain file (a new inode on every write), and
 * still refuses a path that became a symlink or a hard link after the grant.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

// Nothing below may reach the real `security`: install a throwing seam before
// any module that could build a Keychain store is loaded.
const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, afterEach, describe, expect, test } = await import("bun:test");
const { linkSync, mkdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } = await import(
  "node:fs"
);
const { join } = await import("node:path");
const {
  ClaudeCodeItemTargetRefusedError,
  grantClaudeCodeItemAccess,
  readClaudeCodeItem,
  startItemWriter,
} = await import("./claude-code-credentials.js");
const { FakeClaudeCodeItem, claudeCodeItemFor } = await import("./claude-code-item.test-helper.js");

const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];

function fakeItem(knobs: { replacesFile?: boolean } = {}) {
  const fake = new FakeClaudeCodeItem({
    backend: "keychain-file",
    item: claudeCodeItemFor({ access: "sk-ant-oat-held", refresh: "sk-ant-ort-held" }),
    ...knobs,
  });
  fakes.push(fake);
  return fake;
}

function keychainFileOf(fake: InstanceType<typeof FakeClaudeCodeItem>): string {
  const file = fake.env.CLAUDISH_KEYCHAIN_FILE;
  if (!file) throw new Error("the fake has no keychain file");
  return file;
}

afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});

afterAll(() => {
  setKeychainTestDeps(null);
});

describe("keychain-file recheck", () => {
  test("a read through the same grant succeeds after security replaced the keychain file", async () => {
    const fake = fakeItem({ replacesFile: true });
    const file = keychainFileOf(fake);
    const grant = fake.grant("write");
    const before = statSync(file).ino;

    const next = claudeCodeItemFor({ access: "sk-ant-oat-next", refresh: "sk-ant-ort-next" });
    const writer = await startItemWriter(grant, grant.binding, next);
    await writer.send();
    expect(await writer.exited).toBe(0);
    expect(statSync(file).ino).not.toBe(before);

    const item = await readClaudeCodeItem(grant, grant.binding, 1_000);
    expect(item?.oauth?.accessToken).toBe("sk-ant-oat-next");

    // A second write through the same grant passes the write recheck too.
    const again = await startItemWriter(grant, grant.binding, next);
    await again.send();
    expect(await again.exited).toBe(0);
  });

  test("the recheck refuses a keychain file that became a symlink after the grant", async () => {
    const fake = fakeItem();
    const file = keychainFileOf(fake);
    const grant = fake.grant("read");
    const other = join(fake.configDir, "other.keychain-db");
    writeFileSync(other, "");
    unlinkSync(file);
    symlinkSync(other, file);

    await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
    expect(fake.calls).toHaveLength(0);
  });

  test("the recheck refuses a keychain file that gained a second name after the grant", async () => {
    const fake = fakeItem();
    const file = keychainFileOf(fake);
    const grant = fake.grant("write");
    const elsewhere = join(fake.root, "elsewhere");
    mkdirSync(elsewhere);
    linkSync(file, join(elsewhere, "copy.keychain-db"));

    await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
    const next = claudeCodeItemFor({ access: "sk-ant-oat-next", refresh: "sk-ant-ort-next" });
    await expect(startItemWriter(grant, grant.binding, next)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
    expect(fake.calls).toHaveLength(0);
  });
});

describe("keychain-file grant and HOME", () => {
  test("the keychain-file grant refuses when HOME is this user's home", () => {
    const fake = fakeItem();
    const deps = { ...fake.deps, realHome: () => fake.home };
    expect(() => grantClaudeCodeItemAccess(fake.env, "read", deps, fake.root)).toThrow(
      /HOME set to a scratch directory/
    );
  });

  test("the keychain-file grant is made when HOME is a scratch directory", () => {
    const fake = fakeItem();
    const realHome = join(fake.root, "real-home");
    mkdirSync(realHome);
    const deps = { ...fake.deps, realHome: () => realHome };
    expect(grantClaudeCodeItemAccess(fake.env, "read", deps, fake.root).binding.backend).toBe(
      "keychain-file"
    );
  });
});
