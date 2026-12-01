/**
 * The usage columns of the accounts table: one column per window, holding the
 * percent used and, in parentheses, the time to its reset.
 */
import { expect, test } from "bun:test";
import { type TableRow, accountTable, segmentsText } from "./account-table.js";

const ROWS: TableRow[] = [
  {
    account: "a@example.com",
    windows: [
      { name: "session", usedPercent: 16, resetsIn: "4h 34m" },
      { name: "week", usedPercent: 61, resetsIn: "4d 3h" },
    ],
  },
  { account: "b@example.com", windows: [{ name: "week", usedPercent: 9, resetsIn: "6d 1h" }] },
  {
    account: "c@example.com",
    windows: [],
    usageNote: "usage not available",
    status: "relogin required",
  },
];

test("one column per window: the percent and the reset in parentheses, aligned across rows", () => {
  expect(accountTable(ROWS).map(segmentsText)).toEqual([
    "ACCOUNT        5H            7D           STATUS",
    "a@example.com  16% (4h 34m)  61% (4d 3h)",
    "b@example.com  -             9% (6d 1h)",
    "c@example.com  usage not available        relogin required",
  ]);
});

test("no RESET column is drawn", () => {
  const header = segmentsText(accountTable(ROWS)[0] ?? []);
  expect(header).not.toContain("RESET");
});

test("the percent keeps its style and the reset is dim, both in the window's column", () => {
  const rows: TableRow[] = [
    {
      account: "a@example.com",
      windows: [{ name: "session", usedPercent: 92, resetsIn: "1h 5m", overThreshold: true }],
      status: "active",
    },
  ];
  const line = accountTable(rows)[1] ?? [];
  const runs = line.filter((s) => s.column === "5H" && s.text.trim() !== "");
  expect(runs.map((s) => [s.text.trim(), s.style])).toEqual([
    ["92%", "warn"],
    ["(1h 5m)", "dim"],
  ]);
  // The space between the two runs and the padding after them stay in the column.
  expect(
    line
      .filter((s) => s.column === "5H")
      .map((s) => s.text)
      .join("")
  ).toBe("92% (1h 5m)");
});

test("a window with no reset time shows only the percent", () => {
  const lines = accountTable([
    { account: "a@example.com", windows: [{ name: "week", usedPercent: 14 }] },
    { account: "b@example.com", windows: [{ name: "week", usedPercent: 7, resetsIn: "2d 1h" }] },
  ]).map(segmentsText);
  expect(lines).toEqual(["ACCOUNT        7D", "a@example.com  14%", "b@example.com  7% (2d 1h)"]);
});

test("a row without the window shows a dim dash", () => {
  const line = accountTable(ROWS)[2] ?? [];
  const dash = line.find((s) => s.column === "5H" && s.text.trim() === "-");
  expect(dash?.style).toBe("dim");
});
