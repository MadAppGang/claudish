import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type {
  AccountBackend,
  AccountRow,
  AutoSwitchChoice,
  LoginRunner,
  ScreenSwitcher,
} from "./backend.js";
import type { AccountDispatchDeps } from "./dispatch.js";
import type { LoginStep } from "./login-renewal.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-renewal-test-"));
const saved = new Map<string, string | undefined>();
for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"]) {
  saved.set(key, process.env[key]);
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected network or Keychain access");
}
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
setKeychainTestDeps({ run: forbidden, runAsync: forbidden, spawnAsync: forbidden });
afterAll(() => {
  setKeychainTestDeps(null);
  globalThis.fetch = fetchBefore;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { runAccountCommand } = await import("./dispatch.js");
const { parseAccountArgv } = await import("./grammar.js");
const { AccountCancelled, AccountCommandError } = await import("./errors.js");

function refusal(argv: string[]) {
  const result = parseAccountArgv(argv);
  if (result.ok)
    throw new Error(`expected exit 2 for ${argv.join(" ")}; command parsed successfully`);
  expect(result.exitCode).toBe(2);
  return result.stderr;
}

test("A: login claude accepts --ending without changing plain login", () => {
  for (const [args, ending] of [
    [["--ending"], true],
    [[], undefined],
  ] as const) {
    const result = parseAccountArgv(["login", "claude", ...args]);
    if (!result.ok) throw new Error(result.stderr);
    expect(result.command.ending).toBe(ending);
  }
});

test.each(
  [
    ["login", "codex", "--ending"],
    ["login", "--ending"],
  ].map((argv) => ({ argv }))
)("A: $argv refuses --ending without Claude", ({ argv }) =>
  expect(refusal(argv)).toContain("--ending works with claude only")
);

test("A: --ending refuses an account name", () => {
  expect(refusal(["login", "claude", "work", "--ending"])).toContain("Use --ending on its own");
});

test.each([
  { flags: ["--id", "x"] },
  { flags: ["--enable"] },
  { flags: ["--rename", "y"] },
  { flags: ["--from-claude-code"] },
])("A: --ending refuses $flags", ({ flags }) => {
  refusal(["login", "claude", ...flags, "--ending"]);
});

test("A: add does not recognize --ending", () => {
  expect(refusal(["add", "claude", "--ending"])).toMatch(/unknown flag --ending/i);
});

const NOW = Date.UTC(2026, 11, 29);
function row(id: string, hours?: number, status?: "active" | "disabled"): AccountRow {
  const email = `${id}@example.com`;
  return {
    id,
    label: id,
    email,
    enabled: status !== "disabled",
    table: { account: email, windows: [], ...(status ? { status } : {}) },
    ...(hours === undefined
      ? {}
      : { loginEnds: { at: NOW + hours * 3_600_000, text: "Login ends soon" } }),
  };
}

function fake(
  initial: AccountRow[],
  errors: Record<number, Error> = {},
  switchError?: Error,
  switcher?: ScreenSwitcher
) {
  let rows = initial;
  const calls: Array<{
    target: Parameters<AccountBackend["signIn"]>[0];
    note?: string;
    runner?: LoginRunner;
  }> = [];
  const switched: Array<{ id: string; yes: boolean; after: number }> = [];
  function activate(id: string) {
    rows = rows.map((r) => {
      if (r.table.status === "disabled") return r;
      const { status: _, ...table } = r.table;
      if (r.id !== id) return { ...r, table };
      const { loginEnds: _date, ...rest } = r;
      return { ...rest, table: { ...table, status: "active" } };
    });
  }
  const backend: AccountBackend = {
    rows: async () => rows,
    setFollow: async () => [],
    loginDecidesAccount: true,
    signIn: async (target, options) => {
      calls.push({ target, note: options.note, runner: options.runLogin });
      if (errors[calls.length]) throw errors[calls.length];
      if (!("ref" in target)) throw new Error("expected an existing account");
      const account = rows.find((r) => r.id === target.ref.id);
      if (!account) throw new Error("expected a known account");
      activate(account.id);
      options.onAccount?.({
        id: account.id,
        label: account.label,
        email: account.email,
        added: false,
      });
      return [`Signed in as ${target.ref.id}@example.com.`];
    },
    switchTo: async ({ id }, { yes }) => {
      switched.push({ id, yes, after: calls.length });
      if (switchError) throw switchError;
      activate(id);
      return [];
    },
    live: () => ({
      intervalMs: 60_000,
      refresh: async () => ({ kind: "rows", rows, follow: "on", events: [] }),
      drain: () => [],
      settle: async () => {},
      switching: () => false,
      followState: async () => "on",
      ...(switcher ? { switcher } : {}),
    }),
    remove: async () => forbidden(),
    stats: async () => forbidden(),
  };
  return { backend, calls, switched };
}

async function dispatch(
  backend: AccountBackend,
  argv = ["login", "claude", "--ending"],
  deps: Partial<AccountDispatchDeps> = {}
) {
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  return runAccountCommand(parsed.command, {
    terminal: { stdinTTY: true, stdoutTTY: true },
    backendFor: async () => backend,
    loginSteps: scripted("login", "login").open,
    ...deps,
  });
}

test("B: sends the earliest eligible login first and the active login last, with browser notes", async () => {
  const f = fake([
    row("active", 1, "active"),
    row("disabled", 0, "disabled"),
    row("other", 40),
    row("undated"),
  ]);
  const result = await dispatch(f.backend);
  expect(f.calls.map(({ target, note }) => ({ target, note }))).toEqual([
    {
      target: { ref: { id: "other" } },
      note: "Log in as other@example.com (1 of 2).",
    },
    {
      target: { ref: { id: "active" } },
      note: "Log in as active@example.com (2 of 2).",
    },
  ]);
  expect(result.stdout.at(-1)).toBe("2 accounts logged in.");
  expect(result.exitCode).toBe(0);
});

test("B: sorts non-active rows by date and restores an undated active account after all sign-ins", async () => {
  const f = fake([row("active", undefined, "active"), row("later", 40), row("earlier", 12)]);
  const result = await dispatch(f.backend);
  expect(f.calls.map(({ target }) => target)).toEqual([
    { ref: { id: "earlier" } },
    { ref: { id: "later" } },
  ]);
  expect(f.switched).toEqual([{ id: "active", yes: true, after: 2 }]);
  expect(result.stdout.at(-1)).toBe("2 accounts logged in.");
  expect(result.exitCode).toBe(0);
});

test("B: no eligible login prints the no-op message and starts no sign-in", async () => {
  const f = fake([row("active", undefined, "active"), row("disabled", 0, "disabled")]);
  const result = await dispatch(f.backend);
  expect(f.calls).toEqual([]);
  expect(result).toEqual({ exitCode: 0, stderr: [], stdout: ["No logins end soon."] });
});

function scripted(...answers: Array<"login" | "skip" | "stop">) {
  const shown: LoginStep[] = [];
  const closing: string[][] = [];
  const open = () => ({
    ask: async (step: LoginStep) => {
      shown.push(step);
      return answers.shift() ?? ("stop" as const);
    },
    finished: async (lines: string[]) => {
      closing.push(lines);
    },
  });
  return { shown, closing, open };
}

test("--ending gives a plain error to the same step and lets the user skip it", async () => {
  const message = "The second login was refused.";
  const f = fake([row("first", 2), row("second", 3)], { 2: new Error(message) });
  const ui = scripted("login", "login", "skip");
  const result = await dispatch(f.backend, undefined, { loginSteps: ui.open });
  expect(result.exitCode).toBe(0);
  expect(ui.shown[2]).toMatchObject({
    step: 2,
    total: 2,
    account: { email: "second@example.com" },
    message: { text: message, tone: "error" },
  });
  expect(ui.closing).toEqual([["1 of 2 done.", "Skipped: second@example.com."]]);
  expect(result.stdout.at(-1)).toBe("1 of 2 accounts logged in.");
});

test("--ending lets the user stop after a cancelled dialog without a switch", async () => {
  const f = fake([row("active", undefined, "active"), row("first", 2)], {
    1: new AccountCancelled(),
  });
  const ui = scripted("login", "stop");
  const result = await dispatch(f.backend, undefined, { loginSteps: ui.open });
  expect(ui.shown[1]).toMatchObject({
    step: 1,
    total: 1,
    skip: true,
    message: { text: "Login not finished.", tone: "warn" },
  });
  expect(f.calls).toHaveLength(1);
  expect(f.switched).toEqual([]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.join("\n")).toContain("Cancelled");
});

test("--ending draws no screen without a terminal and checks for due rows before refusing", async () => {
  const { NEEDS_TERMINAL } = await import("../auth/accounts/claude-harness-login.js");
  const deps: Partial<AccountDispatchDeps> = {
    terminal: { stdinTTY: false, stdoutTTY: false },
    loginRunner: () => forbidden(),
    loginSteps: () => forbidden(),
    selectAccount: async () => forbidden(),
  };
  const empty = fake([row("active", undefined, "active")]);
  expect(await dispatch(empty.backend, undefined, deps)).toEqual({
    exitCode: 0,
    stderr: [],
    stdout: ["No logins end soon."],
  });
  expect(empty.calls).toEqual([]);
  const due = fake([row("first", 2)], { 1: new AccountCommandError(2, NEEDS_TERMINAL) });
  const result = await dispatch(due.backend, undefined, deps);
  expect(result.exitCode).toBe(2);
  expect(result.stderr.join("\n")).toContain(NEEDS_TERMINAL);
  expect(due.calls.every((call) => call.runner === undefined)).toBe(true);
});

test("--ending help explains the guided run", async () => {
  const { ACCOUNTS_HELP_BODY } = await import("./help.js");
  const line = ACCOUNTS_HELP_BODY.split("\n").find((s) => s.trimStart().startsWith("--ending"));
  expect(line?.trim().replace(/ {2,}/g, "  ")).toBe(
    "--ending  log in to every Claude account that needs it, one by one"
  );
});

test("--ending reports a failed switch back after the closing screen", async () => {
  const f = fake(
    [row("held", undefined, "active"), row("first", 2)],
    {},
    new Error("Cannot switch back.")
  );
  const ui = scripted("login");
  const result = await dispatch(f.backend, undefined, { loginSteps: ui.open });
  expect(ui.closing).toEqual([["Outstanding!"]]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.join("\n")).toContain("Cannot switch back.");
});

test.each([
  { action: { kind: "login-all" } as const, failure: false, expected: "2 accounts logged in." },
  {
    action: { kind: "login", id: "second" } as const,
    failure: false,
    expected: "Signed in as second@example.com.",
  },
  { action: { kind: "login-all" } as const, failure: true, expected: "Cannot switch back." },
  {
    action: { kind: "login", id: "second" } as const,
    failure: true,
    expected: "Cannot switch back.",
  },
])(
  "auto-switch reopens after $action.kind with '$expected'",
  async ({ action, failure, expected }) => {
    const f = fake(
      [row("held", undefined, "active"), row("first", 2), row("second", 3)],
      {},
      failure ? new Error("Cannot switch back.") : undefined
    );
    const screens: Array<{ notice?: string; noticeFailed?: boolean; focusId?: string }> = [];
    const ran: Array<Parameters<LoginRunner>> = [];
    const runner: LoginRunner = async (...call) => {
      ran.push(call);
      return 7;
    };
    const ui = scripted("login", "login");
    const result = await dispatch(f.backend, ["autoswitch"], {
      selectProvider: async (_verb, entries) => entries.find(({ key }) => key === "claude") ?? null,
      selectAccount: async () => ({ kind: "cancel" }),
      loginRunner: () => runner,
      loginSteps: ui.open,
      autoSwitch: async (input) => {
        screens.push(input);
        return screens.length === 1 ? action : { kind: "back" };
      },
    });
    const one = action.kind === "login";
    expect(screens, result.stderr.join("\n")).toHaveLength(2);
    expect(f.calls.map(({ target }) => target)).toEqual([
      ...(one ? [] : [{ ref: { id: "first" } }]),
      { ref: { id: "second" } },
    ]);
    // Each login was handed a runner that reaches the dialog's own, arguments and exit code intact.
    expect(ran).toEqual([]);
    for (const [i, { runner: supplied }] of f.calls.entries()) {
      const call: Parameters<LoginRunner> = [
        `/claude-${i}`,
        ["auth", "login"],
        { N: `${i}` },
        "note",
      ];
      expect(await supplied?.(...call)).toBe(7);
      expect(ran).toHaveLength(i + 1);
      expect(ran[i]).toEqual(call);
    }
    expect(ui.shown).toHaveLength(one ? 0 : 2);
    expect(ui.closing).toEqual(one ? [] : [["Outstanding! All 2 done."]]);
    expect(result.exitCode).toBe(0);
    expect(screens[1]?.notice).toBe(expected);
    if (one) expect(screens[1]?.focusId).toBe("second");
    if (failure) expect(screens[1]?.noticeFailed).toBe(true);
  }
);

/** A switcher that logs its calls; `mine` false: another session holds the switching. */
function loggedSwitcher(log: string[], mine = true): ScreenSwitcher {
  return {
    claim: async (o) => {
      log.push(o?.requests === false ? "hold" : "claim");
      return mine;
    },
    stop: async () => {
      log.push("give back");
    },
    request: async () => ({ kind: "run-here" }),
    outcome: async () => null,
  };
}

/** Opens the auto-switch screen, answers it with `choices`, and logs what ran in which order. */
async function autoswitchLog(
  choices: AutoSwitchChoice[],
  answers: Array<"login" | "skip" | "stop">,
  o: {
    mine?: boolean;
    errors?: Record<number, Error>;
    /** What another session does to automatic switching during the first login. */
    elsewhere?: "on" | "off" | "unreadable";
  } = {}
) {
  const log: string[] = [];
  let follow: "on" | "off" | "unreadable" = "on";
  const opened: Array<{ fresh?: boolean }> = [];
  const f = fake(
    [row("held", undefined, "active"), row("first", 2), row("second", 3)],
    o.errors,
    undefined,
    loggedSwitcher(log, o.mine)
  );
  const { signIn, live } = f.backend;
  if (!live) throw new Error("expected a live view");
  f.backend.live = () => ({
    ...live(),
    followState: async () => {
      if (follow === "unreadable") throw new Error("unreadable");
      return follow;
    },
  });
  f.backend.setFollow = async (setting) => {
    follow = setting;
    return [];
  };
  f.backend.signIn = async (...call) => {
    follow = o.elsewhere ?? follow;
    log.push("login");
    return signIn(...call);
  };
  const result = await dispatch(f.backend, ["autoswitch"], {
    selectProvider: async (_verb, entries) => entries.find(({ key }) => key === "claude") ?? null,
    selectAccount: async () => ({ kind: "cancel" }),
    loginSteps: () => ({
      ask: async () => {
        log.push("ask");
        return answers.shift() ?? "stop";
      },
      finished: async () => {
        log.push("closing");
      },
    }),
    autoSwitch: async (input) => {
      log.push("screen");
      opened.push(input);
      return choices.shift() ?? { kind: "back" };
    },
  });
  return { log, opened, result };
}

test.each([true, false])(
  "the switching is given back while a step waits and held, serving nothing, during a login (ours: %p)",
  async (mine) => {
    const { log, result } = await autoswitchLog([{ kind: "login-all" }], ["login", "login"], {
      mine,
    });
    expect(result.exitCode).toBe(0);
    expect(log).toEqual([
      "claim",
      "screen",
      "hold",
      ...["give back", "ask", "hold", "login"],
      ...["give back", "ask", "hold", "login"],
      ...["give back", "closing"],
      "claim",
      "screen",
      "give back",
    ]);
  }
);

test("one login that fails takes the switching back before the screen opens again", async () => {
  const { log } = await autoswitchLog([{ kind: "login", id: "first" }], [], {
    errors: { 1: new Error("Login refused.") },
  });
  expect(log).toEqual(["claim", "screen", "hold", "login", "claim", "screen", "give back"]);
});

test.each([
  ["turned off by another session", [], "off", "give back"],
  ["turned off here and on by another session", [{ kind: "stop" }], "on", "claim"],
  ["unreadable", [], "unreadable", "claim"],
] as const)("auto-switch %s during a login is what decides after it", async (...c) => {
  const [, before, elsewhere, then] = c;
  const { log } = await autoswitchLog([...before, { kind: "login", id: "first" }], [], {
    elsewhere,
  });
  expect(log.slice(log.indexOf("hold"))).toEqual(["hold", "login", then, "screen", "give back"]);
});

test("with auto-switch turned off, a login does not take the switching for the screen", async () => {
  const { log } = await autoswitchLog([{ kind: "stop" }, { kind: "login", id: "first" }], []);
  expect(log.slice(log.indexOf("hold"))).toEqual([
    "hold",
    "login",
    "give back",
    "screen",
    "give back",
  ]);
});

test.each([{ kind: "login-all" }, { kind: "login", id: "first" }] as const)(
  "only the screen opened right after $kind drops the keys typed before it",
  async (choice) => {
    const { opened } = await autoswitchLog([{ kind: "stop" }, choice, { kind: "stop" }], ["stop"]);
    expect(opened.map(({ fresh }) => fresh === true)).toEqual([false, false, true, false]);
  }
);

test("autoswitch help names l and g", async () => {
  const { accountHelp } = await import("./help.js");
  const text = accountHelp("autoswitch").replace(/\s+/g, " ");
  expect(text).toContain("l logs in to the selected account and g to every one that needs it");
});
