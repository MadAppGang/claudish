import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountBackend, AccountRow, LoginRunner, SignedInAccount } from "./backend.js";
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

import type { LoginStep, LoginSteps } from "./login-renewal.js";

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

type Attempt =
  | { landed: string | SignedInAccount; stillDue?: boolean }
  | { error: Error; afterRunner?: boolean; newActive?: string }
  | { unreported: true };

const start = row("held", null, { active: true });
const due = [start, row("one", 1), row("two", 2)];

function script(
  initial: AccountRow[],
  answers: Array<"login" | "skip" | "stop">,
  attempts: Attempt[],
  switchError?: Error
) {
  let rows = initial;
  const shown: LoginStep[] = [];
  const closing: string[][] = [];
  const events: string[] = [];
  const notes: string[] = [];
  const activate = (id: string) => {
    rows = rows.map((r) => ({
      ...r,
      table: {
        ...r.table,
        status: r.id === id ? "active" : r.table.status === "active" ? undefined : r.table.status,
      },
    }));
  };
  const runLogin: LoginRunner = async () => 0;
  const backend: AccountBackend = {
    rows: async () => rows,
    signIn: async (target, options) => {
      if (!("ref" in target)) throw new Error("expected a named login");
      events.push("browser:" + target.ref.id);
      notes.push(options.note ?? "");
      const attempt = attempts.shift();
      if (!attempt) throw new Error("unexpected browser launch");
      if ("error" in attempt) {
        if (attempt.afterRunner) {
          if (!options.runLogin) throw new Error("missing scripted runner");
          await options.runLogin("/unused", [], {});
        }
        if (attempt.newActive) activate(attempt.newActive);
        throw attempt.error;
      }
      if ("unreported" in attempt) return ["Login reported no account."];
      const landed =
        typeof attempt.landed === "string"
          ? {
              id: attempt.landed,
              label: attempt.landed,
              email: attempt.landed + "@example.com",
              added: false,
            }
          : attempt.landed;
      rows = rows.map((r) =>
        r.id === landed.id && !attempt.stillDue
          ? { ...r, loginEnds: undefined, table: { ...r.table, status: undefined } }
          : r
      );
      if (!rows.some((r) => r.id === landed.id)) rows = [...rows, row(landed.id, null)];
      activate(landed.id);
      options.onAccount?.(landed);
      return [`Logged in again as ${landed.email ?? landed.label}.`];
    },
    switchTo: async (ref) => {
      events.push("switch:" + ref.id);
      if (switchError) throw switchError;
      activate(ref.id);
      return [`Claude Code now uses ${ref.id}@example.com.`];
    },
    remove: async () => forbidden(),
    stats: async () => forbidden(),
  };
  const steps: LoginSteps = {
    ask: async (step) => {
      shown.push(step);
      events.push("step:" + step.account.email);
      // A stop bounds a regression that asks again after the scripted answers.
      return answers.shift() ?? "stop";
    },
    finished: async (lines) => {
      events.push("closing");
      closing.push(lines);
    },
  };
  return { backend, runLogin, steps, shown, closing, events, notes };
}

const go = (s: ReturnType<typeof script>, only?: string): Promise<string[]> =>
  renewal.runLogins(s.backend, { only, runLogin: s.runLogin, steps: s.steps });
const email = (id: string) => id + "@example.com";

function step(id: string, n: number, total: number, message?: LoginStep["message"]): LoginStep {
  return { step: n, total, account: { email: email(id) }, skip: true, ...(message && { message }) };
}

const ok = (text: string) => ({ text, tone: "ok" as const });
const warn = (text: string) => ({ text, tone: "warn" as const });
const error = (text: string) => ({ text, tone: "error" as const });

