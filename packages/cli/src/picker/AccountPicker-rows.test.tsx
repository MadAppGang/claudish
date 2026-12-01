/** @jsxImportSource @opentui/react */
/**
 * The selector's row text: email first, the label last and dim, a column empty
 * in every row leaving no gap, a narrow terminal cutting the row from its end
 * so the email is the last to go, and "1 account" in the singular.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { tokens } from "../tui/viz/tokens.js";
import {
  AccountPicker,
  ORGANIZATION_MIN,
  type PickerAccountRow,
  accountCount,
  alignCells,
  clipSegments,
  fitColumn,
  segmentColor,
} from "./AccountPicker.js";

const ROW: PickerAccountRow = {
  id: "a1",
  label: "second",
  columns: [
    "jack@passflow.cloud",
    { text: "Passflow", dim: true },
    "Claude Max 20x",
    "5h 23% ↻14:05  7d 61% ↻Fri 09:00",
    "",
    { text: "second", dim: true },
  ],
};

async function frameOf(rows: PickerAccountRow[], width: number, height = 20): Promise<string> {
  const setup = await testRender(
    <AccountPicker title="switch claude" rows={rows} onDone={() => {}} />,
    {
      width,
      height,
    }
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

test("the row reads email, organization, plan, usage, label", async () => {
  const text = await frameOf([ROW], 120);
  expect(text).toContain(
    "▶ jack@passflow.cloud  Passflow  Claude Max 20x  5h 23% ↻14:05  7d 61% ↻Fri 09:00  second"
  );
});

test("the label and the organization are dim cells", () => {
  const [segments] = alignCells([ROW.columns]);
  const dim = (segments ?? []).filter((s) => s.dim).map((s) => s.text.trim());
  expect(dim).toEqual(["Passflow", "second"]);
});

test("a column empty in every row leaves no gap", () => {
  const [segments] = alignCells([
    ["a@b.c", { text: "", dim: true }, "Claude Pro", "", { text: "x", dim: true }],
  ]);
  expect((segments ?? []).map((s) => s.text).join("")).toBe("a@b.c  Claude Pro  x");
});

test("a narrow terminal cuts the row from its end; the email stays", async () => {
  const text = await frameOf([ROW], 40);
  expect(text).toContain("jack@passflow.cloud");
  expect(text).not.toContain("second");
  expect(
    clipSegments([{ text: "abcdef", dim: false }], 4)
      .map((s) => s.text)
      .join("")
  ).toBe("abc…");
});

test("one account in the singular, several in the plural", async () => {
  expect(accountCount(1)).toBe("1 account");
  expect(accountCount(0)).toBe("0 accounts");
  expect(accountCount(2)).toBe("2 accounts");
  const text = await frameOf([ROW], 120);
  expect(text).toContain("1 account");
  expect(text).not.toContain("1 accounts");
});

test("a warn run draws in the warning colour and an ok run in the success colour", () => {
  expect(segmentColor({ text: "relogin required", dim: false, tone: "warn" }, false)).toBe(
    tokens.warn
  );
  expect(segmentColor({ text: "active", dim: false, tone: "ok" }, false)).toBe(tokens.success);
  expect(segmentColor({ text: "x", dim: true }, false)).toBe(tokens.subtle);
  expect(segmentColor({ text: "x", dim: false }, true)).toBe(tokens.subtle);
  expect(segmentColor({ text: "x", dim: false }, false)).toBe(tokens.text);
});

test("a row the command cannot take keeps its status colour", () => {
  expect(segmentColor({ text: "active", dim: false, tone: "ok" }, true)).toBe(tokens.success);
});

test("a row too wide shortens the organization first, every row alike", () => {
  const seg = (text: string, column?: string) => ({
    text,
    dim: false,
    ...(column ? { column } : {}),
  });
  const header = [
    seg("ACCOUNT", "ACCOUNT"),
    seg("  "),
    seg("ORGANIZATION         ", "ORGANIZATION"),
    seg("  "),
    seg("STATUS", "STATUS"),
  ];
  const rows = [
    [
      seg("a@b.c  ", "ACCOUNT"),
      seg("  "),
      seg("Passflow Organization", "ORGANIZATION"),
      seg("  "),
      seg("relogin required", "STATUS"),
    ],
  ];
  const fitted = fitColumn([header, ...rows], "ORGANIZATION", 10);
  const text = (line: readonly { text: string }[] | undefined) =>
    (line ?? []).map((s) => s.text).join("");
  expect(text(fitted[1])).toBe("a@b.c    Passflow O…  relogin required");
  expect(text(fitted[0])).toBe("ACCOUNT  ORGANIZATI…  STATUS");
  expect(text(fitted[1]).endsWith("relogin required")).toBe(true);
});

test("the organization never shrinks below its floor", () => {
  const line = [{ text: "Passflow Organization", dim: false, column: "ORGANIZATION" }];
  const fitted = fitColumn([line], "ORGANIZATION", 100);
  expect(fitted[0]?.[0]?.text.length).toBe(ORGANIZATION_MIN);
});

test("clipping keeps a run's tone", () => {
  const out = clipSegments([{ text: "relogin required", dim: false, tone: "warn" }], 8);
  expect(out.every((s) => s.tone === "warn")).toBe(true);
});
