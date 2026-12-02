/**
 * runAccountCommand over fake backends: which backend call each command makes,
 * the refusals printed without a terminal, and the exit code of every outcome.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { describe, expect, test } = await import("bun:test");
const { parseAccountArgv } = await import("./grammar.js");
const { runAccountCommand } = await import("./dispatch.js");
const { AccountCommandError, AccountCancelled } = await import("./errors.js");
type Backend = import("./backend.js").AccountBackend;
/** A row as these tests write it; the table cells are derived. */
type Row = Omit<import("./backend.js").AccountRow, "table">;

interface Call {
  method: string;
  args: unknown[];
}

function fakeBackend(rows: Row[] | Error, overrides: Partial<Backend> = {}) {
  const calls: Call[] = [];
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return [`${method} done`];
    };
  const backend: Backend = {
    rows: async () => {
      if (rows instanceof Error) throw rows;
      return rows.map((row) => ({
        ...row,
        table: { account: row.email ?? row.label, windows: [] },
      }));
    },
    signIn: record("signIn"),
    edit: record("edit"),
    remove: record("remove"),
    switchTo: record("switchTo"),
    resume: record("resume"),
    setFollow: record("setFollow"),
    usage: record("usage"),
    stats: record("stats"),
    ...overrides,
  };
  return { backend, calls };
}

const WORK: Row = { id: "aaaaaaaaaaaa", label: "work", email: "jack@example.com" };
const SIDE: Row = { id: "bbbbbbbbbbbb", label: "side", email: "side@example.com" };

async function run(
  argv: string[],
  backend: Backend,
  terminal = { stdinTTY: false, stdoutTTY: false }
) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  return runAccountCommand(parsed.command, { backendFor: async () => backend, terminal });
}

