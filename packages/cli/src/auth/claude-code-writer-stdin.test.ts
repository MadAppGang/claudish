/**
 * A writer that exits before it is given the line (or while its stdin is
 * closed) makes the pipe answer EPIPE. That is the write's failure, reported
 * to the caller, never an uncaught exception that ends the process before the
 * switch can record what happened.
 *
 * A shell that closes its stdin and keeps running stands in for `security -i`.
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

const { afterAll, expect, test } = await import("bun:test");
const { spawnItemWriterProcess } = await import("./claude-code-credentials.js");

afterAll(() => setKeychainTestDeps(null));

test("a write to a writer whose stdin is closed rejects, and nothing is thrown uncaught", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    // Alive, with its stdin closed: the pipe has no reader, so a write gets EPIPE.
    const writer = spawnItemWriterProcess(
      ["/bin/sh", "-c", "exec 0<&-; sleep 0.5"],
      { PATH: "/usr/bin:/bin" },
      () => {}
    );
    await Bun.sleep(100);
    // More than the pipe holds, so the write meets the closed end.
    await expect(writer.write(Buffer.alloc(256 * 1024, 0x61))).rejects.toThrow();
    writer.closeStdin();
    await Bun.sleep(100);
    expect(await writer.exited).toBe(0);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  expect(uncaught).toEqual([]);
});
