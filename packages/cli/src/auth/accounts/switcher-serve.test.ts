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
