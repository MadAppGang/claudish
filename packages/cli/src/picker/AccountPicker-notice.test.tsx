/** @jsxImportSource @opentui/react */
/**
 * The copy confirmation: dim, on a line of its own so the focused row's line
 * stays drawn, and gone by itself after a short delay.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { tokens } from "../tui/viz/tokens.js";
import { AccountPicker, type PickerAccountRow, type RowSegment } from "./AccountPicker.js";

const seg = (text: string, column?: string): RowSegment => ({
  text,
  dim: false,
  ...(column ? { column } : {}),
});

const HEADER: RowSegment[] = [
  seg("ACCOUNT        ", "ACCOUNT"),
  seg("  "),
  seg("STATUS", "STATUS"),
];
const ROWS: PickerAccountRow[] = [
  {
    id: "a1",
    label: "work",
    columns: [],
    segments: [seg("w@example.com  ", "ACCOUNT"), seg("  "), seg("active", "STATUS")],
    detail: "Log in again: claudish login claude work",
  },
  {
    id: "a2",
    label: "side",
    columns: [],
    segments: [seg("s@example.com", "ACCOUNT")],
  },
];

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join();

async function mount(noticeMs: number) {
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={HEADER}
      rows={ROWS}
      copy={() => true}
      noticeMs={noticeMs}
      onDone={() => {}}
    />,
    { width: 100, height: 24 }
  );
  const render = async () => {
    await act(async () => {
      await setup.renderOnce();
    });
  };
  const press = async (key: string) => {
    await act(async () => {
      setup.mockInput.pressKey(key);
      await setup.renderOnce();
    });
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { setup, render, press, destroy };
}

const NOTICE = "Copied 2 accounts as a Markdown table.";

test("the copy notice is drawn in the subtle colour, not green", async () => {
  const ui = await mount(60_000);
  try {
    await ui.render();
    await ui.press("c");
    await ui.render();
    const spans = ui.setup.captureSpans().lines.flatMap((l) => l.spans);
    const notice = spans.find((s) => s.text.includes("Copied 2 accounts"));
    expect(notice).toBeDefined();
    expect(notice?.fg.toInts().slice(0, 3).join()).toBe(rgb(tokens.subtle));
    expect(notice?.fg.toInts().slice(0, 3).join()).not.toBe(rgb(tokens.success));
  } finally {
    await ui.destroy();
  }
});

test("the focused row's line stays drawn while the notice shows", async () => {
  const ui = await mount(60_000);
  try {
    await ui.render();
    await ui.press("c");
    await ui.render();
    const frame = ui.setup.captureCharFrame();
    expect(frame).toContain(NOTICE);
    expect(frame).toContain("Log in again: claudish login claude work");
    const lines = frame.split("\n");
    const detailAt = lines.findIndex((l) => l.includes("Log in again"));
    const noticeAt = lines.findIndex((l) => l.includes(NOTICE));
    expect(noticeAt).toBeGreaterThan(detailAt);
  } finally {
    await ui.destroy();
  }
});

test("the notice hides by itself after its delay", async () => {
  const ui = await mount(30);
  try {
    await ui.render();
    await ui.press("c");
    await ui.render();
    expect(ui.setup.captureCharFrame()).toContain(NOTICE);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    await ui.render();
    expect(ui.setup.captureCharFrame()).not.toContain(NOTICE);
  } finally {
    await ui.destroy();
  }
});