// REGRESSION: one key opened a browser login for every account in turn, with no stop and no word about a wrong account.
test("asks before every launch and retries the same account after a wrong login", async () => {
  const s = script(
    due,
    ["login", "login", "login"],
    [{ landed: "held" }, { landed: "one" }, { landed: "two" }]
  );
  const lines = await go(s);
  expect(s.events).toEqual([
    "step:one@example.com",
    "browser:one",
    "step:one@example.com",
    "browser:one",
    "step:two@example.com",
    "browser:two",
    "switch:held",
    "closing",
  ]);
  expect(s.shown).toEqual([
    step("one", 1, 2),
    step("one", 1, 2, warn("Wrong account: held@example.com.")),
    step("two", 2, 2, ok("Outstanding! 1 left.")),
  ]);
  expect(s.notes).toEqual([
    "Log in as one@example.com (1 of 2).",
    "Log in as one@example.com (1 of 2).",
    "Log in as two@example.com (2 of 2).",
  ]);
  expect(s.closing).toEqual([["Outstanding! All 2 done."]]);
  expect(lines.at(-1)).toBe("2 accounts logged in.");
});

test("accepts a different pending account by ID and never asks for it again", async () => {
  const s = script(due, ["login", "login"], [{ landed: "two" }, { landed: "one", stillDue: true }]);
  expect((await go(s)).at(-1)).toBe("2 accounts logged in.");
  expect(s.shown).toEqual([
    step("one", 1, 2),
    step("one", 2, 2, ok("two@example.com is done. 1 left.")),
  ]);
  expect(s.notes).toEqual([
    "Log in as one@example.com (1 of 2).",
    "Log in as one@example.com (2 of 2).",
  ]);
});

test("does not count the same successful account twice", async () => {
  const s = script(
    due,
    ["login", "login", "login"],
    [{ landed: "one" }, { landed: "one" }, { landed: "two" }]
  );
  await go(s);
  expect(s.shown).toEqual([
    step("one", 1, 2),
    step("two", 2, 2, ok("Outstanding! 1 left.")),
    step("two", 2, 2, warn("Wrong account: one@example.com.")),
  ]);
});

test("skipping shows no message, records the skipped email and keeps the total fixed", async () => {
  const s = script(due, ["skip", "login"], [{ landed: "two" }]);
  expect((await go(s)).at(-1)).toBe("1 of 2 accounts logged in.");
  expect(s.shown).toEqual([step("one", 1, 2), step("two", 2, 2)]);
  expect(s.events).not.toContain("browser:one");
  expect(s.closing).toEqual([["1 of 2 done.", "Skipped: one@example.com."]]);
});

test("a skipped account can count as done after a later login", async () => {
  const s = script(
    [...due, row("three", 3)],
    ["skip", "login", "login", "login"],
    [{ landed: "one" }, { landed: "two" }, { landed: "three" }]
  );
  expect((await go(s)).at(-1)).toBe("3 accounts logged in.");
  expect(s.shown).toEqual([
    step("one", 1, 3),
    step("two", 2, 3),
    step("two", 2, 3, ok("one@example.com is done. 2 left.")),
    step("three", 3, 3, ok("Outstanding! 1 left.")),
  ]);
  expect(s.closing).toEqual([["Outstanding! All 3 done."]]);
});

test("a newly added account with the same email is wrong; stop restores the starting account", async () => {
  const s = script(
    [start, row("one", 1, { orgName: "Personal" })],
    ["login", "stop"],
    [
      {
        landed: {
          id: "new",
          label: "new",
          email: "ONE@example.com",
          orgName: "Wor\x1bk",
          added: true,
        },
      },
    ]
  );
  await go(s);
  expect(s.shown).toEqual([
    step("one", 1, 1),
    {
      ...step("one", 1, 1, warn("Wrong account: ONE@example.com (Work). Added to your accounts.")),
      account: { email: email("one"), orgName: "Personal" },
    },
  ]);
  expect(s.events.at(-1)).toBe("switch:held");
  expect(s.closing).toEqual([]);
});

test("shows the requested organization when two known accounts share an email", async () => {
  const s = script(
    [
      start,
      row("one", 1, { orgName: "Personal" }),
      row("other", null, { email: "ONE@example.com" }),
    ],
    ["stop"],
    []
  );
  await expect(go(s)).rejects.toBeInstanceOf(AccountCancelled);
  expect(s.shown[0]?.account).toEqual({ email: email("one"), orgName: "Personal" });
});

