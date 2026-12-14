/**
 * The two waits a team pane test leans on must name themselves when they run out.
 * `awaitTeamStart` puts a deadline of its own under `await startModels(...)`, which
 * otherwise ends only at the test's timeout with no text at all, and `waitUntil` can
 * carry what the caller knows about the thing it waited for. Both can draw on one
 * `stepBudget` for the whole test body, and a start that was given up on can be waited
 * for by the teardown. No pane is started here: the start is a plain promise over a
 * session directory that was only set up.
 *
 * `finishPaneTest` removes the test environment's directories whatever its leftover check
 * did: a check that throws must not leave the temp dir and the pane root behind.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withProcessTableUnavailable } from "../pane/test-helpers/hermetic-env.js";
import { type TeamHandle, type TeamStatus, setupSession } from "../team-orchestrator.js";
import {
  abandonedStartWatchCount,
  abandonedTeamStartsEnded,
  awaitTeamStart,
  finishPaneTest,
  makePaneTestEnv,
  stepBudget,
  waitUntil,
} from "./team-pane.js";

/** How long past its deadline the helper may take before a test calls it stuck. */
const GRACE_MS = 2_000;

/** How long a start these tests gave up on is watched for a run that never appears. */
const WATCH_MS = 50;

let tmp: string;
let sessionPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "team-start-deadline-"));
  sessionPath = join(tmp, "team");
});

afterEach(async () => {
  // Nothing a test gave up on is still polled, or still listed, when the next one begins.
  await abandonedTeamStartsEnded(0);
  await waitUntil(
    () => abandonedStartWatchCount() === 0,
    "every watch of an abandoned start to end",
    1_000
  );
  rmSync(tmp, { recursive: true, force: true });
});

const fakeStatus = (): TeamStatus => ({ startedAt: new Date(0).toISOString(), models: {} });

function fakeHandle(done: Promise<TeamStatus> = Promise.resolve(fakeStatus())): TeamHandle {
  return { runId: "team-fake-run", teamSessionId: "team", sessionPath, slots: {}, done };
}

/** A start that returns `handle` after `ms`. */
function startAfter(ms: number, handle: TeamHandle = fakeHandle()): Promise<TeamHandle> {
  return new Promise<TeamHandle>((resolve) => setTimeout(() => resolve(handle), ms));
}

/** The error `run` ends in, or null, and how long it took. */
async function errorOf(run: () => Promise<unknown>): Promise<{ error: unknown; ms: number }> {
  const began = performance.now();
  const error = await run().then(
    () => null,
    (e: unknown) => e
  );
  return { error, ms: Math.round(performance.now() - began) };
}

/** What `awaitTeamStart` did within `ms + GRACE_MS`: its value, its error, or neither. */
async function outcomeOf(
  start: Promise<TeamHandle>,
  ms: number
): Promise<{ value?: TeamHandle; error?: unknown; pending?: true; elapsedMs: number }> {
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      awaitTeamStart(start, sessionPath, ms, { abandonedWatchMs: WATCH_MS }).then(
        (value) => ({ value, elapsedMs: elapsed() }),
        (error: unknown) => ({ error, elapsedMs: elapsed() })
      ),
      new Promise<{ pending: true; elapsedMs: number }>((resolve) => {
        giveUp = setTimeout(() => resolve({ pending: true, elapsedMs: elapsed() }), ms + GRACE_MS);
      }),
    ]);
  } finally {
    clearTimeout(giveUp);
  }
}

describe("awaitTeamStart", () => {
  test("a start that never returns fails at the deadline with one error naming the step, each slot's state and the load", async () => {
    setupSession(sessionPath, ["model-a", "model-b"], "Answer.");
    const never = new Promise<TeamHandle>(() => {});

    const got = await outcomeOf(never, 200);

    expect(got.pending).toBeUndefined();
    expect(got.error).toBeInstanceOf(Error);
    const message = (got.error as Error).message;
    expect(message).toContain("timed out after 200 ms waiting for the team start");
    expect(message).toMatch(/\b01: [^\n;]*state=STARTING/);
    expect(message).toMatch(/\b02: [^\n;]*state=STARTING/);
    expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
    // At its own deadline, and without waiting on the start it gave up on.
    expect(got.elapsedMs).toBeGreaterThanOrEqual(200);
    expect(got.elapsedMs).toBeLessThan(200 + GRACE_MS);
  });

  test("a session directory with no status still fails as the team start, not as a file error", async () => {
    const never = new Promise<TeamHandle>(() => {});

    const got = await outcomeOf(never, 100);

    expect(got.pending).toBeUndefined();
    expect(got.error).toBeInstanceOf(Error);
    const message = (got.error as Error).message;
    expect(message).toContain("timed out after 100 ms waiting for the team start");
    expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
    expect(message).not.toContain("ENOENT");
  });

  test("a start that returns in time is passed through: the same handle, with no added wait", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const handle = fakeHandle();
    const start = new Promise<TeamHandle>((resolve) => setTimeout(() => resolve(handle), 50));

    const got = await outcomeOf(start, 5_000);

    expect(got.value).toBe(handle);
    expect(got.elapsedMs).toBeGreaterThanOrEqual(45);
    expect(got.elapsedMs).toBeLessThan(1_000);
  });

  test("a start that rejects before the deadline surfaces its own error", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const failure = new Error("invalid_args: the start's own refusal");
    const start = new Promise<TeamHandle>((_, reject) => setTimeout(() => reject(failure), 50));

    const got = await outcomeOf(start, 5_000);

    expect(got.error).toBe(failure);
    expect(got.elapsedMs).toBeLessThan(1_000);
  });
});

