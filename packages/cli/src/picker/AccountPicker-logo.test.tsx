/** @jsxImportSource @opentui/react */
/**
 * The claudish wordmark above the account selector: drawn when the terminal
 * has the rows for it, the one-line mark when it is too narrow for the block
 * letters, and nothing when the rows are needed for the list.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { TAGLINE } from "../branding.js";
import { AccountPicker, type PickerAccountRow } from "./AccountPicker.js";

const ROWS: PickerAccountRow[] = [
  { id: "a1", label: "work", columns: ["work@example.com", "Max", "active"] },
  { id: "a2", label: "side", columns: ["side@example.com", "Pro", ""] },
];

const BLOCK = "██████╗██╗      █████╗";

async function frameAt(width: number, height: number): Promise<string> {
  const setup = await testRender(
    <AccountPicker title="switch claude" rows={ROWS} onDone={() => {}} />,
    { width, height }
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

test("a tall terminal draws the wordmark above the dialog's title", async () => {
  const lines = (await frameAt(120, 40)).split("\n");
  const logo = lines.findIndex((l) => l.includes(BLOCK));
  const title = lines.findIndex((l) => l.includes("switch claude"));
  expect(logo).toBeGreaterThanOrEqual(0);
  expect(logo).toBeLessThan(title);
  expect(lines.some((l) => l.includes("▶ work@example.com"))).toBe(true);
});

test("a short terminal leaves the wordmark out and keeps every row", async () => {
  const frame = await frameAt(120, 12);
  expect(frame).not.toContain(BLOCK);
  expect(frame).not.toContain(TAGLINE);
  expect(frame).toContain("work@example.com");
  expect(frame).toContain("side@example.com");
  expect(frame).toContain("cancel");
});

test("a terminal too narrow for the block letters draws the one-line mark", async () => {
  const frame = await frameAt(50, 30);
  expect(frame).not.toContain(BLOCK);
  expect(frame).toContain(`claudish · ${TAGLINE}`);
});
