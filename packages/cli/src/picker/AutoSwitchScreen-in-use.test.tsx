/** @jsxImportSource @opentui/react */
/**
 * On the auto-switch screen, `⏎ use now` is offered only on an account that is not in use: on the
 * account in use the hint is left out and the key does nothing.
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
    pressEnter: async () => {
      await act(async () => {
        ui.mockInput.pressEnter();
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

test("`use now` is left out of the hints while the selected account is the one in use", () => {
  const keys = autoSwitchHints("on", false, false, { inUse: true }).map((h) => h.key);
  expect(keys).not.toContain("⏎");
  expect(autoSwitchHints("on").map((h) => h.key)).toContain("⏎");
});

test("on the account in use, ⏎ does nothing and the footer has no `use now`", async () => {
  const active = report.accounts.findIndex((a) => a.active === true);
  expect(active).toBeGreaterThanOrEqual(0);
  const s = await mount({ focusId: accounts[active]!.id });
  try {
    const frame = await s.until("THIS WEEK");
    expect(frame).not.toContain("use now");
    await s.pressEnter();
    expect(s.chosen).toEqual([]);
  } finally {
    await s.destroy();
  }
});

test("on another account, the footer offers `use now` and ⏎ answers use with its id", async () => {
  const other = report.accounts.findIndex((a) => a.active !== true);
  const s = await mount({ focusId: accounts[other]!.id });
  try {
    const frame = await s.until("THIS WEEK");
    expect(frame).toContain("⏎  use now");
    await s.pressEnter();
    expect(s.chosen).toEqual([{ kind: "use", id: accounts[other]!.id }]);
  } finally {
    await s.destroy();
  }
});
