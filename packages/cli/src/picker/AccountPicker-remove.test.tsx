/** @jsxImportSource @opentui/react */
/**
 * The `d` key: offered only when the selector is given `remove`, shown in the
 * hints, and answered by a confirmation in the status area. Only `y` reports
 * the removal; any other key returns to the list with nothing chosen.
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
  { id: "a1", label: "work", name: "w@example.com", columns: ["w@example.com"] },
  { id: "a2", label: "side", columns: ["s@example.com"] },
];

const QUESTION = /Remove w@example\.com from claudish\? y yes · n no/;

async function mount(
  props: { remove?: boolean; newAccount?: boolean; add?: boolean; rows?: PickerAccountRow[] } = {}
) {
  const done: AccountPickerChoice[] = [];
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={[{ text: "ACCOUNT", dim: true, column: "ACCOUNT" }]}
      rows={props.rows ?? ROWS}
      copy={() => true}
      {...(props.remove === false ? {} : { remove: true })}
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
      else if (key === "up") setup.mockInput.pressArrow("up");
      else if (key === "escape") setup.mockInput.pressEscape();
      else await setup.mockInput.typeText(key);
      await setup.renderOnce();
    });
  };
  const frame = async () => {
    await render();
    return setup.captureCharFrame();
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  const ui = { setup, render, press, destroy, done, frame };
  return ui;
}

test("the hints offer `d  remove` when remove is offered, and not otherwise", async () => {
  const offered = await mount();
  try {
    await offered.render();
    expect(await offered.frame()).toMatch(/d\s+remove/);
  } finally {
    await offered.destroy();
  }
  const not = await mount({ remove: false });
  try {
    await not.render();
    expect(await not.frame()).not.toMatch(/d\s+remove/);
    await not.press("d");
    expect(await not.frame()).not.toMatch(/Remove /);
    expect(not.done).toEqual([]);
  } finally {
    await not.destroy();
  }
});

test("`d` asks under the rule, naming the account, and reports nothing yet", async () => {
  const ui = await mount();
  try {
    await ui.render();
    await ui.press("d");
    expect(await ui.frame()).toMatch(QUESTION);
    expect(ui.done).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("a row with no name of its own is named by its label", async () => {
  const ui = await mount();
  try {
    await ui.render();
    await ui.press("down");
    await ui.press("d");
    expect(await ui.frame()).toMatch(/Remove side from claudish\? y yes · n no/);
  } finally {
    await ui.destroy();
  }
});

test("`y` reports a remove choice with the row's id", async () => {
  const ui = await mount();
  try {
    await ui.render();
    await ui.press("down");
    await ui.press("d");
    await ui.press("y");
    expect(ui.done).toEqual([{ kind: "remove", id: "a2" }]);
  } finally {
    await ui.destroy();
  }
});

test("`n` and esc cancel the question and return to the list with nothing chosen", async () => {
  for (const key of ["n", "escape"]) {
    const ui = await mount();
    try {
      await ui.render();
      await ui.press("d");
      await ui.press(key);
      // A lone ESC is told apart from an escape sequence only after the parser's timeout.
      for (let i = 0; i < 40 && /Remove /.test(await ui.frame()); i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      expect(ui.done).toEqual([]);
      expect(await ui.frame()).not.toMatch(/Remove /);
      expect(await ui.frame()).toMatch(/d\s+remove/);
      // Back in the list: Enter chooses the row again.
      await ui.press("return");
      expect(ui.done).toEqual([{ kind: "row", id: "a1" }]);
    } finally {
      await ui.destroy();
    }
  }
});

test("while asking, Enter, a, c and the arrows take no action and only end the question", async () => {
  for (const key of ["return", "a", "c", "down", "up"]) {
    const ui = await mount({ add: true });
    try {
      await ui.render();
      await ui.press("d");
      await ui.press(key);
      expect(ui.done).toEqual([]);
      expect(await ui.frame()).not.toMatch(/Remove /);
      expect(await ui.frame()).not.toContain("Copied");
      // The cursor did not move: `d` asks about the same row.
      await ui.press("d");
      expect(await ui.frame()).toMatch(QUESTION);
    } finally {
      await ui.destroy();
    }
  }
});

test("`d` on the New account… row asks nothing", async () => {
  const ui = await mount({ newAccount: true });
  try {
    await ui.render();
    await ui.press("down");
    await ui.press("down");
    await ui.press("d");
    expect(await ui.frame()).not.toMatch(/Remove /);
    await ui.press("y");
    expect(ui.done).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("`d` typed into the new-name input is text, not the remove key", async () => {
  const ui = await mount({ newAccount: true });
  try {
    await ui.render();
    await ui.press("down");
    await ui.press("down");
    await ui.press("return");
    await ui.press("d");
    expect(ui.done).toEqual([]);
    await ui.render();
    expect(await ui.frame()).toContain("› d");
    expect(await ui.frame()).not.toMatch(/Remove /);
    await ui.press("return");
    expect(ui.done).toEqual([{ kind: "new", label: "d" }]);
  } finally {
    await ui.destroy();
  }
});

test("an empty list opens, and Enter and `d` choose nothing", async () => {
  const ui = await mount({ rows: [] });
  try {
    await ui.render();
    expect(await ui.frame()).toContain("0 accounts");
    await ui.press("return");
    await ui.press("d");
    await ui.press("y");
    expect(ui.done).toEqual([]);
    expect(await ui.frame()).not.toContain("›");
  } finally {
    await ui.destroy();
  }
});
