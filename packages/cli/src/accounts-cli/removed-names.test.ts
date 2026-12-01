/**
 * `claudish account`, `claudish logout` and `claudish quota` were replaced by
 * the account verbs with no alias. No message, help text or document may name
 * them: a user who runs a printed command must reach a command that exists.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { readdirSync, readFileSync, statSync } = await import("node:fs");
const { join, relative } = await import("node:path");

afterAll(() => {
  setKeychainTestDeps(null);
});

const PACKAGE = join(import.meta.dir, "..", "..");
const ROOTS = [join(PACKAGE, "src"), join(PACKAGE, "..", "..", "docs")];
const REMOVED = [/claudish account /, /claudish logout/, /claudish quota/];
const SELF = relative(PACKAGE, import.meta.path);

/** Captured terminal screens from earlier releases are test data, not messages. */
function isRecording(path: string): boolean {
  return path.includes("/test-fixtures/") || path.includes("/fixtures/");
}

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(ts|tsx|md|mdx)$/.test(name)) yield path;
  }
}

test("no source file or document names a removed command", () => {
  const hits: string[] = [];
  for (const root of ROOTS) {
    for (const path of files(root)) {
      const shown = relative(PACKAGE, path);
      if (shown === SELF || isRecording(path)) continue;
      const lines = readFileSync(path, "latin1").split("\n");
      lines.forEach((line, i) => {
        if (REMOVED.some((re) => re.test(line))) hits.push(`${shown}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  expect(hits).toEqual([]);
});

/**
 * A command built as an argv array (`["account", "add", "codex"]`) names the
 * removed word as an array's first string, on one line or across several.
 */
const REMOVED_ARGV = /\[\s*["'](?:account|logout|quota)["']\s*,/g;

test("no argv array starts with a removed command word", () => {
  const hits: string[] = [];
  for (const root of ROOTS) {
    for (const path of files(root)) {
      const shown = relative(PACKAGE, path);
      // Tests may list the removed words to assert they are gone.
      if (isRecording(path) || !/\.tsx?$/.test(path) || /\.test\.tsx?$/.test(path)) continue;
      const text = readFileSync(path, "latin1");
      for (const match of text.matchAll(REMOVED_ARGV)) {
        const line = text.slice(0, match.index).split("\n").length;
        hits.push(`${shown}:${line}: ${match[0].replace(/\s+/g, " ")}`);
      }
    }
  }
  expect(hits).toEqual([]);
});
