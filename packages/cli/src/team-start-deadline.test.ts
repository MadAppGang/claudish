/**
 * A team start that does not return is reported by `awaitTeamStart` at its own deadline,
 * inside the test, with what every slot was doing. Without it the test sits in
 * `await startModels(...)` until the runner's timeout and prints nothing about the run.
 *
 * The start that was given up on is still running panes. The teardown here has the shape
 * every team pane test uses: it waits for that start to end, and only then checks that no
 * process and no file is left. A test whose body ends at the deadline error therefore
 * fails once, by that error, and not a second time in its teardown.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  type TeamHandle,
  activeRunAt,
  cancelTeamRun,
  getStatus,
  setupSession,
  startModels,
  teamRunRow,
} from "./team-orchestrator.js";
import {
  FINISH_PANE_TEST_HOOK_MS,
  FINISH_PANE_TEST_MS,
  MAGMUX,
  NO_MAGMUX_MESSAGE,
  type PaneTestEnv,
  abandonedTeamStartsEnded,
  awaitTeamStart,
  finishPaneTest,
  makePaneTestEnv,
  paneRunOptions,
  teamDirOf,
  waitUntil,
} from "./test-helpers/team-pane.js";

if (!MAGMUX) console.warn(NO_MAGMUX_MESSAGE);

/** How long past its deadline the helper may take before a test calls it stuck. */
const GRACE_MS = 5_000;

/** A slot that draws nothing but its boot line for 40 s: it stays STARTING all test long. */
const SLOW_BOOT_ENV = { FAKE_GAP_MS_BOOT: "40000", CONTRACT_FAKE_MAX_MS: "120000" };

let t: PaneTestEnv;
let handles: TeamHandle[];
/** One per start of the test: whether the start, and the run it returned, have ended. */
let startsEnded: Array<() => boolean>;

beforeEach(() => {
  t = makePaneTestEnv();
  handles = [];
  startsEnded = [];
});

afterEach(async () => {
  for (const h of handles) {
    await cancelTeamRun(h.sessionPath, undefined, h.runId).catch(() => undefined);
    await h.done;
  }
  const abandoned = await abandonedTeamStartsEnded();
  const endedBeforeTheReapCheck = startsEnded.map((ended) => ended());
  const report = await finishPaneTest(t, FINISH_PANE_TEST_MS - abandoned.waitedMs);
  if (abandoned.error) throw abandoned.error;
  expect(endedBeforeTheReapCheck).toEqual(startsEnded.map(() => true));
  expect(report).toEqual({ processes: [], files: [] });
}, FINISH_PANE_TEST_HOOK_MS);

/** A start the teardown checks: it must have ended before the reap check began. */
function observed(start: Promise<TeamHandle>): Promise<TeamHandle> {
  let ended = false;
  start
    .then((h) => h.done)
    .then(
      () => {
        ended = true;
      },
      () => {
        ended = true;
      }
    );
  startsEnded.push(() => ended);
  return start;
}

/** What `awaitTeamStart` did within `ms + GRACE_MS`. */
async function outcomeOf(
  start: Promise<TeamHandle>,
  sessionPath: string,
  ms: number
): Promise<{ outcome: unknown; elapsedMs: number }> {
  const began = performance.now();
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      awaitTeamStart(start, sessionPath, ms).then(
        () => "the start returned",
        (e: unknown) => e
      ),
      new Promise<string>((resolve) => {
        giveUp = setTimeout(
          () =>
            resolve(`awaitTeamStart was still pending ${GRACE_MS} ms past its ${ms} ms deadline`),
          ms + GRACE_MS
        );
      }),
    ]);
    return { outcome, elapsedMs: Math.round(performance.now() - began) };
  } finally {
    clearTimeout(giveUp);
  }
}

/** The part of the error that describes `slot`. */
function slotPart(message: string, slot: string): string {
  return new RegExp(`\\b${slot}: ([^\\n;]*)`).exec(message)?.[1] ?? "";
}

/**
 * Four slots spawn 300 ms apart, so their run is registered no sooner than 900 ms after
 * the start began, and none of them leaves STARTING by itself: the start returns only
 * once its run was cancelled, and the run can be cancelled only by the watch that finds
 * it after the deadline.
 */
