/**
 * The follow fields of `state.json` (`follow`, `lastFollow`, `followSuspended`
 * under `providers["native-anthropic"]`) change only through
 * `StateStore.commitFollow`, a compare-and-set under `state.lock`: two
 * processes racing for the claim leave exactly one claim on disk.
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
const scratch = mkdtempSync(join(tmpdir(), "claudish-state-follow-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";

const { FollowConflictError, FollowNotPersistedError, StateStore, claudeAccountNode } =
  await import("./state-store.js");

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
const claim = (id: string, pid: number) => ({
  id,
  from: H,
  to: T,
  item: "0123456789abcdef",
  pid,
  lstart: "Mon Dec  1 00:00:00 2026",
  startedAt: Date.now(),
});

function onDisk(): Record<string, unknown> {
  const doc = JSON.parse(readFileSync(path, "utf8"));
  return doc.providers["native-anthropic"];
}

test("commitFollow writes the three fields, and another store reads them back", async () => {
  await store().commitFollow(() => ({
    follow: claim("c1", 101),
    lastFollow: { at: 1, from: H, to: T, outcome: "switched" },
    followSuspended: { at: 2, reason: "the item was created" },
  }));
  const read = store().followSnapshot({ force: true });
  expect(read.readable).toBe(true);
  expect(read.follow?.id).toBe("c1");
  expect(read.lastFollow?.outcome).toBe("switched");
  expect(read.followSuspended?.reason).toBe("the item was created");
  expect(onDisk().follow).toMatchObject({ id: "c1", pid: 101 });
});

test("a field returned absent is removed from the file", async () => {
  await store().commitFollow(() => ({ follow: claim("c1", 101) }));
  await store().commitFollow((current) => {
    const { follow: _done, ...rest } = current;
    return rest;
  });
  expect(onDisk().follow).toBeUndefined();
});

test("two stores racing for the claim: one wins, the other gets a conflict", async () => {
  const take = (id: string, pid: number) =>
    store().commitFollow((current) => {
      if (current.follow) throw new FollowConflictError("another follow is running");
      return { ...current, follow: claim(id, pid) };
    });
  const results = await Promise.allSettled([take("a", 1), take("b", 2), take("c", 3)]);
  const won = results.filter((r) => r.status === "fulfilled");
  const lost = results.filter((r) => r.status === "rejected");
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(2);
  for (const r of lost) {
    expect((r as PromiseRejectedResult).reason).toBeInstanceOf(FollowConflictError);
  }
  const winner = ["a", "b", "c"][results.findIndex((r) => r.status === "fulfilled")];
  expect(store().followSnapshot({ force: true }).follow?.id).toBe(winner);
});

test("commitFollow keeps the owners and the journal; an overlay write keeps the follow fields", async () => {
  const s = store();
  await s.commitOwnership((doc) => {
    claudeAccountNode(doc, H).owner = "claude-code";
    doc.handoff = { id: "journal" };
  });
  await s.commitFollow(() => ({ follow: claim("c1", 101) }));
  await s.markExhausted(
    { provider: "native-anthropic", id: H, label: "held" },
    Date.now() + 60_000
  );
  const doc = JSON.parse(readFileSync(path, "utf8"));
  expect(doc.handoff).toEqual({ id: "journal" });
  expect(doc.providers["native-anthropic"].accounts[H].owner).toBe("claude-code");
  expect(doc.providers["native-anthropic"].accounts[H].exhaustedUntil).toBeGreaterThan(Date.now());
  expect(doc.providers["native-anthropic"].follow.id).toBe("c1");
});

test("a corrupt state.json is never overwritten by a follow commit", async () => {
  writeFileSync(path, "{ not json native-anthropic");
  await expect(store().commitFollow(() => ({ follow: claim("c1", 1) }))).rejects.toBeInstanceOf(
    FollowNotPersistedError
  );
  expect(readFileSync(path, "utf8")).toBe("{ not json native-anthropic");
  expect(store().followSnapshot({ force: true }).readable).toBe(false);
});

test("malformed follow fields read as absent", () => {
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      providers: {
        "native-anthropic": {
          accounts: {},
          follow: { id: 3 },
          lastFollow: { at: "x" },
          followSuspended: "yes",
        },
      },
    })
  );
  const read = store().followSnapshot({ force: true });
  expect(read).toEqual({ readable: true });
});
