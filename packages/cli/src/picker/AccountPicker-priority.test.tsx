/** @jsxImportSource @opentui/react */
/**
 * The priority order in the selector: offered with `reorder`, `[` / `]` move the account under the
 * cursor one place up or down the list shown (the priority order), returned as the new order with
 * that account to keep the cursor on; the hints name the keys. Not offered: the keys do nothing.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
const { AccountPicker } = await import("./AccountPicker.js");
type PickerAccountRow = import("./AccountPicker.js").PickerAccountRow;
type AccountPickerChoice = import("./AccountPicker.js").AccountPickerChoice;

const ROWS: PickerAccountRow[] = [
  { id: "a1", label: "work", columns: ["w@example.com"] },
  { id: "a2", label: "side", columns: ["s@example.com"] },
  { id: "a3", label: "spare", columns: ["x@example.com"] },
];

async function mount(reorder: boolean) {
  const done: AccountPickerChoice[] = [];
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={[{ text: "ACCOUNT", dim: true, column: "ACCOUNT" }]}
      rows={ROWS}
      {...(reorder ? { reorder: true } : {})}
      onDone={(choice) => done.push(choice)}
    />,
    { width: 140, height: 24 }
  );
  const press = async (key: string) => {
    await act(async () => {
      if (key === "down") setup.mockInput.pressArrow("down");
      else await setup.mockInput.typeText(key);
      await setup.renderOnce();
    });
  };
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
  return { press, frame, destroy, done };
}

test("] moves the account under the cursor down; [ moves it up", async () => {
  const ui = await mount(true);
  try {
    await ui.frame();
    expect(await ui.frame()).toMatch(/\[ \]\s+priority/);
    await ui.press("down");
    await ui.press("]");
    expect(ui.done).toEqual([{ kind: "priority", order: ["a1", "a3", "a2"], focus: "a2" }]);
  } finally {
    await ui.destroy();
  }
  const up = await mount(true);
  try {
    await up.frame();
    await up.press("down");
    await up.press("[");
    expect(up.done).toEqual([{ kind: "priority", order: ["a2", "a1", "a3"], focus: "a2" }]);
  } finally {
    await up.destroy();
  }
});

test("not offered: no hint, and the keys do nothing", async () => {
  const ui = await mount(false);
  try {
    expect(await ui.frame()).not.toMatch(/priority/);
    await ui.press("]");
    expect(ui.done).toEqual([]);
  } finally {
    await ui.destroy();
  }
});
