import { afterAll, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountBackend, AccountRow, AutoSwitchChoice, LiveAccounts } from "./backend.js";
import type { AccountChoice, AccountDispatchDeps } from "./dispatch.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { runAccountCommand } = await import("./dispatch.js");
const { parseAccountArgv } = await import("./grammar.js");
afterAll(() => setKeychainTestDeps(null));

const NO_TTY = { stdinTTY: false, stdoutTTY: false };
const TTY = { stdinTTY: true, stdoutTTY: true };
const rows: AccountRow[] = [
  { id: "aaaaaaaaaaaa", label: "work", table: { account: "work", windows: [], status: "active" } },
  { id: "bbbbbbbbbbbb", label: "side", table: { account: "side", windows: [] } },
];
const USAGE = { accounts: [] };

function backendWith(overrides: Partial<AccountBackend> = {}): AccountBackend {
  return {
    rows: async () => rows,
    switchTo: async () => ["Switched to side."],
    signIn: async () => {
      throw new Error("unexpected sign-in");
    },
    remove: async () => {
      throw new Error("unexpected removal");
    },
    usage: async () => USAGE,
    stats: async () => [],
    ...overrides,
  };
}

function dispatch(
  argv: string[],
  backend: AccountBackend,
  deps: Omit<AccountDispatchDeps, "backendFor">
) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  return runAccountCommand(parsed.command, { ...deps, backendFor: async () => backend });
}

test("REQ-5: no-TTY, explicit switch and usage JSON do not open live mode", async () => {
  const backend = backendWith({
    live: () => {
      throw new Error("unexpected live source");
    },
  });
  const selectAccount = async (): Promise<AccountChoice> => {
    throw new Error("unexpected selector");
  };
  const noTerminal = await dispatch(["switch", "claude"], backend, {
    terminal: NO_TTY,
    selectAccount,
  });
  expect(noTerminal.exitCode).toBe(2);
  expect(noTerminal.stderr.join("\n")).toContain("Name the account");

  const explicit = await dispatch(["switch", "claude", "side"], backend, {
    terminal: TTY,
    selectAccount,
  });
  expect(explicit).toEqual({ exitCode: 0, stdout: ["Switched to side."], stderr: [] });

  const json = await dispatch(["usage", "claude", "--json"], backend, {
    terminal: TTY,
    selectAccount,
  });
  expect(json).toEqual({ exitCode: 0, stdout: [JSON.stringify(USAGE, null, 2)], stderr: [] });
});

function liveBackend(overrides: Partial<AccountBackend> = {}) {
  let setting: "on" | "off" = "on";
  const live: LiveAccounts = {
    intervalMs: 60_000,
    refresh: async () => ({ kind: "rows", rows, follow: setting, events: [] }),
    drain: () => [],
    settle: async () => {},
    switching: () => false,
  };
  return backendWith({
    live: () => live,
    setFollow: async (value) => {
      setting = value;
      return [`Automatic follow is ${value}.`];
    },
    ...overrides,
  });
}

test("REQ-4: f opens the auto-switch screen, f there turns switching off in place, esc returns", async () => {
  const backend = liveBackend();
  const notices: Array<string | undefined> = [];
  const answers: AutoSwitchChoice[] = [{ kind: "stop" }, { kind: "back" }];
  const result = await dispatch(["switch", "claude"], backend, {
    terminal: TTY,
    selectAccount: async (input) => {
      notices.push(input.notice);
      if (notices.length === 1) return { kind: "auto" };
      return { kind: "cancel" };
    },
    autoSwitch: async () => answers.shift() ?? { kind: "cancel" },
  });
  expect(await backend.live?.().refresh()).toMatchObject({ kind: "rows", follow: "off" });
  expect(notices).toEqual([undefined, undefined]);
  expect(result).toEqual({ exitCode: 0, stdout: ["Automatic follow is off."], stderr: [] });
});

test("the live selector opens at once, at start and after a login, without waiting on a usage read", async () => {
  // A usage read before the selector that never answers: the live view reads usage itself once open.
  let reads = 0;
  const backend = liveBackend({
    loginDecidesAccount: true,
    signIn: async () => ["Signed in as side."],
    selectorRows: () => {
      reads++;
      return new Promise<AccountRow[]>(() => {});
    },
  });
  const opened: AccountRow[][] = [];
  const result = await Promise.race([
    dispatch(["switch", "claude"], backend, {
      terminal: TTY,
      selectAccount: async (input) => {
        opened.push(input.rows);
        return opened.length === 1 ? { kind: "add" } : { kind: "cancel" };
      },
    }),
    Bun.sleep(2_000).then(() => "waited" as const),
  ]);
  expect(result).not.toBe("waited");
  expect(opened).toHaveLength(2);
  expect(reads).toBe(0);
});

test("REQ-5: add and remove choices still report their results in the live selector", async () => {
  const side = rows[1];
  if (!side) throw new Error("missing test account");
  let current = rows;
  const backend = liveBackend({
    rows: async () => current,
    loginDecidesAccount: true,
    signIn: async () => ["Signed in as side."],
    remove: async (ref) => {
      current = current.filter((row) => row.id !== ref?.id);
      return ["Removed side."];
    },
  });
  const notes: Array<string | undefined> = [];
  const result = await dispatch(["switch", "claude"], backend, {
    terminal: TTY,
    selectAccount: async (input) => {
      notes.push(input.notice);
      if (notes.length === 1) return { kind: "add" };
      if (notes.length === 2) return { kind: "remove", row: side };
      return { kind: "cancel" };
    },
  });
  expect(current.map((row) => row.label)).toEqual(["work"]);
  expect(notes).toEqual([undefined, "Signed in as side.", "Removed side."]);
  expect(result).toEqual({
    exitCode: 0,
    stdout: ["Signed in as side.", "Removed side."],
    stderr: [],
  });
});
