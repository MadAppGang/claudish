/** @jsxImportSource @opentui/react */
/**
 * While the first forecast is on its way, the auto-switch screen draws a moving skeleton of the
 * panel (one lane per account in its colour, a light sweeping across; the ACCOUNT rows as
 * placeholders) under a spinner line naming the step the refresh is at. Its frame timer runs only
 * while loading. Narrower than the compact panel, the spinner line alone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "../allowance-panel/colors.js";
import { COMPACT_COLUMNS, loadingLines } from "../allowance-panel/forecast.js";
import { GOLDEN_NOW, textOf, warnReport, widthOf } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchFrameResult } from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen } = await import("./AutoSwitchScreen.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
afterAll(() => setKeychainTestDeps(null));

const accounts = Array.from({ length: 8 }, (_, i) => ({
  id: `acct${i + 1}`,
  label: `acct${i + 1}@example.invalid`,
}));
const LOADING = { accounts: accounts.map((a, i) => ({ number: i + 1, label: a.label })) };

describe("loadingLines", () => {
  test("a spinner line with the step, then one lane per account and the ACCOUNT rows", () => {
    const lines = loadingLines({
      ...LOADING,
      frame: 0,
      columns: 140,
      c: ALLOWANCE_DARK,
      step: "Reading usage · 3 of 8 accounts",
    });
    const text = lines.map(textOf);
    expect(text[0]).toContain("Reading usage · 3 of 8 accounts");
    for (let n = 1; n <= 8; n++) {
      // The name is cut to the label column, as the panel's own rows cut it.
      expect(text.filter((l) => l.includes(`acct${n}@`)).length).toBe(2);
    }
    expect(text.some((l) => /ACCOUNT +5H LEFT +7D LEFT/u.test(l))).toBe(true);
    for (const l of lines) expect(widthOf(l)).toBeLessThanOrEqual(140);
  });

  test("each lane sweeps in its own account's colour, and the frames move", () => {
    for (const c of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
      const at = (frame: number) => loadingLines({ ...LOADING, frame, columns: 140, c, step: "x" });
      const lane = (lines: ReturnType<typeof loadingLines>, n: number) =>
        lines.find((l) => textOf(l).includes(`acct${n}@`) && textOf(l).includes("━"))!;
      // The brightest cells of lane n are account n's profile colour.
      for (const n of [1, 4, 8]) {
        const colors = lane(at(5), n).flatMap((p) =>
          typeof p !== "string" && p.text.includes("━") ? [p.color] : []
        );
        expect(colors).toContain(c.profiles[n - 1]);
      }
      expect(at(0).map(textOf)).not.toEqual(at(1).map(textOf));
    }
  });

  test("narrower than the compact panel: the spinner line alone", () => {
    const lines = loadingLines({
      ...LOADING,
      frame: 3,
      columns: COMPACT_COLUMNS - 1,
      c: ALLOWANCE_DARK,
      step: "Building the forecast",
    });
    expect(lines).toHaveLength(1);
    expect(textOf(lines[0]!)).toContain("Building the forecast");
    expect(widthOf(lines[0]!)).toBeLessThanOrEqual(COMPACT_COLUMNS - 1);
  });
});

/** Intervals the screen starts with `ms`, and whether each is still running. */
function watchIntervals(ms: number) {
  const live = new Set<unknown>();
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  globalThis.setInterval = ((fn: () => void, delay?: number, ...rest: unknown[]) => {
    const id = real.set(fn, delay, ...(rest as []));
    if (delay === ms) live.add(id);
    return id;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
    live.delete(id);
    real.clear(id);
  }) as typeof clearInterval;
  return {
    live,
    restore: () => Object.assign(globalThis, { setInterval: real.set, clearInterval: real.clear }),
  };
}

