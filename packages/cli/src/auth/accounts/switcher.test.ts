import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warnReport } from "../../allowance-panel/test-views.js";
import { viewOfReport } from "../../allowance-panel/view-of-report.js";
import { allowanceReportSchema } from "./allowance-report-schema.js";
import { StateStore } from "./state-store.js";
import { launchExecutor } from "./switcher-launch.js";
import {
  type ProcessIdentity,
  SWITCHER_TTL_MS,
  SWITCH_REQUEST_TTL_MS,
  type SwitchRequestExecutor,
  Switcher,
  otherSwitcher,
  readSwitcher,
  requestOutcomeOf,
  requestSwitch,
  sessionNameOf,
} from "./switcher.js";

const T = Date.parse("2026-12-03T10:00:00Z");
let dir: string;
let path: string;
let clock: number;
let running: Set<number>;

/** Processes 101, 102, 103 run unless a test stops them; each started at its own time. */
const ident: ProcessIdentity = {
  alive: (pid) => running.has(pid),
  start: (pid) => (running.has(pid) ? `start-${pid}` : null),
};

const store = () => new StateStore({ path, lockPath: join(dir, "state.lock") });
const noRun: SwitchRequestExecutor = async () => ({ outcome: "done" });

function switcher(pid: number, kind: "launch" | "autoswitch" = "launch", execute = noRun) {
  return new Switcher({
    kind,
    session: `pane ${pid}`,
    execute,
    state: store(),
    now: () => clock,
    ident,
    pid,
    timers: false,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switcher-"));
  path = join(dir, "state.json");
  clock = T;
  running = new Set([101, 102, 103]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the lease", () => {
  test("the first eligible process takes it; a second never does while the first lives", async () => {
    const a = switcher(101);
    const b = switcher(102, "autoswitch");
    expect(await a.claim()).toBe(true);
    expect(await b.claim()).toBe(false);
    expect(readSwitcher({ state: store(), now: clock, ident, pid: 102 })).toEqual({
      session: "pane 101",
      kind: "launch",
      since: T,
      self: false,
    });
  });

  test("renewing keeps `since`; a lease not renewed within the TTL is taken over", async () => {
    const a = switcher(101);
    const b = switcher(102);
    await a.claim();
    clock += SWITCHER_TTL_MS - 1;
    await a.tick();
    expect(store().switcherSnapshot({ force: true }).switcher).toMatchObject({
      pid: 101,
      since: T,
      renewedAt: clock,
    });
    clock += SWITCHER_TTL_MS + 1;
    expect(await b.claim()).toBe(true);
    expect(a.isOwner()).toBe(false);
  });

  test("a dead owner, or a pid reused by another process, frees it at once", async () => {
    await switcher(101).claim();
    running.delete(101);
    expect(await switcher(102).claim()).toBe(true);
    // pid 102 now belongs to a process with another start time.
    const reused: ProcessIdentity = { alive: () => true, start: (pid) => `other-${pid}` };
    const c = new Switcher({
      kind: "launch",
      session: "pane 103",
      execute: noRun,
      state: store(),
      now: () => clock,
      ident: reused,
      pid: 103,
      timers: false,
    });
    expect(await c.claim()).toBe(true);
  });

  test("stop releases it; the next eligible process takes it on its next check", async () => {
    const a = switcher(101);
    await a.claim();
    await a.stop();
    expect(readSwitcher({ state: store(), now: clock, ident })).toBeNull();
    expect(await switcher(102).claim()).toBe(true);
  });

  test("two processes deciding at once: exactly one owner (the compare-and-set under state.lock)", async () => {
    const claims = await Promise.all([101, 102, 103].map((pid) => switcher(pid).claim()));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  test("a follow is blocked only by a live owner other than this process or its parent", async () => {
    await switcher(101).claim();
    expect(otherSwitcher(store(), clock, ident, 102, 1)?.session).toBe("pane 101");
    expect(otherSwitcher(store(), clock, ident, 101, 1)).toBeNull();
    // The follow child the owner spawned.
    expect(otherSwitcher(store(), clock, ident, 555, 101)).toBeNull();
    running.delete(101);
    expect(otherSwitcher(store(), clock, ident, 102, 1)).toBeNull();
  });
});

describe("requests", () => {
  test("a session that does not own asks; the owner runs it and writes the outcome", async () => {
    const ran: string[] = [];
    const owner = switcher(101, "launch", async (r) => {
      ran.push(`${r.kind}:${r.accountId ?? ""}`);
      return { outcome: "done" };
    });
    await owner.claim();
    const asked = await requestSwitch({
      kind: "use",
      accountId: "bbbbbbbbbbbb",
      session: "pane 102",
      state: store(),
      now: () => clock,
      ident,
      pid: 102,
    });
    expect(asked).toMatchObject({ kind: "queued", owner: { session: "pane 101", self: false } });
    if (asked.kind !== "queued") throw new Error("not queued");
    expect(requestOutcomeOf(asked.id, store())).toBeNull();
    expect(await owner.serveRequests()).toBe(1);
    expect(ran).toEqual(["use:bbbbbbbbbbbb"]);
    expect(requestOutcomeOf(asked.id, store())).toMatchObject({ outcome: "done" });
    expect(store().switcherSnapshot({ force: true }).switchRequests).toBeUndefined();
  });

  test("with no live owner, or as the owner, the caller runs the action itself", async () => {
    const opts = { session: "pane 102", state: store(), now: () => clock, ident };
    expect(await requestSwitch({ kind: "follow-off", ...opts, pid: 102 })).toEqual({
      kind: "run-here",
    });
    await switcher(102).claim();
    expect(await requestSwitch({ kind: "follow-on", ...opts, pid: 102 })).toEqual({
      kind: "run-here",
    });
  });

  test("a request no owner takes in time expires with an outcome the requester can read", async () => {
    const owner = switcher(101);
    await owner.claim();
    const asked = await requestSwitch({
      kind: "follow-on",
      session: "pane 102",
      state: store(),
      now: () => clock,
      ident,
      pid: 102,
    });
    if (asked.kind !== "queued") throw new Error("not queued");
    clock += SWITCH_REQUEST_TTL_MS + 1;
    // The owner renews (it is alive) and then finds the request expired.
    await owner.claim();
    await owner.serveRequests();
    expect(requestOutcomeOf(asked.id, store())).toMatchObject({ outcome: "expired" });
  });
});

test("the session name: herdr's tab, then tmux's, else claudish <pid>", () => {
  expect(sessionNameOf({ HERDR_TAB_NAME: "work" }, 7, () => "x")).toBe("work");
  expect(sessionNameOf({ TMUX_PANE: "%3" }, 7, () => "main:claude")).toBe("main:claude");
  expect(sessionNameOf({}, 7)).toBe("claudish 7");
});

describe("a launch as the switcher", () => {
  const request = (kind: "use" | "follow-on" | "follow-off", accountId?: string) => ({
    id: "r1",
    kind,
    ...(accountId ? { accountId } : {}),
    from: { pid: 102, session: "pane 102" },
    at: T,
  });

  test("`use` runs a switch claude child; its exit code is the outcome", async () => {
    const spawned: (readonly string[])[] = [];
    let code: number | null = 0;
    const run = launchExecutor({
      spawn: async (_label, args) => {
        spawned.push(args);
        return code;
      },
      writeFollow: () => {},
    });
    expect(await run(request("use", "bbbbbbbbbbbb"))).toEqual({ outcome: "done" });
    expect(spawned).toEqual([["--id", "bbbbbbbbbbbb", "--yes"]]);
    code = 1;
    expect((await run(request("use", "bbbbbbbbbbbb"))).outcome).toBe("refused");
    code = null;
    expect((await run(request("use", "bbbbbbbbbbbb"))).outcome).toBe("unknown");
    expect((await run(request("use", "not an id"))).outcome).toBe("refused");
    expect(spawned).toHaveLength(3);
  });

  test("`follow-on` and `follow-off` write the setting", async () => {
    const written: string[] = [];
    const run = launchExecutor({ spawn: async () => 0, writeFollow: (v) => written.push(v) });
    await run(request("follow-off"));
    await run(request("follow-on"));
    expect(written).toEqual(["off", "on"]);
  });
});

test("the report carries the switcher, and the panel view reads it", () => {
  const switcher = {
    session: "main:claude",
    kind: "autoswitch" as const,
    since: "2026-12-03T10:00:00.000Z",
    self: false,
  };
  const report = { ...warnReport(), switcher };
  expect(allowanceReportSchema.safeParse(report).success).toBe(true);
  expect(allowanceReportSchema.safeParse({ ...warnReport(), switcher: null }).success).toBe(true);
  expect(viewOfReport(report, { vendor: "Claude" }).switcher).toEqual({ ...switcher, since: T });
  expect(viewOfReport(warnReport(), { vendor: "Claude" }).switcher).toBeNull();
});
