import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// A scripted exit with `exitGateFile` is ordered by the test and not by a delay: the child
// stays alive after its turn's end record until the file exists, then exits with the scripted
// code. Code 3 tells the scripted exit from the safety exit (0) of CONTRACT_FAKE_MAX_MS.
test("a scripted turn with exitGateFile exits only once the gate file exists", async () => {
  const root = join(dir, "exit-gate");
  const home = join(root, "home");
  const config = join(root, "config");
  mkdirSync(home, { recursive: true });
  mkdirSync(config);
  const gate = join(root, "gate");
  const session = "11111111-2222-4333-8444-555555555555";
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      FAKE_CHILD,
      "--model",
      "fake-scripted",
      "--session-id",
      session,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: root,
        CLAUDE_CONFIG_DIR: config,
        CONTRACT_FAKE_MAX_MS: "60000",
        FAKE_INITIAL_PROMPT: "Reply with the first answer.",
        FAKE_SCRIPT: JSON.stringify([
          { say: "ANS-ONE", exitAfter: 3, exitDelayMs: 20, exitGateFile: gate },
        ]),
      },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    }
  );
  const turnEnded = (): boolean => {
    try {
      return (readdirSync(config, { recursive: true }) as string[])
        .filter((f) => f.endsWith(`${session}.jsonl`))
        .some((f) => readFileSync(join(config, f), "utf8").includes('"turn_duration"'));
    } catch {
      return false;
    }
  };
  try {
    const deadline = Date.now() + 10_000;
    while (!turnEnded() && proc.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
    expect(turnEnded()).toBe(true);
    // Without a gate the exit follows the end record by exitDelayMs (20 ms) and the 30 ms of
    // the fake's own quit: 600 ms is twelve times that.
    await Bun.sleep(600);
    expect(proc.exitCode).toBeNull();
    writeFileSync(gate, "");
    const code = await Promise.race([proc.exited, Bun.sleep(10_000).then(() => "still running")]);
    expect(code).toBe(3);
  } finally {
    proc.kill();
    await proc.exited;
  }
});
