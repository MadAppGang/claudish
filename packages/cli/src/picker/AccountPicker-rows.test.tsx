/** @jsxImportSource @opentui/react */
/**
 * The selector's row text: email first, the label last and dim, a column empty
 * in every row leaving no gap, a narrow terminal cutting the row from its end
 * so the email is the last to go, and "1 account" in the singular.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import {
  AccountPicker,
  type PickerAccountRow,
  accountCount,
  alignCells,
  clipSegments,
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