describe("pooled providers", () => {
  test("login of an existing row signs it in again, by label or email", async () => {
    for (const name of ["work", "WORK", "jack@example.com"]) {
      const { backend, calls } = fakeBackend([WORK, SIDE]);
      const result = await run(["login", "codex", name], backend);
      expect(result).toEqual({ stdout: ["signIn done"], stderr: [], exitCode: 0 });
      expect(calls).toEqual([
        { method: "signIn", args: [{ ref: { id: WORK.id } }, { fromHarness: false }] },
      ]);
    }
  });

  test("add of a new name adds it; add with no rows adds the default", async () => {
    const one = fakeBackend([WORK]);
    await run(["add", "codex", "home"], one.backend);
    expect(one.calls[0]).toEqual({
      method: "signIn",
      args: [{ newLabel: "home" }, { fromHarness: false }],
    });
    const none = fakeBackend([]);
    await run(["add", "claude"], none.backend);
    expect(none.calls[0]).toEqual({ method: "signIn", args: [{}, { fromHarness: false }] });
    const adopt = fakeBackend([WORK]);
    await run(["add", "claude", "--from-claude-code"], adopt.backend);
    expect(adopt.calls[0]).toEqual({ method: "signIn", args: [{}, { fromHarness: true }] });
  });

  test("login and add naming no account open no list when the browser login decides the account", async () => {
    for (const verb of ["login", "add"]) {
      for (const terminal of [
        { stdinTTY: true, stdoutTTY: true },
        { stdinTTY: false, stdoutTTY: false },
      ]) {
        let listed = false;
        const f = fakeBackend([WORK, SIDE], { loginDecidesAccount: true });
        const parsed = parseAccountArgv([verb, "claude"]);
        if (!parsed.ok) throw new Error(parsed.stderr);
        const result = await runAccountCommand(parsed.command, {
          backendFor: async () => f.backend,
          terminal,
          selectAccount: async () => {
            listed = true;
            return { kind: "cancel" };
          },
        });
        expect(listed).toBe(false);
        expect(result).toEqual({ stdout: ["signIn done"], stderr: [], exitCode: 0 });
        expect(f.calls).toEqual([{ method: "signIn", args: [{}, { fromHarness: false }] }]);
      }
    }
  });

  test("--enable and --rename edit without a browser", async () => {
    const f = fakeBackend([WORK]);
    await run(["login", "codex", "work", "--enable"], f.backend);
    await run(["login", "codex", "work", "--rename", "home"], f.backend);
    expect(f.calls).toEqual([
      { method: "edit", args: [{ id: WORK.id }, { enable: true }] },
      { method: "edit", args: [{ id: WORK.id }, { rename: "home" }] },
    ]);
  });

  test("an edit of a name no row carries is refused, exit 1", async () => {
    const f = fakeBackend([WORK]);
    const result = await run(["login", "codex", "nope", "--enable"], f.backend);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toEqual(["claudish login codex: no codex account is named nope."]);
    expect(f.calls).toEqual([]);
  });

  test("remove, --disable and switch reach the backend with the row", async () => {
    const f = fakeBackend([WORK, SIDE]);
    await run(["remove", "codex", "side", "--yes"], f.backend);
    await run(["remove", "claude", "side", "--disable"], f.backend);
    await run(["switch", "claude", "side"], f.backend);
    await run(["switch", "claude", "--resume"], f.backend);
    await run(["switch", "claude", "--follow", "off"], f.backend);
    expect(f.calls.map((c) => [c.method, ...c.args])).toEqual([
      ["remove", { id: SIDE.id }, { yes: true, disable: false, deleteFile: false }],
      ["remove", { id: SIDE.id }, { yes: false, disable: true, deleteFile: false }],
      ["switchTo", { id: SIDE.id }, { yes: false }],
      ["resume"],
      ["setFollow", "off"],
    ]);
  });

  test("switch to a relogin required account logs it in instead of switching", async () => {
    const f = fakeBackend([WORK, SIDE], {
      rows: async () => [
        { ...WORK, table: { account: WORK.email as string, windows: [] } },
        {
          ...SIDE,
          table: { account: SIDE.email as string, windows: [], status: "relogin required" },
        },
      ],
    });
    const result = await run(["switch", "claude", "side"], f.backend);
    expect(result.exitCode).toBe(0);
    expect(f.calls).toEqual([
      { method: "signIn", args: [{ ref: { id: SIDE.id } }, { fromHarness: false }] },
    ]);
  });

  test("an automatic switch to a relogin required account still runs the follow, never a login", async () => {
    const f = fakeBackend([WORK, SIDE], {
      rows: async () => [
        { ...WORK, table: { account: WORK.email as string, windows: [] } },
        {
          ...SIDE,
          table: { account: SIDE.email as string, windows: [], status: "relogin required" },
        },
      ],
    });
    await run(
      ["switch", "claude", "--id", SIDE.id, "--yes", "--if-exhausted", WORK.id, "--item", "k"],
      f.backend
    );
    expect(f.calls).toEqual([
      {
        method: "switchTo",
        args: [{ id: SIDE.id }, { yes: true, ifExhausted: WORK.id, item: "k" }],
      },
    ]);
  });

  test("--id names the row without a label", async () => {
    const f = fakeBackend([WORK, SIDE]);
    await run(
      ["switch", "claude", "--id", SIDE.id, "--yes", "--if-exhausted", WORK.id, "--item", "k"],
      f.backend
    );
    expect(f.calls[0]).toEqual({
      method: "switchTo",
      args: [{ id: SIDE.id }, { yes: true, ifExhausted: WORK.id, item: "k" }],
    });
  });

  test("no account and no terminal: the refusal names the accounts, exit 2", async () => {
    const f = fakeBackend([WORK, SIDE]);
    expect(await run(["switch", "claude"], f.backend)).toEqual({
      stdout: [],
      stderr: ["Name the account: claudish switch claude <account>\nAccounts: work, side"],
      exitCode: 2,
    });
    expect((await run(["add", "codex"], f.backend)).stderr).toEqual([
      "Name the account: claudish add codex <account>\nAccounts: work, side",
    ]);
    expect((await run(["remove", "codex"], f.backend)).exitCode).toBe(2);
    expect(f.calls).toEqual([]);
  });

  test("a terminal on one side only is still no terminal", async () => {
    const f = fakeBackend([WORK, SIDE]);
    const result = await run(["switch", "claude"], f.backend, { stdinTTY: true, stdoutTTY: false });
    expect(result.exitCode).toBe(2);
  });

  test("an unreadable account list says so, exit 1", async () => {
    const f = fakeBackend(new Error("config.json: unexpected token"));
    expect(await run(["switch", "claude", "side"], f.backend)).toEqual({
      stdout: [],
      stderr: ["the claude account list could not be read: config.json: unexpected token"],
      exitCode: 1,
    });
  });
});