describe("a start that was given up on", () => {
  test("its watch for a run that never appears ends after the given time", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const never = new Promise<TeamHandle>(() => {});

    const got = await outcomeOf(never, 50);

    expect(got.error).toBeInstanceOf(Error);
    expect(abandonedStartWatchCount()).toBe(1);
    await Bun.sleep(WATCH_MS + 100);
    expect(abandonedStartWatchCount()).toBe(0);
  });

  test("the teardown's wait ends once the late handle's run has ended", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    let runEnded = false;
    const done = new Promise<TeamStatus>((resolve) =>
      setTimeout(() => {
        runEnded = true;
        resolve(fakeStatus());
      }, 250)
    );
    // The start returns 100 ms after the deadline, and its run ends 150 ms after that.
    const got = await outcomeOf(startAfter(150, fakeHandle(done)), 50);
    expect(got.error).toBeInstanceOf(Error);
    expect(runEnded).toBe(false);

    const waited = await abandonedTeamStartsEnded(2_000);

    expect(waited.error).toBeNull();
    expect(runEnded).toBe(true);
    expect(waited.waitedMs).toBeLessThan(1_000);
  });

  test("the teardown's wait ends once the start has rejected", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    let rejected = false;
    const start = new Promise<TeamHandle>((_, reject) =>
      setTimeout(() => {
        rejected = true;
        reject(new Error("the start's own late failure"));
      }, 200)
    );
    const got = await outcomeOf(start, 50);
    expect((got.error as Error).message).toContain("waiting for the team start");
    expect(rejected).toBe(false);

    const waited = await abandonedTeamStartsEnded(2_000);

    expect(waited.error).toBeNull();
    expect(rejected).toBe(true);
  });

  test("a start that does not end is named at the wait's own bound, once", async () => {
    setupSession(sessionPath, ["model-a", "model-b"], "Answer.");
    const got = await outcomeOf(new Promise<TeamHandle>(() => {}), 50);
    expect(got.error).toBeInstanceOf(Error);

    const waited = await abandonedTeamStartsEnded(150);

    expect(waited.error).toBeInstanceOf(Error);
    const message = (waited.error as Error).message;
    expect(message).toContain("timed out after 150 ms waiting for the abandoned team start");
    expect(message).toContain(sessionPath);
    expect(message).toMatch(/\b01: [^\n;]*state=STARTING/);
    expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
    expect(waited.waitedMs).toBeGreaterThanOrEqual(150);
    expect(waited.waitedMs).toBeLessThan(150 + GRACE_MS);
    // It was reported; a later teardown is not blamed for it again.
    expect(await abandonedTeamStartsEnded(0)).toEqual({ waitedMs: 0, error: null });
  });

  test("a timer that fires before the clock has passed the bound does not end the wait", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const got = await outcomeOf(new Promise<TeamHandle>(() => {}), 50);
    expect(got.error).toBeInstanceOf(Error);
    // Every reading after the first is 20 ms behind: a 150 ms timer fires at 130 ms on it.
    let readings = 0;
    const clock = () => performance.now() - (readings++ === 0 ? 0 : 20);
    const began = performance.now();

    const waited = await abandonedTeamStartsEnded(150, clock);
    const realMs = performance.now() - began;

    expect((waited.error as Error).message).toContain("timed out after 150 ms");
    expect(waited.waitedMs).toBeGreaterThanOrEqual(150);
    expect(realMs).toBeGreaterThanOrEqual(165);
    expect(realMs).toBeLessThan(150 + GRACE_MS);
  });

  test("with no start given up on, the wait takes no time", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const handle = fakeHandle();
    expect(await awaitTeamStart(startAfter(20, handle), sessionPath, 2_000)).toBe(handle);

    expect(await abandonedTeamStartsEnded(2_000)).toEqual({ waitedMs: 0, error: null });
  });
});