test("an early forecast is drawn at once, marked as not yet refreshed, and the full refresh asked for and drawn over it", async () => {
  const report = warnReport();
  const frameOf = (early: boolean): AutoSwitchFrameResult => ({
    kind: "frame",
    frame: {
      view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: switchAtOptionsOf({}, []) }),
      accounts: report.accounts.map((a, i) => ({
        id: a.id,
        label: `acct${i + 1}@example.invalid`,
      })),
      follow: "on",
      ...(early ? { early: true } : {}),
    },
  });
  let calls = 0;
  let releaseFull: () => void = () => {};
  const live = {
    intervalMs: 60_000,
    refresh: (): Promise<AutoSwitchFrameResult> => {
      calls++;
      if (calls === 1) return Promise.resolve(frameOf(true));
      return new Promise((resolve) => {
        releaseFull = () => resolve(frameOf(false));
      });
    },
    settle: async () => {},
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="autoswitch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      tickMs={600_000}
      frameMs={7}
      onDone={() => {}}
    />,
    { width: 140, height: 70 }
  );
  const draw = async (ms = 0) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  try {
    await draw();
    const early = await draw(10);
    // The forecast is drawn from the stored readings; the title says they are not refreshed yet.
    expect(early).toContain("NEXT SWITCH");
    expect(early).toContain("· last readings, refreshing…");
    expect(early).not.toContain("updated");
    // The full refresh was asked for at once, not a refresh interval later.
    expect(calls).toBe(2);
    releaseFull();
    await draw();
    const full = await draw(10);
    expect(full).toContain("NEXT SWITCH");
    expect(full).not.toContain("last readings");
    expect(full).toContain("· updated 0s ago");
  } finally {
    await act(async () => ui.renderer.destroy());
  }
});

test("the screen animates while loading, names the step, and stops its frame timer once the forecast is drawn", async () => {
  const FRAME_MS = 7;
  const timers = watchIntervals(FRAME_MS);
  let release: (r: AutoSwitchFrameResult) => void = () => {};
  let step = "Reading usage · 3 of 8 accounts";
  const report = warnReport();
  const result: AutoSwitchFrameResult = {
    kind: "frame",
    frame: {
      view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: switchAtOptionsOf({}, []) }),
      accounts: report.accounts.map((a, i) => ({
        id: a.id,
        label: `acct${i + 1}@example.invalid`,
      })),
      follow: "on",
    },
  };
  const live = {
    intervalMs: 60_000,
    refresh: () =>
      new Promise<AutoSwitchFrameResult>((resolve) => {
        release = resolve;
      }),
    settle: async () => {},
    switching: () => false,
    progress: () => step,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="autoswitch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      tickMs={600_000}
      frameMs={FRAME_MS}
      // The golden report spends tokens, so the active sweep has its own timer once drawn; held
      // still here, this test reads the loading timer alone (AutoSwitchScreen-spend.test.tsx).
      spendFrameMs={600_000}
      onDone={() => {}}
    />,
    { width: 140, height: 70 }
  );
  const draw = async (ms = 0) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  /** Draws until `ok` holds, a frame's worth apart, at most 40 times; the last screen drawn. */
  const drawUntil = async (ok: (screen: string) => boolean) => {
    let screen = await draw(FRAME_MS);
    for (let i = 0; i < 40 && !ok(screen); i++) screen = await draw(FRAME_MS);
    return screen;
  };
  try {
    const first = await draw();
    expect(first).toContain("Reading usage · 3 of 8 accounts");
    expect(first).not.toContain("Asking claudish for the forecast");
    expect(timers.live.size).toBe(1);
    // The frames move on their own while loading.
    expect(await drawUntil((s) => s !== first)).not.toBe(first);
    step = "Building the forecast";
    // The next frames read the step anew.
    expect(await drawUntil((s) => s.includes("Building the forecast"))).toContain(
      "Building the forecast"
    );
    release(result);
    await draw();
    const loaded = await draw();
    expect(loaded).not.toContain("Building the forecast");
    expect(timers.live.size).toBe(0);
    expect(await draw(FRAME_MS * 4)).toBe(loaded);
  } finally {
    await act(async () => ui.renderer.destroy());
    timers.restore();
  }
});