describe("an action chosen in the selector returns to the selector", () => {
  type SelectInput = Parameters<
    NonNullable<import("./dispatch.js").AccountDispatchDeps["selectAccount"]>
  >[0];
  type Choice = import("./dispatch.js").AccountChoice;
  const TTY = { stdinTTY: true, stdoutTTY: true };
  const tableOf = (row: Row, status?: string) => ({
    ...row,
    table: { account: row.email ?? row.label, windows: [], ...(status ? { status } : {}) },
  });

  /** Runs `argv` with a selector that answers `choices` in turn and records what it was shown. */
  async function runSelecting(argv: string[], backend: Backend, choices: Choice[]) {
    const opened: SelectInput[] = [];
    const parsed = parseAccountArgv(argv);
    if (!parsed.ok) throw new Error(parsed.stderr);
    const result = await runAccountCommand(parsed.command, {
      backendFor: async () => backend,
      terminal: TTY,
      selectAccount: async (input) => {
        opened.push(input);
        return choices[opened.length - 1] ?? { kind: "cancel" };
      },
    });
    return { result, opened };
  }

  test("a switch opens the selector again with its result and the cursor on that account", async () => {
    const f = fakeBackend([WORK, SIDE], { switchTo: async () => ["Switched to side."] });
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE) },
    ]);
    expect(opened).toHaveLength(2);
    expect(opened[0]?.notice).toBeUndefined();
    expect(opened[1]?.notice).toBe("Switched to side.");
    expect(opened[1]?.focusId).toBe(SIDE.id);
    expect(result).toEqual({ stdout: ["Switched to side."], stderr: [], exitCode: 0 });
  });

  test("a switch chosen in the selector asks no question: choosing the row is the answer", async () => {
    const f = fakeBackend([WORK, SIDE]);
    await runSelecting(["switch", "claude"], f.backend, [{ kind: "row", row: tableOf(SIDE) }]);
    expect(f.calls[0]).toEqual({ method: "switchTo", args: [{ id: SIDE.id }, { yes: true }] });
  });

  test("the selector reopens on a fresh read of the account list", async () => {
    let reads = 0;
    const f = fakeBackend([WORK, SIDE], {
      rows: async () => {
        reads++;
        return reads === 1
          ? [tableOf(WORK), tableOf(SIDE, "relogin required")]
          : [tableOf(WORK), tableOf(SIDE, "active")];
      },
      signIn: async () => ["Logged in again as side@example.com."],
    });
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE, "relogin required") },
    ]);
    expect(opened[1]?.rows.find((r) => r.id === SIDE.id)?.table.status).toBe("active");
    expect(opened[1]?.notice).toBe("Logged in again as side@example.com.");
    expect(opened[1]?.focusId).toBe(SIDE.id);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toEqual(["Logged in again as side@example.com."]);
  });

  test("a relogin required row runs the login, then the selector again", async () => {
    const f = fakeBackend([WORK, SIDE], {
      rows: async () => [tableOf(WORK), tableOf(SIDE, "relogin required")],
    });
    const { opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE, "relogin required") },
    ]);
    expect(f.calls).toEqual([
      { method: "signIn", args: [{ ref: { id: SIDE.id } }, { fromHarness: false }] },
    ]);
    expect(opened).toHaveLength(2);
  });

  test("a failed action shows its error in the selector; esc then exits with its code", async () => {
    const f = fakeBackend([WORK, SIDE], {
      switchTo: async () => Promise.reject(new Error("locks held")),
    });
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE) },
    ]);
    expect(opened[1]?.notice).toBe("locks held");
    expect(opened[1]?.focusId).toBe(SIDE.id);
    expect(result).toEqual({
      stdout: [],
      stderr: ["claudish switch claude: locks held"],
      exitCode: 1,
    });
  });

  test("an action cancelled inside it keeps the selector open, exit 0", async () => {
    const f = fakeBackend([WORK, SIDE], {
      switchTo: async () => Promise.reject(new AccountCancelled()),
    });
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE) },
    ]);
    expect(opened[1]?.notice).toBe("Cancelled; nothing was changed.");
    expect(result).toEqual({ stdout: [], stderr: [], exitCode: 0 });
  });

  test("esc on the first open prints nothing, exit 0", async () => {
    for (const argv of [
      ["switch", "claude"],
      ["switch", "codex"],
      ["login", "codex"],
      ["remove", "claude"],
    ]) {
      const f = fakeBackend([WORK, SIDE]);
      const { result, opened } = await runSelecting(argv, f.backend, []);
      expect(opened).toHaveLength(1);
      expect(result).toEqual({ stdout: [], stderr: [], exitCode: 0 });
      expect(f.calls).toEqual([]);
    }
  });

  test("esc after an action prints only that action's lines", async () => {
    const f = fakeBackend([WORK, SIDE], {
      switchTo: async () => ["Switched to side.", "Open sessions move within 30 seconds."],
    });
    const { result } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE) },
    ]);
    expect(result).toEqual({
      stdout: ["Switched to side.", "Open sessions move within 30 seconds."],
      stderr: [],
      exitCode: 0,
    });
  });

  test("esc in the provider list prints nothing, exit 0", async () => {
    const f = fakeBackend([WORK, SIDE]);
    const parsed = parseAccountArgv(["switch"]);
    if (!parsed.ok) throw new Error(parsed.stderr);
    const result = await runAccountCommand(parsed.command, {
      backendFor: async () => f.backend,
      terminal: TTY,
      selectProvider: async () => null,
    });
    expect(result).toEqual({ stdout: [], stderr: [], exitCode: 0 });
  });

  test("two actions in one selector print both results once it closes", async () => {
    const f = fakeBackend([WORK, SIDE], {
      switchTo: async (ref) => [`Switched to ${ref.id === WORK.id ? "work" : "side"}.`],
    });
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE) },
      { kind: "row", row: tableOf(WORK) },
    ]);
    expect(opened).toHaveLength(3);
    expect(opened[2]?.focusId).toBe(WORK.id);
    expect(result.stdout).toEqual(["Switched to side.", "Switched to work."]);
  });

  test("a login chosen in the selector returns to it too", async () => {
    const f = fakeBackend([WORK, SIDE], { signIn: async () => ["Logged in again as work."] });
    const { result, opened } = await runSelecting(["login", "codex"], f.backend, [
      { kind: "row", row: tableOf(WORK) },
    ]);
    expect(opened).toHaveLength(2);
    expect(opened[1]?.notice).toBe("Logged in again as work.");
    expect(opened[1]?.focusId).toBe(WORK.id);
    expect(result.exitCode).toBe(0);
  });

  test("a command naming the account opens no selector, before or after", async () => {
    const f = fakeBackend([WORK, SIDE], { switchTo: async () => ["Switched to side."] });
    const { result, opened } = await runSelecting(["switch", "claude", "side"], f.backend, []);
    expect(opened).toHaveLength(0);
    expect(result).toEqual({ stdout: ["Switched to side."], stderr: [], exitCode: 0 });
  });

  test("switch offers `add` when the browser login decides the account, and runs it", async () => {
    const THIRD: Row = { id: "cccccccccccc", label: "third", email: "third@example.com" };
    let reads = 0;
    const f = fakeBackend([WORK, SIDE], {
      loginDecidesAccount: true,
      rows: async () => {
        reads++;
        return reads === 1
          ? [tableOf(WORK), tableOf(SIDE)]
          : [tableOf(WORK), tableOf(SIDE), tableOf(THIRD)];
      },
    });
    f.backend.signIn = async (...args) => {
      f.calls.push({ method: "signIn", args });
      return ["Added third@example.com as third."];
    };
    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "add" },
    ]);
    expect(opened[0]?.add).toBe(true);
    expect(f.calls).toEqual([{ method: "signIn", args: [{}, { fromHarness: false }] }]);
    expect(opened[1]?.notice).toBe("Added third@example.com as third.");
    expect(opened[1]?.focusId).toBe(THIRD.id);
    expect(result.stdout).toEqual(["Added third@example.com as third."]);
  });

  test("`add` logging in a listed account again puts the cursor on it", async () => {
    const f = fakeBackend([WORK, SIDE], {
      loginDecidesAccount: true,
      signIn: async () => ["Logged in again as side@example.com."],
    });
    const { opened } = await runSelecting(["switch", "claude"], f.backend, [{ kind: "add" }]);
    expect(opened[1]?.focusId).toBe(SIDE.id);
  });

  test("REQ-10: submitting a maximum edit shows both window changes for the selected row", async () => {
    const work = tableOf({ ...WORK, maximum: { "7d": 95 } });
    let side = tableOf({ ...SIDE, maximum: { "5h": 90 } });
    const notice = "Updated the maximum for side.";
    const f = fakeBackend([], {
      rows: async () => [work, side],
      setMaximum: async (ref, change) => {
        if (ref.id !== side.id) throw new Error("only side can be edited");
        const maximum = { ...side.maximum };
        for (const slot of ["5h", "7d"] as const) {
          const value = change[slot];
          if (value === null) delete maximum[slot];
          else if (value !== undefined) maximum[slot] = value;
        }
        side = { ...side, maximum };
        return [notice];
      },
    });

    const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
      { kind: "maximum", row: side, maximum: { "5h": null, "7d": 60 } },
    ]);

    expect(opened[0]?.maximum).toBe(true);
    expect(opened[1]?.rows.map(({ id, maximum }) => ({ id, maximum }))).toEqual([
      { id: WORK.id, maximum: { "7d": 95 } },
      { id: SIDE.id, maximum: { "7d": 60 } },
    ]);
    expect(result).toEqual({ stdout: [notice], stderr: [], exitCode: 0 });
  });

  test("switch offers no `add` when the account needs a name first", async () => {
    const f = fakeBackend([WORK, SIDE]);
    const { opened } = await runSelecting(["switch", "codex"], f.backend, []);
    expect(opened[0]?.add).toBeFalsy();
  });

  describe("remove chosen in the switch selector", () => {
    const THIRD: Row = { id: "cccccccccccc", label: "third", email: "third@example.com" };

    /** A backend whose list loses each row `remove` is called with. */
    function removing(initial: Row[], answer?: (id: string) => Promise<string[]>) {
      let current = [...initial];
      const f = fakeBackend(initial, { rows: async () => current.map((r) => tableOf(r)) });
      f.backend.remove = async (...args) => {
        f.calls.push({ method: "remove", args });
        const id = (args[0] as { id: string }).id;
        if (answer) return answer(id);
        current = current.filter((r) => r.id !== id);
        return [`Removed ${id}.`];
      };
      return f;
    }

    test("switch offers remove on every provider with an account list", async () => {
      for (const provider of ["claude", "codex"]) {
        const f = fakeBackend([WORK, SIDE]);
        const { opened } = await runSelecting(["switch", provider], f.backend, []);
        expect(opened[0]?.remove).toBe(true);
      }
    });

    test("runs remove --yes, then reopens with its result and the cursor on the next row", async () => {
      const f = removing([WORK, SIDE, THIRD]);
      const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
        { kind: "remove", row: tableOf(SIDE) },
      ]);
      expect(f.calls).toEqual([
        {
          method: "remove",
          args: [{ id: SIDE.id }, { yes: true, disable: false, deleteFile: false }],
        },
      ]);
      expect(opened).toHaveLength(2);
      expect(opened[1]?.rows.map((r) => r.id)).toEqual([WORK.id, THIRD.id]);
      expect(opened[1]?.notice).toBe(`Removed ${SIDE.id}.`);
      expect(opened[1]?.focusId).toBe(THIRD.id);
      expect(opened[1]?.remove).toBe(true);
      expect(result).toEqual({ stdout: [`Removed ${SIDE.id}.`], stderr: [], exitCode: 0 });
    });

    test("the last row removed puts the cursor on the row before it", async () => {
      const f = removing([WORK, SIDE, THIRD]);
      const { opened } = await runSelecting(["switch", "codex"], f.backend, [
        { kind: "remove", row: tableOf(THIRD) },
      ]);
      expect(opened[1]?.focusId).toBe(SIDE.id);
    });

    test("the only account removed reopens the selector with no rows", async () => {
      const f = removing([WORK]);
      const { result, opened } = await runSelecting(["switch", "claude"], f.backend, [
        { kind: "remove", row: tableOf(WORK) },
      ]);
      expect(opened).toHaveLength(2);
      expect(opened[1]?.rows).toEqual([]);
      expect(opened[1]?.notice).toBe(`Removed ${WORK.id}.`);
      expect(opened[1]?.focusId).toBeUndefined();
      expect(result.exitCode).toBe(0);
    });

    test("a refusal reopens with its message and the row still listed; esc exits 1", async () => {
      const f = removing([WORK, SIDE], async () => {
        throw new AccountCommandError(
          1,
          "the old Codex login file is removed only with --delete-file."
        );
      });
      const { result, opened } = await runSelecting(["switch", "codex"], f.backend, [
        { kind: "remove", row: tableOf(SIDE) },
      ]);
      expect(opened).toHaveLength(2);
      expect(opened[1]?.notice).toBe(
        "the old Codex login file is removed only with --delete-file."
      );
      expect(opened[1]?.rows.map((r) => r.id)).toEqual([WORK.id, SIDE.id]);
      expect(opened[1]?.focusId).toBe(SIDE.id);
      expect(result).toEqual({
        stdout: [],
        stderr: [
          "claudish switch codex: the old Codex login file is removed only with --delete-file.",
        ],
        exitCode: 1,
      });
    });

    test("a refusal returned as lines is shown as the result line", async () => {
      const f = removing([WORK, SIDE], async () => [
        "Not removed: Claude Code is logged in to it.",
      ]);
      const { opened } = await runSelecting(["switch", "claude"], f.backend, [
        { kind: "remove", row: tableOf(WORK) },
      ]);
      expect(opened[1]?.notice).toBe("Not removed: Claude Code is logged in to it.");
      expect(opened[1]?.focusId).toBe(WORK.id);
    });

    test("esc after a remove that followed a failed one exits with the last code", async () => {
      let tries = 0;
      const f = removing([WORK, SIDE], async (id) => {
        tries++;
        if (tries === 1) throw new Error("locks held");
        return [`Removed ${id}.`];
      });
      const { result } = await runSelecting(["switch", "claude"], f.backend, [
        { kind: "remove", row: tableOf(SIDE) },
        { kind: "remove", row: tableOf(SIDE) },
      ]);
      expect(result).toEqual({
        stdout: [`Removed ${SIDE.id}.`],
        stderr: ["claudish switch claude: locks held"],
        exitCode: 0,
      });
    });
  });
});

