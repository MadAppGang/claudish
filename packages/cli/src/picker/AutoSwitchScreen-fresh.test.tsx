/** @jsxImportSource @opentui/react */
/**
 * The auto-switch screen shows that its view is live: a freshness mark after the title's status
 * (`· refreshing…` while a refresh is in flight, `· updated 12s ago` after), ticking every second
 * between refreshes, and the panel's countdowns computed from the same clock.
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
const { AutoSwitchScreen, freshnessStatus } = await import("./AutoSwitchScreen.js");
const { startLiveRefresh } = await import("./live-refresh.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
afterAll(() => setKeychainTestDeps(null));

const report = warnReport();
const accounts = report.accounts.map((a, i) => ({
  id: a.id,
  label: `acct${i + 1}@example.invalid`,
}));
const result: AutoSwitchFrameResult = {
  kind: "frame",
  frame: {
    view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: switchAtOptionsOf({}, []) }),
    accounts,
    follow: "on",
  },
};

async function mount(o: {
  refresh: () => Promise<AutoSwitchFrameResult>;
  now: () => number;
  width?: number;
}) {
  const live = {
    intervalMs: 60_000,
    refresh: o.refresh,
    settle: async () => {},
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={o.now}
      tickMs={50}
      onDone={() => {}}
    />,
    { width: o.width ?? 140, height: 70 }
  );
  // The wait runs outside act: the screen's clock keeps scheduling updates, and act would flush
  // them for as long as they keep coming.
  const settle = async (ms = 0) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await act(async () => {
      await ui.renderOnce();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  // Draws until the title passes `ok`, so a slow machine waits for the screen rather than racing it.
  const titleUntil = async (ok: (title: string) => boolean, what: string) => {
    for (let i = 0; i < 200; i++) {
      const title = titleOf(await settle(10));
      if (ok(title)) return title;
    }
    throw new Error(`the title never showed ${what}`);
  };
  return { ui, settle, titleUntil, destroy: () => act(async () => ui.renderer.destroy()) };
}

const titleOf = (screen: string) =>
  screen.split("\n").find((l) => l.includes("switch claude")) ?? "";

test("freshness words: refreshing, then seconds, minutes, hours since the last good refresh", () => {
  expect(freshnessStatus({ refreshing: true, lastOkAt: 0, now: 5_000 })).toBe(" · refreshing…");
  expect(freshnessStatus({ refreshing: false, lastOkAt: null, now: 5_000 })).toBe("");
  expect(freshnessStatus({ refreshing: false, lastOkAt: 0, now: 12_400 })).toBe(
    " · updated 12s ago"
  );
  expect(freshnessStatus({ refreshing: false, lastOkAt: 0, now: 185_000 })).toBe(
    " · updated 3m ago"
  );
  expect(freshnessStatus({ refreshing: false, lastOkAt: 0, now: 7_300_000 })).toBe(
    " · updated 2h ago"
  );
});

test("the refresh loop says when each refresh starts", async () => {
  const events: string[] = [];
  const stop = startLiveRefresh(
    {
      intervalMs: 60_000,
      refresh: async () => {
        events.push("refresh");
        return { kind: "frame" } as const;
      },
    },
    () => events.push("result"),
    { onStart: () => events.push("start") }
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  stop();
  expect(events).toEqual(["start", "refresh", "result"]);
});

test("the title says refreshing… while a refresh is in flight, then how long ago it updated", async () => {
  let release: (r: AutoSwitchFrameResult) => void = () => {};
  const clock = { t: GOLDEN_NOW };
  const s = await mount({
    refresh: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    now: () => clock.t,
  });
  try {
    expect(await s.titleUntil((t) => t.includes("·"), "a freshness mark")).toContain(
      "· refreshing…"
    );
    release(result);
    expect(await s.titleUntil((t) => t.includes("updated"), "the update")).toContain(
      "· updated 0s ago"
    );
  } finally {
    await s.destroy();
  }
});

test("between refreshes the mark ticks with the clock, and so does the NEXT SWITCH countdown", async () => {
  const clock = { t: GOLDEN_NOW };
  const s = await mount({ refresh: async () => result, now: () => clock.t });
  try {
    await s.titleUntil((t) => t.includes("updated"), "the update");
    const first = await s.settle();
    expect(titleOf(first)).toContain("· updated 0s ago");
    const usual = (screen: string) => /switch in (\d+[dhm](?: \d+[dhm])?)/u.exec(screen)?.[1];
    const before = usual(first);
    expect(before).toBeDefined();
    // 12 seconds, then 2 hours, on the screen's clock; no refresh in between
    clock.t += 12_000;
    expect(await s.titleUntil((t) => !t.includes("0s ago"), "the tick")).toContain(
      "· updated 12s ago"
    );
    clock.t += 2 * 3_600_000;
    await s.titleUntil((t) => !t.includes("12s ago"), "the tick");
    const later = await s.settle();
    expect(titleOf(later)).toContain("· updated 2h ago");
    expect(usual(later)).toBeDefined();
    expect(usual(later)).not.toBe(before);
  } finally {
    await s.destroy();
  }
});

test("a title too narrow for the mark drops the mark first", async () => {
  const clock = { t: GOLDEN_NOW };
  const s = await mount({ refresh: async () => result, now: () => clock.t, width: 64 });
  try {
    const title = await s.titleUntil((t) => t.includes("auto-switch on"), "the follow state");
    expect(title).not.toContain("updated");
  } finally {
    await s.destroy();
  }
});
