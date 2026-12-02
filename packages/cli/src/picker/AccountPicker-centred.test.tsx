/** @jsxImportSource @opentui/react */
/**
 * The account selector is centred in the terminal on both axes, as wide as
 * its rows need and never wider than the terminal less a margin, and centred
 * again after a resize. The wordmark above it, when drawn, is centred with it
 * as one group.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { AccountPicker, type PickerAccountRow } from "./AccountPicker.js";

const ROWS: PickerAccountRow[] = [
  {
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
  },
  { id: "a2", label: "home", columns: ["me@example.com", "", "Claude Pro", "usage unknown"] },
];

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
  /** The first drawn row: the wordmark's when it is shown, else the border's. */
  groupTop: number;
}

/** The dialog's border box in a captured frame. */
function boxOf(frame: string): Box {
  const lines = frame.split("\n");
  const top = lines.findIndex((l) => l.includes("╭"));
  const bottom = lines.findIndex((l, i) => i > top && l.includes("╰"));
  const line = lines[top] ?? "";
  const left = [...line].indexOf("╭");
  const right = [...line].indexOf("╮");
  const groupTop = lines.findIndex((l) => l.trim() !== "");
  return { left, top, width: right - left + 1, height: bottom - top + 1, groupTop };
}

function expectCentred(box: Box, width: number, height: number): void {
  const leftGap = box.left;
  const rightGap = width - (box.left + box.width);
  const topGap = box.groupTop;
  const bottomGap = height - (box.top + box.height);
  expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1);
}

async function mount(width: number, height: number) {
  const setup = await testRender(
    <AccountPicker title="switch claude" rows={ROWS} onDone={() => {}} />,
    { width, height }
  );
  const frame = async () => {
    await act(async () => {
      await setup.renderOnce();
    });
    return setup.captureCharFrame();
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { setup, frame, destroy };
}

for (const [width, height] of [
  [120, 40],
  [80, 24],
] as const) {
  test(`centred at ${width}x${height}`, async () => {
    const ui = await mount(width, height);
    try {
      const box = boxOf(await ui.frame());
      expect(box.top).toBeGreaterThan(0);
      expect(box.left).toBeGreaterThan(0);
      expectCentred(box, width, height);
    } finally {
      await ui.destroy();
    }
  });
}

test("as wide as the rows need, not the whole terminal", async () => {
  const ui = await mount(200, 40);
  try {
    const frame = await ui.frame();
    const box = boxOf(frame);
    expect(box.width).toBeLessThan(100);
    expect(frame).toContain("jack@passflow.cloud  Passflow  Claude Max 20x");
    expect(frame).toContain("second");
  } finally {
    await ui.destroy();
  }
});

test("a narrow terminal: the dialog fills the width and the email stays", async () => {
  const ui = await mount(44, 20);
  try {
    const frame = await ui.frame();
    const box = boxOf(frame);
    expect(box.width).toBeGreaterThanOrEqual(42);
    expect(box.left + box.width).toBeLessThanOrEqual(44);
    expect(frame).toContain("jack@passflow.cloud");
  } finally {
    await ui.destroy();
  }
});

test("centred again after a resize", async () => {
  const ui = await mount(120, 40);
  try {
    await ui.frame();
    await act(async () => {
      ui.setup.resize(80, 24);
    });
    expectCentred(boxOf(await ui.frame()), 80, 24);
  } finally {
    await ui.destroy();
  }
});