test("retries a cancelled dialog and an ordinary error, then closes a one-account run", async () => {
  const s = script(
    [start, row("one", 1)],
    ["login", "login", "login"],
    [
      { error: new AccountCancelled() },
      { error: new Error("Login changed while it was being checked.") },
      { landed: "one" },
    ]
  );
  await go(s);
  expect(s.shown).toEqual([
    step("one", 1, 1),
    step("one", 1, 1, warn("Login not finished.")),
    step("one", 1, 1, error("Login changed while it was being checked.")),
  ]);
  expect(s.notes).toEqual(Array(3).fill("Log in as one@example.com."));
  expect(s.closing).toEqual([["Outstanding!"]]);
});

test("a login without a reported account returns to the same step as an error", async () => {
  const s = script([start, row("one", 1)], ["login", "stop"], [{ unreported: true }]);
  await expect(go(s)).rejects.toBeInstanceOf(AccountCancelled);
  expect(s.shown[1]).toMatchObject({
    step: 1,
    account: { email: email("one") },
    message: { tone: "error" },
  });
  expect(s.closing).toEqual([]);
});

test.each([
  {
    kind: "before the program starts",
    failure: new Error("Cannot find Claude Code"),
    afterRunner: false,
  },
  { kind: "when cancelled", failure: new AccountCancelled(), afterRunner: true },
  {
    kind: "after exit 2",
    failure: new AccountCommandError(2, "Needs a terminal"),
    afterRunner: true,
  },
])("does not switch back after a failure $kind", async ({ failure, afterRunner }) => {
  const s = script(due, ["login", "stop"], [{ error: failure, afterRunner, newActive: "two" }]);
  await go(s).catch((e) => {
    expect(e instanceof AccountCancelled || e === failure).toBe(true);
  });
  expect(s.events).not.toContain("switch:held");
  expect(s.closing).toEqual([]);
});

test("switches back and returns the restored account line after a started login fails and the user stops", async () => {
  const s = script(
    due,
    ["login", "stop"],
    [{ error: new Error("Cannot check the new login"), afterRunner: true, newActive: "two" }]
  );
  expect(await go(s)).toContain("Claude Code now uses held@example.com.");
  expect(s.events.at(-1)).toBe("switch:held");
});

test("exit 3 aborts the run even after a successful login", async () => {
  const s = script(
    due,
    ["login", "login"],
    [{ landed: "one" }, { error: new AccountCommandError(3, "Outcome unknown") }]
  );
  await expect(go(s)).rejects.toMatchObject({ exitCode: 3, message: "Outcome unknown" });
  expect(s.events).toEqual([
    "step:one@example.com",
    "browser:one",
    "step:two@example.com",
    "browser:two",
  ]);
});

test("a failed switch back still shows the closing screen and preserves the login line", async () => {
  const s = script(
    due,
    ["login", "skip"],
    [{ landed: "one" }],
    new AccountCommandError(1, "Cannot restore login")
  );
  await expect(go(s)).rejects.toMatchObject({
    exitCode: 1,
    message: "Cannot restore login",
    stdout: expect.arrayContaining(["Logged in again as one@example.com."]),
  });
  expect(s.events.slice(-2)).toEqual(["switch:held", "closing"]);
  expect(s.closing).toEqual([["1 of 2 done.", "Skipped: two@example.com."]]);
});

test("skipping everything opens neither the browser nor the closing screen", async () => {
  const s = script(due, ["skip", "skip"], []);
  expect((await go(s)).at(-1)).toBe("0 of 2 accounts logged in.");
  expect(s.events).toEqual(["step:one@example.com", "step:two@example.com"]);
});

test("one selected account opens the browser straight away, then restores the start account", async () => {
  const s = script(due, [], [{ landed: "two" }]);
  expect((await go(s, "two")).at(-1)).toBe("Logged in again as two@example.com.");
  expect(s.events).toEqual(["browser:two", "switch:held"]);
  expect(s.notes).toEqual(["Log in as two@example.com."]);
});

