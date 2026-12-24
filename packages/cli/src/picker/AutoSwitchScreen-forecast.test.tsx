/** @jsxImportSource @opentui/react */
/**
 * The auto-switch screen draws the latest stored forecast and says how old it is; `u` asks for a
 * fresh one, the title says it is updating until a frame drawn from a newer forecast lands. The
 * switch history is the last tab: `h`, `tab` or its digit opens it in place of the forecast.
 */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchFrameResult } from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen, freshnessStatus, tabBar } = await import("./AutoSwitchScreen.js");
const { ALLOWANCE_DARK } = await import("../allowance-panel/colors.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
afterAll(() => setKeychainTestDeps(null));

const report = warnReport();
const accounts = report.accounts.map((a, i) => ({ id: a.id, label: `acct${i + 1}` }));
const view = autoSwitchViewOf(report, {
  nextAccountId: null,
  switchAt: { pool: {}, accounts: {} },
});

function frameAt(forecastAt: number): AutoSwitchFrameResult {
  return { kind: "frame", frame: { view, accounts, follow: "on", forecastAt } };
}

test("the freshness words: the forecast's age after the refresh's, or updating", () => {
  const now = 1_000_000_000;
  expect(freshnessStatus({ refreshing: false, lastOkAt: now - 5_000, now })).toBe(
    " · updated 5s ago"
  );
  expect(
    freshnessStatus({ refreshing: false, lastOkAt: now - 5_000, now, forecastAt: now - 180_000 })
  ).toBe(" · updated 5s ago · forecast 3m ago");
  expect(
    freshnessStatus({
      refreshing: true,
      lastOkAt: null,
      now,
      forecastAt: now - 180_000,
      forecastUpdating: true,
    })
  ).toBe(" · refreshing… · forecast updating…");
});

test("u asks for a fresh forecast once, and the title follows it until it lands", async () => {
  let fresh = 0;
  let forecastAt = GOLDEN_NOW - 4 * 60_000;
  let refreshes = 0;
  const live = {
    intervalMs: 600_000,
    refresh: async () => {
      refreshes++;
      return frameAt(forecastAt);
    },
    settle: async () => {},
    switching: () => false,
    freshForecast: () => {
      fresh++;
      forecastAt = GOLDEN_NOW;
    },
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={() => {}}
    />,
    { width: 220, height: 80 }
  );
  const draw = async (action?: () => void) => {
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        if (i === 0) action?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await ui.renderOnce();
      });
    }
    return ui.captureCharFrame();
  };
  expect(await draw()).toContain("forecast 4m ago");
  const before = refreshes;
  const after = await draw(() => ui.mockInput.pressKey("u"));
  expect(fresh).toBe(1);
  expect(refreshes).toBeGreaterThan(before);
  expect(after).toContain("forecast 0s ago");
  expect(after).not.toContain("forecast updating");
  await act(async () => {
    ui.renderer.destroy();
  });
});

test("h opens the history (7 days), d shows 14, esc goes back to the forecast, not out", async () => {
  const asked: number[] = [];
  const choices: unknown[] = [];
  const HOUR = 3_600_000;
  const start = new Date(GOLDEN_NOW).setHours(0, 0, 0, 0);
  const live = {
    intervalMs: 600_000,
    refresh: async () => frameAt(GOLDEN_NOW),
    settle: async () => {},
    switching: () => false,
    history: async (days: 7 | 14) => {
      asked.push(days);
      return {
        start: start - (days - 1) * 24 * HOUR,
        end: GOLDEN_NOW,
        days,
        accounts: [{ number: 1, label: "acct1" }],
        served: [{ number: 1, hour: start, tokens: 1000 }],
        switches: [{ at: start + HOUR, to: 1, cause: "threshold" as const }],
      };
    },
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={(choice) => choices.push(choice)}
    />,
    { width: 220, height: 80 }
  );
  const draw = async (action?: () => void) => {
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        if (i === 0) action?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await ui.renderOnce();
      });
    }
    return ui.captureCharFrame();
  };
  try {
    const main = await draw();
    expect(main).toContain("history");
    const seven = await draw(() => ui.mockInput.pressKey("h"));
    expect(asked).toEqual([7]);
    expect(seven).toContain("HISTORY  last 7 days");
    expect(seven).toContain("T threshold");
    expect(seven).toContain("14 days");
    expect(seven).not.toContain("NEXT SWITCH");
    const fourteen = await draw(() => ui.mockInput.pressKey("d"));
    expect(asked).toEqual([7, 14]);
    expect(fourteen).toContain("HISTORY  last 14 days");
    ui.mockInput.pressEscape();
    for (let i = 0; i < 40 && !(await draw()).includes("NEXT SWITCH"); i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(await draw()).toContain("NEXT SWITCH");
    expect(choices).toEqual([]);
  } finally {
    await act(async () => {
      ui.renderer.destroy();
    });
  }
});

test("the tab strip: the shown tab in the page colour on the text colour, the others in the text colour on the track", () => {
  const c = ALLOWANCE_DARK;
  const line = tabBar(["forecast", "history"], 1, c);
  const tabs = line.filter((s) => typeof s !== "string" && s.backgroundColor !== undefined);
  expect(tabs).toEqual([
    { text: " 1 forecast ", color: c.text, backgroundColor: c.track },
    { text: " 2 history ", color: c.page, backgroundColor: c.text, bold: true },
  ]);
});

test("the history is a tab: tab and the digit keys reach it, and leave it for the forecast", async () => {
  const asked: number[] = [];
  const choices: unknown[] = [];
  const HOUR = 3_600_000;
  const start = new Date(GOLDEN_NOW).setHours(0, 0, 0, 0);
  const live = {
    intervalMs: 600_000,
    refresh: async () => frameAt(GOLDEN_NOW),
    settle: async () => {},
    switching: () => false,
    history: async (days: 7 | 14) => {
      asked.push(days);
      return {
        start: start - (days - 1) * 24 * HOUR,
        end: GOLDEN_NOW,
        days,
        accounts: [{ number: 1, label: "acct1" }],
        served: [{ number: 1, hour: start, tokens: 1000 }],
        switches: [{ at: start + HOUR, to: 1, cause: "threshold" as const }],
      };
    },
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={(choice) => choices.push(choice)}
    />,
    { width: 220, height: 80 }
  );
  const draw = async (action?: () => void) => {
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        if (i === 0) action?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await ui.renderOnce();
      });
    }
    return ui.captureCharFrame();
  };
  try {
    const main = await draw();
    expect(main).toContain(" 1 forecast   2 history    tab next");
    expect(main).toContain("NEXT SWITCH");
    const history = await draw(() => ui.mockInput.pressTab());
    expect(asked).toEqual([7]);
    expect(history).toContain("HISTORY  last 7 days");
    expect(history).toContain(" 1 forecast   2 history ");
    expect(history).not.toContain("NEXT SWITCH");
    const back = await draw(() => ui.mockInput.pressKey("1"));
    expect(back).toContain("NEXT SWITCH");
    expect(back).not.toContain("HISTORY  last");
    const again = await draw(() => ui.mockInput.pressKey("2"));
    expect(again).toContain("HISTORY  last 7 days");
    // shift+tab from the last tab goes back to the forecast.
    const round = await draw(() => ui.mockInput.pressTab({ shift: true }));
    expect(round).toContain("NEXT SWITCH");
    expect(choices).toEqual([]);
  } finally {
    await act(async () => {
      ui.renderer.destroy();
    });
  }
});
