/**
 * The auto-switch screen as the dispatcher drives it: `autoswitch` and `f` enter
 * it (turning automatic switching on when it is off), `t` and `s` answers
 * write the switch-at and reopen it with the change's line, `f` turns
 * switching off and goes back to the selector, esc goes back unchanged,
 * Ctrl+C leaves the command. No terminal: `autoswitch` exits 2.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type {
  AccountBackend,
  AccountRow,
  AutoSwitchChoice,
  LiveAccounts,
  PendingSwitch,
  ScreenSwitcher,
} from "./backend.js";
import type { AccountChoice, AccountDispatchDeps } from "./dispatch.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { runAccountCommand, AUTOSWITCH_NEEDS_TERMINAL } = await import("./dispatch.js");
const { parseAccountArgv } = await import("./grammar.js");
const { providersSupporting } = await import("./capabilities.js");
afterAll(() => setKeychainTestDeps(null));

const TTY = { stdinTTY: true, stdoutTTY: true };
const NO_TTY = { stdinTTY: false, stdoutTTY: false };
const WORK = "aaaaaaaaaaaa";
const SIDE = "bbbbbbbbbbbb";
const rows: AccountRow[] = [
  { id: WORK, label: "work", table: { account: "work", windows: [], status: "active" } },
  { id: SIDE, label: "side", table: { account: "side", windows: [] } },
];

interface Calls {
  follow: string[];
  switchAt: unknown[];
  maximum: unknown[];
  switched: string[];
}

/** A switcher another session owns (`owner`), or none: every request then runs here. */
function fakeSwitcher(owner: string | null) {
  const log: string[] = [];
  const switcher: ScreenSwitcher = {
    claim: async () => {
      log.push("claim");
      return owner === null;
    },
    stop: async () => {
      log.push("stop");
    },
    request: async (kind, accountId) => {
      log.push(`request ${kind}${accountId ? ` ${accountId}` : ""}`);
      return owner === null ? { kind: "run-here" } : { kind: "queued", id: "req1", owner };
    },
    outcome: async () => ({ outcome: "done" }),
  };
  return { switcher, log };
}

function backend(
  initial: "on" | "off" = "off",
  switcher?: ScreenSwitcher
): { backend: AccountBackend; calls: Calls } {
  let setting = initial;
  const calls: Calls = { follow: [], switchAt: [], maximum: [], switched: [] };
  const live: LiveAccounts = {
    intervalMs: 60_000,
    refresh: async () => ({ kind: "rows", rows, follow: setting, events: [] }),
    drain: () => [],
    settle: async () => {},
    switching: () => false,
    followState: async () => setting,
    ...(switcher ? { switcher } : {}),
  };
  return {
    calls,
    backend: {
      rows: async () => rows,
      signIn: async () => [],
      remove: async () => [],
      stats: async () => [],
      live: () => live,
      setFollow: async (value) => {
        setting = value;
        calls.follow.push(value);
        return [`Automatic switching is ${value}.`];
      },
      setSwitchAt: async (change) => {
        calls.switchAt.push(change);
        return ["Default threshold: 80% (5 hours) · 100% (7 days)."];
      },
      switchTo: async (ref) => {
        calls.switched.push(ref.id);
        return [`Claude Code now uses ${ref.id === SIDE ? "side" : "work"}.`];
      },
      setMaximum: async (ref, change) => {
        calls.maximum.push({ id: ref.id, change });
        return ["side usage threshold: 60% (5 hours) · 100% (7 days)."];
      },
    },
  };
}

function dispatch(
  argv: string[],
  b: AccountBackend,
  deps: Omit<AccountDispatchDeps, "backendFor">
) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  return runAccountCommand(parsed.command, {
    selectProvider: async (_verb, entries) => entries[0] ?? null,
    ...deps,
    backendFor: async () => b,
  });
}

