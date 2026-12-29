import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountBackend, AccountRow, LoginRunner } from "./backend.js";
import type { AccountDispatchDeps } from "./dispatch.js";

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
  expect(refusal(argv)).toContain("--ending applies to claude only.")
);

test("A: --ending refuses an account name", () => {
  expect(refusal(["login", "claude", "work", "--ending"])).toContain(
    "--ending takes nothing else."
  );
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

function fake(initial: AccountRow[], errors: Record<number, Error> = {}) {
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
      activate(target.ref.id);
      return [`Signed in as ${target.ref.id}@example.com.`];
    },
    switchTo: async ({ id }, { yes }) => {
      switched.push({ id, yes, after: calls.length });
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
      note: "Login 1 of 2: in the browser, sign in as other@example.com.",
    },
    {
      target: { ref: { id: "active" } },
      note: "Login 2 of 2: in the browser, sign in as active@example.com.",
    },
  ]);
  expect(result.stdout.at(-1)).toBe("Renewed 2 of 2 logins.");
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
  expect(result.stdout.at(-1)).toBe("Renewed 2 of 2 logins.");
  expect(result.exitCode).toBe(0);
});

test("B: no eligible login prints the no-op message and starts no sign-in", async () => {
  const f = fake([row("active", undefined, "active"), row("disabled", 0, "disabled")]);
  const result = await dispatch(f.backend);
  expect(f.calls).toEqual([]);
  expect(result).toEqual({ exitCode: 0, stderr: [], stdout: ["No login ends within 3 days."] });
});

test("B: a failed second sign-in preserves the first sign-in output", async () => {
  const message = "The second login was refused.";
  const f = fake([row("first", 2), row("second", 3)], { 2: new AccountCommandError(1, message) });
  const result = await dispatch(f.backend);
  expect(f.calls).toHaveLength(2);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.join("\n")).toContain(message);
  expect(result.stdout).toContain("Signed in as first@example.com.");
});

test("B: cancelling the first sign-in exits successfully without restoring an account", async () => {
  const f = fake([row("active", undefined, "active"), row("first", 2), row("second", 3)], {
    1: new AccountCancelled(),
  });
  const result = await dispatch(f.backend);
  expect(f.calls).toHaveLength(1);
  expect(f.switched).toEqual([]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.join("\n")).toContain("Cancelled");
});

test.each([
  { failure: false, expected: "Renewed 2 of 2 logins." },
  { failure: true, expected: "Renewal was refused." },
])("C: renew reopens the screen with '$expected'", async ({ failure, expected }) => {
  const f = fake(
    [row("active", 1, "active"), row("first", 2)],
    failure ? { 2: new AccountCommandError(1, expected) } : {}
  );
  const screens: Array<{ notice?: string; noticeFailed?: boolean }> = [];
  const titles: string[] = [];
  const runner: LoginRunner = async () => {
    throw new Error("the fake backend must not open a browser");
  };
  const result = await dispatch(f.backend, ["autoswitch"], {
    selectProvider: async (_verb, entries) => entries.find(({ key }) => key === "claude") ?? null,
    selectAccount: async () => ({ kind: "cancel" }),
    loginRunner: (title) => {
      titles.push(title);
      return runner;
    },
    autoSwitch: async (input) => {
      screens.push(input);
      return screens.length === 1 ? { kind: "renew" } : { kind: "back" };
    },
  });
  expect(screens, result.stderr.join("\n")).toHaveLength(2);
  expect(f.calls.map(({ target, runner: supplied }) => [target, supplied])).toEqual([
    [{ ref: { id: "first" } }, runner],
    [{ ref: { id: "active" } }, runner],
  ]);
  expect(titles.length).toBeGreaterThan(0);
  expect(screens[1]?.notice).toBe(expected);
  if (failure) expect(screens[1]?.noticeFailed).toBe(true);
});
