import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountRow, LiveRefresh } from "./backend.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-login-ends-"));
const keys = ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"] as const;
const previous = keys.map((key) => process.env[key]);
for (const key of keys) {
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected Keychain access");
}
setKeychainTestDeps({
  platform: () => "darwin",
  run: forbidden,
  runAsync: forbidden,
  spawnAsync: forbidden,
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [index, key] of keys.entries()) {
    const value = previous[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { autoSwitchSourceFor } = await import("./select.js");
const { GOLDEN_NOW: now, eightAccountView } = await import("../allowance-panel/test-views.js");

const ids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];
const at = now + 86_400_000;

function row(id: string, extra: Partial<AccountRow> = {}): AccountRow {
  return { id, label: id, enabled: true, table: { account: id, windows: [] }, ...extra };
}

function sourceFor(...frames: AccountRow[][]) {
  const seed = eightAccountView();
  const view = { ...seed, accounts: seed.accounts.slice(0, ids.length) };
  const source = autoSwitchSourceFor({
    intervalMs: 60_000,
    refresh: async (): Promise<LiveRefresh> => {
      const rows = frames.shift();
      if (!rows) throw new Error("unexpected refresh");
      return {
        kind: "rows",
        rows,
        follow: "on",
        events: [],
        panel: { kind: "view", ids, view, computedAt: now },
      };
    },
    drain: () => [],
    settle: async () => {},
    switching: () => false,
  });
  return async () => {
    const result = await source.refresh();
    if (result.kind !== "frame" || !result.frame.view) throw new Error("expected a view frame");
    return { ...result.frame, view: result.frame.view };
  };
}

test("each refresh matches end times by panel ID, offers rejected logins, and drops cleared times", async () => {
  const [a, b, c, d] = ids as [string, string, string, string];
  const refresh = sourceFor(
    [
      row(d),
      row(b, { loginEnds: { at, text: "ends" } }),
      row(c, {
        table: { account: c, windows: [], status: "log in again" },
        loginEnds: { at: now, text: "ended" },
      }),
      row(a, { loginEnds: { at: now, text: "ended" } }),
    ],
    [row(c), row(d), row(a), row(b)]
  );
  const first = await refresh();
  expect(first.accounts.map((account) => account.id)).toEqual(ids);
  expect(first.view.accounts.map((account) => account.loginEndsAt)).toEqual([
    now,
    at,
    undefined,
    undefined,
  ]);
  expect(first.loginsNeeded).toBe(3);
  expect(first.accounts.map((account) => account.needsLogin === true)).toEqual([
    true,
    true,
    true,
    false,
  ]);

  const cleared = await refresh();
  expect(cleared.view.accounts.map((account) => account.loginEndsAt)).toEqual(
    ids.map(() => undefined)
  );
  expect(Object.hasOwn(cleared, "loginsNeeded")).toBe(false);
});

test("only disabled rows with end times do not offer renewal", async () => {
  const refresh = sourceFor(
    ids.map((id, i) => row(id, i === 1 ? { enabled: false, loginEnds: { at, text: "ends" } } : {}))
  );
  expect(Object.hasOwn(await refresh(), "loginsNeeded")).toBe(false);
});
