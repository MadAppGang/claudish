/** @jsxImportSource @opentui/react */
/**
 * The selector opened again after an action chosen in it: the action's result
 * line shows dim under the rule and hides by itself, and the cursor starts on
 * the account the action took.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
const { tokens } = await import("../tui/viz/tokens.js");
const { AccountPicker } = await import("./AccountPicker.js");
type PickerAccountRow = import("./AccountPicker.js").PickerAccountRow;
type AccountPickerChoice = import("./AccountPicker.js").AccountPickerChoice;
type RowSegment = import("./AccountPicker.js").RowSegment;

const seg = (text: string, column?: string): RowSegment => ({
  text,
  dim: false,
  ...(column ? { column } : {}),
});

const HEADER: RowSegment[] = [seg("ACCOUNT        ", "ACCOUNT")];
const ROWS: PickerAccountRow[] = ["a1", "a2", "a3"].map((id) => ({
  id,
  label: id,
  columns: [],
  segments: [seg(`${id}@example.com`, "ACCOUNT")],
}));

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join();

async function mount(props: {
  notice?: string;
  focusId?: string;
  noticeMs?: number;
  rows?: PickerAccountRow[];
  newAccount?: boolean;
}) {
  const done: AccountPickerChoice[] = [];
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={HEADER}
      rows={props.rows ?? ROWS}
      copy={() => true}
      noticeMs={props.noticeMs ?? 60_000}
      {...(props.notice === undefined ? {} : { notice: props.notice })}
      {...(props.focusId === undefined ? {} : { focusId: props.focusId })}
      {...(props.newAccount ? { newAccount: { validate: () => null } } : {})}
      onDone={(choice) => done.push(choice)}
    />,
    { width: 100, height: 30 }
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
      else setup.mockInput.pressKey(key);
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

const RESULT = "Logged in again as a2@example.com.";

test("the result line shows dim under the list", async () => {
  const ui = await mount({ notice: RESULT });
  try {
    await ui.render();
    const lines = ui.setup.captureCharFrame().split("\n");
    const rowAt = lines.findIndex((l) => l.includes("a3@example.com"));
    const noticeAt = lines.findIndex((l) => l.includes(RESULT));
    expect(noticeAt).toBeGreaterThan(rowAt);
    const span = ui.setup
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(RESULT));
    expect(span?.fg.toInts().slice(0, 3).join()).toBe(rgb(tokens.subtle));
  } finally {
    await ui.destroy();
  }
});

test("the result line hides by itself after its delay", async () => {
  const ui = await mount({ notice: RESULT, noticeMs: 30 });
  try {
    await ui.render();
    expect(ui.setup.captureCharFrame()).toContain(RESULT);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    await ui.render();
    expect(ui.setup.captureCharFrame()).not.toContain(RESULT);
  } finally {
    await ui.destroy();
  }
});

test("the cursor starts on the account the action took", async () => {
  const ui = await mount({ focusId: "a3" });
  try {
    await ui.render();
    const cursorLine = ui.setup
      .captureCharFrame()
      .split("\n")
      .find((l) => l.includes("▶"));
    expect(cursorLine).toContain("a3@example.com");
    await ui.press("return");
    expect(ui.done).toEqual([{ kind: "row", id: "a3" }]);
  } finally {
    await ui.destroy();
  }
});

test("a focus on a row the command cannot take starts on the first choosable row", async () => {
  const rows = ROWS.map((row) => (row.id === "a3" ? { ...row, disabledReason: "disabled" } : row));
  const ui = await mount({ focusId: "a3", rows });
  try {
    await ui.render();
    await ui.press("return");
    expect(ui.done).toEqual([{ kind: "row", id: "a1" }]);
  } finally {
    await ui.destroy();
  }
});

test("esc on the reopened selector cancels", async () => {
  const ui = await mount({ notice: RESULT, focusId: "a2" });
  try {
    await ui.render();
    await ui.press("escape");
    // A lone ESC is told apart from an escape sequence only after the parser's timeout.
    for (let i = 0; i < 40 && ui.done.length === 0; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(ui.done).toEqual([{ kind: "cancel" }]);
  } finally {
    await ui.destroy();
  }
});
