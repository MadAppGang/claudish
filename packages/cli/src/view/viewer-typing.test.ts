/**
 * Typing in a session's own pane: every key goes to the session while it runs, one request at a
 * time and in order, the status row says why keys did not go in, and the terminal is given back.
 */

import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sessionItem } from "../herdr/test-helpers/view-items.js";
import { ViewError } from "../pane/view-contract.js";
import { MAX_INPUT_BYTES, PaneTyping } from "./pane-typing.js";
import { capturedFrames } from "./test-data/captured-frames.js";
import {
  FakeMagmuxView,
  FakeViewEndpoint,
  makeViewRoot,
} from "./test-helpers/fake-view-endpoint.js";
import { Viewer, type ViewerIo } from "./viewer.js";

const T = 20_000;
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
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

async function rig(o: { byHand?: boolean } = {}) {
  const root = `/tmp/vty-${randomBytes(4).toString("hex")}`;
  makeViewRoot(root);
  const viewPath = join(root, "magmux-ty.view");
  const mag = await FakeMagmuxView.start({ path: viewPath, frames: capturedFrames("sgr-runs") });
  const item = sessionItem("sess-1", { viewSocket: viewPath });
  const ep = await FakeViewEndpoint.start({ root, item, ownsPane: true });
  let output = "";
  let keys: (s: string, raw?: Uint8Array) => void = () => {};
  let raw = false;
  const io: ViewerIo = {
    write: (s) => {
      output += s;
    },
    term: () => ({ cols: 160, rows: 25 }),
    onKeys(fn) {
      keys = fn;
      raw = true;
      return () => {
        raw = false;
      };
    },
    onResize: () => () => {},
  };
  const viewer = new Viewer({
    root,
    target: "s:sess-1",
    io,
    endpointAlive: () => true,
    ...(o.byHand ? {} : { pane: { token: "first-token", endpoint: ep.path } }),
    verdictMs: 300,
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
  await until(() => output.includes("bold red"), "the session's screen");
  const args = (op: string) =>
    ep.received.filter((m) => m.op === op).map((m) => m.args as Record<string, unknown>);
  return {
    ep,
    run,
    viewer,
    item,
    text: () => output,
    clear: () => {
      output = "";
    },
    press: (s: string) => keys(s, Buffer.from(s)),
    pressRaw: (b: Uint8Array) => keys(Buffer.from(b).toString(), b),
    typed: () => args("input.bytes").map((a) => Buffer.from(String(a.data), "base64")),
    attaches: () => args("pane.attach").map((a) => a.token),
    ended: () => ended,
    raw: () => raw,
  };
}

test(
  "q and ctrl-c go to the session, bytes are not decoded, and the row says how to stop watching",
  async () => {
    const r = await rig();
    expect(r.text()).toContain("close this pane to stop watching");
    expect(r.text()).not.toContain("q quit");
    r.press("q");
    r.press("\x03");
    // a character cut in half by the read, then its rest
    r.pressRaw(new Uint8Array([0xc3]));
    r.pressRaw(new Uint8Array([0xa9]));
    await until(() => Buffer.concat(r.typed()).length === 4, "the keys");
    expect(Buffer.concat(r.typed()).toString("hex")).toBe("7103c3a9");
    expect(r.ended()).toBe(false);
  },
  T
);

test(
  "one request is in flight; what is typed meanwhile goes into the next, 16 KiB at most",
  async () => {
    const r = await rig();
    let answer: (v: unknown) => void = () => {};
    r.ep.answerInput = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    r.press("a");
    await until(() => r.typed().length === 1, "the first request");
    r.press("b");
    r.press("c");
    await Bun.sleep(80);
    expect(r.typed().map(String)).toEqual(["a"]);
    r.ep.answerInput = () => ({ accepted: true });
    answer({ accepted: true });
    await until(() => r.typed().length === 2, "the second request");
    expect(String(r.typed()[1])).toBe("bc");
    r.press("x".repeat(40_000));
    await until(() => Buffer.concat(r.typed()).length === 40_003, "the long paste");
    expect(r.typed().map((b) => b.length)).toEqual([1, 2, 16_384, 16_384, 7_232]);
  },
  T
);

test(
  "keys typed before the session exists are offered again until it takes them",
  async () => {
    const r = await rig();
    r.ep.answerInput = () => ({ accepted: false, reason: "starting" });
    r.press("a");
    await until(() => r.typed().length > 1, "the second offer");
    r.press("b");
    r.press("x".repeat(64 * 1024));
    await until(() => r.text().includes("too many are waiting"), "the bound");
    r.ep.answerInput = () => ({ accepted: true });
    await until(() => String(r.typed().at(-1)) === "ab", "both keys");
    r.press("c");
    await until(() => String(r.typed().at(-1)) === "c", "the next key alone");
  },
  T
);

/** Keys sent straight to a server that answers what `answer` says; `taken` is what it accepted. */
function typingTo(answer: () => { accepted: boolean; reason?: string } | "gone") {
  const s = { offers: 0, taken: "" };
  const typing = new PaneTyping({
    regain: () => Promise.reject(new ViewError("forbidden", "not attached")),
    send: async (data) => {
      s.offers++;
      const a = answer();
      if (a === "gone") throw new Error("the connection closed");
      const bytes = Buffer.from(data, "base64");
      expect(bytes.length).toBeLessThanOrEqual(MAX_INPUT_BYTES);
      if (a.accepted) s.taken += bytes;
      return a;
    },
    changed: () => {},
  });
  return { typing, s };
}

test(
  "a long text typed before the session exists arrives whole and once, with the keys behind it",
  async () => {
    const text = Array.from({ length: 5_000 }, (_, i) => `${i} `).join("");
    expect(text.length).toBeGreaterThan(MAX_INPUT_BYTES);
    const { typing, s } = typingTo(() =>
      s.offers < 4 ? { accepted: false, reason: "starting" } : { accepted: true }
    );
    typing.type(Buffer.from(text));
    for (const key of "abcdef") {
      await Bun.sleep(40);
      typing.type(Buffer.from(key));
    }
    await until(() => s.taken.endsWith("f"), "the last key");
    expect(s.taken).toBe(`${text}abcdef`);
  },
  T
);

test(
  "the offers end with a session that never started, and with the connection",
  async () => {
    for (const end of [{ accepted: false, reason: "ended" }, "gone"] as const) {
      const { typing, s } = typingTo(() =>
        s.offers < 3 ? { accepted: false, reason: "starting" } : end
      );
      typing.type(Buffer.from("x".repeat(MAX_INPUT_BYTES + 1)));
      await until(() => s.offers >= 3, "the end");
      await Bun.sleep(50);
      const { offers } = s;
      await Bun.sleep(300);
      expect(s.offers).toBe(offers);
      expect(s.taken).toBe("");
    }
  },
  T
);

test(
  "the status row says what happens to the keys",
  async () => {
    const r = await rig();
    const says = async (text: string, change: () => void): Promise<void> => {
      r.clear();
      change();
      await until(() => r.text().includes(text), text);
    };
    const become = (over: object) => () => r.ep.upsert({ ...r.item, ...over } as typeof r.item);
    const starting = "starting: typed keys go in when ready";
    await says(starting, become({ state: "STARTING" }));
    await says(
      "keys dropped: a dialog opened",
      become({ state: "STARTING", pane_keys: "dropped" })
    );
    r.ep.answerInput = () => ({ accepted: false, reason: "busy" });
    await says(starting, become({ state: "STARTING" }));
    await says("too many are waiting", () => r.press("x"));
    r.ep.answerInput = () => ({ accepted: true });
    await says(starting, () => r.press("x"));
    await says("answer the dialog here", become({ state: "AWAITING_DIALOG" }));
    await says("sending a prompt", become({ state: "RUNNING", pane_keys: "held" }));
    await says("keys dropped: a dialog opened", become({ pane_keys: "dropped" }));
    r.clear();
    become({})();
    await until(() => r.text().includes("close this pane"), "the plain row");
    expect(r.text()).not.toContain("keys dropped");
    r.ep.answerInput = () => ({ accepted: false, reason: "busy" });
    await says("too many are waiting", () => r.press("x"));
    r.ep.answerInput = () => ({ accepted: true });
    r.clear();
    r.press("y");
    await until(() => r.text().includes("close this pane"), "the row after an accepted key");
    expect(r.text()).not.toContain("too many are waiting");
  },
  T
);

test(
  "a replaced connection attaches with the token the last one was answered",
  async () => {
    const r = await rig();
    r.ep.drop();
    // typed into no connection: said, and never sent later
    r.press("lost");
    await until(() => r.attaches().length === 2, "the second attach", 10_000);
    expect(r.attaches()).toEqual(["first-token", "token-1"]);
    await until(() => r.ep.ops().filter((op) => op === "subscribe").length === 2, "the rows");
    r.press("back");
    await until(() => r.typed().length > 0, "the keys");
    expect(r.typed().map(String)).toEqual(["back"]);
    for (const s of ["first-token", "token-1"]) expect(r.text()).not.toContain(s);
  },
  T
);

test(
  "a refused attach is made again, and what was typed meanwhile goes in once",
  async () => {
    const r = await rig();
    const next = r.ep.answerAttach;
    let refusals = 0;
    // the server still counts the connection that was lost
    r.ep.answerAttach = (token) => {
      if (++refusals <= 3) throw new ViewError("forbidden", "not now");
      r.ep.answerAttach = next;
      r.ep.answerInput = () => ({ accepted: true });
      return { token };
    };
    r.ep.answerInput = () => {
      throw new ViewError("forbidden", "not attached");
    };
    r.ep.drop();
    await until(() => r.attaches().length === 2, "the second attach", 10_000);
    r.clear();
    r.press("back");
    await until(() => r.attaches().length === 5, "the attach that is taken");
    await until(() => r.typed().length === 2, "the keys again");
    r.press("!");
    await until(() => r.typed().length === 3, "the next key");
    expect(r.typed().map(String)).toEqual(["back", "back", "!"]);
    expect(new Set(r.attaches().slice(1))).toEqual(new Set(["token-1"]));
    expect(r.text()).not.toContain("this pane lost its session");
  },
  T
);

test(
  "a pane whose keys are refused on a living connection attaches again, and gives up when refused",
  async () => {
    const r = await rig();
    let refused = false;
    r.ep.answerInput = () => {
      if (refused) return { accepted: true };
      refused = true;
      throw new ViewError("forbidden", "not attached");
    };
    r.press("a");
    await until(() => r.typed().length === 2, "the key again");
    expect(r.attaches()).toEqual(["first-token", "token-1"]);
    expect(r.text()).not.toContain("this pane lost its session");
    const no = () => {
      throw new ViewError("forbidden", "never");
    };
    r.ep.answerInput = no;
    r.ep.answerAttach = no;
    r.press("b");
    await until(() => r.text().includes("this pane lost its session"), "the note", 10_000);
    const { length } = r.attaches();
    await Bun.sleep(600);
    expect(r.attaches().length).toBe(length);
  },
  T
);

test(
  "an attach whose answer was lost is made again with the same token",
  async () => {
    const r = await rig();
    r.ep.answerAttach = (token) => {
      r.ep.answerAttach = (next) => ({ token: next });
      r.ep.drop();
      return { token };
    };
    r.ep.drop();
    await until(() => r.attaches().length === 3, "the third attach", 10_000);
    expect(r.attaches()).toEqual(["first-token", "token-1", "token-1"]);
    await until(() => r.ep.ops().filter((op) => op === "subscribe").length === 2, "the rows");
    r.press("back");
    await until(() => r.typed().length > 0, "the keys");
    expect(r.typed().map(String)).toEqual(["back"]);
    expect(r.text()).not.toContain("this pane lost its session");
  },
  T
);

test(
  "a slow answer to the attach does not cost the pane its session",
  async () => {
    const r = await rig();
    r.ep.answerAttach = async (token) => {
      await Bun.sleep(2_300);
      return { token };
    };
    r.clear();
    r.ep.drop();
    await until(
      () => r.ep.ops().filter((op) => op === "subscribe").length === 2,
      "the rows",
      10_000
    );
    expect(r.text()).not.toContain("this pane lost its session");
    r.ep.drop();
    await until(() => r.attaches().length === 3, "the third attach", 10_000);
    expect(r.attaches()).toEqual(["first-token", "token-1", "token-2"]);
  },
  T
);

test(
  "after the end no key is sent: any key keeps the last screen, q closes it",
  async () => {
    const r = await rig();
    r.ep.upsert({ ...r.item, state: "COMPLETED" } as typeof r.item);
    await until(() => r.text().includes("any key keeps this, q quits"), "the verdict");
    r.press("x");
    await Bun.sleep(400);
    expect(r.ended()).toBe(false);
    r.press("q");
    expect((await r.run).code).toBe(0);
    expect(r.typed()).toEqual([]);
  },
  T
);

test(
  "bracketed paste is on while the viewer runs, and a signal gives the terminal back",
  async () => {
    const r = await rig();
    expect(r.text().split(PASTE_ON)).toHaveLength(2);
    expect(r.text()).not.toContain(PASTE_OFF);
    expect(r.raw()).toBe(true);
    // what a signal handler does
    r.viewer.quit();
    await r.run;
    expect(r.raw()).toBe(false);
    expect(r.text().split(PASTE_OFF)).toHaveLength(2);
    expect(r.text()).toEndWith("\x1b[?25h\x1b[?1049l");
  },
  T
);

test(
  "a viewer started by hand sends no key, and q quits it",
  async () => {
    const r = await rig({ byHand: true });
    expect(r.text()).not.toContain(PASTE_ON);
    r.press("x");
    r.press("\r");
    await Bun.sleep(80);
    expect(r.ep.ops()).not.toContain("input.bytes");
    r.press("q");
    expect((await r.run).code).toBe(0);
    expect(r.ep.ops()).not.toContain("pane.attach");
  },
  T
);
