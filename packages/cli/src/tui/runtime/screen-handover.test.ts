import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  holdScreenInput,
  isHoldingScreenInput,
  keepRawThroughTeardown,
  releaseScreenInput,
  rendererInput,
  screenOwnsInput,
  takeHeldInput,
} from "./screen-handover.js";

/** A terminal's stdin: records its raw mode and whether it flows. */
class FakeInput extends EventEmitter {
  isTTY = true;
  raw = false;
  modes: boolean[] = [];
  flowing = false;
  setRawMode(mode: boolean) {
    this.raw = mode;
    this.modes.push(mode);
    return this;
  }
  resume() {
    this.flowing = true;
    return this;
  }
  pause() {
    this.flowing = false;
    return this;
  }
  type(text: string) {
    this.emit("data", Buffer.from(text));
  }
}

afterEach(() => {
  releaseScreenInput(new FakeInput());
});

describe("holding keys between two screens", () => {
  test("held keys come back in the order they were typed, and stdin stays raw", () => {
    const input = new FakeInput();
    holdScreenInput(input);
    expect(input.raw).toBe(true);
    expect(isHoldingScreenInput()).toBe(true);
    input.type("f");
    input.type("\r");
    input.type("x");
    const held = takeHeldInput();
    expect(Buffer.concat(held).toString()).toBe("f\rx");
    expect(input.raw).toBe(true);
    expect(input.flowing).toBe(false);
    expect(input.listenerCount("data")).toBe(0);
    expect(takeHeldInput()).toEqual([]);
  });

  test("release restores normal mode when no screen took the terminal", () => {
    const input = new FakeInput();
    holdScreenInput(input);
    input.type("f");
    releaseScreenInput(input);
    expect(input.raw).toBe(false);
    expect(input.listenerCount("data")).toBe(0);
    expect(isHoldingScreenInput()).toBe(false);
  });

  test("release after the next screen failed to start still restores normal mode", () => {
    const input = new FakeInput();
    holdScreenInput(input);
    takeHeldInput();
    // the next renderer threw before it took the terminal
    releaseScreenInput(input);
    expect(input.raw).toBe(false);
  });

  test("once a renderer owns the terminal, release leaves its mode to the renderer", () => {
    const input = new FakeInput();
    holdScreenInput(input);
    takeHeldInput();
    screenOwnsInput();
    input.modes = [];
    releaseScreenInput(input);
    expect(input.modes).toEqual([]);
  });

  test("a terminal that is not a TTY is never put in raw mode", () => {
    const input = new FakeInput();
    input.isTTY = false;
    holdScreenInput(input);
    expect(input.modes).toEqual([]);
    expect(isHoldingScreenInput()).toBe(false);
  });
});

describe("the renderer's view of stdin", () => {
  test("ignores a return to normal mode only while a handover tears a screen down", () => {
    const input = new FakeInput();
    const view = rendererInput(input);
    view.setRawMode(true);
    view.setRawMode(false);
    expect(input.raw).toBe(false);

    view.setRawMode(true);
    keepRawThroughTeardown();
    view.setRawMode(false);
    expect(input.raw).toBe(true);

    holdScreenInput(input);
    takeHeldInput();
    screenOwnsInput();
    view.setRawMode(false);
    expect(input.raw).toBe(false);
  });

  test("a kept-raw teardown with no screen after it is restored by release", () => {
    const input = new FakeInput();
    const view = rendererInput(input);
    view.setRawMode(true);
    keepRawThroughTeardown();
    view.setRawMode(false);
    expect(input.raw).toBe(true);
    releaseScreenInput(input);
    expect(input.raw).toBe(false);
  });

  test("forwards everything else to the stream", () => {
    const input = new FakeInput();
    const view = rendererInput(input);
    const seen: string[] = [];
    const listener = (chunk: Buffer) => seen.push(chunk.toString());
    view.on("data", listener);
    input.type("a");
    view.removeListener("data", listener);
    input.type("b");
    expect(seen).toEqual(["a"]);
    expect(view.isTTY).toBe(true);
  });
});