test.each([
  ["gone", "missing", due],
  ["disabled", "one", [start, row("one", 1, { enabled: false })]],
  ["no longer in need", "one", [start, row("one", null)]],
] as const)("one selected account that is %s starts no browser", async (_why, only, rows) => {
  const s = script([...rows], [], [{ landed: "one" }]);
  expect(await go(s, only)).toEqual(["That account needs no login."]);
  expect(s.events).toEqual([]);
});

test("does not switch back when the rows show the starting account active again", async () => {
  const s = script([start, row("one", 1)], ["login"], [{ landed: "one" }]);
  let reads = 0;
  const { rows } = s.backend;
  s.backend.rows = async () => (++reads === 1 ? rows() : [start, row("one", null)]);
  expect((await go(s)).at(-1)).toBe("Logged in again as one@example.com.");
  expect(s.events).toEqual(["step:one@example.com", "browser:one", "closing"]);
});

test.each([
  ["another", "one", true],
  ["the starting", "held", false],
])(
  "with rows that cannot be read, %s account reported last decides the switch back",
  async (_which, last, switches) => {
    const s = script(
      [row("held", 3, { active: true }), row("one", 1)],
      ["login", "login"],
      last === "one"
        ? [{ landed: "held" }, { landed: "one" }]
        : [{ landed: "one" }, { landed: "held" }]
    );
    let reads = 0;
    const { rows } = s.backend;
    s.backend.rows = async () => {
      if (++reads > 1) throw new Error("The account list is unreadable.");
      return rows();
    };
    expect((await go(s)).at(-1)).toBe("2 accounts logged in.");
    expect(s.events.includes("switch:held")).toBe(switches);
  }
);

test("lines a failed login leaves are kept in the run's lines", async () => {
  const s = script(
    [start, row("one", 1)],
    ["login", "login"],
    [
      { error: new AccountCommandError(1, "Changed back.", ["MCP logins are gone."]) },
      { landed: "one" },
    ]
  );
  const lines = await go(s);
  expect(lines[0]).toBe("MCP logins are gone.");
  expect(lines).toContain("Logged in again as one@example.com.");
});

/** A login that reached `id` and was saved, but that Anthropic answered 401 to. */
const rejected = (id: string): Attempt => ({
  landed: { id, label: id, email: email(id), added: false, rejected: true },
});
const NOT_ACCEPTED = "Login not accepted.";

test("a rejected login is not done: the same account is asked again", async () => {
  const s = script(due, ["login", "login", "skip"], [rejected("one"), { landed: "one" }]);
  expect((await go(s)).at(-1)).toBe("1 of 2 accounts logged in.");
  expect(s.shown).toEqual([
    step("one", 1, 2),
    step("one", 1, 2, error(NOT_ACCEPTED)),
    step("two", 2, 2, ok("Outstanding! 1 left.")),
  ]);
});

test("one selected account whose login is rejected is asked again, and says so when stopped", async () => {
  const s = script(due, ["stop"], [rejected("two")]);
  const lines = await go(s, "two");
  expect(s.shown).toEqual([{ ...step("two", 1, 1, error(NOT_ACCEPTED)), skip: false }]);
  expect(lines).toContain(NOT_ACCEPTED);
  expect(lines.at(-1)).toBe("two@example.com still needs a login.");
});

test.each([undefined, "one"])(
  "with nobody to ask, a rejected login ends the run with exit 1 (only: %p)",
  async (only) => {
    const s = script(due, [], [rejected("one")]);
    const err = await renewal
      .runLogins(s.backend, { ...(only ? { only } : {}) })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      exitCode: 1,
      message: NOT_ACCEPTED,
      stdout: expect.arrayContaining(["Logged in again as one@example.com."]),
    });
    expect(s.events).toEqual(["browser:one", "switch:held"]);
  }
);