describe("a login started from a selector runs in the login dialog", () => {
  type Choice = import("./dispatch.js").AccountChoice;
  const TTY = { stdinTTY: true, stdoutTTY: true };
  const runner = async () => 0;
  const titles: string[] = [];
  const tableOf = (row: Row, status?: string) => ({
    ...row,
    table: { account: row.email ?? row.label, windows: [], ...(status ? { status } : {}) },
  });

  async function dispatch(argv: string[], backend: Backend, choices: Choice[] = []) {
    const parsed = parseAccountArgv(argv);
    if (!parsed.ok) throw new Error(parsed.stderr);
    let opened = 0;
    return runAccountCommand(parsed.command, {
      backendFor: async () => backend,
      terminal: TTY,
      selectAccount: async () => choices[opened++] ?? { kind: "cancel" },
      selectProvider: async (_verb, entries) => entries.find((e) => e.key === "claude") ?? null,
      loginRunner: (title) => {
        titles.push(title);
        return runner;
      },
    });
  }

  const signInOptions = (calls: { method: string; args: unknown[] }[]) =>
    calls.filter((c) => c.method === "signIn").map((c) => c.args[1]);

  test("a relogin required row chosen in switch hands the dialog's runner to signIn", async () => {
    titles.length = 0;
    const f = fakeBackend([WORK, SIDE], {
      rows: async () => [tableOf(WORK), tableOf(SIDE, "relogin required")],
    });
    await dispatch(["switch", "claude"], f.backend, [
      { kind: "row", row: tableOf(SIDE, "relogin required") },
    ]);
    expect(signInOptions(f.calls)).toEqual([{ fromHarness: false, runLogin: runner }]);
    expect(titles).toEqual(["login claude"]);
  });

  test("`add` in the switch selector runs in the dialog", async () => {
    titles.length = 0;
    const f = fakeBackend([WORK, SIDE], { loginDecidesAccount: true });
    await dispatch(["switch", "claude"], f.backend, [{ kind: "add" }]);
    expect(signInOptions(f.calls)).toEqual([{ fromHarness: false, runLogin: runner }]);
    expect(titles).toEqual(["add claude"]);
  });

  test("a login whose provider was chosen in the provider selector runs in the dialog", async () => {
    titles.length = 0;
    const f = fakeBackend([WORK], { loginDecidesAccount: true });
    await dispatch(["login"], f.backend);
    expect(signInOptions(f.calls)).toEqual([{ fromHarness: false, runLogin: runner }]);
    expect(titles).toEqual(["login claude"]);
  });

  test("a login typed with its provider, or naming its account, runs on the terminal", async () => {
    const f = fakeBackend([WORK, SIDE], { loginDecidesAccount: true });
    await dispatch(["login", "claude"], f.backend);
    await dispatch(["login", "claude", "work"], f.backend);
    expect(signInOptions(f.calls)).toEqual([{ fromHarness: false }, { fromHarness: false }]);
  });

  test("a switch chosen in the selector gets no runner", async () => {
    const f = fakeBackend([WORK, SIDE]);
    await dispatch(["switch", "claude"], f.backend, [{ kind: "row", row: tableOf(SIDE) }]);
    expect(f.calls.map((c) => c.method)).toEqual(["switchTo"]);
  });
});

