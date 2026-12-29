/**
 * Renewing the logins that end soon: which rows, in which order, what each step says, and which
 * account is active afterwards. The backend is a fake whose browser signs in to a scripted account.
 */
import { describe, expect, test } from "bun:test";
import type { AccountBackend, AccountRow } from "./backend.js";
import { AccountCancelled, AccountCommandError } from "./errors.js";
import { endingRows, loginsEndingNotice, renewEndingLogins } from "./login-renewal.js";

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

/** `browser`: the account each sign-in lands on, in order; an Error is thrown instead. */
function fake(initial: AccountRow[], browser: (string | Error)[]) {
  let rows = initial;
  const notes: string[] = [];
  const switched: string[] = [];
  const activate = (id: string) => {
    rows = rows.map((r) => {
      const { status: _, ...table } = r.table;
      return { ...r, table: r.id === id ? { ...table, status: "active" } : table };
    });
  };
  const backend = {
    rows: async () => rows,
    signIn: async (_target, o) => {
      notes.push(o.note ?? "");
      const landed = browser.shift();
      if (landed === undefined) throw new Error("an unexpected sign-in");
      if (landed instanceof Error) throw landed;
      rows = rows.map((r) => {
        if (r.id !== landed) return r;
        const { loginEnds: _, ...rest } = r;
        return rest;
      });
      activate(landed);
      return [`Logged in again as ${landed}@example.com.`];
    },
    switchTo: async (ref) => {
      switched.push(ref.id);
      activate(ref.id);
      return [`Claude Code now uses ${ref.id}@example.com.`];
    },
    remove: async () => [],
    stats: async () => [],
  } satisfies AccountBackend;
  return {
    backend,
    notes,
    switched,
    active: () => rows.find((r) => r.table.status === "active")?.id,
  };
}

describe("endingRows", () => {
  test("takes the ending rows by end time, the active one last, and leaves out disabled ones", () => {
    const rows = [
      row("a", 1, { active: true }),
      row("b", 2),
      row("c", null),
      row("d", 0.5),
      row("e", 0.1, { enabled: false }),
    ];
    expect(endingRows(rows).map((r) => r.id)).toEqual(["d", "b", "a"]);
  });
});

describe("loginsEndingNotice", () => {
  test("says how many end and when the first does", () => {
    expect(loginsEndingNotice([row("a", 2), row("b", 1.5), row("c", null)], NOW)).toBe(
      "2 logins end soon, the first in 1d 12h. Press l to log in again."
    );
    expect(loginsEndingNotice([row("a", 2)], NOW)).toBe(
      "1 login ends in 2d. Press l to log in again."
    );
  });
  test("says when one has ended already", () => {
    expect(loginsEndingNotice([row("a", 2), row("b", -1)], NOW)).toBe(
      "2 logins end soon, the first has ended. Press l to log in again."
    );
    expect(loginsEndingNotice([row("b", -1)], NOW)).toBe(
      "1 login has ended. Press l to log in again."
    );
  });
  test("is absent when nothing ends", () => {
    expect(loginsEndingNotice([row("c", null)], NOW)).toBeUndefined();
  });
});

describe("renewEndingLogins", () => {
  test("names the account for each sign-in, and ends on the active account with no switch", async () => {
    const f = fake([row("a", 1, { active: true }), row("b", 2), row("c", null)], ["b", "a"]);
    const lines = await renewEndingLogins(f.backend, { fromHarness: false });
    expect(f.notes).toEqual([
      "Login 1 of 2: in the browser, sign in as b@example.com.",
      "Login 2 of 2: in the browser, sign in as a@example.com.",
    ]);
    expect(lines.at(-1)).toBe("Renewed 2 of 2 logins.");
    expect(f.switched).toEqual([]);
    expect(f.active()).toBe("a");
  });

  test("switches back to the account that was active when its own login does not end", async () => {
    const f = fake([row("a", null, { active: true }), row("b", 2)], ["b"]);
    await renewEndingLogins(f.backend, { fromHarness: false });
    expect(f.switched).toEqual(["a"]);
    expect(f.active()).toBe("a");
  });

  test("says so when the browser signed in to another account, and skips what is already renewed", async () => {
    const f = fake([row("a", null, { active: true }), row("b", 1), row("c", 2)], ["c"]);
    const lines = await renewEndingLogins(f.backend, { fromHarness: false });
    expect(f.notes).toHaveLength(1);
    expect(lines).toContain(
      "b@example.com was not renewed: the browser signed in to another account."
    );
    expect(lines.at(-1)).toBe("Renewed 1 of 2 logins.");
    expect(f.active()).toBe("a");
  });

  test("a cancelled sign-in stops, keeps what was done and goes back to the active account", async () => {
    const f = fake(
      [row("a", null, { active: true }), row("b", 1), row("c", 2)],
      ["b", new AccountCancelled()]
    );
    const lines = await renewEndingLogins(f.backend, { fromHarness: false });
    expect(lines.at(-1)).toBe("Stopped. Renewed 1 of 2 logins.");
    expect(f.active()).toBe("a");
  });

  test("a cancel before the first login changes nothing and is a cancel", async () => {
    const f = fake([row("a", null, { active: true }), row("b", 1)], [new AccountCancelled()]);
    await expect(renewEndingLogins(f.backend, { fromHarness: false })).rejects.toBeInstanceOf(
      AccountCancelled
    );
    expect(f.switched).toEqual([]);
  });

  test("a failed sign-in is the command's failure, with the lines so far", async () => {
    const f = fake(
      [row("a", null, { active: true }), row("b", 1), row("c", 2)],
      ["b", new AccountCommandError(1, "the login was not finished")]
    );
    const err = await renewEndingLogins(f.backend, { fromHarness: false }).catch((e) => e);
    expect(err).toBeInstanceOf(AccountCommandError);
    expect(err.message).toBe("the login was not finished");
    expect(err.stdout).toContain("Logged in again as b@example.com.");
    expect(f.active()).toBe("a");
  });

  test("an unknown outcome (exit 3) is never followed by a switch", async () => {
    const f = fake(
      [row("a", null, { active: true }), row("b", 1), row("c", 2)],
      ["b", new AccountCommandError(3, "stopped halfway")]
    );
    const err = await renewEndingLogins(f.backend, { fromHarness: false }).catch((e) => e);
    expect(err.exitCode).toBe(3);
    expect(f.switched).toEqual([]);
  });

  test("with nothing ending it signs in to nothing", async () => {
    const f = fake([row("a", null, { active: true })], []);
    expect(await renewEndingLogins(f.backend, { fromHarness: false })).toEqual([
      "No login ends within 3 days.",
    ]);
  });
});
