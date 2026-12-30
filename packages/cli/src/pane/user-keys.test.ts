/**
 * The way of a typed key: what goes in unchanged, what never does, and what waits.
 */

import { expect, test } from "bun:test";
import {
  KEY_PAUSE_MS,
  type KeyRoute,
  type KeyTarget,
  MAX_HELD_BYTES,
  UserKeys,
} from "./user-keys.js";

function rig() {
  const written: string[] = [];
  const state = { route: "pass" as KeyRoute, target: "box" as KeyTarget, ok: true };
  const keys = new UserKeys({
    route: () => state.route,
    target: () => state.target,
    write: async (text) => {
      await Bun.sleep(1);
      written.push(text);
      return state.ok;
    },
    changed: () => {},
  });
  const type = (s: string | Uint8Array) => keys.input(typeof s === "string" ? Buffer.from(s) : s);
  /** Until every key that was let in is written. */
  const done = async () => {
    while (keys.pending) await Bun.sleep(1);
  };
  return { keys, state, written, type, done, text: () => written.join("") };
}

test("bytes go in unchanged and in order, a character split over two pieces whole", async () => {
  const r = rig();
  const euro = Buffer.from("a€😀b\x1b[A\r");
  await Promise.all(Array.from(euro, (byte) => r.type(Uint8Array.of(byte))));
  await r.done();
  expect(r.text()).toBe("a€😀b\x1b[A\r");
});

test("no spelling of ctrl-z goes in, whole or in pieces; the bytes around it do", async () => {
  const r = rig();
  await r.type("a\x1ab\x1b[122;5uc\x1b[27;5;122~d");
  expect(r.text()).toBe("abcd");
  for (const piece of ["1\x1b", "[122", ";5u2", "\x1b[27;", "5;122~3"]) await r.type(piece);
  expect(r.text()).toBe("abcd123");
  // a neighbour of the sequence is another key
  await r.type("\x1b[122;6u");
  expect(r.text()).toBe("abcd123\x1b[122;6u");
});

test("a lone Escape goes in after a moment, and before the key that follows it", async () => {
  const r = rig();
  await r.type("\x1b");
  await r.done();
  expect(r.written).toEqual(["\x1b"]);
  await r.type("\x1b");
  await r.type("x");
  expect(r.text()).toBe("\x1b\x1bx");
});

test("held keys go in at the release, in order, before keys typed after it", async () => {
  const r = rig();
  r.state.route = "hold";
  expect(await r.type("one ")).toEqual({ accepted: true });
  expect(await r.type("two ")).toEqual({ accepted: true });
  expect(r.written).toEqual([]);
  r.state.route = "pass";
  // typed before the release ran: still behind the held ones
  expect(await r.type("three ")).toEqual({ accepted: true });
  r.keys.release();
  await r.type("four");
  expect(r.text()).toBe("one two three four");
});

test("dropped keys are never sent, and the note stays until the next key", async () => {
  const r = rig();
  r.state.route = "hold";
  await r.type("1");
  r.keys.drop();
  r.state.route = "pass";
  r.keys.release();
  await Bun.sleep(20);
  expect(r.keys.dropped).toBe(true);
  await r.type("y");
  expect(r.keys.dropped).toBe(false);
  expect(r.text()).toBe("y");
});

test("at most 64 KiB is held; the piece past it is refused and nothing held is lost", async () => {
  const r = rig();
  r.state.route = "hold";
  const piece = "x".repeat(16_384);
  for (let i = 0; i < MAX_HELD_BYTES / 16_384; i++)
    expect(await r.type(piece)).toEqual({ accepted: true });
  expect(await r.type("y")).toEqual({ accepted: false, reason: "busy" });
  r.state.route = "pass";
  r.keys.release();
  await r.done();
  expect(r.text()).toBe("x".repeat(MAX_HELD_BYTES));
});

test("a refused piece answers its reason; a write that failed answers lost", async () => {
  const r = rig();
  r.state.route = "busy";
  expect(await r.type("a")).toEqual({ accepted: false, reason: "busy" });
  r.state.route = "ended";
  expect(await r.type("a")).toEqual({ accepted: false, reason: "ended" });
  r.state.route = "pass";
  r.state.ok = false;
  expect(await r.type("a")).toEqual({ accepted: false, reason: "lost" });
});

test("a control key goes in apart from the text around it, in the order typed", async () => {
  const r = rig();
  await r.type(`${"long ".repeat(20)}end\rnext\x15last\tx`);
  expect(r.written).toEqual([`${"long ".repeat(20)}end`, "\r", "next", "\x15", "last", "\t", "x"]);
  r.written.length = 0;
  // backspace, arrows and option+enter are keys of more than one kind of byte, or none to part
  await r.type("ab\x7f\x1b[D\x1b\rc\r\r");
  expect(r.written).toEqual(["ab\x7f\x1b[D", "\x1b\r", "c", "\r\r"]);
  r.written.length = 0;
  await r.type("\r".repeat(100));
  expect(r.text()).toBe("\r".repeat(100));
  expect(Math.max(...r.written.map((w) => w.length))).toBeLessThan(64);
});

