import { expect, test } from "bun:test";
import { NEXT_STATUS, type TableRow, accountTable, segmentsText } from "./account-table.js";

test("REQ-1/REQ-2: the selector's table is numbers only, with the next account marked", () => {
  const rows: TableRow[] = [
    {
      account: "work@example.invalid",
      plan: "Claude Max",
      windows: [
        { name: "session", usedPercent: 34, resetsIn: "2h 10m" },
        { name: "week", usedPercent: 80, resetsIn: "4d", resetsInMs: 96 * 3_600_000 },
      ],
      status: "active",
    },
    {
      account: "side@example.invalid",
      windows: [{ name: "session", usedPercent: 5, resetsIn: "4h" }],
      status: NEXT_STATUS,
    },
    { account: "spare@example.invalid", windows: [], usageNote: "usage not available" },
  ];
  const [header = [], work = [], side = [], spare = []] = accountTable(rows);

  expect(segmentsText(header)).toMatch(/PLAN\s+5H USED\s+7D USED\s+STATUS/);
  expect(segmentsText(header)).not.toContain("USAGE");
  expect(segmentsText(work)).toContain("34% (2h 10m)");
  expect(segmentsText(work)).not.toMatch(/[█▀▄┃↻]/);
  expect(segmentsText(side)).toMatch(/\bnext\b/);
  expect(segmentsText(spare)).toContain("usage not available");
});

test("R1: with no reading for any row, 5H and 7D stand and the note spans them; no USAGE column", () => {
  const rows: TableRow[] = [
    {
      account: "a@example.invalid",
      windows: [],
      usageNote: "usage not available",
      status: "active",
    },
    { account: "b@example.invalid", windows: [], usageNote: "usage not available" },
  ];
  const [header = [], first = []] = accountTable(rows);
  expect(segmentsText(header)).toMatch(/ACCOUNT\s+5H USED\s+7D USED\s+STATUS/);
  expect(segmentsText(header)).not.toContain("USAGE");
  // The note starts where 5H starts.
  expect(segmentsText(first).indexOf("usage not available")).toBe(
    segmentsText(header).indexOf("5H")
  );
});
