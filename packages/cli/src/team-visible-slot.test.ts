/**
 * A team slot shown in a terminal pane, as the run keeps it: an answer that waits for the user is in
 * its response file at once, the user's prompts are counted on the live row and in `status.json`, and
 * a slot whose conversation the user left keeps that answer and says why it ended.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as pane from "./pane/index.js";
import {
  readTeamStatus,
  resetTeamRegistryForTests,
  setupSession,
  startModels,
  teamPaneAttached,
  teamPaneInput,
  teamRunRow,
  teamRunRowFromDisk,
} from "./team-orchestrator.js";
import {
  FINISH_PANE_TEST_HOOK_MS,
  type PaneTestEnv,
  finishPaneTest,
  makePaneTestEnv,
  paneRunOptions,
  teamDirOf,
} from "./test-helpers/team-pane.js";

let t: PaneTestEnv;
let snap: pane.PaneSnapshot;
let opts: pane.PaneSessionOptions;
let ended: ReturnType<typeof Promise.withResolvers<void>>;
const attached: boolean[] = [];
const undo: Array<() => void> = [];

beforeEach(() => {
  t = makePaneTestEnv();
  attached.length = 0;
  ended = Promise.withResolvers<void>();
  for (const spy of [
    spyOn(pane, "assertMagmuxAvailable").mockResolvedValue({ binary: "fake", version: "fake" }),
    spyOn(pane, "reservePanes").mockImplementation(() => {}),
    spyOn(pane, "startPaneSession").mockImplementation(async (o) => {
      opts = o;
      snap = {
        paneId: "p",
        phase: "RUNNING",
        state: "RUNNING",
        reason: null,
        detail: null,
        activity: null,
        lastActivityAt: null,
        turnsCompleted: 0,
        tokensIn: null,
        tokensOut: null,
        toolCalls: 0,
        exitCode: null,
        anomalies: [],
        screenTail: "",
        recent: null,
        ...(o.visible ? { humanInputs: 0 } : {}),
      } as unknown as pane.PaneSnapshot;
      return {
        paneId: "p",
        snapshot: () => snap,
        ready: Promise.resolve(),
        terminal: ended.promise,
        reaped: () => ended.promise,
        turnAnswer: () => "PEAR, then the user asked for more",
        setPaneAttached: (on: boolean) => attached.push(on),
        humanInput: async () => ({ accepted: true }),
      } as unknown as pane.PaneSession;
    }),
  ])
    undo.push(() => spy.mockRestore());
});

afterEach(async () => {
  for (const u of undo.splice(0).reverse()) u();
  resetTeamRegistryForTests();
  await finishPaneTest(t);
}, FINISH_PANE_TEST_HOOK_MS);

function move(over: Partial<pane.PaneSnapshot>): void {
  snap = { ...snap, ...over };
  opts.onTransition?.({ snap } as Parameters<NonNullable<typeof opts.onTransition>>[0]);
  if (pane.isTerminalState(snap.state)) ended.resolve();
}

test("a slot the user leaves keeps its answer, its count and its reason", async () => {
  const path = teamDirOf(t);
  setupSession(path, ["fake"], "Reply with exactly PEAR");
  const run = await startModels(path, { ...paneRunOptions(t), visible: true });
  const slot = run.slots.fake as string;
  const response = () => readFileSync(join(path, `response-${slot}.md`), "utf8");
  expect(opts.visible).toBe(true);
  expect(teamRunRow(path)?.slots[0]?.human_inputs).toBe(0);

  const runId = teamRunRow(path)?.run_id as string;
  teamPaneAttached(runId, slot, true);
  expect(attached).toEqual([true]);
  expect(await teamPaneInput(runId, slot, Buffer.from("k"))).toEqual({ accepted: true });
  expect(await teamPaneInput("no-such-run", slot, Buffer.from("k"))).toEqual({
    accepted: false,
    reason: "ended",
  });

  opts.onTurnRecorded?.({ index: 1, answer: "PEAR" } as pane.SettledTurn);
  expect(response()).toBe("PEAR");
  move({ state: "AWAITING_INPUT", activity: "draft in the pane", turnsCompleted: 1 });
  expect(teamRunRow(path)?.slots[0]).toMatchObject({
    state: "AWAITING_INPUT",
    activity: "draft in the pane",
  });
  move({
    state: "COMPLETED",
    phase: "COMPLETED",
    activity: null,
    reason: "conversation_left",
    humanInputs: 1,
    endedAt: new Date().toISOString(),
  });
  await run.done;
  expect(response()).toBe("PEAR, then the user asked for more");
  const shown = { state: "COMPLETED", reason: "conversation_left", human_inputs: 1 };
  expect(teamRunRow(path)?.slots[0]).toMatchObject(shown);
  expect(teamRunRowFromDisk(path, readTeamStatus(path)).slots[0]).toMatchObject(shown);
});

test("a run nobody asked to see carries none of it", async () => {
  const path = teamDirOf(t);
  setupSession(path, ["fake"], "Reply with exactly PEAR");
  const run = await startModels(path, paneRunOptions(t));
  expect(opts).not.toHaveProperty("visible");
  expect(opts).not.toHaveProperty("onTurnRecorded");
  move({ state: "COMPLETED", phase: "COMPLETED", endedAt: new Date().toISOString() });
  await run.done;
  expect(teamRunRow(path)?.slots[0]).not.toHaveProperty("human_inputs");
  expect(readFileSync(join(path, "status.json"), "utf8")).not.toContain("humanInputs");
});