function startStillSpawning(sessionPath: string): Promise<TeamHandle> {
  setupSession(
    sessionPath,
    ["fake-slow_boot-1", "fake-slow_boot-2", "fake-slow_boot-3", "fake-slow_boot-4"],
    "Answer."
  );
  return observed(startModels(sessionPath, paneRunOptions(t, {}, SLOW_BOOT_ENV)));
}

/** The deadline error of a start whose run was not registered when the deadline ended. */
async function expectDeadlineInsideTheSpawnLoop(sessionPath: string): Promise<void> {
  const { outcome, elapsedMs } = await outcomeOf(startStillSpawning(sessionPath), sessionPath, 300);

  // Read before anything else is awaited: the run did not exist at the deadline.
  expect(teamRunRow(sessionPath)).toBeNull();
  expect(activeRunAt(sessionPath)).toBeNull();
  expect(outcome).toBeInstanceOf(Error);
  const message = (outcome as Error).message;
  expect(message).toContain("timed out after 300 ms waiting for the team start");
  expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
  expect(elapsedMs).toBeGreaterThanOrEqual(300);
  expect(elapsedMs).toBeLessThan(300 + GRACE_MS);
}

describe.skipIf(!MAGMUX)("awaitTeamStart on real panes", () => {
  it("a slot that boots late: one error at the deadline names the step, every slot's state and the load, and the run is ended", async () => {
    const sessionPath = teamDirOf(t);
    setupSession(sessionPath, ["fake-answer", "fake-slow_boot"], "Answer.");
    const start = observed(startModels(sessionPath, paneRunOptions(t, {}, SLOW_BOOT_ENV)));
    // Both panes exist, so the run has rows to report; the start itself has not returned.
    await waitUntil(() => teamRunRow(sessionPath) !== null, "the run registered");
    const models = getStatus(sessionPath).models;
    const slotOf = (model: string) =>
      Object.keys(models).find((id) => models[id]?.model === model) as string;
    const slowSlot = slotOf("fake-slow_boot");
    const fastSlot = slotOf("fake-answer");

    const { outcome, elapsedMs } = await outcomeOf(start, sessionPath, 1_500);

    expect(outcome).toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    expect(message).toContain("timed out after 1500 ms waiting for the team start");
    const slow = slotPart(message, slowSlot);
    expect(slow).toMatch(/\bstate=STARTING\b/);
    expect(slow).toMatch(/\bactivity=\S+/);
    expect(slow).toMatch(/\bidle_seconds=(\d+|null)\b/);
    expect(slow).toMatch(/\blast_activity_at=(\d{4}-\d\d-\d\dT\S+|null)/);
    const fast = slotPart(message, fastSlot);
    expect(fast).toMatch(/\bstate=(STARTING|RUNNING|COMPLETED)\b/);
    expect(fast).toMatch(/\bactivity=\S+/);
    expect(fast).toMatch(/\bidle_seconds=(\d+|null)\b/);
    expect(fast).toMatch(/\blast_activity_at=(\d{4}-\d\d-\d\dT\S+|null)/);
    expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_500);
    expect(elapsedMs).toBeLessThan(1_500 + GRACE_MS);

    // The helper ended the run it gave up on: the start returns and no slot is left working.
    expect((await abandonedTeamStartsEnded()).error).toBeNull();
    expect(teamRunRow(sessionPath)?.state).toBe("SETTLED");
    expect(teamRunRow(sessionPath)?.slots.find((r) => r.slot === slowSlot)?.state).toBe(
      "CANCELLED"
    );
  }, 30_000);

  it("a deadline inside the spawn loop: the run is not registered at the deadline, and is cancelled once it is", async () => {
    const sessionPath = teamDirOf(t);

    await expectDeadlineInsideTheSpawnLoop(sessionPath);

    expect((await abandonedTeamStartsEnded()).error).toBeNull();
    const row = teamRunRow(sessionPath);
    expect(row?.state).toBe("SETTLED");
    expect(row?.slots.map((r) => r.state)).toEqual([
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
      "CANCELLED",
    ]);
  }, 30_000);

  it("a test body that ends at the deadline error: the teardown alone waits for the start to end and finds nothing left", async () => {
    // Nothing after the error: what the start still does is the teardown's to wait for.
    await expectDeadlineInsideTheSpawnLoop(teamDirOf(t));
  }, 30_000);
});
