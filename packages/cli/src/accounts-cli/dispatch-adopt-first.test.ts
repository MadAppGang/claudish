/**
 * The account selector and the auto-switch screen open on the account Claude Code holds now:
 * the dispatcher has the backend adopt Claude Code's current login before it reads the rows the
 * first frame draws, and so before either can take a key.
 */
import { afterAll, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountBackend, AccountRow, LiveAccounts } from "./backend.js";
import type { AccountChoice } from "./dispatch.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { runAccountCommand } = await import("./dispatch.js");
const { parseAccountArgv } = await import("./grammar.js");
afterAll(() => setKeychainTestDeps(null));

const TTY = { stdinTTY: true, stdoutTTY: true };
const rows: AccountRow[] = [
  { id: "aaaaaaaaaaaa", label: "work", table: { account: "work", windows: [], status: "active" } },
  { id: "bbbbbbbbbbbb", label: "side", table: { account: "side", windows: [] } },
];

function backend(order: string[]): AccountBackend {
  const live: LiveAccounts = {
    intervalMs: 60_000,
    refresh: async () => ({ kind: "rows", rows, follow: "on", events: [] }),
    drain: () => [],
    settle: async () => {},
    switching: () => false,
    followState: async () => "on",
  };
  return {
    rows: async () => {
      order.push("rows");
      return rows;
    },
    adoptLogin: async () => {
      order.push("adopt");
    },
    signIn: async () => [],
    remove: async () => [],
    stats: async () => [],
    switchTo: async () => [],
    setFollow: async () => [],
    live: () => live,
  };
}

async function dispatch(argv: string[], b: AccountBackend, order: string[]) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  return runAccountCommand(parsed.command, {
    backendFor: async () => b,
    selectProvider: async (_verb, entries) => entries[0] ?? null,
    terminal: TTY,
    selectAccount: async (): Promise<AccountChoice> => {
      order.push("selector");
      return { kind: "cancel" };
    },
    autoSwitch: async () => {
      order.push("screen");
      return { kind: "cancel" };
    },
  });
}

test("switch claude: the login is adopted before the rows are read and the selector opens", async () => {
  const order: string[] = [];
  await dispatch(["switch", "claude"], backend(order), order);
  expect(order[0]).toBe("adopt");
  expect(order.indexOf("rows")).toBeGreaterThan(0);
  expect(order.indexOf("selector")).toBeGreaterThan(order.indexOf("adopt"));
});

test("autoswitch: the login is adopted before the rows are read and the screen opens", async () => {
  const order: string[] = [];
  await dispatch(["autoswitch"], backend(order), order);
  expect(order[0]).toBe("adopt");
  expect(order.indexOf("screen")).toBeGreaterThan(order.indexOf("adopt"));
});

test("a switch that names its account adopts in the switch itself, not here", async () => {
  const order: string[] = [];
  await dispatch(["switch", "claude", "side"], backend(order), order);
  expect(order).not.toContain("adopt");
});