/** A screen that answers `choices` in turn, recording what each opening was handed. */
function screen(choices: AutoSwitchChoice[]) {
  const opened: { notice?: string; focusId?: string }[] = [];
  const pendings: (PendingSwitch | undefined)[] = [];
  return {
    opened,
    pendings,
    autoSwitch: async (input: { notice?: string; focusId?: string; pending?: PendingSwitch }) => {
      pendings.push(input.pending);
      // An action run here ends on the screen with its own result line, as the screen draws it.
      const settled =
        input.pending?.local === true
          ? (await input.pending.outcome(input.pending.id))?.notice
          : undefined;
      const notice = settled ?? input.notice;
      opened.push({
        ...(notice === undefined ? {} : { notice }),
        ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
      });
      return choices.shift() ?? { kind: "cancel" };
    },
  };
}

const noSelector = async (): Promise<AccountChoice> => ({ kind: "cancel" });

test("autoswitch with no terminal exits 2 with the refusal, and opens nothing", async () => {
  const f = backend();
  const s = screen([]);
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: NO_TTY,
    selectAccount: noSelector,
    autoSwitch: s.autoSwitch,
  });
  expect(result).toEqual({ stdout: [], stderr: [AUTOSWITCH_NEEDS_TERMINAL], exitCode: 2 });
  expect(s.opened).toEqual([]);
  expect(f.calls.follow).toEqual([]);
});

test("autoswitch covers claude only: the provider list names it alone", () => {
  expect(providersSupporting("autoswitch").map((entry) => entry.key)).toEqual(["claude"]);
});

test("autoswitch in a terminal asks which provider, listing the covered ones, then opens its screen", async () => {
  const f = backend("off");
  const s = screen([{ kind: "back" }]);
  const asked: { verb: string; keys: string[] }[] = [];
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    selectProvider: async (verb, entries) => {
      asked.push({ verb, keys: entries.map((entry) => entry.key) });
      return entries[0] ?? null;
    },
    autoSwitch: s.autoSwitch,
  });
  expect(asked).toEqual([{ verb: "autoswitch", keys: ["claude"] }]);
  expect(s.opened.length).toBe(1);
  expect(result.exitCode).toBe(0);
});

test("esc on the provider question leaves autoswitch with no screen and no change", async () => {
  const f = backend("off");
  const s = screen([]);
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    selectProvider: async () => null,
    autoSwitch: s.autoSwitch,
  });
  expect(result).toEqual({ stdout: [], stderr: [], exitCode: 0 });
  expect(s.opened).toEqual([]);
  expect(f.calls.follow).toEqual([]);
});

test("autoswitch: no provider until one is chosen; codex, an account, or an old --auto flag are refused", () => {
  const plain = parseAccountArgv(["autoswitch"]);
  expect(plain.ok && plain.command.provider).toBeUndefined();
  const named = parseAccountArgv(["autoswitch", "claude"]);
  expect(named.ok && named.command.verb).toBe("autoswitch");
  const codex = parseAccountArgv(["autoswitch", "codex"]);
  expect(codex).toEqual({
    ok: false,
    stderr: "claudish autoswitch codex: not supported",
    exitCode: 2,
  });
  const account = parseAccountArgv(["autoswitch", "claude", "work"]);
  expect(account.ok).toBe(false);
  // The old flag is gone: an unknown flag as any other.
  for (const argv of [
    ["switch", "claude", "--auto"],
    ["autoswitch", "--auto"],
  ]) {
    const parsed = parseAccountArgv(argv);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.stderr).toContain("unknown flag --auto.");
  }
});

test("autoswitch opens its own screen with no selector, and esc there leaves the command", async () => {
  const f = backend("off");
  const s = screen([{ kind: "back" }]);
  let selector = 0;
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: async () => {
      selector++;
      return { kind: "cancel" };
    },
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.follow).toEqual(["on"]);
  expect(s.opened.length).toBe(1);
  // An independent screen: the selector is never drawn, before or after it.
  expect(selector).toBe(0);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toEqual(["Automatic switching is on."]);
});

