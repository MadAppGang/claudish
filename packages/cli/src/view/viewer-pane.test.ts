/**
 * The viewer claudish starts in a session's own pane: it attaches with its token before it reads
 * anything, waits for a session that is not listed yet, reports the pane's size, shows the bottom
 * of a larger session, and keeps the last screen up until the pane is told to close.
 */

import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sessionItem } from "../herdr/test-helpers/view-items.js";
import { AnsiPainter } from "./ansi-painter.js";
import { type Line, type Screen, cellCols } from "./magmux-frame.js";
import { capturedFrames } from "./test-data/captured-frames.js";
import {
  FakeMagmuxView,
  FakeViewEndpoint,
  makeViewRoot,
} from "./test-helpers/fake-view-endpoint.js";
import { Viewer, type ViewerIo } from "./viewer.js";

const T = 20_000;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(probe: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`${what} not seen in ${ms} ms`);
    await Bun.sleep(10);
  }
}

async function rig(o: { ownsPane?: boolean; verdictMs?: number } = {}) {
  const root = `/tmp/vpv-${randomBytes(4).toString("hex")}`;
  makeViewRoot(root);
  const viewPath = join(root, "magmux-pv.view");
  const mag = await FakeMagmuxView.start({ path: viewPath, frames: capturedFrames("sgr-runs") });
  const ep = await FakeViewEndpoint.start({
    root,
    item: sessionItem("other"),
    ownsPane: o.ownsPane ?? true,
  });
  const size = { cols: 80, rows: 25 };
  let output = "";
  let key: (s: string) => void = () => {};
  let resized: () => void = () => {};
  const io: ViewerIo = {
    write: (s) => {
      output += s;
    },
    term: () => ({ ...size }),
    onKeys(fn) {
      key = fn;
      return () => {};
    },
    onResize(fn) {
      resized = fn;
      return () => {};
    },
  };
  const viewer = new Viewer({
    root,
    target: "s:sess-1",
    io,
    pane: { token: "the-token", endpoint: ep.path },
    verdictMs: o.verdictMs ?? 40,
    resizeDebounceMs: 5,
  });
  let ended = false;
  const run = viewer.run().finally(() => {
    ended = true;
  });
  cleanups.push(async () => {
    viewer.quit();
    await run;
    await ep.close();
    await mag.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    ep,
    run,
    item: sessionItem("sess-1", { viewSocket: viewPath }),
    text: () => output,
    clear: () => {
      output = "";
    },
    press: (s: string) => key(s),
    resizeTo(cols: number, rows: number) {
      size.cols = cols;
      size.rows = rows;
      resized();
    },
    ended: () => ended,
  };
}

test(
  "attaches first, waits for the session, then reports each new size once it settled",
  async () => {
    const r = await rig();
    await until(() => r.ep.ops().includes("subscribe"), "subscribe");
    expect(r.ep.ops()).toEqual(["hello", "pane.attach", "subscribe"]);
    expect(r.ep.received[1]?.args).toEqual({
      target: "s:sess-1",
      token: "the-token",
      cols: 80,
      rows: 24,
    });
    await Bun.sleep(100);
    expect(r.ended()).toBe(false);
    r.ep.upsert(r.item);
    await until(() => r.text().includes("bold red"), "the session's screen");
    r.resizeTo(100, 31);
    r.resizeTo(90, 41);
    await until(() => r.ep.ops().includes("pane.size"), "the new size");
    expect(r.ep.received.filter((m) => m.op === "pane.size").map((m) => m.args)).toEqual([
      { cols: 90, rows: 40 },
    ]);
    expect(r.text()).not.toContain("the-token");
    const allowed = new Set(["hello", "pane.attach", "subscribe", "pane.size"]);
    expect(r.ep.ops().filter((op) => !allowed.has(op))).toEqual([]);
  },
  T
);

test(
  "a refused token ends the viewer",
  async () => {
    const r = await rig({ ownsPane: false });
    const out = await r.run;
    expect(out.code).toBe(1);
    expect(out.message).toContain("no claudish MCP server opened this pane");
  },
  T
);

test(
  "at the end the last screen stays for a while, and any key but q keeps it",
  async () => {
    const left = await rig();
    left.ep.upsert(left.item);
    await until(() => left.text().includes("bold red"), "the session's screen");
    left.ep.upsert({ ...left.item, state: "COMPLETED" } as typeof left.item);
    expect(await left.run).toEqual({ code: 0, message: "s:sess-1 COMPLETED" });

    const kept = await rig({ verdictMs: 200 });
    kept.ep.upsert(kept.item);
    await until(() => kept.text().includes("bold red"), "the session's screen");
    kept.ep.upsert({ ...kept.item, state: "COMPLETED" } as typeof kept.item);
    await until(() => kept.text().includes("any key keeps this"), "the verdict");
    kept.press(" ");
    await Bun.sleep(400);
    expect(kept.ended()).toBe(false);
    // the last screen is painted again for the pane's new size
    kept.clear();
    kept.resizeTo(100, 30);
    await until(() => kept.text().includes("bold red"), "the last screen again");
    expect(kept.text()).toContain("s:sess-1 COMPLETED");
    kept.press("q");
    expect(await kept.run).toEqual({ code: 0, message: "" });
  },
  T
);

test("a pane shorter than the session shows its bottom-left part, a hand-started viewer its top-left", () => {
  const lines: Line[] = Array.from({ length: 6 }, (_, y) => ({ y, t: `row${y}abcdefgh` }));
  const screen = { rows: 6, cols: 12, lines, cur: { y: 5, x: 2, vis: true }, frames: 1 };
  const shown = (anchor: "top" | "bottom"): string => {
    let out = "";
    const painter = new AnsiPainter({
      write: (s) => {
        out += s;
      },
      term: () => ({ cols: 8, rows: 4 }),
      anchor,
    });
    painter.repaint(screen as unknown as Screen);
    painter.flush();
    return out;
  };
  const bottom = shown("bottom");
  expect([0, 1, 2].some((y) => bottom.includes(`row${y}`))).toBe(false);
  expect(bottom).toContain("\x1b[1;1H\x1b[0mrow3abcd\x1b[0m");
  expect(bottom).toContain("\x1b[3;1H\x1b[0mrow5abcd\x1b[0m");
  // the cursor moves with its row
  expect(bottom).toContain("\x1b[3;3H\x1b[?25h");
  const top = shown("top");
  expect(top).toContain("\x1b[1;1H\x1b[0mrow0abcd\x1b[0m");
  expect(top).not.toContain("row3");
  expect(cellCols(lines[0] as Line).cps.length).toBe(12);
});
