/** @jsxImportSource @opentui/react */
/**
 * The login dialog: a provider's own login drawn inside the selector's frame.
 * Its lines show whole (the sign-in URL wrapped, never cut), a code typed for
 * the prompt shows masked and is handed over on Enter, `^Y` copies the link,
 * esc stops the login, and once the login has ended any key closes.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
const { LoginDialog } = await import("./LoginDialog.js");
type LoginState = import("./login-session.js").LoginState;

const URL = `https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=${"x".repeat(60)}END`;

const RUNNING: LoginState = {
  lines: [
    "Opening browser to sign in…",
    "If the browser didn't open, visit:",
    URL,
    "Paste code here if prompted >",
  ],
  prompt: "Paste code here if prompted >",
  exit: null,
};

/** The dialog's text with its border removed, one entry per row. */
const rowsOf = (frame: string) =>
  frame.split("\n").map((line) =>
    line
      .replace(/^[^│]*│\s?/, "")
      .replace(/\s*│[^│]*$/, "")
      .trim()
  );

async function mount(state: LoginState, opts: { note?: string; width?: number } = {}) {
  const calls = { submit: [] as string[], cancel: 0, close: 0, copied: [] as string[] };
  const setup = await testRender(
    <LoginDialog
      title="login claude"
      state={state}
      onSubmit={(code) => calls.submit.push(code)}
      onCancel={() => calls.cancel++}
      onClose={() => calls.close++}
      copy={(text) => {
        calls.copied.push(text);
        return true;
      }}
      note={opts.note}
    />,
    { width: opts.width ?? 100, height: 30 }
  );
  const render = async () => {
    await act(async () => {
      await setup.renderOnce();
    });
    await act(async () => {
      await setup.renderOnce();
    });
  };
  const press = async (key: string, modifiers?: { ctrl?: boolean }) => {
    await act(async () => {
      if (key === "return") setup.mockInput.pressEnter();
      else if (key === "escape") setup.mockInput.pressEscape();
      else if (key === "backspace") setup.mockInput.pressBackspace();
      else setup.mockInput.pressKey(key, modifiers);
      await setup.renderOnce();
    });
  };
  const waitFor = async (done: () => boolean) => {
    for (let i = 0; i < 40 && !done(); i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { setup, render, press, waitFor, destroy, calls };
}

test("the dialog shows the title and the login's lines, the URL whole across lines", async () => {
  const ui = await mount(RUNNING);
  try {
    await ui.render();
    const frame = ui.setup.captureCharFrame();
    expect(frame).toContain("login claude");
    expect(frame).toContain("Opening browser to sign in…");
    expect(frame).toContain("Paste code here if prompted >");
    const joined = frame
      .split("\n")
      .map((line) => line.replace(/^[^│]*│\s?/, "").replace(/\s*│[^│]*$/, ""))
      .join("")
      .replace(/\s+/g, "");
    expect(joined).toContain(URL);
    expect(frame).not.toContain("…END");
  } finally {
    await ui.destroy();
  }
});

test.each([100, 60])("the note stays above the login's lines, %i columns", async (width) => {
  const note = "Current login not saved. To keep it, cancel and open claude once.";
  const lines = [...Array.from({ length: 30 }, (_, i) => `earlier line ${i}`), ...RUNNING.lines];
  const ui = await mount({ ...RUNNING, lines }, { note, width });
  try {
    await ui.render();
    const rows = rowsOf(ui.setup.captureCharFrame());
    const text = rows.filter((row) => row !== "").join(" ");
    expect(text).toContain(note);
    expect(text.indexOf(note)).toBeLessThan(text.indexOf("earlier line"));
    expect(rows.join("")).toContain(URL);
    expect(rows.some((row) => row.includes("cancel") && row.includes("copy link"))).toBe(true);
  } finally {
    await ui.destroy();
  }
});

test("a typed code shows masked and Enter hands it over", async () => {
  const ui = await mount(RUNNING);
  try {
    await ui.render();
    for (const ch of "ab#c") await ui.press(ch);
    await ui.render();
    const frame = ui.setup.captureCharFrame();
    expect(frame).toContain("› ****");
    expect(frame).not.toContain("ab#c");
    await ui.press("return");
    expect(ui.calls.submit).toEqual(["ab#c"]);
  } finally {
    await ui.destroy();
  }
});

test("a pasted code goes into the field", async () => {
  const ui = await mount(RUNNING);
  try {
    await ui.render();
    await act(async () => {
      await ui.setup.mockInput.pasteBracketedText("code#state");
      await ui.setup.renderOnce();
    });
    await ui.press("return");
    expect(ui.calls.submit).toEqual(["code#state"]);
  } finally {
    await ui.destroy();
  }
});

test("^Y copies the sign-in link", async () => {
  const ui = await mount(RUNNING);
  try {
    await ui.render();
    expect(ui.setup.captureCharFrame()).toContain("copy link");
    await ui.press("y", { ctrl: true });
    expect(ui.calls.copied).toEqual([URL]);
    expect(ui.calls.submit).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("esc stops the login", async () => {
  const ui = await mount(RUNNING);
  try {
    await ui.render();
    await ui.press("escape");
    await ui.waitFor(() => ui.calls.cancel > 0);
    expect(ui.calls.cancel).toBe(1);
  } finally {
    await ui.destroy();
  }
});

test("once the login has ended, the field is gone and any key closes", async () => {
  const ui = await mount({
    lines: [...RUNNING.lines, "Login successful."],
    prompt: null,
    exit: 0,
  });
  try {
    await ui.render();
    const frame = ui.setup.captureCharFrame();
    expect(frame).toContain("Login successful.");
    expect(frame).not.toContain("› ");
    await ui.press("x");
    expect(ui.calls.close).toBe(1);
    expect(ui.calls.submit).toEqual([]);
  } finally {
    await ui.destroy();
  }
});