test("a run stopped after a failed login returns the lines that login left", async () => {
  const failed = new AccountCommandError(1, "Changed back.", ["MCP logins are gone."]);
  const s = script(due, ["login", "stop"], [{ error: failed }]);
  expect(await go(s)).toEqual(["MCP logins are gone."]);
});

test.each([
  ["stopped", ["login", "stop"], []],
  ["stopped after a cancelled retry", ["login", "login", "stop"], [new AccountCancelled()]],
  ["skipped", ["login", "skip"], []],
] as const)("a login that ran and failed, then %s: the run says that failure", async (...c) => {
  const [, answers, later] = c;
  const failed = new Error("Claude Code's login changed while adding. Run this again.");
  const s = script(
    [start, row("one", 1)],
    [...answers],
    [{ error: failed, afterRunner: true }, ...later.map((error) => ({ error }))]
  );
  expect(await go(s)).toEqual([failed.message]);
});

test("a refused switch back after a failed login and a cancelled one keeps the failure", async () => {
  const s = script(
    due,
    ["login", "login", "stop"],
    [
      { error: new Error("Login check failed."), afterRunner: true, newActive: "one" },
      { error: new AccountCancelled() },
    ],
    new AccountCommandError(1, "Cannot restore login")
  );
  await expect(go(s)).rejects.toMatchObject({ stdout: ["Login check failed."] });
});

test("a cancel with nobody to ask returns the lines of the logins before it", async () => {
  const s = script(due, [], [{ landed: "one" }, { error: new AccountCancelled() }]);
  expect(await renewal.runLogins(s.backend, {})).toContain("Logged in again as one@example.com.");
});

test.each([
  { name: "one selected account", only: "two", answers: [] },
  { name: "a stopped run", only: undefined, answers: ["login", "stop"] as const },
])("$name: a refused switch back keeps the failed login's error and lines", async (c) => {
  const failed = new AccountCommandError(1, "Login check failed.", ["MCP logins are gone."]);
  const s = script(
    due,
    [...c.answers],
    [{ error: failed, afterRunner: true, newActive: "one" }],
    new AccountCommandError(1, "Cannot restore login")
  );
  await expect(go(s, c.only)).rejects.toMatchObject({
    message: "Cannot restore login",
    stdout: ["MCP logins are gone.", "Login check failed."],
  });
});

test.each([new AccountCancelled(), new Error("Login refused.")])(
  "one selected account returns the first cancel or failure without asking again ($message)",
  async (failure) => {
    const s = script(due, [], [{ error: failure }]);
    await expect(go(s, "two")).rejects.toThrow(failure.message);
    expect(s.events).toEqual(["browser:two"]);
  }
);

test("a step falls back to the account label and waits without switching or launching a browser", async () => {
  const s = script([start, row("one", 1, { email: undefined, label: "work" })], ["stop"], []);
  await expect(go(s)).rejects.toBeInstanceOf(AccountCancelled);
  expect(s.shown).toEqual([{ ...step("one", 1, 1), account: { email: "work" } }]);
  expect(s.events).toEqual(["step:work"]);
});

test.each([
  { name: "stop", ending: null },
  { name: "cancel", ending: new AccountCancelled() },
  { name: "failure", ending: new Error("Login refused.") },
])("one account after a wrong login restores on $name and returns a notice", async ({ ending }) => {
  const s = script(
    due,
    [ending ? "login" : "stop"],
    [{ landed: "one" }, ...(ending ? [{ error: ending }] : [])]
  );
  const lines = await go(s, "two");
  expect(lines.at(-1)).toBe("two@example.com still needs a login.");
  if (ending && !(ending instanceof AccountCancelled)) expect(lines).toContain(ending.message);
  expect(s.shown).toEqual([
    { ...step("two", 1, 1, warn("Wrong account: one@example.com.")), skip: false },
  ]);
  expect(s.events[0]).toBe("browser:two");
  expect(s.events.at(-1)).toBe("switch:held");
  expect(s.closing).toEqual([]);
});
