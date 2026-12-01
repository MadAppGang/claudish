import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_TEST_SLOTS,
  TEST_SLOTS_ENV,
  TEST_SLOT_DIR_ENV,
  TEST_SLOT_HELD_ENV,
  acquireSlot,
  slotCount,
  slotDir,
  takeTestSlot,
  tryAcquireSlot,
} from "./test-slots";

const root = mkdtempSync(join(tmpdir(), "test-slots-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => mkdtempSync(join(root, `d${n++}-`));
const me = (cwd = "/work/tree-a") => ({
  pid: process.pid,
  startedAt: new Date().toISOString(),
  cwd,
  command: "bun test",
});

describe("slotCount", () => {
  test(`defaults to ${DEFAULT_TEST_SLOTS} when ${TEST_SLOTS_ENV} is unset`, () => {
    expect(slotCount({})).toBe(DEFAULT_TEST_SLOTS);
    expect(DEFAULT_TEST_SLOTS).toBe(2);
  });

  test("reads a whole number of 1 or more", () => {
    expect(slotCount({ [TEST_SLOTS_ENV]: "1" })).toBe(1);
    expect(slotCount({ [TEST_SLOTS_ENV]: "5" })).toBe(5);
  });

  test("refuses anything else, naming the variable and the value", () => {
    for (const bad of ["0", "-1", "1.5", "two", "", " 2"]) {
      expect(() => slotCount({ [TEST_SLOTS_ENV]: bad })).toThrow(
        `${TEST_SLOTS_ENV} must be a whole number of 1 or more, not "${bad}"`
      );
    }
  });
});

describe("slotDir", () => {
  test(`${TEST_SLOT_DIR_ENV} overrides the shared directory`, () => {
    expect(slotDir({ [TEST_SLOT_DIR_ENV]: "/x/slots" })).toBe("/x/slots");
  });

  test("the default is one directory under the user's home, not under HOME or TMPDIR", () => {
    const a = slotDir({ HOME: "/a", TMPDIR: "/ta" });
    const b = slotDir({ HOME: "/b", TMPDIR: "/tb" });
    expect(a).toBe(b);
    expect(a.endsWith(join(".claudish", "test-slots"))).toBe(true);
  });
});

describe("the slots", () => {
  test("two runs hold a slot at once when there are 2", () => {
    const dir = freshDir();
    const a = tryAcquireSlot(2, dir, me());
    const b = tryAcquireSlot(2, dir, me());
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(tryAcquireSlot(2, dir, me())).toBeNull();
    a?.release();
    b?.release();
  });

  test("a third run waits, saying who holds the slots, and takes one as soon as it is free", async () => {
    const dir = freshDir();
    const a = tryAcquireSlot(2, dir, me("/work/tree-a"));
    const b = tryAcquireSlot(2, dir, me("/work/tree-b"));
    const lines: string[] = [];
    let got = false;
    const waiting = acquireSlot({
      slots: 2,
      dir,
      holder: me("/work/tree-c"),
      pollMs: 5,
      noticeMs: 40,
      log: (line) => lines.push(line),
    }).then((slot) => {
      got = true;
      return slot;
    });
    await Bun.sleep(110);
    expect(got).toBe(false);
    expect(lines[0]).toContain("waiting for a free test slot (2 of 2 held");
    expect(lines[0]).toContain(`pid ${process.pid} in /work/tree-a`);
    expect(lines[0]).toContain(`pid ${process.pid} in /work/tree-b`);
    expect(lines.filter((l) => l.includes("still waiting")).length).toBeGreaterThanOrEqual(1);
    b?.release();
    const slot = await waiting;
    expect(lines.at(-1)).toContain("took test slot");
    // the freed slot is the one taken: nothing is left over
    expect(tryAcquireSlot(2, dir, me())).toBeNull();
    slot.release();
    a?.release();
  });

  test("a run that finds a free slot prints nothing", async () => {
    const lines: string[] = [];
    const slot = await acquireSlot({
      slots: 1,
      dir: freshDir(),
      holder: me(),
      log: (l) => lines.push(l),
    });
    expect(lines).toEqual([]);
    slot.release();
  });

  test("a slot file left by a process that no longer exists is taken over", () => {
    const dir = freshDir();
    // what a crashed run leaves behind: its record, and no process holding the file
    writeFileSync(
      join(dir, "slot-1.lock"),
      JSON.stringify({ pid: 999_999, startedAt: "x", cwd: "/gone", command: "bun test" })
    );
    const slot = tryAcquireSlot(1, dir, me());
    expect(slot).not.toBeNull();
    slot?.release();
  });

  test("release is idempotent and frees the slot", () => {
    const dir = freshDir();
    const a = tryAcquireSlot(1, dir, me());
    a?.release();
    a?.release();
    const b = tryAcquireSlot(1, dir, me());
    expect(b).not.toBeNull();
    b?.release();
  });

  test("a process that holds a slot and exits without releasing it frees it", async () => {
    const dir = freshDir();
    const script = join(dir, "holder.ts");
    writeFileSync(
      script,
      `import { tryAcquireSlot } from ${JSON.stringify(join(import.meta.dir, "test-slots.ts"))};
const slot = tryAcquireSlot(1, ${JSON.stringify(dir)}, { pid: process.pid, startedAt: "", cwd: "/child", command: "child" });
console.log(slot ? "held" : "busy");
for await (const _ of Bun.stdin.stream()) {}
`
    );
    const child = Bun.spawn([process.execPath, "--no-env-file", script], {
      env: { ...process.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first.trim()).toBe("held");
    expect(tryAcquireSlot(1, dir, me())).toBeNull();
    child.stdin.end();
    expect(await child.exited).toBe(0);
    const slot = tryAcquireSlot(1, dir, me());
    expect(slot).not.toBeNull();
    slot?.release();
  }, 10_000);
});

describe("takeTestSlot", () => {
  test("takes a slot and marks the environment its children inherit", async () => {
    const env: Record<string, string | undefined> = {
      [TEST_SLOTS_ENV]: "1",
      [TEST_SLOT_DIR_ENV]: freshDir(),
    };
    const slot = await takeTestSlot(env, () => {});
    expect(slot).not.toBeNull();
    expect(env[TEST_SLOT_HELD_ENV]).toBe("1");
    slot?.release();
  });

  test("a run under one that holds a slot takes none, so nested runs never deadlock", async () => {
    const dir = freshDir();
    const outer = tryAcquireSlot(1, dir, me());
    const env = {
      [TEST_SLOTS_ENV]: "1",
      [TEST_SLOT_DIR_ENV]: dir,
      [TEST_SLOT_HELD_ENV]: "1",
    };
    expect(await takeTestSlot(env, () => {})).toBeNull();
    outer?.release();
  });

  test("an invalid slot count is refused before any slot is taken", async () => {
    const env = { [TEST_SLOTS_ENV]: "0", [TEST_SLOT_DIR_ENV]: freshDir() };
    await expect(takeTestSlot(env, () => {})).rejects.toThrow(TEST_SLOTS_ENV);
  });

  test("a slot directory it cannot use runs the tests with no slot, and says so", async () => {
    const file = join(freshDir(), "not-a-dir");
    writeFileSync(file, "");
    const lines: string[] = [];
    const env: Record<string, string | undefined> = { [TEST_SLOT_DIR_ENV]: file };
    expect(await takeTestSlot(env, (l) => lines.push(l))).toBeNull();
    expect(lines.join("\n")).toContain("no test slot taken: ");
    expect(env[TEST_SLOT_HELD_ENV]).toBeUndefined();
  });
});
