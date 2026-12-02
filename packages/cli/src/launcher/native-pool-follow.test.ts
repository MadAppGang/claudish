/**
 * Automatic follow writes Claude Code's login item unattended, so only an
 * interactive launch may start it; print mode (`-p`) signs from the pool and
 * never follows.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { followPermittedFor } = await import("./claude-launch.js");
type Config = import("../types.js").ClaudishConfig;

const config = (fields: Partial<Config>): Config => fields as Config;

test("an interactive launch may follow", () => {
  expect(followPermittedFor(config({ interactive: true }))).toBe(true);
});

test("print mode never follows", () => {
  expect(followPermittedFor(config({ interactive: true, _hasPrintFlag: true }))).toBe(false);
  expect(followPermittedFor(config({ interactive: false, _hasPrintFlag: true }))).toBe(false);
});

test("a single-shot prompt never follows", () => {
  expect(followPermittedFor(config({ interactive: false }))).toBe(false);
});
