/**
 * What the account selector shows for a verb: pure, with no renderer.
 */
import { describe, expect, test } from "bun:test";
import type { AccountRow } from "./backend.js";
import { resolveProvider } from "./capabilities.js";
import { pickerRowsFor, providerRowsFor } from "./select.js";

const claude = resolveProvider("claude");
if (!claude) throw new Error("the claude row is missing from the table");

const ROWS: AccountRow[] = [
  { id: "a1", label: "work", email: "w@example.com", plan: "max", usage: "5h 40%", enabled: true },
  {
    id: "a2",
    label: "side",
    usage: "unknown",
    holder: "held by Claude Code",
    notSwitchable: "held by Claude Code",
    enabled: true,
  },
  { id: "a3", label: "old", usage: "unknown", blocker: "disabled", enabled: false },
];

describe("pickerRowsFor", () => {
  test("switch dims a row it cannot take, and a disabled one", () => {
    const rows = pickerRowsFor("switch", ROWS);
    expect(rows.map((r) => r.disabledReason)).toEqual([
      undefined,
      "held by Claude Code",
      "disabled",
    ]);
    expect(rows[0]).toMatchObject({ id: "a1", label: "work", detail: "w@example.com" });
    expect(rows[0]?.columns).toEqual(["work", "max", "5h 40%", ""]);
  });

  test("login, remove, usage and stats take every row", () => {
    for (const verb of ["login", "remove", "usage", "stats"] as const) {
      expect(pickerRowsFor(verb, ROWS).every((r) => r.disabledReason === undefined)).toBe(true);
    }
  });

  test("a row's blocker and holder are shown as its last column", () => {
    expect(pickerRowsFor("login", ROWS)[1]?.columns.at(-1)).toBe("held by Claude Code");
    expect(pickerRowsFor("login", ROWS)[2]?.columns.at(-1)).toBe("disabled");
  });
});

describe("providerRowsFor", () => {
  test("one row per provider, its key and name", () => {
    const rows = providerRowsFor([claude]);
    expect(rows).toEqual([{ id: "claude", label: "claude", columns: ["claude", "Claude"] }]);
  });
});
