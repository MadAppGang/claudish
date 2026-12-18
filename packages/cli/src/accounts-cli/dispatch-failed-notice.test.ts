import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { runAccountCommand } = await import("./dispatch.js");
const { parseAccountArgv } = await import("./grammar.js");
const { AccountCancelled } = await import("./errors.js");
type AccountBackend = import("./backend.js").AccountBackend;
type AccountRow = import("./backend.js").AccountRow;
type LiveAccounts = import("./backend.js").LiveAccounts;
type AccountDispatchDeps = import("./dispatch.js").AccountDispatchDeps;
type SelectInput = Parameters<NonNullable<AccountDispatchDeps["selectAccount"]>>[0];
type ScreenInput = Parameters<NonNullable<AccountDispatchDeps["autoSwitch"]>>[0];

afterAll(() => setKeychainTestDeps(null));

const SIDE: AccountRow = {
  id: "bbbbbbbbbbbb",
  label: "side",
  table: { account: "side", windows: [] },
};
const ROWS: AccountRow[] = [
  {
    id: "aaaaaaaaaaaa",
    label: "work",
    table: { account: "work", windows: [], status: "active" },
  },
  SIDE,
];
const TTY = { stdinTTY: true, stdoutTTY: true };
const FAILURE = "locks held";
const SUCCESS = "Switched to side.";
const CANCELLED = "Cancelled; nothing was changed.";

const cases = [
  {
    name: "a refused switch",
    action: async () => {
      throw new Error(FAILURE);
    },
    notice: FAILURE,
    failed: true,
    stdout: [],
    stderr: [`claudish switch claude: ${FAILURE}`],
    selectorCode: 1,
  },
  {
    name: "a successful switch",
    action: async () => [SUCCESS],
    notice: SUCCESS,
    failed: false,
    stdout: [SUCCESS],
    stderr: [],
    selectorCode: 0,
  },
  {
    name: "a cancelled switch",
    action: async () => {
      throw new AccountCancelled();
    },
    notice: CANCELLED,
    failed: false,
    stdout: [],
    stderr: [],
    selectorCode: 0,
  },
] satisfies Array<{
  name: string;
  action: AccountBackend["switchTo"];
  notice: string;
  failed: boolean;
  stdout: string[];
  stderr: string[];
  selectorCode: 0 | 1;
}>;

async function dispatch(surface: "selector" | "auto-switch", switchTo: AccountBackend["switchTo"]) {
  const selector: SelectInput[] = [];
  const screen: ScreenInput[] = [];
  const live: LiveAccounts = {
    intervalMs: 60_000,
    refresh: async () => ({ kind: "rows", rows: ROWS, follow: "on", events: [] }),
    drain: () => [],
    settle: async () => {},
    switching: () => false,
    followState: async () => "on",
  };
  const backend: AccountBackend = {
    rows: async () => ROWS,
    signIn: async () => [],
    remove: async () => [],
    stats: async () => [],
    switchTo,
    // A switch that asks a question closes the screen and reopens with a notice, not a pending.
    ...(surface === "auto-switch" ? { live: () => live, switchAsks: async () => true } : {}),
  };
  const parsed = parseAccountArgv(surface === "selector" ? ["switch", "claude"] : ["autoswitch"]);
  if (!parsed.ok) throw new Error(parsed.stderr);
  const result = await runAccountCommand(parsed.command, {
    terminal: TTY,
    backendFor: async () => backend,
    selectProvider: async (_verb, entries) => entries[0] ?? null,
    selectAccount: async (input) => {
      selector.push(input);
      return selector.length === 1 ? { kind: "row", row: SIDE } : { kind: "cancel" };
    },
    autoSwitch: async (input) => {
      screen.push(input);
      return screen.length === 1 ? { kind: "use", id: SIDE.id } : { kind: "back" };
    },
  });
  return { result, opened: surface === "selector" ? selector : screen };
}

for (const surface of ["selector", "auto-switch"] as const) {
  for (const c of cases) {
    test(`${surface} reopens after ${c.name} with the right notice marker`, async () => {
      const { opened, result } = await dispatch(surface, c.action);
      expect(opened).toHaveLength(2);
      const [first, reopened] = opened;
      expect(first).not.toHaveProperty("noticeFailed");
      expect(reopened?.notice).toBe(c.notice);
      expect(result).toEqual({
        stdout: c.stdout,
        stderr: c.stderr,
        exitCode: surface === "selector" ? c.selectorCode : 0,
      });
      if (c.failed) expect(reopened).toHaveProperty("noticeFailed", true);
      else expect(reopened).not.toHaveProperty("noticeFailed");
    });
  }
}