test("f in the selector with switching on opens the screen without writing the setting", async () => {
  const f = backend("on");
  const s = screen([{ kind: "back" }]);
  let selector = 0;
  await dispatch(["switch", "claude"], f.backend, {
    terminal: TTY,
    selectAccount: async () => (++selector === 1 ? { kind: "auto" } : { kind: "cancel" }),
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.follow).toEqual([]);
  expect(s.opened.length).toBe(1);
  expect(selector).toBe(2);
});

test("t and s answers write the switch-at and reopen the screen with the change's line", async () => {
  const f = backend("on");
  const s = screen([
    { kind: "switch-at", scope: "all", change: { "5h": 80, "7d": null } },
    { kind: "switch-at", scope: "account", id: SIDE, change: { "5h": 60, "7d": null } },
    { kind: "cancel" },
  ]);
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: async () => {
      throw new Error("Ctrl+C in the screen leaves the command");
    },
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.switchAt).toEqual([{ "5h": 80, "7d": null }]);
  expect(f.calls.maximum).toEqual([{ id: SIDE, change: { "5h": 60, "7d": null } }]);
  expect(s.opened).toEqual([
    {},
    { notice: "Default threshold: 80% (5 hours) · 100% (7 days)." },
    { notice: "side usage threshold: 60% (5 hours) · 100% (7 days).", focusId: SIDE },
  ]);
  expect(result.exitCode).toBe(0);
});

test("f in the screen turns switching off and stays on the screen; only esc goes back", async () => {
  const f = backend("on");
  const s = screen([{ kind: "stop" }, { kind: "back" }]);
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.follow).toEqual(["off"]);
  // The screen opened again with the setting's line, and esc then left it.
  expect(s.opened).toHaveLength(2);
  expect(s.opened[1]?.notice).toBe("Automatic switching is off.");
  expect(result.stdout).toContain("Automatic switching is off.");
});

test("⏎ on an account not in use switches to it through the selector's switch and stays on the screen", async () => {
  const f = backend("on");
  const s = screen([{ kind: "use", id: SIDE }, { kind: "cancel" }]);
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.switched).toEqual([SIDE]);
  // The screen opened again, on the chosen account, with the switch's line.
  expect(s.opened).toHaveLength(2);
  expect(s.opened[1]).toEqual({ notice: "Claude Code now uses side.", focusId: SIDE });
  // Automatic switching stays on.
  expect(f.calls.follow).toEqual([]);
  expect(result.stdout).toContain("Claude Code now uses side.");
});

test("⏎ keeps the screen open while the switch runs, and ends on the same line as before", async () => {
  const f = backend("on");
  let finish: () => void = () => {};
  const slow = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.backend.switchTo = async (ref) => {
    await slow;
    f.calls.switched.push(ref.id);
    return ["Claude Code now uses side."];
  };
  const seen: { notice?: string; pending?: PendingSwitch; settledBefore: boolean }[] = [];
  let opening = 0;
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: async (input: { notice?: string; pending?: PendingSwitch }) => {
      opening++;
      seen.push({
        ...(input.notice === undefined ? {} : { notice: input.notice }),
        ...(input.pending ? { pending: input.pending } : {}),
        settledBefore: f.calls.switched.length > 0,
      });
      if (opening === 1) return { kind: "use", id: SIDE };
      if (opening === 2) {
        // Open again at once, before the switch settled: then it settles, and the screen shows
        // the switch's own line.
        finish();
        const answer = await input.pending?.outcome(input.pending.id);
        expect(answer).toEqual({ outcome: "done", notice: "Claude Code now uses side." });
      }
      return { kind: "cancel" };
    },
  });
  expect(seen[1]?.settledBefore).toBe(false);
  expect(seen[1]?.pending?.local).toBe(true);
  expect(seen[1]?.notice).toBe("Switching to side…");
  expect(f.calls.switched).toEqual([SIDE]);
  expect(result.stdout).toContain("Claude Code now uses side.");
});

test("a refused switch run with the screen open ends on the refusal, printed at the close", async () => {
  const f = backend("on");
  f.backend.switchTo = async () => {
    throw new Error("Claude Code is saving its login right now. Try again in a few seconds.");
  };
  let answer: unknown;
  let opening = 0;
  const result = await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: async (input: { pending?: PendingSwitch }) => {
      opening++;
      if (opening === 1) return { kind: "use", id: SIDE };
      answer = await input.pending?.outcome(input.pending.id);
      return { kind: "back" };
    },
  });
  expect(answer).toEqual({
    outcome: "refused",
    notice: "Claude Code is saving its login right now. Try again in a few seconds.",
  });
  expect(result.stderr.join("\n")).toContain("Claude Code is saving its login right now.");
  expect(result.exitCode).toBe(0);
});

