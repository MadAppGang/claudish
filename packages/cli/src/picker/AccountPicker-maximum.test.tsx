/** @jsxImportSource @opentui/react */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
const { AccountPicker } = await import("./AccountPicker.js");
type AccountPickerChoice = import("./AccountPicker.js").AccountPickerChoice;

const work = { id: "aaaaaaaaaaaa", label: "work", columns: ["work"] };
const side = { id: "bbbbbbbbbbbb", label: "side", columns: ["side"] };

afterAll(() => setKeychainTestDeps(null));

async function mount(maximum: boolean) {
  const choices: AccountPickerChoice[] = [];
  const ui = await testRender(
    <AccountPicker
      title="switch claude"
      header={[{ text: "ACCOUNT", dim: true, column: "ACCOUNT" }]}
      rows={[work, side]}
      copy={() => true}
      maximum={maximum}
      onDone={(choice) => choices.push(choice)}
    />,
    { width: 100, height: 24 }
  );
  await act(async () => {
    await ui.renderOnce();
  });
  return {
    choices,
    async frame() {
      await act(async () => {
        await ui.renderOnce();
      });
      return ui.captureCharFrame();
    },
    async press(key: "m" | "down" | "enter" | "escape") {
      await act(async () => {
        if (key === "down") ui.mockInput.pressArrow("down");
        else if (key === "enter") ui.mockInput.pressEnter();
        else if (key === "escape") ui.mockInput.pressEscape();
        else await ui.mockInput.typeText(key);
        await ui.renderOnce();
      });
    },
    async destroy() {
      await act(async () => {
        ui.renderer.destroy();
      });
    },
  };
}

test("REQ-10: m opens the maximum form for the selected account and omits already-empty windows", async () => {
  const ui = await mount(true);
  try {
    await ui.press("down");
    await ui.press("m");
    expect(ui.choices).toEqual([]);

    await ui.press("enter");
    expect(ui.choices).toEqual([{ kind: "maximum", id: side.id, maximum: {} }]);
  } finally {
    await ui.destroy();
  }
});

test("REQ-10: Escape from the maximum form returns to the selected row without emitting an edit", async () => {
  const ui = await mount(true);
  try {
    await ui.press("down");
    const listFrame = await ui.frame();
    await ui.press("m");
    expect(await ui.frame()).not.toBe(listFrame);
    await ui.press("escape");
    // The parser waits to distinguish a lone ESC from the start of an escape sequence.
    for (let i = 0; i < 40 && (await ui.frame()) !== listFrame; i++) {
      await act(async () => {
        await Bun.sleep(10);
      });
    }
    expect(ui.choices).toEqual([]);

    await ui.press("enter");
    expect(ui.choices).toEqual([{ kind: "row", id: side.id }]);
  } finally {
    await ui.destroy();
  }
});

test("REQ-10: m leaves normal selection in place when the maximum action is unavailable", async () => {
  const ui = await mount(false);
  try {
    await ui.press("m");
    expect(ui.choices).toEqual([]);

    await ui.press("enter");
    expect(ui.choices).toEqual([{ kind: "row", id: work.id }]);
  } finally {
    await ui.destroy();
  }
});
