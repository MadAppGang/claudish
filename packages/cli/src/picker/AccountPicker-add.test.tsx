/** @jsxImportSource @opentui/react */
/**
 * The `a` key: offered only when the selector is given `add`, shown in the
 * hints, and never taken while the new-name input has the keys.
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
];

async function mount(props: { add?: boolean; newAccount?: boolean }) {
  const done: AccountPickerChoice[] = [];
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      rows={ROWS}
      copy={() => true}
      {...(props.add ? { add: true } : {})}
      {...(props.newAccount ? { newAccount: { validate: () => null } } : {})}
      onDone={(choice) => done.push(choice)}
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
      if (key === "return") setup.mockInput.pressEnter();
      else if (key === "down") setup.mockInput.pressArrow("down");
      else if (key === "escape") setup.mockInput.pressEscape();
      else await setup.mockInput.typeText(key);
      await setup.renderOnce();
    });
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { setup, render, press, destroy, done };
}

test("`a` adds an account when offered, and the hints say so", async () => {
  const ui = await mount({ add: true });
  try {
    await ui.render();
    expect(ui.setup.captureCharFrame()).toMatch(/a\s+add/);
    await ui.press("a");
    expect(ui.done).toEqual([{ kind: "add" }]);
  } finally {
    await ui.destroy();
  }
});

test("`a` does nothing and is not hinted when not offered", async () => {
  const ui = await mount({});
  try {
    await ui.render();
    expect(ui.setup.captureCharFrame()).not.toMatch(/\ba\s+add\b/);
    await ui.press("a");
    expect(ui.done).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("`a` typed into the new-name input is text, not the add key", async () => {
  const ui = await mount({ add: true, newAccount: true });
  try {
    await ui.render();
    await ui.press("down");
    await ui.press("down");
    await ui.press("return");
    await ui.press("a");
    expect(ui.done).toEqual([]);
    await ui.render();
    expect(ui.setup.captureCharFrame()).toContain("› a");
    await ui.press("return");
    expect(ui.done).toEqual([{ kind: "new", label: "a" }]);
  } finally {
    await ui.destroy();
  }
});
