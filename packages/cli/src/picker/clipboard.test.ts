/**
 * The clipboard writer: OSC 52 first, `pbcopy` only on a local Mac whose
 * terminal refused OSC 52. Every path is a fake; nothing reaches the real
 * clipboard.
 */
import { expect, test } from "bun:test";
import { type ClipboardEnv, writeClipboard } from "./clipboard.js";

function env(over: Partial<ClipboardEnv>, calls: string[]): ClipboardEnv {
  return {
    platform: "darwin",
    remote: false,
    pbcopy: (text) => {
      calls.push(text);
      return true;
    },
    ...over,
  };
}

test("OSC 52 taken: pbcopy is not run", () => {
  const calls: string[] = [];
  expect(writeClipboard({ copyToClipboardOSC52: () => true }, "x", env({}, calls))).toBe(true);
  expect(calls).toEqual([]);
});

test("OSC 52 refused on a local Mac: pbcopy gets the text", () => {
  const calls: string[] = [];
  expect(writeClipboard({ copyToClipboardOSC52: () => false }, "x", env({}, calls))).toBe(true);
  expect(calls).toEqual(["x"]);
});

test("OSC 52 refused over SSH or off macOS: no pbcopy, and the write fails", () => {
  const calls: string[] = [];
  const refuse = { copyToClipboardOSC52: () => false };
  expect(writeClipboard(refuse, "x", env({ remote: true }, calls))).toBe(false);
  expect(writeClipboard(refuse, "x", env({ platform: "linux" }, calls))).toBe(false);
  expect(calls).toEqual([]);
});

test("an OSC 52 write that throws counts as refused", () => {
  const calls: string[] = [];
  const sink = {
    copyToClipboardOSC52: (): boolean => {
      throw new Error("renderer gone");
    },
  };
  expect(writeClipboard(sink, "x", env({}, calls))).toBe(true);
  expect(calls).toEqual(["x"]);
});
