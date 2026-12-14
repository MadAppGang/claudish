/**
 * A terminal slot carries no liveness: its row has `idle_seconds:null` and
 * `activity:null`, and it is absent from the `*_by_slot` maps, while a sibling still
 * works. Never `waiting_for_input`: a team slot cannot wait for input.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type TeamHandle,
  cancelTeamRun,
  getStatus,
  setupSession,
  startModels,
  teamLiveMaps,
  teamRunRow,
} from "./team-orchestrator.js";
import {
  FINISH_PANE_TEST_HOOK_MS,
  FINISH_PANE_TEST_MS,
  MAGMUX,
  NAMED_ERROR_MARGIN_MS,
  NO_MAGMUX_MESSAGE,
  type PaneTestEnv,
  abandonedTeamStartsEnded,
  awaitTeamStart,
  describeLoad,
  describeTeamSlots,
  finishPaneTest,
  makePaneTestEnv,
  paneRunOptions,
  stepBudget,
  teamDirOf,
  waitUntil,
} from "./test-helpers/team-pane.js";

if (!MAGMUX) console.warn(NO_MAGMUX_MESSAGE);

/** The timeout the test below runs under. */
const TEST_TIMEOUT_MS = 30_000;

/**
 * One budget for the start and the two waits, ending before the test's timeout does. The
 * start may take all of it, and each wait then gets its own 10 s or what is left,
 * whichever is less, so a slow start followed by quick waits passes, and a step that
 * runs out of time fails by its own name with what every slot was doing.
 */
const TEST_BODY_MS = TEST_TIMEOUT_MS - NAMED_ERROR_MARGIN_MS;

let t: PaneTestEnv;
let handles: TeamHandle[];

beforeEach(() => {
  t = makePaneTestEnv();
  handles = [];
});

afterEach(async () => {
  for (const h of handles) {
    await cancelTeamRun(h.sessionPath, undefined, h.runId).catch(() => undefined);
    await h.done;
  }
  // A start the test gave up on is still spawning or stopping panes. The reap check
  // begins once it has ended, and the two waits share the one bound.
  const abandoned = await abandonedTeamStartsEnded();
  const report = await finishPaneTest(t, FINISH_PANE_TEST_MS - abandoned.waitedMs);
  if (abandoned.error) throw abandoned.error;
  expect(report).toEqual({ processes: [], files: [] });
}, FINISH_PANE_TEST_HOOK_MS);

describe.skipIf(!MAGMUX)("team slot liveness", () => {
  it("omits a terminal slot's liveness while another slot is still running", async () => {
    const sessionPath = teamDirOf(t);
    // fake-answer answers at once; the marker-mode slot hangs on @@HANG@@.
    setupSession(
      sessionPath,
      ["fake-answer", "contract-fake-model"],
      "@@HANG@@ keep the slow slot alive"
    );
    const budget = stepBudget(TEST_BODY_MS);
    const handle = await awaitTeamStart(
      startModels(sessionPath, paneRunOptions(t)),
      sessionPath,
      budget
    );
    handles.push(handle);
    /** What each slot is doing, for a wait that runs out. */
    const detail = () => `${describeTeamSlots(sessionPath)}; ${describeLoad()}`;

    const fastSlot = handle.slots["fake-answer"] as string;
    const slowSlot = handle.slots["contract-fake-model"] as string;
    await waitUntil(
      () => getStatus(sessionPath).models[fastSlot]?.state === "COMPLETED",
      "the fast slot to complete",
      { budget, detail }
    );
    expect(getStatus(sessionPath).models[slowSlot]?.state).toBe("RUNNING");

    // The slow slot's idle clock starts at its own last transcript write, which a busy
    // machine can push past the fast slot's completion, so wait on that clock itself.
    await waitUntil(
      () =>
        (teamRunRow(sessionPath)?.slots.find((r) => r.slot === slowSlot)?.idle_seconds ?? 0) >= 1,
      "the slow slot's idle clock to reach 1 s",
      { budget, detail }
    );
    expect(getStatus(sessionPath).models[slowSlot]?.state).toBe("RUNNING");

    const live = teamLiveMaps(sessionPath);
    if (live === null) throw new Error("live slot telemetry disappeared while a slot works");
    const { activity, idle, liveBytes } = live;

    expect(activity).not.toHaveProperty(fastSlot);
    expect(idle).not.toHaveProperty(fastSlot);
    expect(liveBytes).not.toHaveProperty(fastSlot);
    expect(activity).toHaveProperty(slowSlot);
    expect(idle).toHaveProperty(slowSlot);
    expect(liveBytes).toHaveProperty(slowSlot);
    expect(Object.keys(idle)).toEqual(Object.keys(activity));
    expect(Object.keys(liveBytes)).toEqual(Object.keys(activity));
    expect(Object.values(activity)).not.toContain("waiting_for_input");

    const rows = teamRunRow(sessionPath)?.slots ?? [];
    const fast = rows.find((r) => r.slot === fastSlot);
    const slow = rows.find((r) => r.slot === slowSlot);
    expect(fast).toMatchObject({ state: "COMPLETED", idle_seconds: null, activity: null });
    expect(slow?.state).toBe("RUNNING");
    expect(slow?.idle_seconds).toBeGreaterThanOrEqual(1);
    expect(slow?.activity).toBe("thinking");
  }, 30_000);
});
