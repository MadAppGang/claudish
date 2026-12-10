import { expect, spyOn, test } from "bun:test";
import { type LiveFrameResult, startLiveRefresh } from "./live-refresh.js";

const INTERVAL = 60_000;
const FRAME: LiveFrameResult = {
  kind: "frame",
  frame: { header: [], rows: [], follow: "off" },
};
const FAILED: LiveFrameResult = { kind: "failed", reason: "rate limited" };

// Drive only this source's cadence, leaving the runner's timers alone.
function controlledTicks() {
  type Callback = (...args: unknown[]) => void;
  const scheduled = new Map<object, () => void>();
  const schedule =
    (repeat: boolean) =>
    ([callback, , ...args]: [Callback, number, ...unknown[]]) => {
      const handle = { unref: () => handle, ref: () => handle };
      scheduled.set(handle, () => {
        if (!repeat) scheduled.delete(handle);
        callback(...args);
      });
      return handle;
    };
  const realTimeout = globalThis.setTimeout.bind(globalThis);
  const realInterval = globalThis.setInterval.bind(globalThis);
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(realTimeout, {
      apply: (target, thisArg, args) =>
        args[1] === INTERVAL
          ? schedule(false)(args as [Callback, number, ...unknown[]])
          : Reflect.apply(target, thisArg, args),
    })
  );
  const interval = spyOn(globalThis, "setInterval").mockImplementation(
    new Proxy(realInterval, {
      apply: (target, thisArg, args) =>
        args[1] === INTERVAL
          ? schedule(true)(args as [Callback, number, ...unknown[]])
          : Reflect.apply(target, thisArg, args),
    })
  );
  const clear = <T extends typeof clearTimeout | typeof clearInterval>(timer: T) =>
    new Proxy(timer, {
      apply: (target, thisArg, args) => {
        if (!scheduled.delete(args[0])) Reflect.apply(target, thisArg, args);
      },
    });
  const clearOnce = clear(globalThis.clearTimeout.bind(globalThis));
  const clearRepeat = clear(globalThis.clearInterval.bind(globalThis));
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(clearOnce);
  const clearIntervalSpy = spyOn(globalThis, "clearInterval").mockImplementation(clearRepeat);
  return {
    tick() {
      for (const [handle, callback] of [...scheduled]) {
        if (scheduled.has(handle)) callback();
      }
    },
    restore() {
      clearIntervalSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      interval.mockRestore();
      timeout.mockRestore();
      scheduled.clear();
    },
  };
}

function source() {
  const reads: Array<(result: LiveFrameResult) => void> = [];
  return {
    reads,
    intervalMs: INTERVAL,
    refresh: () => new Promise<LiveFrameResult>((resolve) => reads.push(resolve)),
  };
}

// Let the promise continuation and its cleanup run without a real timer.
async function flushRead() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("REQ-1/REQ-6: refresh starts now, never overlaps, and continues after failure", async () => {
  const clock = controlledTicks();
  const live = source();
  const results: LiveFrameResult[] = [];
  let stop: (() => void) | undefined;
  try {
    stop = startLiveRefresh(live, (result) => results.push(result));
    await flushRead();
    expect(live.reads).toHaveLength(1);
    clock.tick();
    await flushRead();
    clock.tick();
    await flushRead();
    expect(live.reads).toHaveLength(1);

    live.reads[0]?.(FAILED);
    await flushRead();
    expect(results).toEqual([FAILED]);
    clock.tick();
    await flushRead();
    expect(live.reads).toHaveLength(2);
    live.reads[1]?.(FRAME);
    await flushRead();
    expect(results).toEqual([FAILED, FRAME]);
  } finally {
    stop?.();
    clock.restore();
  }
});

test("REQ-1/REQ-6: stopping suppresses a late result and further reads", async () => {
  const clock = controlledTicks();
  const live = source();
  const results: LiveFrameResult[] = [];
  let stop: (() => void) | undefined;
  try {
    stop = startLiveRefresh(live, (result) => results.push(result));
    await flushRead();
    expect(live.reads).toHaveLength(1);
    stop();
    stop = undefined;
    live.reads[0]?.(FRAME);
    await flushRead();
    clock.tick();
    await flushRead();
    expect(results).toEqual([]);
    expect(live.reads).toHaveLength(1);
  } finally {
    stop?.();
    clock.restore();
  }
});
