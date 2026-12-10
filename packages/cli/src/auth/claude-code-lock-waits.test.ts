/**
 * Claude Code's three lock directories under ordinary contention: each later lock gets a real
 * wait, a folder nobody renewed for its stale time is replaced as Claude Code replaces it, a fresh
 * one is never removed, and claudish removes only the folders it made, still the same folders, at
 * any age.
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
const { existsSync, lstatSync, mkdirSync, rmdirSync, utimesSync } = await import("node:fs");
const {
  CLAUDE_CODE_FIRST_LOCK_WAIT_MS,
  CLAUDE_CODE_LATER_LOCK_WAIT_MS,
  ClaudeCodeLockHeldError,
  withClaudeCodeLocks,
} = await import("./claude-code-credentials.js");
const { CLAUDE_CODE_LOCK_STALE_MS, claudeCodeLockPaths } = await import("./claude-code-facts.js");
const { FakeClaudeCodeItem } = await import("./claude-code-item.test-helper.js");

const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

function setup() {
  const fake = new FakeClaudeCodeItem({ backend: "keychain-file" });
  fakes.push(fake);
  const grant = fake.grant("read");
  const paths = claudeCodeLockPaths(grant.binding.configDir);
  return { fake, grant, paths };
}

const waits = {
  firstWaitMs: CLAUDE_CODE_FIRST_LOCK_WAIT_MS,
  laterWaitMs: CLAUDE_CODE_LATER_LOCK_WAIT_MS,
};

/** A folder made `ageMs` ago on the wall clock, as Claude Code leaves one it stopped renewing. */
function folderAged(path: string, ageMs: number): void {
  mkdirSync(path);
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(path, at, at);
}

test("a later lock another session frees after 2 s is taken, not refused", async () => {
  const { fake, grant, paths } = setup();
  const writeLock = paths[2];
  mkdirSync(writeLock);
  const start = fake.clock;
  const sleep = fake.deps.sleep;
  (fake.deps as { sleep: (ms: number) => Promise<void> }).sleep = async (ms) => {
    await sleep(ms);
    if (fake.clock - start >= 2_000 && existsSync(writeLock)) rmdirSync(writeLock);
  };
  let ran = false;
  await withClaudeCodeLocks(grant, grant.binding, waits, async () => {
    ran = true;
  });
  expect(ran).toBe(true);
  expect(CLAUDE_CODE_LATER_LOCK_WAIT_MS).toBeGreaterThan(2_000);
});

test("a folder nobody renewed for its stale time is replaced", async () => {
  for (const i of [0, 1, 2] as const) {
    const { grant, paths } = setup();
    const path = paths[i];
    folderAged(path, CLAUDE_CODE_LOCK_STALE_MS[i] + 5_000);
    let ran = false;
    await withClaudeCodeLocks(
      grant,
      grant.binding,
      { firstWaitMs: 0, laterWaitMs: 0 },
      async () => {
        ran = true;
        // claudish's own folder now stands at the path: a fresh one, not the aged one. The age,
        // not the inode, tells them apart: Linux hands a freed inode straight back.
        expect(Date.now() - lstatSync(path).mtimeMs).toBeLessThan(CLAUDE_CODE_LOCK_STALE_MS[i]);
      }
    );
    expect(ran).toBe(true);
    expect(existsSync(path)).toBe(false);
  }
});

test("a folder younger than its stale time is never removed", async () => {
  const { grant, paths } = setup();
  const writeLock = paths[2];
  folderAged(writeLock, CLAUDE_CODE_LOCK_STALE_MS[2] - 5_000);
  const before = lstatSync(writeLock).ino;
  await expect(
    withClaudeCodeLocks(grant, grant.binding, { firstWaitMs: 0, laterWaitMs: 0 }, async () => {})
  ).rejects.toBeInstanceOf(ClaudeCodeLockHeldError);
  expect(lstatSync(writeLock).ino).toBe(before);
  // What claudish took before the refusal is released.
  expect(existsSync(paths[0])).toBe(false);
  expect(existsSync(paths[1])).toBe(false);
});

test("a switch slower than 10 s releases its own folders", async () => {
  const { fake, grant, paths } = setup();
  await withClaudeCodeLocks(grant, grant.binding, waits, async () => {
    fake.clock += 12_000;
  });
  for (const path of paths) expect(existsSync(path)).toBe(false);
});

test("a folder another writer replaced at the same path is left in place", async () => {
  const { grant, paths } = setup();
  const writeLock = paths[2];
  let replaced = 0;
  await withClaudeCodeLocks(grant, grant.binding, waits, async () => {
    // Claude Code took the write lock over and made its own at the same path.
    rmdirSync(writeLock);
    mkdirSync(writeLock);
    replaced = lstatSync(writeLock).ino;
  });
  expect(existsSync(writeLock)).toBe(true);
  expect(lstatSync(writeLock).ino).toBe(replaced);
  expect(existsSync(paths[0])).toBe(false);
  expect(existsSync(paths[1])).toBe(false);
});
