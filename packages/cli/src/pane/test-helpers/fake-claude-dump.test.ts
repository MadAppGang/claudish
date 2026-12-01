import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_CHILD = join(import.meta.dir, "fake-interactive-child.ts");
const dir = mkdtempSync(join(tmpdir(), "fake-claude-dump-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Tests wait for the dump with existsSync and then parse it at once. A dump written in place is
// visible while still empty, and such a read failed with "JSON Parse error: Unexpected EOF".
// A read-only file at the dump path tells the two writes apart: writing it in place fails,
// while a rename of a finished file over it succeeds.
test("the fake Claude replaces its env dump by rename, so a reader never sees a partial file", async () => {
  const home = join(dir, "home");
  mkdirSync(home);
  const dump = join(dir, "claude-env.json");
  writeFileSync(dump, "old");
  chmodSync(dump, 0o444);
  const proc = Bun.spawn([process.execPath, "--no-env-file", FAKE_CHILD, "--fake-as-claude"], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: dir, FAKE_CLAUDE_DUMP: dump },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    const deadline = Date.now() + 10_000;
    let text = readFileSync(dump, "utf8");
    while (text === "old" && proc.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(20);
      text = readFileSync(dump, "utf8");
    }
    expect(text).not.toBe("old");
    const parsed = JSON.parse(text) as { env: Record<string, string> };
    expect(parsed.env.FAKE_CLAUDE_DUMP).toBe(dump);
  } finally {
    proc.kill();
    await proc.exited;
  }
});
