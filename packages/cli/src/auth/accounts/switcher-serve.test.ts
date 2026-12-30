import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "./state-store.js";
import { Switcher, requestOutcomeOf, requestSwitch } from "./switcher.js";

const PID = 5151;
const ident = { alive: (pid: number) => pid === PID || pid === PID + 1, start: () => "start" };
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switcher-serve-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("paused, it keeps the lease and leaves requests queued, once the running one has ended", async () => {
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  let finish = () => {};
  const ran: string[] = [];
  const owner = new Switcher({
    state,
    ident,
    pid: PID,
    kind: "autoswitch",
    session: "owner",
    timers: false,
    execute: async (request) => {
      ran.push(request.kind);
      if (ran.length === 1) {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return { outcome: "done" };
    },
  });
  await owner.claim();
  const ask = (kind: "follow-on" | "follow-off") =>
    requestSwitch({ kind, session: "asker", state, ident, pid: PID + 1 });
  await ask("follow-on");
  const serving = owner.serveRequests();
  while (ran.length === 0) await Bun.sleep(1);

  let paused = false;
  const pausing = owner.pauseRequests(true).then(() => {
    paused = true;
  });
  await Bun.sleep(5);
  expect(paused).toBe(false);
  finish();
  await pausing;
  expect(await serving).toBe(1);

  const waiting = await ask("follow-off");
  await owner.tick();
  expect(owner.isOwner()).toBe(true);
  expect(ran).toEqual(["follow-on"]);
  expect(waiting.kind === "queued" && requestOutcomeOf(waiting.id, state)).toBeNull();

  await owner.pauseRequests(false);
  await owner.tick();
  expect(ran).toEqual(["follow-on", "follow-off"]);
  await owner.stop();
});

test.each([
  ["renewal, not written yet", true, "before"],
  ["renewal, just written", true, "after"],
  ["first claim, not written yet", false, "before"],
  ["first claim, just written", false, "after"],
] as const)("stopped during a %s, it owns nothing and runs no request", async (_n, owned, held) => {
  const paths = { path: join(dir, "state.json"), lockPath: join(dir, "state.lock") };
  const state = new StateStore(paths);
  const ran: string[] = [];
  const execute = async (request: { kind: string }) => {
    ran.push(request.kind);
    return { outcome: "done" as const };
  };
  const base = { ident, pid: PID, kind: "autoswitch" as const, session: "s", timers: false };
  const old = new Switcher({ ...base, state, execute });
  if (owned) await old.claim();

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const commit = state.commitSwitcher.bind(state);
  let calls = 0;
  let reached = () => {};
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  state.commitSwitcher = async (change, opts) => {
    if (++calls > 1) return commit(change, opts);
    const written = held === "after" ? await commit(change, opts) : undefined;
    reached();
    await gate;
    return written ?? commit(change, opts);
  };
  const claiming = old.claim();
  await waiting;
  await old.stop();
  const other = new StateStore(paths);
  const lease = () => other.switcherSnapshot({ force: true }).switcher;
  expect(lease()).toBeUndefined();
  release();
  expect(await claiming).toBe(false);
  expect(old.isOwner()).toBe(false);
  expect(lease()).toBeUndefined();

  const next = new Switcher({ ...base, state: other, execute });
  await next.claim();
  await next.pauseRequests(true);
  await requestSwitch({ kind: "follow-on", session: "asker", state: other, ident, pid: PID + 1 });
  expect(await old.serveRequests()).toBe(0);
  await old.tick();
  expect(ran).toEqual([]);
  await next.stop();
  expect(lease()).toBeUndefined();
});

test("stopping leaves the lease a newer switcher of the same process holds", async () => {
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  const base = {
    state,
    ident,
    pid: PID,
    kind: "autoswitch" as const,
    session: "s",
    timers: false,
    execute: async () => ({ outcome: "done" as const }),
  };
  const old = new Switcher(base);
  await old.claim();
  const next = new Switcher(base);
  await next.claim();
  await old.stop();
  expect(state.switcherSnapshot({ force: true }).switcher?.pid).toBe(PID);
  await next.stop();
  expect(state.switcherSnapshot({ force: true }).switcher).toBeUndefined();
});

test("one request's outcome failing to record never drops the others taken with it", async () => {
  const state = new StateStore({
    path: join(dir, "state.json"),
    lockPath: join(dir, "state.lock"),
  });
  const owner = new Switcher({
    state,
    ident,
    pid: PID,
    kind: "autoswitch",
    session: "owner",
    timers: false,
    execute: async () => ({ outcome: "done" }),
  });
  expect(await owner.claim()).toBe(true);
  const ask = () =>
    requestSwitch({ kind: "follow-on", session: "asker", state, ident, pid: PID + 1 });
  const first = await ask();
  const second = await ask();
  expect(first.kind).toBe("queued");
  expect(second.kind).toBe("queued");
  // The batch is taken (write 1); the first outcome's write fails (write 2); the second lands.
  const commit = state.commitSwitcher.bind(state);
  let writes = 0;
  state.commitSwitcher = (async (fn: Parameters<typeof commit>[0]) => {
    writes++;
    if (writes === 2) throw new Error("disk full");
    return commit(fn);
  }) as typeof state.commitSwitcher;
  expect(await owner.serveRequests()).toBe(2);
  if (second.kind === "queued") expect(requestOutcomeOf(second.id, state)?.outcome).toBe("done");
  await owner.stop();
});
