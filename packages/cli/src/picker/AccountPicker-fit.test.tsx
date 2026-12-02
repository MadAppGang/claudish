/** @jsxImportSource @opentui/react */
/**
 * A table too wide for the dialog drops whole columns, PLAN first and then
 * ORGANIZATION, before anything is cut from a row's end. The focused row's
 * dropped values move to the line under the list.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import {
  AccountPicker,
  type PickerAccountRow,
  type RowSegment,
  dropColumns,
} from "./AccountPicker.js";

const COLUMNS = ["ACCOUNT", "ORGANIZATION", "PLAN", "SESSION", "RESET 5H", "STATUS"];
const CELLS = [
  ["i@madappgang.com", "Jack Rudenko", "Ultra", "31%", "4d 20h", "active"],
  ["jack@passflow.cloud", "Passflow", "Max", "12%", "2h 10m", ""],
];

/** Aligned lines the way the accounts table builds them: padded cells, two-space gaps. */
function table(columns: string[], rows: string[][]): RowSegment[][] {
  const widths = columns.map((c, i) => Math.max(c.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]): RowSegment[] => {
    let end = cells.length - 1;
    while (end >= 0 && cells[end] === "") end--;
    const out: RowSegment[] = [];
    cells.slice(0, end + 1).forEach((cell, j) => {
      if (j > 0) out.push({ text: "  ", dim: false });
      const column = columns[j] as string;
      out.push({
        text: j === end ? cell : cell.padEnd(widths[j] ?? 0),
        dim: false,
        column,
        ...(column === "STATUS" && cell === "active" ? { tone: "ok" as const } : {}),
      });
    });
    return out;
  };
  return [line(columns), ...rows.map(line)];
}

const [HEADER = [], ...LINES] = table(COLUMNS, CELLS);
const ROWS: PickerAccountRow[] = LINES.map((segments, i) => ({
  id: `a${i}`,
  label: `a${i}`,
  columns: [],
  segments,
}));

const text = (line: readonly RowSegment[] | undefined) => (line ?? []).map((s) => s.text).join("");

async function frameAt(width: number): Promise<string> {
  const setup = await testRender(
    <AccountPicker title="switch claude" header={HEADER} rows={ROWS} onDone={() => {}} />,
    { width, height: 20 }
  );
  try {
    await act(async () => {
      await setup.renderOnce();
    });
    return setup.captureCharFrame();
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
}

test("dropColumns removes whole columns and their gaps, every line alike", () => {
  const out = dropColumns([HEADER, ...LINES], ["PLAN"]);
  expect(text(out[0])).toBe("ACCOUNT              ORGANIZATION  SESSION  RESET 5H  STATUS");
  expect(text(out[1])).toBe("i@madappgang.com     Jack Rudenko  31%      4d 20h    active");
  expect(text(out[2])).toBe("jack@passflow.cloud  Passflow      12%      2h 10m");
  const both = dropColumns([HEADER, ...LINES], ["PLAN", "ORGANIZATION"]);
  expect(text(both[1])).toBe("i@madappgang.com     31%      4d 20h    active");
});

test("dropColumns keeps a cell of several runs whole: no gap between its runs", () => {
  const header: RowSegment[] = [
    { text: "ACCOUNT  ", dim: true, column: "ACCOUNT" },
    { text: "  ", dim: false },
    { text: "PLAN", dim: true, column: "PLAN" },
    { text: "  ", dim: false },
    { text: "5H", dim: true, column: "5H" },
  ];
  const line: RowSegment[] = [
    { text: "a@b.c    ", dim: false, column: "ACCOUNT" },
    { text: "  ", dim: false },
    { text: "Max ", dim: false, column: "PLAN" },
    { text: "  ", dim: false },
    { text: "16%", dim: false, column: "5H" },
    { text: " ", dim: false, column: "5H" },
    { text: "(4h 34m)", dim: true, column: "5H" },
  ];
  const out = dropColumns([header, line], ["PLAN"]);
  expect(text(out[0])).toBe("ACCOUNT    5H");
  expect(text(out[1])).toBe("a@b.c      16% (4h 34m)");
});

test("dropping the last cell of a line leaves no trailing padding", () => {
  const out = dropColumns([[...(LINES[0] ?? [])]], ["STATUS"]);
  expect(text(out[0])).toBe("i@madappgang.com     Jack Rudenko  Ultra  31%      4d 20h");
});

test("a wide terminal drops nothing", async () => {
  const frame = await frameAt(120);
  expect(frame).toContain("ORGANIZATION  PLAN");
  expect(frame).toContain("Jack Rudenko  Ultra  31%");
});

test("a narrower dialog drops PLAN first; ORGANIZATION and STATUS stay whole", async () => {
  const frame = await frameAt(70);
  expect(frame).not.toContain("PLAN");
  expect(frame).toContain("ORGANIZATION  SESSION");
  expect(frame).toContain("▶ i@madappgang.com     Jack Rudenko  31%      4d 20h    active");
  expect(frame).not.toContain("…");
  // The focused row's plan moves under the list.
  expect(frame).toMatch(/│ {3}Plan: Ultra\s+│/);
});

test("narrower still drops ORGANIZATION too, and the status area shows both", async () => {
  const frame = await frameAt(60);
  expect(frame).not.toContain("PLAN");
  expect(frame).not.toContain("ORGANIZATION");
  expect(frame).toContain("▶ i@madappgang.com     31%      4d 20h    active");
  expect(frame).not.toContain("…");
  expect(frame).toMatch(/Organization: Jack Rudenko\s+│ *\n *│ {3}Plan: {9}Ultra/);
});

test("only when both are gone is a row cut from its end", async () => {
  const frame = await frameAt(40);
  expect(frame).not.toContain("ORGANIZATION");
  expect(frame).toContain("i@madappgang.com");
  expect(frame).toContain("…");
});