describe("single-login providers", () => {
  test("login, remove, usage and stats take the one login", async () => {
    const f = fakeBackend([{ id: "default", label: "default" }]);
    await run(["login", "kimi"], f.backend);
    await run(["remove", "kimi"], f.backend);
    await run(["usage", "grok"], f.backend);
    await run(["stats", "muse", "--since", "1d"], f.backend);
    expect(f.calls.map((c) => c.method)).toEqual(["signIn", "remove", "usage", "stats"]);
    expect(f.calls[0]?.args).toEqual([{}, { fromHarness: false }]);
  });
});

describe("exit codes", () => {
  test("0 done, 0 cancelled, 1 refused, 3 unknown", async () => {
    const thrower = (err: Error) =>
      fakeBackend([WORK, SIDE], { switchTo: async () => Promise.reject(err) });
    const cancelled = await run(
      ["switch", "claude", "side"],
      thrower(new AccountCancelled()).backend
    );
    expect(cancelled).toEqual({
      stdout: ["Cancelled; nothing was changed."],
      stderr: [],
      exitCode: 0,
    });
    const refused = await run(
      ["switch", "claude", "side"],
      thrower(new Error("locks held")).backend
    );
    expect(refused).toEqual({
      stdout: [],
      stderr: ["claudish switch claude: locks held"],
      exitCode: 1,
    });
    const unknown = await run(
      ["switch", "claude", "side"],
      thrower(new AccountCommandError(3, "outcome unknown; run claudish switch claude --resume"))
        .backend
    );
    expect(unknown.exitCode).toBe(3);
    expect(unknown.stderr).toEqual([
      "claudish switch claude: outcome unknown; run claudish switch claude --resume",
    ]);
  });

  test("--json prints the backend's object as JSON", async () => {
    const f = fakeBackend([WORK], { usage: async () => ({ providers: [] }) });
    const result = await run(["usage", "codex", "--json"], f.backend);
    expect(result.stdout).toEqual([JSON.stringify({ providers: [] }, null, 2)]);
  });

  test("usage and stats with no provider read every provider that supports them", async () => {
    const seen: string[] = [];
    const parsed = parseAccountArgv(["usage"]);
    if (!parsed.ok) throw new Error(parsed.stderr);
    const result = await runAccountCommand(parsed.command, {
      backendFor: async (entry) => {
        seen.push(entry.key);
        return fakeBackend([]).backend;
      },
      terminal: { stdinTTY: false, stdoutTTY: false },
    });
    expect(seen).toEqual(["claude", "codex"]);
    expect(result.exitCode).toBe(0);
  });

  test("a mutation with no provider and no terminal names the providers, exit 2", async () => {
    const parsed = parseAccountArgv(["switch"]);
    if (!parsed.ok) throw new Error(parsed.stderr);
    const result = await runAccountCommand(parsed.command, {
      backendFor: async () => fakeBackend([]).backend,
      terminal: { stdinTTY: false, stdoutTTY: false },
    });
    expect(result).toEqual({
      stdout: [],
      stderr: ["claudish switch needs a provider: claude, codex. Example: claudish switch claude."],
      exitCode: 2,
    });
  });
});