describe("stepBudget", () => {
  test("a start that takes most of the budget, followed by quick waits, passes", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const handle = fakeHandle();
    const budget = stepBudget(800);

    // Three quarters of the budget go to the start; no deadline of its own ends it sooner.
    const got = await awaitTeamStart(startAfter(600, handle), sessionPath, budget);
    let polls = 0;
    await waitUntil(() => ++polls >= 2, "the second poll", { budget, intervalMs: 10 });
    await waitUntil(() => true, "a thing already there", { budget });

    expect(got).toBe(handle);
    expect(budget.left()).toBeGreaterThan(0);
    expect(budget.used()).toMatch(
      /^the team start \d+ ms, the second poll \d+ ms, a thing already there \d+ ms$/
    );
  });

  test("a start that never returns fails as the team start at the budget's end", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const budget = stepBudget(200);

    const { error, ms } = await errorOf(() =>
      awaitTeamStart(new Promise<TeamHandle>(() => {}), sessionPath, budget, {
        abandonedWatchMs: WATCH_MS,
      })
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    const granted = Number(
      /timed out after (\d+) ms waiting for the team start/.exec(message)?.[1]
    );
    expect(granted).toBeGreaterThan(150);
    expect(granted).toBeLessThanOrEqual(200);
    expect(message).toMatch(/\b01: [^\n;]*state=STARTING/);
    expect(message).toMatch(/\bload1=\d+\.\d\d\b/);
    expect(ms).toBeGreaterThanOrEqual(granted);
    expect(ms).toBeLessThan(200 + GRACE_MS);
    expect(budget.left()).toBe(0);
  });

  test("a start that failed on the budget's end leaves no budget, whatever the clock reads after it", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    // The budget's clock is the test's: 50.9 ms are left when the start is awaited.
    let at = 0;
    const budget = stepBudget(200, () => at);
    at = 149.1;

    const { error } = await errorOf(() =>
      awaitTeamStart(new Promise<TeamHandle>(() => {}), sessionPath, budget, {
        abandonedWatchMs: WATCH_MS,
      })
    );
    // The start was granted 50 whole ms; that long after, the clock is 0.9 ms short of the end.
    at = 199.1;

    expect((error as Error).message).toContain("timed out after 50 ms waiting for the team start");
    expect(budget.left()).toBe(0);
    // The next step is not granted the fraction: it asks once and fails by its own name.
    let polls = 0;
    const next = await errorOf(() =>
      waitUntil(() => ++polls < 0, "a thing that never happens", { budget })
    );
    expect((next.error as Error).message).toMatch(
      /^timed out waiting for a thing that never happens \(the 200 ms budget was used up before this wait began, by: the team start \d+ ms\)$/
    );
    expect(polls).toBe(1);
  });

  test("a wait that failed on the budget's end leaves no budget, whatever the clock reads after it", async () => {
    let at = 0;
    const budget = stepBudget(200, () => at);
    at = 150.5;

    const first = await errorOf(() => waitUntil(() => false, "the first thing", { budget }));
    // The budget's clock reads 0.1 ms short of the end once the wait has given up.
    at = 199.9;

    expect((first.error as Error).message).toMatch(/the 200 ms budget ended \d+ ms into this wait/);
    expect(budget.left()).toBe(0);
    let polls = 0;
    const next = await errorOf(() => waitUntil(() => ++polls < 0, "the second thing", { budget }));
    expect((next.error as Error).message).toMatch(
      /^timed out waiting for the second thing \(the 200 ms budget was used up before this wait began, by: the first thing \d+ ms\)$/
    );
    expect(polls).toBe(1);
  });

  test("a wait that failed on its own bound leaves the budget what its clock says", async () => {
    let at = 0;
    const budget = stepBudget(200, () => at);
    at = 50;

    const { error } = await errorOf(() =>
      waitUntil(() => false, "a thing that never happens", { budget, ms: 30 })
    );

    expect((error as Error).message).toContain("after its own 30 ms");
    expect(budget.left()).toBe(150);
  });

  test("a wait started with little budget left fails by its own name at the budget's end", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const began = performance.now();
    const budget = stepBudget(400);
    await awaitTeamStart(startAfter(300), sessionPath, budget);

    // Its own bound is the default 10 s; the budget has about 100 ms left.
    const { error } = await errorOf(() =>
      waitUntil(() => false, "a thing that never happens", {
        budget,
        detail: () => "01=RUNNING",
      })
    );
    const sinceBudgetBegan = Math.round(performance.now() - began);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.startsWith("timed out waiting for a thing that never happens")).toBe(true);
    expect(message).toMatch(/the 400 ms budget ended \d+ ms into this wait/);
    expect(message).toMatch(/used before it: the team start \d+ ms/);
    expect(message.endsWith(": 01=RUNNING")).toBe(true);
    expect(sinceBudgetBegan).toBeGreaterThanOrEqual(400);
    expect(sinceBudgetBegan).toBeLessThan(400 + GRACE_MS);
  });

  test("a wait started with no budget left fails at once by its own name and says what used the budget up", async () => {
    setupSession(sessionPath, ["model-a"], "Answer.");
    const budget = stepBudget(150);
    await awaitTeamStart(startAfter(60), sessionPath, budget);
    await waitUntil(() => budget.left() === 0, "the budget to run out", 2_000, 5);

    let polls = 0;
    const { error, ms } = await errorOf(() =>
      waitUntil(() => ++polls < 0, "a thing that never happens", { budget })
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.startsWith("timed out waiting for a thing that never happens")).toBe(true);
    expect(message).toMatch(
      /the 150 ms budget was used up before this wait began, by: the team start \d+ ms/
    );
    // Asked once, then given up on: no sleep, no second poll.
    expect(polls).toBe(1);
    expect(ms).toBeLessThan(50);
  });

  test("a wait that is already met passes with no budget left", async () => {
    const budget = stepBudget(20);
    await waitUntil(() => budget.left() === 0, "the budget to run out", 2_000, 5);

    await waitUntil(() => true, "a thing already there", { budget });
  });

  test("a wait's own bound still ends it while budget is left, and the error says so", async () => {
    const budget = stepBudget(5_000);

    const { error, ms } = await errorOf(() =>
      waitUntil(() => false, "a thing that never happens", { budget, ms: 100 })
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.startsWith("timed out waiting for a thing that never happens")).toBe(true);
    expect(message).toContain("after its own 100 ms");
    expect(message).toContain("5000 ms budget");
    expect(ms).toBeGreaterThanOrEqual(100);
    expect(ms).toBeLessThan(1_000);
    expect(budget.left()).toBeGreaterThan(3_000);
  });
});