test("held text and the Enter after it are two writes", async () => {
  const r = rig();
  r.state.route = "hold";
  for (const key of "a prompt") await r.type(key);
  await r.type("\r");
  await r.type("more");
  r.state.route = "pass";
  r.keys.release();
  await r.type("!");
  expect(r.written).toEqual(["a prompt", "\r", "more", "!"]);
});

test("a bracketed paste stays whole, however it is cut, and the Enter after it is apart", async () => {
  const paste = "\x1b[200~one\r\ttwo\nthree\x1b[201~";
  const whole = rig();
  await whole.type(`see ${paste}\r`);
  expect(whole.written).toEqual(["see ", paste, "\r"]);
  for (let at = 1; at < paste.length; at++) {
    const r = rig();
    r.state.route = "hold";
    await r.type(paste.slice(0, at));
    await r.type(`${paste.slice(at)}\r`);
    r.state.route = "pass";
    r.keys.release();
    await r.type("x");
    expect(r.text()).toBe(`${paste}\rx`);
    expect(r.written.slice(-2)).toEqual(["\r", "x"]);
    expect(r.written.filter((w) => w === "\t" || w === "\n")).toEqual([]);
  }
});

test("the rest of a paste whose start was refused is still pasted text", async () => {
  const r = rig();
  r.state.route = "busy";
  await r.type("\x1b[200~one\r");
  r.state.route = "pass";
  await r.type("two\rthree\x1b[201~");
  await r.type("four\r");
  expect(r.written).toEqual(["two\rthree\x1b[201~", "four", "\r"]);
});

test("a long paste goes in writes of bounded length, no character cut in two", async () => {
  const r = rig();
  const paste = `\x1b[200~${"😀\r".repeat(4_000)}\x1b[201~`;
  await r.type(Buffer.from(paste).subarray(0, 16_000));
  await r.type(Buffer.from(paste).subarray(16_000));
  await r.done();
  expect(r.text()).toBe(paste);
  expect(Math.max(...r.written.map((w) => w.length))).toBeLessThanOrEqual(8_192);
  expect(r.written.length).toBeLessThan(6);
});

test("a control key keeps a moment's distance from the write beside it; other keys wait for nothing", async () => {
  const at: Array<[string, number]> = [];
  const keys = new UserKeys({
    route: () => "pass",
    target: () => "box",
    write: async (text) => {
      at.push([text, performance.now()]);
      return true;
    },
    changed: () => {},
  });
  const gap = (i: number): number => (at[i]?.[1] ?? 0) - (at[i - 1]?.[1] ?? 0);
  await keys.input(Buffer.from("text\rmore"));
  expect(at.map(([text]) => text)).toEqual(["text", "\r", "more"]);
  expect(gap(1)).toBeGreaterThanOrEqual(KEY_PAUSE_MS - 1);
  expect(gap(2)).toBeGreaterThanOrEqual(KEY_PAUSE_MS - 1);
  // the same when the key comes in a piece of its own, right behind the text
  await Bun.sleep(KEY_PAUSE_MS * 2);
  at.length = 0;
  await Promise.all([keys.input(Buffer.from("text")), keys.input(Buffer.from("\r"))]);
  expect(gap(1)).toBeGreaterThanOrEqual(KEY_PAUSE_MS - 1);
  await Bun.sleep(KEY_PAUSE_MS * 2);
  at.length = 0;
  const start = performance.now();
  for (let i = 0; i < 50; i++) await keys.input(Buffer.from("x"));
  expect(at).toHaveLength(50);
  expect(performance.now() - start).toBeLessThan((50 * KEY_PAUSE_MS) / 2);
});

test("keys typed for the box stop where something covers it, a lone Escape too; keys typed at a dialog go in", async () => {
  const r = rig();
  r.state.target = "unsure";
  const early = r.type("at once");
  expect(await early).toEqual({ accepted: true });
  expect(r.text()).toBe("at once");
  r.state.target = "box";
  const line = r.type("yes\r");
  r.state.target = "unsure";
  await Bun.sleep(KEY_PAUSE_MS * 4);
  expect(r.keys.pending).toBe(true);
  r.state.target = "cover";
  expect(await line).toEqual({ accepted: true });
  expect(r.text()).not.toContain("\r");
  expect(r.keys.dropped).toBe(true);
  // the end of a piece that may become a longer sequence is written a moment later
  r.written.length = 0;
  r.state.target = "box";
  await r.type("\x1b");
  r.state.target = "cover";
  await r.done();
  expect(r.text()).toBe("");
  await r.type("\x1b");
  await r.done();
  await r.type("1\r");
  expect(r.text()).toBe("\x1b1\r");
  expect(r.keys.dropped).toBe(false);
});
