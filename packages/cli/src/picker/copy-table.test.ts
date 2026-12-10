/**
 * The Markdown copy of the accounts table joins a cell's runs into one cell.
 */
import { expect, test } from "bun:test";
import type { AccountRow } from "../accounts-cli/backend.js";
import { accountPickerFor } from "../accounts-cli/select.js";
import { tableCells } from "./copy-table.js";

const ROWS = [
  {
    id: "a1",
    label: "work",
    enabled: true,
    table: {
      account: "w@example.com",
      plan: "Claude Max",
      windows: [
        { name: "session", usedPercent: 40, resetsIn: "2h 10m" },
        { name: "week", usedPercent: 61, resetsIn: "4d 3h" },
      ],
    },
  },
  {
    id: "a2",
    label: "side",
    enabled: true,
    table: { account: "side", windows: [], usageNote: "usage not available", status: "active" },
  },
] as AccountRow[];

test("a usage cell of several runs copies as one Markdown cell", () => {
  const table = accountPickerFor("login", ROWS);
  expect(tableCells(table.header, table.header)).toEqual([
    "ACCOUNT",
    "PLAN",
    "5H USED",
    "7D USED",
    "STATUS",
  ]);
  expect(tableCells(table.header, table.rows[0]?.segments ?? [])).toEqual([
    "w@example.com",
    "Claude Max",
    "40% (2h 10m)",
    "61% (4d 3h)",
    "",
  ]);
  expect(tableCells(table.header, table.rows[1]?.segments ?? [])).toEqual([
    "side",
    "",
    "usage not available",
    "",
    "active",
  ]);
});

test("a badged reset copies as its plain text in parentheses", () => {
  const table = accountPickerFor("login", [
    {
      id: "a1",
      label: "work",
      enabled: true,
      table: {
        account: "w@example.com",
        windows: [
          { name: "week", usedPercent: 20, resetsIn: "1d 21h", resetsInMs: 45 * 3_600_000 },
        ],
      },
    },
  ] as AccountRow[]);
  const segments = table.rows[0]?.segments ?? [];
  expect(segments.find((s) => s.tone === "badge-ok")?.text).toBe(" 1d 21h ");
  expect(tableCells(table.header, segments)).toEqual(["w@example.com", "20% (1d 21h)"]);
});
