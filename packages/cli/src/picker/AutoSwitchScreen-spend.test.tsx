/** @jsxImportSource @opentui/react */
/**
 * The account in use's block on the auto-switch screen: a light sweeps along its week chart lane
 * and its ACCOUNT row while tokens are spent, on the screen's one animation timer, and the block
 * stands still (no timer) while nothing is. The timer stops when the screen goes.
 */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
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

const SPEND_MS = 20;

/** Intervals started with `ms`, and whether each is still running. */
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

async function mount(report: AllowanceReport) {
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
  const live = {
    intervalMs: 60_000,
    refresh: async () => result,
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
      spendFrameMs={SPEND_MS}
      onDone={() => {}}
    />,
    { width: 140, height: 70 }
  );
  // The wait runs outside act: the screen's animation keeps scheduling updates, and act would
  // flush them for as long as they keep coming.
  const draw = async (ms = 0) => {
    await new Promise((r) => setTimeout(r, ms));
    await act(async () => {
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  /** Draws until the screen shows `text`, so a slow machine waits for it rather than racing it. */
  const until = async (text: string) => {
    const started = performance.now();
    let frames = 0;
    while (performance.now() - started < 1_500) {
      const screen = await draw(10);
      frames++;
      if (screen.includes(text)) return screen;
    }
    throw new Error(`the screen never showed ${text} (${frames} frames)`);
  };
  /** The colours and attributes of the screen row whose text matches `re`. */
  const style = (re: RegExp) => {
    const line = ui.captureSpans().lines.find((l) => re.test(l.spans.map((s) => s.text).join("")));
    return JSON.stringify(line?.spans.map((s) => [s.text, s.fg.toInts(), s.attributes]) ?? null);
  };
  return { ui, draw, until, style };
}

/** The week chart's lane of the account in use (account 1, `work`): its chip, label and now mark. */
const LANE = /│\s+1\s+work\s+\S*┃/u;
/** The ACCOUNT table's row of the account in use. */
const ROW = /│\s+(▶\s+)?1\s+work\s+active/u;
function activeLane(screen: string): string {
  return screen.split("\n").find((r) => LANE.test(r))!;
}

test("while tokens are spent, a light sweeps the account in use's lane and row on the screen's timer, which stops on exit", async () => {
  const timers = watchIntervals(SPEND_MS);
  const { ui, draw, until, style } = await mount(warnReport());
  const mountedAt = performance.now();
  try {
    const first = await until("THIS WEEK");
    expect(timers.live.size).toBe(1);
    const firstRow = style(ROW);
    expect(firstRow).not.toBe("null");
    let moved = first;
    let rowMoved = false;
    const started = performance.now();
    let frames = 0;
    while (!(activeLane(moved).includes("━") && rowMoved)) {
      if (performance.now() - started > 2_500) {
        throw new Error(
          `the light never reached the lane and the row in ${frames} frames (lane ${activeLane(moved).includes("━")}, row ${rowMoved})`
        );
      }
      moved = await draw(SPEND_MS);
      frames++;
      rowMoved ||= style(ROW) !== firstRow;
    }
    console.log(
      `SWEEP-TIMING first-frame-ms=${Math.round(started - mountedAt)} sweep-ms=${Math.round(performance.now() - started)} frames=${frames}`
    );
    // The light shows on the lane as `━` over its idle cells, and moves the row's colours.
    expect(activeLane(moved)).toContain("━");
    expect(rowMoved).toBe(true);
    // Only that lane changes its glyphs: the row keeps its text.
    const a = first.split("\n");
    const b = moved.split("\n");
    expect(a.filter((r, i) => r !== b[i] && !LANE.test(r))).toEqual([]);
  } finally {
    await act(async () => ui.renderer.destroy());
  }
  expect(timers.live.size).toBe(0);
  timers.restore();
});

test("idle (no tokens in the last 2 hours): the block stands still, unlit, and no timer runs", async () => {
  const timers = watchIntervals(SPEND_MS);
  const report = warnReport();
  report.burn.short = 0;
  const { ui, draw, until, style } = await mount(report);
  try {
    const first = await until("THIS WEEK");
    const row = style(ROW);
    expect(activeLane(first)).not.toContain("━");
    expect(timers.live.size).toBe(0);
    expect(await draw(SPEND_MS * 4)).toBe(first);
    expect(style(ROW)).toBe(row);
  } finally {
    await act(async () => ui.renderer.destroy());
    timers.restore();
  }
});
