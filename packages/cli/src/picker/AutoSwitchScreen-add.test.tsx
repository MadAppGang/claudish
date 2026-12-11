/** @jsxImportSource @opentui/react */
/**
 * `a` on the auto-switch screen adds an account, offered only when the screen is told it may:
 * the key answers `{ kind: "add" }` and the hints name it; without the offer the key does nothing.
 */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type {
  AutoSwitchChoice,
  AutoSwitchFrameResult,
  AutoSwitchScreenProps,
} from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen, autoSwitchHints } = await import("./AutoSwitchScreen.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
afterAll(() => {
  setKeychainTestDeps(null);
});

const report = warnReport();
const accounts = report.accounts.map((a, i) => ({ id: a.id, label: `acct${i + 1}` }));
const result: AutoSwitchFrameResult = {
  kind: "frame",
  frame: {
    view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: switchAtOptionsOf({}, []) }),
    accounts,
    follow: "on",
  },
};

async function mount(extra: Partial<AutoSwitchScreenProps>) {
  const chosen: AutoSwitchChoice[] = [];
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
      onDone={(choice) => chosen.push(choice)}
      {...extra}
    />,
    { width: 200, height: 70 }
  );
  const draw = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await act(async () => {
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  // Draws until the frame shows `text`, so a slow machine waits for the screen rather than racing it.
  const until = async (text: string) => {
    for (let i = 0; i < 200; i++) {
      const frame = await draw();
      if (frame.includes(text)) return frame;
    }
    throw new Error(`the screen never showed ${text}`);
  };
  return {
    chosen,
    until,
    press: async (key: string) => {
      await act(async () => {
        ui.mockInput.pressKey(key);
      });
      return draw();
    },
    destroy: async () => {
      await act(async () => {
        ui.renderer.destroy();
      });
    },
  };
}

test("the hints name `a add` right after `use now` only when adding is offered", () => {
  const offered = autoSwitchHints("on", false, false, { add: true }).map(
    (h) => `${h.key} ${h.label}`
  );
  expect(offered.slice(0, 3)).toEqual(["↑↓ account", "⏎ use now", "a add"]);
  expect(autoSwitchHints("on").map((h) => h.key)).not.toContain("a");
});

test("with adding offered, the footer shows `a add` and `a` answers add", async () => {
  const s = await mount({ add: true });
  try {
    const frame = await s.until("THIS WEEK");
    expect(frame).toContain("a  add ");
    await s.press("a");
    expect(s.chosen).toEqual([{ kind: "add" }]);
  } finally {
    await s.destroy();
  }
});

test("without the offer, `a` does nothing and the footer has no add key", async () => {
  const s = await mount({});
  try {
    const frame = await s.until("THIS WEEK");
    expect(frame).not.toContain("a  add ");
    await s.press("a");
    expect(s.chosen).toEqual([]);
  } finally {
    await s.destroy();
  }
});
