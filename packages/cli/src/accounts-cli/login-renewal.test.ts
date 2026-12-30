/**
 * Renewing the logins that end soon: which rows, in which order, what each step says, and which
 * account is active afterwards. The backend is a fake whose browser signs in to a scripted account.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountBackend, AccountRow } from "./backend.js";
import { AccountCancelled, AccountCommandError } from "./errors.js";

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

const renewal = await import("./login-renewal.js");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 29, 8, 0);

function row(
  id: string,
  endsInDays: number | null,
  o: Partial<AccountRow> & { active?: boolean } = {}
) {
  const { active, ...rest } = o;
  return {
    id,
    label: id,
    email: `${id}@example.com`,
    enabled: true,
    table: { account: `${id}@example.com`, windows: [], ...(active ? { status: "active" } : {}) },
    ...(endsInDays === null ? {} : { loginEnds: { at: NOW + endsInDays * DAY, text: "ends" } }),
    ...rest,
  } satisfies AccountRow;
}

test("takes enabled rejected or ending rows, earliest first, with the active one last", () => {
  const rows = [
    row("active", 0, { active: true }),
    row("later", 2),
    row("healthy", null),
    row("earlier", 0.5),
    row("disabled-ending", 0.1, { enabled: false }),
    row("rejected", null, { table: { account: "rejected", windows: [], status: "log in again" } }),
    row("disabled-rejected", null, {
      enabled: false,
      table: { account: "disabled-rejected", windows: [], status: "log in again" },
    }),
  ];
  expect(renewal.rowsToLogIn(rows).map((r) => r.id)).toEqual([
    "rejected",
    "earlier",
    "later",
    "active",
  ]);
  expect(renewal.needsLogin(rows[5]!)).toBe(true);
  expect(renewal.needsLogin(rows[6]!)).toBe(false);
});

test.each([
  new AccountCancelled(),
  new AccountCommandError(2, "Needs a terminal"),
  new Error("Login failed"),
])(
  "without step screens, a failed login ends the command immediately ($message)",
  async (failure) => {
    const calls: string[] = [];
    const backend: AccountBackend = {
      rows: async () => [row("active", null, { active: true }), row("one", 1), row("two", 2)],
      signIn: async () => {
        calls.push("sign-in");
        throw failure;
      },
      switchTo: async () => {
        calls.push("switch");
        return [];
      },
      remove: async () => forbidden(),
      stats: async () => forbidden(),
    };
    await expect(renewal.runLogins(backend, {})).rejects.toBe(failure);
    expect(calls).toEqual(["sign-in"]);
  }
);
