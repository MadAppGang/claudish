/** @jsxImportSource @opentui/react */
/**
 * The account selector, rendered in OpenTUI's test renderer: no terminal, no
 * stream writes. Keys go through the renderer's mock input.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { AccountPicker, type AccountPickerChoice, type PickerAccountRow } from "./AccountPicker.js";

const ROWS: PickerAccountRow[] = [
  { id: "a1", label: "work", columns: ["work", "max", "5h 40%"], detail: "a@example.com" },
  {
    id: "a2",
    label: "side",
    columns: ["side", "pro", "5h 10%"],
    disabledReason: "held by Claude Code",
  },
  { id: "a3", label: "spare", columns: ["spare", "max", "5h 0%"] },
];

async function mount(newAccount = false) {
  let chosen: AccountPickerChoice | undefined;
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      rows={ROWS}
      {...(newAccount
        ? { newAccount: { validate: (l: string) => (l === "" ? "a name is required" : null) } }
        : {})}
      onDone={(choice) => {
        chosen = choice;
      }}
    />,
    { width: 80, height: 20 }
  );
  const frame = async () => {
    await act(async () => {
      await setup.renderOnce();
    });
    return setup.captureCharFrame();
  };
  const press = async (key: string) => {
    await act(async () => {
      if (key === "enter") setup.mockInput.pressEnter();
      else if (key === "down") setup.mockInput.pressArrow("down");
      else if (key === "up") setup.mockInput.pressArrow("up");
      else if (key === "escape") setup.mockInput.pressEscape();
      else setup.mockInput.pressKey(key);
      await setup.renderOnce();
    });
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { frame, press, destroy, chosen: () => chosen };
}

test("one cursor, aligned columns, and the disabled row's reason", async () => {
  const ui = await mount();
  try {
    const text = await ui.frame();
    expect(text.split("▶").length - 1).toBe(1);
    expect(text).toContain("▶ work   max  5h 40%");
    expect(text).toContain("side   pro  5h 10%  held by Claude Code");
    expect(text).toContain("a@example.com");
  } finally {
    await ui.destroy();
  }
});

test("the cursor skips a disabled row, and enter chooses", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.press("down");
    expect(await ui.frame()).toContain("▶ spare");
    await ui.press("enter");
    expect(ui.chosen()).toEqual({ kind: "row", id: "a3" });
  } finally {
    await ui.destroy();
  }
});

test("escape cancels", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.press("escape");
    // A lone ESC is told apart from an escape sequence only after the parser's timeout.
    for (let i = 0; i < 40 && ui.chosen() === undefined; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(ui.chosen()).toEqual({ kind: "cancel" });
  } finally {
    await ui.destroy();
  }
});

test("New account… takes a name; an existing name moves to its row", async () => {
  const ui = await mount(true);
  try {
    await ui.frame();
    await ui.press("down");
    await ui.press("down");
    expect(await ui.frame()).toContain("▶ New account…");
    await ui.press("enter");
    for (const ch of "work") await ui.press(ch);
    await ui.press("enter");
    expect(ui.chosen()).toBeUndefined();
    expect(await ui.frame()).toContain("▶ work");
    await ui.press("down");
    await ui.press("down");
    await ui.press("enter");
    await ui.press("enter");
    expect(await ui.frame()).toContain("a name is required");
    for (const ch of "home") await ui.press(ch);
    await ui.press("enter");
    expect(ui.chosen()).toEqual({ kind: "new", label: "home" });
  } finally {
    await ui.destroy();
  }
});
