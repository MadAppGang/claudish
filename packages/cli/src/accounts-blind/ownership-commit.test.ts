import { setKeychainTestDeps } from "../providers/keychain.js";
setKeychainTestDeps({
  run() {
    throw new Error("unexpected keychain run");
  },
  runAsync() {
    throw new Error("unexpected async keychain run");
  },
  spawnAsync() {
    throw new Error("unexpected keychain spawn");
  },
});
const { installScratch } = await import("./scratch.js");
installScratch();
const { afterAll, expect, test } = await import("bun:test");
afterAll(() => setKeychainTestDeps(null));
const { StateStore, OwnershipNotPersistedError, OwnershipConflictError } = await import(
  "../auth/accounts/state-store.js"
);
const { join } = await import("node:path");
const { mkdtempSync, readFileSync, writeFileSync, renameSync } = await import("node:fs");
test.each(["deadline", "held lock", "lost fence", "conflict", "corrupt native state"])(
  "REQ-25: %s refuses the commit without changing the file",
  async (kind) => {
    const dir = mkdtempSync(join(process.env.CLAUDISH_ACCOUNTS_DIR!, "commit-"));
    const path = join(dir, "state.json");
    const lockPath = join(dir, "state.lock");
    const state = new StateStore({ path, lockPath });
    let lockBytes: Buffer | undefined;
    await state.commitOwnership((doc) => {
      doc.before = true;
      lockBytes = readFileSync(lockPath);
    });
    if (kind === "corrupt native state") writeFileSync(path, '{"native-anthropic":');
    if (kind === "held lock") writeFileSync(lockPath, lockBytes!);
    const before = readFileSync(path);
    const op = state.commitOwnership(
      (doc) => {
        doc.before = false;
        if (kind === "conflict") throw new OwnershipConflictError("owner changed");
        if (kind === "lost fence") {
          renameSync(lockPath, lockPath + ".old");
          writeFileSync(lockPath, "another owner");
        }
      },
      kind === "deadline" ? { deadline: Date.now() - 1 } : {}
    );
    await expect(op).rejects.toBeInstanceOf(
      kind === "conflict" ? OwnershipConflictError : OwnershipNotPersistedError
    );
    expect(readFileSync(path)).toEqual(before);
  }
);
test("REQ-25: a lock path with a missing parent cannot commit", async () => {
  const dir = mkdtempSync(join(process.env.CLAUDISH_ACCOUNTS_DIR!, "io-"));
  const path = join(dir, "state.json");
  const initial = new StateStore({ path, lockPath: join(dir, "initial.lock") });
  await initial.commitOwnership((doc) => {
    doc.preserved = true;
  });
  const bytes = readFileSync(path);
  const blocker = join(dir, "not-a-directory");
  writeFileSync(blocker, "");
  const state = new StateStore({ path, lockPath: join(blocker, "lock") });
  await expect(
    state.commitOwnership((doc) => {
      doc.preserved = false;
    })
  ).rejects.toBeInstanceOf(OwnershipNotPersistedError);
  expect(readFileSync(path)).toEqual(bytes);
});
