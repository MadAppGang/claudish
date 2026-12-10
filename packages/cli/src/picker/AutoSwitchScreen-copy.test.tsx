/** @jsxImportSource @opentui/react */
/**
 * `c` on the auto-switch screen copies what the screen shows as plain text, built from the lines
 * it draws, through an injected clipboard writer so no test touches the real clipboard.
 */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchFrameResult, AutoSwitchScreenProps } from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen, COPY_REFUSED, autoSwitchHints, copiedNotice, historyHints, screenText } =
  await import("./AutoSwitchScreen.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
afterAll(() => {
  setKeychainTestDeps(null);
});

const report = warnReport();
const ids = report.accounts.map((a) => a.id);
const accounts = ids.map((id, i) => ({
  id,
  label: `acct${i + 1}@example.invalid`,
  email: `acct${i + 1}@example.invalid`,
}));

const result: AutoSwitchFrameResult = {
  kind: "frame",
  frame: {
    view: autoSwitchViewOf(report, {
      nextAccountId: ids[1] as string,
      switchAt: switchAtOptionsOf({ switchAtByWindow: { "5h": 0.8 } }, []),
    }),
    accounts,
    follow: "on",
  },
};

async function mount(extra: Partial<AutoSwitchScreenProps>) {
  const live = {
    intervalMs: 60_000,
    refresh: async () => result,
    settle: async () => {},
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={() => {}}
      {...extra}
    />,
    { width: 160, height: 70 }
  );
  const render = async (action?: () => void) => {
    await act(async () => {
      action?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ui.renderOnce();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  // Draws until the frame passes `ok`, so a slow machine waits for the screen rather than racing it.
  const until = async (ok: (frame: string) => boolean, what: string) => {
    for (let i = 0; i < 200; i++) {
      const frame = await render();
      if (ok(frame)) return frame;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    throw new Error(`the screen never showed ${what}`);
  };
  return {
    frame: () => render(),
    until,
    press: (key: string) =>
      render(() => (key === "down" ? ui.mockInput.pressArrow("down") : ui.mockInput.pressKey(key))),
    destroy: async () => {
      await act(async () => {
        ui.renderer.destroy();
      });
    },
  };
}

test("screenText: the title row, the panel with its cursor, fields, notice and hints, plain", () => {
  const text = screenText({
    title: "switch claude",
    status: "2 accounts",
    width: 40,
    lines: [
      [{ text: "ACCOUNT   ", color: "#888888", bold: true }, "5H   "],
      ["acct1", { text: "  40%", color: "#00ff00" }, "    "],
      [],
    ],
    marked: 1,
    fields: [[{ text: "Email:  " }, { text: "acct1@example.invalid" }]],
    notice: "",
    hints: [
      { key: "esc", label: "back" },
      { key: "c", label: "copy" },
    ],
  });
  expect(text.split("\n")).toEqual([
    "switch claude         2 accounts",
    "  ACCOUNT   5H",
    "▶ acct1  40%",
    "",
    "  Email:  acct1@example.invalid",
    "esc back  c copy",
  ]);
  expect(text).not.toContain("\x1b");
});

test("the footer offers c copy, also in the history view", () => {
  expect(autoSwitchHints("on")).toContainEqual({ key: "c", label: "copy" });
  expect(historyHints(7)).toContainEqual({ key: "c", label: "copy" });
});

test("c copies the screen as plain text and says how many lines", async () => {
  const copied: string[] = [];
  const ui = await mount({
    copy: (text) => {
      copied.push(text);
      return true;
    },
  });
  try {
    await ui.frame();
    const screen = await ui.frame();
    expect(screen).toContain(" c  copy ");
    await ui.press("down");
    const after = await ui.press("c");
    expect(copied).toHaveLength(1);
    const text = copied[0] as string;
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^switch claude +\d+ accounts · auto-switch on/);
    expect(text).toContain("ACCOUNT");
    expect(text).not.toContain("\x1b");
    for (const line of lines) expect(line).toBe(line.trimEnd());
    // The cursor moved to the second account: its row carries the marker.
    expect(lines.find((l) => l.startsWith("▶ "))).toContain("acct2@example.invalid");
    expect(lines[lines.length - 1]).toContain("c copy");
    expect(after).toContain(copiedNotice(lines.length));
    expect(await ui.press("down")).not.toContain(copiedNotice(lines.length));
  } finally {
    await ui.destroy();
  }
});

test("a clipboard that refuses or throws is said on the notice line, never thrown", async () => {
  for (const copy of [
    () => false,
    () => {
      throw new Error("no clipboard");
    },
  ]) {
    const ui = await mount({ copy });
    try {
      await ui.frame();
      await ui.frame();
      expect(await ui.press("c")).toContain(COPY_REFUSED);
    } finally {
      await ui.destroy();
    }
  }
});

test("the copy's notice goes after its time", async () => {
  const ui = await mount({ copy: () => true, noticeMs: 500 });
  try {
    await ui.until((f) => f.includes(" c  copy "), "the copy key");
    expect(await ui.press("c")).toContain("copied ");
    expect(await ui.until((f) => !f.includes("copied "), "the notice gone")).toContain(" c  copy ");
  } finally {
    await ui.destroy();
  }
});
