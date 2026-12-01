/**
 * What the account selector shows for a verb: pure, with no renderer.
 */
import { describe, expect, test } from "bun:test";
import type { AccountRow } from "./backend.js";
import { resolveProvider } from "./capabilities.js";
import { accountPickerFor, pickerRowsFor, providerRowsFor } from "./select.js";

const claude = resolveProvider("claude");
if (!claude) throw new Error("the claude row is missing from the table");

const ROWS: AccountRow[] = [
  {
    id: "a1",
    label: "work",
    email: "w@example.com",
    orgName: "Passflow",
    plan: "Claude Max",
    table: {
      account: "w@example.com",
      org: "Passflow",
      plan: "Claude Max",
      windows: [
        { name: "session", usedPercent: 40, resetsIn: "2h 10m" },
        { name: "week", usedPercent: 61, resetsIn: "4d 3h" },
      ],
      name: "work",
    },
    enabled: true,
  },
  {
    id: "a2",
    label: "side",
    table: { account: "side", windows: [], usageNote: "usage not available", status: "active" },
    notSwitchable: "already active",
    problem: "Log in again: claudish login claude side",
    enabled: true,
  },
  {
    id: "a3",
    label: "old",
    table: { account: "old", windows: [], status: "disabled" },
    enabled: false,
  },
];

const textOf = (segments: readonly { text: string }[] | undefined) =>
  (segments ?? []).map((s) => s.text).join("");

describe("accountPickerFor", () => {
  test("the same table as claudish usage: one header, then aligned rows", () => {
    const table = accountPickerFor("login", ROWS);
    expect(textOf(table.header)).toBe(
      "ACCOUNT        ORGANIZATION  PLAN        SESSION  RESETS IN  WEEK  RESETS IN  NAME  STATUS"
    );
    expect(table.rows.map((row) => textOf(row.segments))).toEqual([
      "w@example.com  Passflow      Claude Max  40%      2h 10m     61%   4d 3h      work",
      "side                                     usage not available                        active",
      "old                                      -        -          -     -                disabled",
    ]);
    expect(table.header.every((s) => s.dim || s.text.trim() === "")).toBe(true);
  });

  test("switch dims a row it cannot take, and a disabled one", () => {
    const rows = pickerRowsFor("switch", ROWS);
    expect(rows.map((r) => r.disabledReason)).toEqual([undefined, "already active", "disabled"]);
    expect(rows[0]).toMatchObject({ id: "a1", label: "work" });
  });

  test("what the user must do shows under the list for the focused row", () => {
    expect(pickerRowsFor("login", ROWS)[1]?.detail).toBe(
      "Log in again: claudish login claude side"
    );
  });

  test("no row uses internal words", () => {
    for (const row of pickerRowsFor("login", ROWS)) {
      expect(textOf(row.segments)).not.toMatch(/held by|holder|owner|↻|●/);
    }
  });

  test("login, remove, usage and stats take every row", () => {
    for (const verb of ["login", "remove", "usage", "stats"] as const) {
      expect(pickerRowsFor(verb, ROWS).every((r) => r.disabledReason === undefined)).toBe(true);
    }
  });
});

describe("providerRowsFor", () => {
  test("one row per provider, its key and name", () => {
    const rows = providerRowsFor([claude]);
    expect(rows).toEqual([{ id: "claude", label: "claude", columns: ["claude", "Claude"] }]);
  });
});

test("the selector keeps the STATUS colours: active ok, relogin required warn", () => {
  const rows: AccountRow[] = [
    {
      id: "aaaaaaaaaaaa",
      label: "work",
      enabled: true,
      table: { account: "a@example.com", windows: [], status: "active" },
    },
    {
      id: "bbbbbbbbbbbb",
      label: "side",
      enabled: true,
      table: { account: "b@example.com", windows: [], status: "relogin required" },
    },
  ] as AccountRow[];
  const picker = accountPickerFor("login", rows);
  const toneOf = (i: number, text: string) =>
    picker.rows[i]?.segments?.find((s) => s.text.trim() === text)?.tone;
  expect(toneOf(0, "active")).toBe("ok");
  expect(toneOf(1, "relogin required")).toBe("warn");
  expect(picker.rows[0]?.segments?.find((s) => s.text.trim() === "a@example.com")?.column).toBe(
    "ACCOUNT"
  );
});
