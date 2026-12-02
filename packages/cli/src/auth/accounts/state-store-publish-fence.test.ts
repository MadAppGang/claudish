/**
 * A state writer that lost `state.lock` while it prepared its file never
 * publishes it: the lock is checked again once the temporary file is written,
 * immediately before the rename, so a successor's commit is never replaced by
 * an older copy.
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

const { afterAll, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { OwnershipNotPersistedError, StateStore, claudeAccountNode } = await import(
  "./state-store.js"
);

const dir = mkdtempSync(join(tmpdir(), "claudish-state-fence-"));
afterAll(() => {
  setKeychainTestDeps(null);
  rmSync(dir, { recursive: true, force: true });
});

test("an ownership commit whose lock was taken over while it wrote does not land", async () => {
  const path = join(dir, "state.json");
  const lockPath = join(dir, "state.lock");
  const before = `${JSON.stringify({ version: 1, providers: {} })}\n`;
  writeFileSync(path, before);
  let calls = 0;
  const state = new StateStore({
    path,
    lockPath,
    // The second clock read is the commit's own, after it took the lock: by
    // then a successor has taken `state.lock` over.
    now: () => {
      calls += 1;
      if (calls === 2) rmSync(lockPath, { force: true });
      return Date.now();
    },
  });

  await expect(
    state.commitOwnership(
      (doc) => {
        claudeAccountNode(doc, "aaaaaaaaaaaa").owner = "claudish";
      },
      { deadline: Date.now() + 5_000 }
    )
  ).rejects.toBeInstanceOf(OwnershipNotPersistedError);
  expect(readFileSync(path, "utf8")).toBe(before);
});
