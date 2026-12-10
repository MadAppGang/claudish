/**
 * A `facts-mismatch` refusal in `state.json` (still appended by an older claudish that is running)
 * never blocks automatic switching here and is never reported: the follow state reads without it,
 * and the next write of `state.json`, whichever writes it, leaves it out. Other refusals stay.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const ENV_KEYS = [
  "HOME",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-retired-refusal-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { StateStore, claudeAccountNode } = await import("./state-store.js");

afterAll(() => {
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

let dir = "";
let path = "";
let lockPath = "";
beforeEach(() => {
  dir = mkdtempSync(join(scratch, "case-"));
  path = join(dir, "state.json");
  lockPath = join(dir, "state.lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const store = () => new StateStore({ path, lockPath });
const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";
const NOW = Date.UTC(2026, 11, 8, 15, 15);

const relogin = {
  at: NOW - 120_000,
  from: H,
  to: T,
  kind: "relogin-required",
  reason: "T needs a login",
};
const facts = {
  at: NOW,
  from: H,
  to: T,
  kind: "facts-mismatch",
  reason: "Claude Code at /x does not match what claudish relies on: item service.",
};

function seed(refusals: object[]): void {
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      providers: { "native-anthropic": { accounts: {}, followRefusals: refusals } },
    })
  );
}

function refusalsOnDisk(): Array<{ kind: string }> | undefined {
  return JSON.parse(readFileSync(path, "utf8")).providers["native-anthropic"].followRefusals;
}

test("the follow state reads without a facts-mismatch refusal: nothing blocks", () => {
  seed([facts]);
  const read = store().followSnapshot({ force: true });
  expect(read.readable).toBe(true);
  expect(read.followRefusals ?? []).toEqual([]);
});

test("an older refusal of another kind is still the one that blocks", () => {
  seed([relogin, facts]);
  const read = store().followSnapshot({ force: true });
  expect(read.followRefusals?.map((r) => r.kind)).toEqual(["relogin-required"]);
});

test("the next ownership write drops the facts-mismatch record and keeps the other", async () => {
  seed([relogin, facts]);
  await store().commitOwnership((doc) => {
    claudeAccountNode(doc, H).owner = "claude-code";
  });
  expect(refusalsOnDisk()?.map((r) => r.kind)).toEqual(["relogin-required"]);
});

test("the next usage write drops it too", async () => {
  seed([facts]);
  await store().markExhausted({ provider: "native-anthropic", id: H, label: "held" }, NOW + 60_000);
  expect(refusalsOnDisk()).toBeUndefined();
});

test("a follow write drops it", async () => {
  seed([facts]);
  await store().commitFollow((current) => current);
  expect(refusalsOnDisk()).toBeUndefined();
});