describe("waitUntil", () => {
  test("with no detail its timeout error is the bare text", async () => {
    const error = await waitUntil(() => false, "a thing that never happens", 100).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("timed out waiting for a thing that never happens");
  });

  test("its timeout error carries the caller's detail after the unchanged text", async () => {
    let calls = 0;
    const error = await waitUntil(() => false, "a thing that never happens", {
      ms: 100,
      detail: () => {
        calls++;
        return "01=RUNNING/thinking idle 3 s";
      },
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    const head = "timed out waiting for a thing that never happens";
    expect(message.startsWith(head)).toBe(true);
    expect(message.slice(head.length)).toContain("01=RUNNING/thinking idle 3 s");
    // Read once, when the wait gives up, so it describes the state at the timeout.
    expect(calls).toBe(1);
  });

  test("a detail that throws does not replace the timeout error", async () => {
    let calls = 0;
    const error = await waitUntil(() => false, "a thing that never happens", {
      ms: 100,
      detail: () => {
        calls++;
        throw new Error("status.json is gone");
      },
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect(
      (error as Error).message.startsWith("timed out waiting for a thing that never happens")
    ).toBe(true);
  });

  test("a wait that is met never reads the detail", async () => {
    let calls = 0;
    let polls = 0;
    await waitUntil(() => ++polls >= 3, "the third poll", {
      ms: 5_000,
      intervalMs: 5,
      detail: () => {
        calls++;
        return "unused";
      },
    });
    expect(calls).toBe(0);
  });
});

describe("finishPaneTest", () => {
  test("removes the test environment's directories when the leftover check throws", async () => {
    const t = makePaneTestEnv();
    mkdirSync(t.sockRoot, { mode: 0o700 });
    try {
      const { error } = await withProcessTableUnavailable(() =>
        errorOf(() => finishPaneTest(t, 300))
      );

      expect((error as Error | null)?.message).toBe("process table unavailable: ps could not run");
      expect({ tmp: existsSync(t.tmp), sockRoot: existsSync(t.sockRoot) }).toEqual({
        tmp: false,
        sockRoot: false,
      });
    } finally {
      t.cleanup();
    }
  });
});
