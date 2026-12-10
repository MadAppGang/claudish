/**
 * A usage read whose `fetch` throws at once (no network, a blocked host) is
 * not fatal: the reader answers "the connection failed" and the row is shown
 * as unavailable, so the selector and the auto-switch screen still open.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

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
const { fetchClaudeUsage } = await import("../../auth/claude-oauth.js");
const { readClaudeUsages } = await import("./claude-usage-read.js");
type Sources = Parameters<typeof readClaudeUsages>[0];

afterAll(() => setKeychainTestDeps(null));

/** Throws synchronously, before any promise exists, as a network guard does. */
function throwingFetch(): never {
  throw new Error("Network is disabled");
}

test("fetchClaudeUsage answers a failed connection when fetch throws at once", async () => {
  const read = await fetchClaudeUsage("sk-ant-oat-test", { fetch: throwingFetch });
  expect(read).toEqual({ ok: false, reason: "the connection failed" });
});

test("every row is unavailable, and nothing rejects, when each read's fetch throws at once", async () => {
  const rows: Sources["rows"] = ["account00001", "account00002"].map((id) => ({
    ref: { provider: "native-anthropic" as const, id, label: id },
    record: { id, identity: { accountUuid: `${id}-uuid` } },
    holder: { kind: "claudish" as const },
  }));
  const recorded: string[] = [];
  const read = await readClaudeUsages({
    rows,
    ownToken: async () => "sk-ant-oat-test",
    itemLogin: async () => null,
    fetchUsage: (token) => fetchClaudeUsage(token, { fetch: throwingFetch }),
    record: async (ref) => {
      recorded.push(ref.id);
    },
  });
  for (const id of ["account00001", "account00002"]) {
    expect(read.get(id)).toEqual({ kind: "unavailable", reason: "the connection failed" });
  }
  expect(recorded).toEqual([]);
});