test("⏎ on the active account switches nothing and says it is already active", async () => {
  const f = backend("on");
  const s = screen([{ kind: "use", id: WORK }, { kind: "cancel" }]);
  await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.switched).toEqual([]);
  expect(s.opened[1]).toEqual({ notice: "work is already active.", focusId: WORK });
});

test("f while automatic switching is off turns it on and stays on the screen", async () => {
  const f = backend("on");
  const s = screen([{ kind: "start" }, { kind: "cancel" }]);
  await dispatch(["autoswitch"], f.backend, {
    terminal: TTY,
    selectAccount: noSelector,
    autoSwitch: s.autoSwitch,
  });
  expect(f.calls.follow).toEqual(["on"]);
  expect(s.opened).toHaveLength(2);
  expect(s.opened[1]?.notice).toBe("Automatic switching is on.");
});

describe("a refused action inside the screen", () => {
  const refuse = (b: AccountBackend) => {
    b.switchTo = async () => {
      throw new Error(
        "Claude Code at /x does not match what claudish relies on: locks. Nothing changed."
      );
    };
  };

  test("prints its line when the screen closes, and the command still exits 0", async () => {
    const f = backend("on");
    refuse(f.backend);
    const s = screen([{ kind: "use", id: SIDE }, { kind: "back" }]);
    const result = await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(result.stderr.join("\n")).toMatch(/does not match what claudish relies on/u);
    expect(result.exitCode).toBe(0);
    // The screen said it at once, on its notice line.
    expect(s.opened[1]?.notice).toMatch(/does not match/u);
  });

  test("the same switch outside the screen still exits 1", async () => {
    const f = backend("on");
    refuse(f.backend);
    const result = await dispatch(["switch", "claude", "side", "--yes"], f.backend, {
      terminal: NO_TTY,
    });
    expect(result.exitCode).toBe(1);
  });
});

