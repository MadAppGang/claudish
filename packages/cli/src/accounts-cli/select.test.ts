/**
 * What the account selector shows for a verb: pure, with no renderer.
 */
import { describe, expect, test } from "bun:test";
import type { AccountRow } from "./backend.js";
import { resolveProvider } from "./capabilities.js";
import { type SelectorCell, pickerRowsFor, providerRowsFor } from "./select.js";

const claude = resolveProvider("claude");
if (!claude) throw new Error("the claude row is missing from the table");

const text = (cell: SelectorCell | undefined) => (typeof cell === "string" ? cell : cell?.text);

const ROWS: AccountRow[] = [
  {
    id: "a1",
    label: "work",
    email: "w@example.com",
    orgName: "Passflow",
    plan: "Claude Max 20x",
    usage: "5h 40% ↻14:05  7d 61% ↻Fri 09:00",
    enabled: true,
  },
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
    expect(rows[0]).toMatchObject({ id: "a1", label: "work" });
  });

  test("email, organization, plan, usage, then the label, dim and last", () => {
    const [row] = pickerRowsFor("switch", ROWS);
    expect(row?.columns).toEqual([
      "w@example.com",
      { text: "Passflow", dim: true },
      "Claude Max 20x",
      "5h 40% ↻14:05  7d 61% ↻Fri 09:00",
      "",
      { text: "work", dim: true },
    ]);
  });

  test("a row with no email leads with its label and does not repeat it", () => {
    const row = pickerRowsFor("login", ROWS)[1];
    expect(text(row?.columns[0])).toBe("side");
    expect(text(row?.columns.at(-1))).toBe("");
  });

  test("no row shows who holds it", () => {
    for (const row of pickerRowsFor("login", ROWS)) {
      expect(row.columns.map(text).join(" ")).not.toContain("held by");
      expect(row.detail ?? "").not.toContain("held by");
    }
  });

  test("login, remove, usage and stats take every row", () => {
    for (const verb of ["login", "remove", "usage", "stats"] as const) {
      expect(pickerRowsFor(verb, ROWS).every((r) => r.disabledReason === undefined)).toBe(true);
    }
  });

  test("a row's blocker is shown before its label", () => {
    expect(text(pickerRowsFor("login", ROWS)[2]?.columns.at(-2))).toBe("disabled");
  });
});

describe("providerRowsFor", () => {
  test("one row per provider, its key and name", () => {
    const rows = providerRowsFor([claude]);
    expect(rows).toEqual([{ id: "claude", label: "claude", columns: ["claude", "Claude"] }]);
  });
});
