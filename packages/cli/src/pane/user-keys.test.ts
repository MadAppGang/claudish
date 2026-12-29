/**
 * The way of a typed key: what goes in unchanged, what never does, and what waits.
 */

import { expect, test } from "bun:test";
import { type KeyRoute, MAX_HELD_BYTES, UserKeys } from "./user-keys.js";

function rig() {
  const written: string[] = [];
  const state = { route: "pass" as KeyRoute, ok: true };
  const keys = new UserKeys({
    route: () => state.route,
    write: async (text) => {
      await Bun.sleep(1);
      written.push(text);
      return state.ok;
    },
    changed: () => {},
  });
  const type = (s: string | Uint8Array) => keys.input(typeof s === "string" ? Buffer.from(s) : s);
  return { keys, state, written, type, text: () => written.join("") };
}

test("bytes go in unchanged and in order, a character split over two pieces whole", async () => {
  const r = rig();
  const euro = Buffer.from("a€😀b\x1b[A\r");
  await Promise.all(Array.from(euro, (byte) => r.type(Uint8Array.of(byte))));
  await Bun.sleep(80);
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
  await Bun.sleep(80);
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
  await Bun.sleep(60);
  expect(r.text()).toBe("x".repeat(MAX_HELD_BYTES));
});

test("a refused piece answers its reason; a write that failed answers lost", async () => {
  const r = rig();
  r.state.route = "starting";
  expect(await r.type("a")).toEqual({ accepted: false, reason: "starting" });
  r.state.route = "ended";
  expect(await r.type("a")).toEqual({ accepted: false, reason: "ended" });
  r.state.route = "pass";
  r.state.ok = false;
  expect(await r.type("a")).toEqual({ accepted: false, reason: "lost" });
});