describe("the priority order from the screen", () => {
  test("a moved order is pinned through the backend; the screen opens again on the moved account", async () => {
    const f = backend("on");
    const orders: (string[] | null)[] = [];
    f.backend.setPriority = async (order) => {
      orders.push(order);
      return [order ? "Priority order pinned: side, work." : "Priority order: measured again."];
    };
    const s = screen([
      { kind: "priority", order: [SIDE, WORK], focus: WORK },
      { kind: "priority", order: null },
      { kind: "cancel" },
    ]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(orders).toEqual([[SIDE, WORK], null]);
    expect(s.opened[1]).toMatchObject({
      notice: "Priority order pinned: side, work.",
      focusId: WORK,
    });
    expect(s.opened[2]?.notice).toBe("Priority order: measured again.");
  });

  test("a backend without a priority order says so", async () => {
    const f = backend("on");
    const s = screen([{ kind: "priority", order: [SIDE, WORK], focus: WORK }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(s.opened[1]?.notice).toMatch(/priority order is not supported/u);
  });
});

describe("the priority order from the selector", () => {
  test("offered with a priority writer; a moved order is pinned and the selector opens on it", async () => {
    const f = backend("on");
    const orders: (string[] | null)[] = [];
    f.backend.setPriority = async (order) => {
      orders.push(order);
      return ["Priority order pinned: side, work."];
    };
    const opened: { reorder?: boolean; notice?: string; focusId?: string }[] = [];
    const answers: AccountChoice[] = [
      { kind: "priority", order: [SIDE, WORK], focus: WORK },
      { kind: "cancel" },
    ];
    await dispatch(["switch", "claude"], f.backend, {
      terminal: TTY,
      selectAccount: async (input) => {
        opened.push({
          ...(input.reorder ? { reorder: true } : {}),
          ...(input.notice === undefined ? {} : { notice: input.notice }),
          ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
        });
        return answers.shift() ?? { kind: "cancel" };
      },
    });
    expect(opened[0]?.reorder).toBe(true);
    expect(orders).toEqual([[SIDE, WORK]]);
    expect(opened[1]).toMatchObject({
      reorder: true,
      notice: "Priority order pinned: side, work.",
      focusId: WORK,
    });
  });

  test("no priority writer: not offered", async () => {
    const f = backend("on");
    const opened: boolean[] = [];
    await dispatch(["switch", "claude"], f.backend, {
      terminal: TTY,
      selectAccount: async (input) => {
        opened.push(input.reorder === true);
        return { kind: "cancel" };
      },
    });
    expect(opened).toEqual([false]);
  });
});

describe("⏎ resolves against the rows as they are now", () => {
  test("an account that became active since the screen opened is not switched to again", async () => {
    const f = backend("on");
    let reads = 0;
    // The rows the screen opened with have work active; by the ⏎, side is active.
    f.backend.rows = async () => {
      reads++;
      return reads === 1
        ? rows
        : [
            { id: WORK, label: "work", table: { account: "work", windows: [] } },
            { id: SIDE, label: "side", table: { account: "side", windows: [], status: "active" } },
          ];
    };
    const s = screen([{ kind: "use", id: SIDE }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(f.calls.switched).toEqual([]);
    expect(s.opened[1]?.notice).toBe("side is already active.");
  });

  test("a failed re-read keeps the rows it had", async () => {
    const f = backend("on");
    let reads = 0;
    f.backend.rows = async () => {
      reads++;
      if (reads > 1) throw new Error("unreadable");
      return rows;
    };
    const s = screen([{ kind: "use", id: SIDE }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(f.calls.switched).toEqual([SIDE]);
  });
});

describe("Claude Code's account moves approved by claudish", () => {
  test("each opening of the screen runs the approvals, and the screen opens without waiting", async () => {
    const f = backend("on");
    let runs = 0;
    f.backend.syncAccountMoves = () => {
      runs++;
      // Never settles: the screen must not wait on it.
      return new Promise<void>(() => {});
    };
    const answers: AutoSwitchChoice[] = [{ kind: "stop" }, { kind: "back" }];
    let opened = 0;
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: async () => {
        opened++;
        return answers.shift() ?? { kind: "cancel" };
      },
    });
    expect(opened).toBe(2);
    expect(runs).toBe(2);
  });

  test("a refused run is never seen by the screen", async () => {
    const f = backend("on");
    f.backend.syncAccountMoves = async () => {
      throw new Error("lock held");
    };
    const result = await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: async () => ({ kind: "back" }),
    });
    expect(result.exitCode).toBe(0);
  });
});

describe("the one switcher", () => {
  test("the screen claims the switching when it opens and gives it back on every way out", async () => {
    for (const leave of [{ kind: "back" }, { kind: "cancel" }] as AutoSwitchChoice[]) {
      const sw = fakeSwitcher(null);
      const f = backend("on", sw.switcher);
      const s = screen([leave]);
      await dispatch(["autoswitch"], f.backend, {
        terminal: TTY,
        selectAccount: noSelector,
        autoSwitch: s.autoSwitch,
      });
      expect(sw.log[0]).toBe("claim");
      expect(sw.log[sw.log.length - 1]).toBe("stop");
    }
  });

  test("with no other owner, ⏎ asks first and then switches here", async () => {
    const sw = fakeSwitcher(null);
    const f = backend("on", sw.switcher);
    const s = screen([{ kind: "use", id: SIDE }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(sw.log).toContain(`request use ${SIDE}`);
    expect(f.calls.switched).toEqual([SIDE]);
  });

  test("with another owner, ⏎ queues the request, switches nothing here and waits on the screen", async () => {
    const sw = fakeSwitcher("tmux main:2");
    const f = backend("on", sw.switcher);
    const s = screen([{ kind: "use", id: SIDE }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(f.calls.switched).toEqual([]);
    expect(s.opened[1]).toEqual({ notice: "Asked tmux main:2 to switch to side.", focusId: SIDE });
    expect(s.pendings[1]).toMatchObject({
      id: "req1",
      owner: "tmux main:2",
      kind: "use",
      name: "side",
    });
    // the screen reads the answer through the pending request
    expect(await s.pendings[1]!.outcome("req1")).toEqual({ outcome: "done" });
  });

  test("f off gives the switching back, and f on takes it again; the screen stays open", async () => {
    const sw = fakeSwitcher(null);
    const f = backend("on", sw.switcher);
    const s = screen([{ kind: "stop" }, { kind: "start" }, { kind: "back" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(f.calls.follow).toEqual(["off", "on"]);
    expect(s.opened).toHaveLength(3);
    expect(sw.log).toEqual([
      "claim",
      "request follow-off",
      "stop",
      "request follow-on",
      "claim",
      "stop",
    ]);
  });

  test("a refused f off keeps the switching held", async () => {
    const sw = fakeSwitcher(null);
    const f = backend("on", sw.switcher);
    f.backend.setFollow = async () => {
      throw new Error("the settings file could not be written");
    };
    const s = screen([{ kind: "stop" }, { kind: "back" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(s.opened[1]?.notice).toBe("the settings file could not be written");
    expect(sw.log).toEqual(["claim", "request follow-off", "stop"]);
  });

  test("with another owner, f asks it to turn auto-switch off and stays on the screen", async () => {
    const sw = fakeSwitcher("tmux main:2");
    const f = backend("on", sw.switcher);
    const s = screen([{ kind: "stop" }, { kind: "cancel" }]);
    await dispatch(["autoswitch"], f.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(f.calls.follow).toEqual([]);
    expect(s.opened).toHaveLength(2);
    expect(s.opened[1]?.notice).toBe("Asked tmux main:2 to turn auto-switch off.");
    expect(s.pendings[1]?.kind).toBe("follow-off");
  });
});

describe("a to add an account from the screen", () => {
  const NEW = "cccccccccccc";
  const added: AccountRow = { id: NEW, label: "new", table: { account: "new", windows: [] } };

  /** A backend whose login decides the account (`decides`); signIn adds `added`. */
  function adding(decides: boolean) {
    const f = backend("on");
    let list = rows;
    const signIns: unknown[] = [];
    const b: AccountBackend = {
      ...f.backend,
      ...(decides ? { loginDecidesAccount: true as const } : {}),
      rows: async () => list,
      signIn: async (_ref, options) => {
        signIns.push(options);
        list = [...rows, added];
        return ["Added new."];
      },
    };
    return { backend: b, signIns };
  }

  /** A screen that answers `choices` in turn, recording whether each opening offered `a`. */
  function offering(choices: AutoSwitchChoice[]) {
    const opened: { add?: boolean; notice?: string; focusId?: string }[] = [];
    return {
      opened,
      autoSwitch: async (input: { add?: boolean; notice?: string; focusId?: string }) => {
        opened.push({
          ...(input.add === undefined ? {} : { add: input.add }),
          ...(input.notice === undefined ? {} : { notice: input.notice }),
          ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
        });
        return choices.shift() ?? { kind: "cancel" };
      },
    };
  }

  test("offered when a login decides the account; a runs the login in its dialog and reopens on the new account", async () => {
    const a = adding(true);
    const s = offering([{ kind: "add" }, { kind: "back" }]);
    const titles: string[] = [];
    const runner = (async () => ({ code: 0 })) as unknown as NonNullable<
      ReturnType<NonNullable<AccountDispatchDeps["loginRunner"]>>
    >;
    const result = await dispatch(["autoswitch"], a.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
      loginRunner: (title) => {
        titles.push(title);
        return runner;
      },
    });
    expect(s.opened[0]?.add).toBe(true);
    // The login ran once, in the dialog titled for adding, not from the harness.
    expect(titles).toEqual(["add claude"]);
    expect(a.signIns).toEqual([{ fromHarness: false, runLogin: runner }]);
    // The screen opened again, on the new account, with the login's line.
    expect(s.opened[1]).toEqual({ add: true, notice: "Added new.", focusId: NEW });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Added new.");
  });

  test("not offered when the backend's login does not decide the account", async () => {
    const a = adding(false);
    const s = offering([{ kind: "back" }]);
    await dispatch(["autoswitch"], a.backend, {
      terminal: TTY,
      selectAccount: noSelector,
      autoSwitch: s.autoSwitch,
    });
    expect(s.opened[0]?.add).toBeUndefined();
    expect(a.signIns).toEqual([]);
  });
});
