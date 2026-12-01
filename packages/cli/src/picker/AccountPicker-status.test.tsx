/** @jsxImportSource @opentui/react */
/**
 * The status area under the list: below the rule, so it never reads as one
 * more row; each value a narrow dialog dropped from the focused row with its
 * column's label; indented as far as the rows' text.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { tokens } from "../tui/viz/tokens.js";
import { AccountPicker, type PickerAccountRow, type RowSegment } from "./AccountPicker.js";

const COLUMNS = ["ACCOUNT", "ORGANIZATION", "PLAN", "5H", "STATUS"];
const CELLS = [
  ["jack@passflow.cloud", "jack@passflow.cloud's Organization", "Ultra", "16% (4h 34m)", "active"],
  ["i@madappgang.com", "Jack Rudenko", "Max", "3% (2h 1m)", ""],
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
      out.push({
        text: j === end ? cell : cell.padEnd(widths[j] ?? 0),
        dim: false,
        column: columns[j] as string,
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
  ...(i === 0 ? { detail: "Log in again: claudish login claude a0" } : {}),
}));

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join();

async function render(width: number) {
  const setup = await testRender(
    <AccountPicker title="switch claude" header={HEADER} rows={ROWS} onDone={() => {}} />,
    { width, height: 30 }
  );
  try {
    await act(async () => {
      await setup.renderOnce();
    });
    return { frame: setup.captureCharFrame(), spans: setup.captureSpans() };
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
}

test("each dropped column has a line of its own, values aligned after the labels", async () => {
  const { frame } = await render(80);
  expect(frame).not.toContain("ORGANIZATION");
  expect(frame).not.toContain("PLAN");
  const lines = frame.split("\n");
  const org = lines.findIndex((l) =>
    l.includes("Organization: jack@passflow.cloud's Organization")
  );
  expect(org).toBeGreaterThan(-1);
  expect(lines[org + 1]).toContain("Plan:         Ultra");
  expect(lines[org + 2]).toContain("Log in again: claudish login claude a0");
});

test("the status area is below the rule, above the hints", async () => {
  const lines = (await render(80)).frame.split("\n");
  const rule = lines.findIndex((l) => l.includes("────") && !l.includes("╭") && !l.includes("╰"));
  const status = lines.findIndex((l) => l.includes("Organization:"));
  const hints = lines.findIndex((l) => l.includes("move"));
  const lastRow = lines.findIndex((l) => l.includes("i@madappgang.com"));
  expect(rule).toBeGreaterThan(lastRow);
  expect(status).toBeGreaterThan(rule);
  expect(hints).toBeGreaterThan(status);
});

test("the status area's text starts where the rows' text starts", async () => {
  const lines = (await render(80)).frame.split("\n");
  const row = lines.find((l) => l.includes("▶ jack@passflow.cloud")) ?? "";
  const status = lines.find((l) => l.includes("Organization:")) ?? "";
  expect(status.indexOf("Organization:")).toBe(row.indexOf("jack@passflow.cloud"));
});

test("a label is subtle and its value is plain text", async () => {
  const { spans } = await render(80);
  const all = spans.lines.flatMap((l) => l.spans);
  const label = all.find((s) => s.text.includes("Plan:"));
  const value = all.find((s) => s.text.trim() === "Ultra");
  expect(label?.fg.toInts().slice(0, 3).join()).toBe(rgb(tokens.subtle));
  expect(value?.fg.toInts().slice(0, 3).join()).toBe(rgb(tokens.text));
});

test("the focused row's detail shows in the same area", async () => {
  const lines = (await render(120)).frame.split("\n");
  const rule = lines.findIndex((l) => l.includes("────") && !l.includes("╭") && !l.includes("╰"));
  const detail = lines.findIndex((l) => l.includes("Log in again: claudish login claude a0"));
  expect(detail).toBeGreaterThan(rule);
});
