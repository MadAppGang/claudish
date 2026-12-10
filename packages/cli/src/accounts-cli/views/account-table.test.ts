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
    status: "log in again",
  },
];

test("one column per window: the percent and the reset in parentheses, aligned across rows", () => {
  expect(accountTable(ROWS).map(segmentsText)).toEqual([
    "ACCOUNT        5H USED       7D USED      STATUS",
    "a@example.com  16% (4h 34m)  61% (4d 3h)",
    "b@example.com  ∞             9% (6d 1h)",
    "c@example.com  usage not available        log in again",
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
  const runs = line.filter((s) => s.column === "5H USED" && s.text.trim() !== "");
  expect(runs.map((s) => [s.text.trim(), s.style])).toEqual([
    ["92%", "warn"],
    ["(1h 5m)", "dim"],
  ]);
  // The space between the two runs and the padding after them stay in the column.
  expect(
    line
      .filter((s) => s.column === "5H USED")
      .map((s) => s.text)
      .join("")
  ).toBe("92% (1h 5m)");
});

test("a window with no reset time shows only the percent", () => {
  const lines = accountTable([
    { account: "a@example.com", windows: [{ name: "week", usedPercent: 14 }] },
    { account: "b@example.com", windows: [{ name: "week", usedPercent: 7, resetsIn: "2d 1h" }] },
  ]).map(segmentsText);
  expect(lines).toEqual([
    "ACCOUNT        7D USED",
    "a@example.com  14%",
    "b@example.com  7% (2d 1h)",
  ]);
});

test("a row with only a 7-day window shows a dim ∞ in its 5H cell, never a blank", () => {
  const line = accountTable(ROWS)[2] ?? [];
  const free = line.find((s) => s.column === "5H USED" && s.text.trim() === "∞");
  expect(free?.style).toBe("dim");
});

test("a row with no usage read at all shows a dim dash", () => {
  const line =
    accountTable([
      { account: "a@example.com", windows: [{ name: "session", usedPercent: 4 }] },
      { account: "b@example.com", windows: [] },
    ])[2] ?? [];
  const dash = line.find((s) => s.column === "5H USED" && s.text.trim() === "-");
  expect(dash?.style).toBe("dim");
});

const HOUR = 3_600_000;

/** The non-blank runs of a row's 7D (or 5H) cell, as [text, style]. */
function cellRuns(window: TableRow["windows"][number], column = "7D USED"): [string, string][] {
  const line = accountTable([{ account: "a@example.com", windows: [window] }])[1] ?? [];
  return line
    .filter((s) => s.column === column && s.text.trim() !== "")
    .map((s) => [s.text, s.style]);
}

test("green badge: week used less than 30% and resetting within 48 h (20%, 30 h)", () => {
  expect(
    cellRuns({ name: "week", usedPercent: 20, resetsIn: "1d 6h", resetsInMs: 30 * HOUR })
  ).toEqual([
    ["20%", "plain"],
    [" 1d 6h ", "badge-ok"],
  ]);
});

test("amber badge: week used more than 70% with more than 48 h left (80%, 4 days)", () => {
  expect(
    cellRuns({ name: "week", usedPercent: 80, resetsIn: "4d", resetsInMs: 96 * HOUR })
  ).toEqual([
    ["80%", "plain"],
    [" 4d ", "badge-warn"],
  ]);
});

test("no badge at exactly 30% used: the green badge needs less than 30%", () => {
  expect(
    cellRuns({ name: "week", usedPercent: 30, resetsIn: "1d 6h", resetsInMs: 30 * HOUR })
  ).toEqual([
    ["30%", "plain"],
    ["(1d 6h)", "dim"],
  ]);
});

test("no badge at exactly 70% used: the amber badge needs more than 70%", () => {
  expect(
    cellRuns({ name: "week", usedPercent: 70, resetsIn: "4d", resetsInMs: 96 * HOUR })
  ).toEqual([
    ["70%", "plain"],
    ["(4d)", "dim"],
  ]);
});

test("exactly 48 h to the reset is within 48 h: green at 20%, no amber at 80%", () => {
  expect(
    cellRuns({ name: "week", usedPercent: 20, resetsIn: "2d", resetsInMs: 48 * HOUR })
  ).toEqual([
    ["20%", "plain"],
    [" 2d ", "badge-ok"],
  ]);
  expect(
    cellRuns({ name: "week", usedPercent: 80, resetsIn: "2d", resetsInMs: 48 * HOUR })
  ).toEqual([
    ["80%", "plain"],
    ["(2d)", "dim"],
  ]);
});

test("the 5H window is never badged", () => {
  expect(
    cellRuns({ name: "session", usedPercent: 5, resetsIn: "1h", resetsInMs: HOUR }, "5H USED")
  ).toEqual([
    ["5%", "plain"],
    ["(1h)", "dim"],
  ]);
  expect(
    cellRuns({ name: "session", usedPercent: 90, resetsIn: "4h", resetsInMs: 4 * HOUR }, "5H USED")
  ).toEqual([
    ["90%", "plain"],
    ["(4h)", "dim"],
  ]);
});

test("a badged cell keeps the column aligned with a plain one", () => {
  const lines = accountTable([
    {
      account: "a@example.com",
      windows: [{ name: "week", usedPercent: 20, resetsIn: "1d 6h", resetsInMs: 30 * HOUR }],
      status: "active",
    },
    {
      account: "b@example.com",
      windows: [{ name: "week", usedPercent: 50, resetsIn: "1d 6h", resetsInMs: 30 * HOUR }],
      status: "active",
    },
  ]).map(segmentsText);
  expect(lines).toEqual([
    "ACCOUNT        7D USED      STATUS",
    "a@example.com  20%  1d 6h   active",
    "b@example.com  50% (1d 6h)  active",
  ]);
});
