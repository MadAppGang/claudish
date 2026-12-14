/**
 * `runTeardown` runs the removal of a test's directories whatever the steps before it did,
 * and reports the first failure, not the last.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTeardown } from "./teardown.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "run-teardown-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const removeDir = (): void => rmSync(dir, { recursive: true, force: true });

describe("runTeardown", () => {
  test("a step that throws does not skip the removal after it, and its error is thrown", async () => {
    const failure = new Error("process table unavailable");
    await expect(
      runTeardown(() => {
        throw failure;
      }, removeDir)
    ).rejects.toBe(failure);
    expect(existsSync(dir)).toBe(false);
  });

  test("a step that rejects does not skip the removal after it, and its error is thrown", async () => {
    const failure = new Error("the child did not close");
    await expect(runTeardown(() => Promise.reject(failure), removeDir)).rejects.toBe(failure);
    expect(existsSync(dir)).toBe(false);
  });

  test("the first of two failures is the one thrown, and the step between them runs", async () => {
    const first = new Error("first");
    await expect(
      runTeardown(
        () => Promise.reject(first),
        removeDir,
        () => {
          throw new Error("second");
        }
      )
    ).rejects.toBe(first);
    expect(existsSync(dir)).toBe(false);
  });

  test("steps run one at a time in the order given, each awaited before the next", async () => {
    const order: string[] = [];
    await runTeardown(
      async () => {
        await Bun.sleep(20);
        order.push("slow");
      },
      () => {
        order.push("removal");
        removeDir();
      }
    );
    expect(order).toEqual(["slow", "removal"]);
    expect(existsSync(dir)).toBe(false);
  });

  test("no steps and steps that all pass resolve", async () => {
    await runTeardown();
    await runTeardown(removeDir);
    expect(existsSync(dir)).toBe(false);
  });
});