describe("an email several accounts share", () => {
  const PERSONAL: Row = { id: "aaaaaaaaaaaa", label: "personal", email: "p@example.com" };
  const TEAM: Row = { id: "bbbbbbbbbbbb", label: "team", email: "P@example.com" };

  test("is refused before any action, naming the matching accounts", async () => {
    for (const argv of [
      ["remove", "codex", "p@example.com", "--yes"],
      ["switch", "codex", "p@example.com"],
      ["login", "codex", "p@example.com"],
      ["usage", "codex", "p@example.com"],
    ]) {
      const { backend, calls } = fakeBackend([PERSONAL, TEAM]);
      const result = await run(argv, backend);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toHaveLength(1);
      expect(result.stderr[0]).toContain("more than one codex account has the email p@example.com");
      expect(result.stderr[0]).toContain("personal (aaaaaaaaaaaa)");
      expect(result.stderr[0]).toContain("team (bbbbbbbbbbbb)");
      expect(calls).toEqual([]);
    }
  });

  test("--id picks one of them", async () => {
    const { backend, calls } = fakeBackend([PERSONAL, TEAM]);
    const result = await run(
      ["remove", "codex", "p@example.com", "--id", TEAM.id, "--yes"],
      backend
    );
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([
      {
        method: "remove",
        args: [{ id: TEAM.id }, { yes: true, disable: false, deleteFile: false }],
      },
    ]);
  });

  test("a label still names its own account", async () => {
    const { backend, calls } = fakeBackend([PERSONAL, TEAM]);
    const result = await run(["switch", "codex", "team"], backend);
    expect(result.exitCode).toBe(0);
    expect(calls[0]).toEqual({ method: "switchTo", args: [{ id: TEAM.id }, { yes: false }] });
  });
});
