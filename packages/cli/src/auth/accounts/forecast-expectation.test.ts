import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXPECTED_NEXT_MAX_AGE_MS,
  expectedNextPath,
  readExpectedNext,
  writeExpectedNext,
} from "./forecast-expectation.js";
import { StateStore } from "./state-store.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "forecast-expectation-"));
  dirs.push(dir);
  return { CLAUDISH_ACCOUNTS_DIR: dir };
}

describe("the forecast's expected next account", () => {
  test("reads back what was written while it is fresh", () => {
    const env = scratch();
    writeExpectedNext(env, { at: NOW - 60_000, from: A, next: B });
    expect(readExpectedNext(env, NOW)).toEqual({ at: NOW - 60_000, from: A, next: B });
  });

  test("a forecast that expected no switch reads back as null", () => {
    const env = scratch();
    writeExpectedNext(env, { at: NOW, from: A, next: null });
    expect(readExpectedNext(env, NOW)?.next).toBeNull();
  });

  test("an old forecast says nothing", () => {
    const env = scratch();
    writeExpectedNext(env, { at: NOW - EXPECTED_NEXT_MAX_AGE_MS - 1, from: A, next: B });
    expect(readExpectedNext(env, NOW)).toBeUndefined();
  });

  test("only pool account ids are written or read back", () => {
    const env = scratch();
    writeExpectedNext(env, { at: NOW, from: A, next: "not an account id" });
    expect(readExpectedNext(env, NOW)).toBeUndefined();
    writeFileSync(
      expectedNextPath(env),
      JSON.stringify({ version: 1, at: NOW, from: A, next: "x y" })
    );
    expect(readExpectedNext(env, NOW)).toBeUndefined();
  });

  test("state.json's lastFollow carries expected, and drops one that is not an account id", () => {
    const env = scratch();
    const path = join(env.CLAUDISH_ACCOUNTS_DIR as string, "state.json");
    const write = (expected: unknown) =>
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          providers: {
            "native-anthropic": {
              lastFollow: { at: NOW, from: A, to: B, outcome: "switched", expected },
            },
          },
        })
      );
    const read = () =>
      new StateStore({ path, lockPath: `${path}.lock` }).followSnapshot({ force: true }).lastFollow;
    write(A);
    expect(read()?.expected).toBe(A);
    write(null);
    expect(read()?.expected).toBeNull();
    write("<script>");
    expect(read()?.expected).toBeUndefined();
  });
});
