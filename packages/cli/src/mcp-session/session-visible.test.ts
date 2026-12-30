/**
 * A session shown in a terminal pane, as its owner keeps it: the pane's viewer and keys reach the
 * session, the user's prompts are counted on every surface, and a session that ended because the
 * user left its conversation keeps its answer and says why.
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as pane from "../pane/index.js";
import { type TempLayout, makeTempLayout } from "../test-helpers/contract-records.js";
import type { SessionPanes } from "../visible/visible-sessions.js";
import { SessionManager } from "./session-manager.js";

let layout: TempLayout;
let manager: SessionManager;
let launched: Array<ReturnType<typeof fakePane>>;
let gate: Promise<void>;
const undo: Array<() => void> = [];
/** what `SessionPanes.follow` does for a session whose viewer attached before it started */
let onFollow: (target: string) => void;

function fakePane(opts: pane.PaneSessionOptions) {
  let snap = {
    paneId: "p",
    phase: "RUNNING",
    state: "RUNNING",
    reason: null,
    detail: null,
    activity: null,
    lastActivityAt: null,
    idleSeconds: null,
    turnsCompleted: 0,
    tokensIn: null,
    tokensOut: null,
    toolCalls: 0,
    liveAnswerBytes: 0,
    exitCode: null,
    captureSource: null,
    turnSource: "transcript",
    pendingInputs: 0,
    pendingHookInputs: 0,
    connected: true,
    startedAt: new Date().toISOString(),
    endedAt: null,
    transcriptPath: opts.transcriptPath,
    panePid: null,
    screenTail: "",
    anomalies: [],
    claudeCodeVersion: null,
    shape: opts.shape,
    turnEndRecordMissing: false,
    agentCountMismatch: false,
    recent: null,
    ...(opts.visible ? { humanInputs: 0 } : {}),
  } as unknown as pane.PaneSnapshot;
  const terminal = Promise.withResolvers<void>();
  const attached: boolean[] = [];
  const typed: string[] = [];
  const session = {
    snapshot: () => snap,
    terminal: terminal.promise,
    reaped: () => terminal.promise,
    turnAnswer: (index: number) => (index === 2 ? "PARTIAL" : ""),
    assistantMessageIds: () => [],
    capture: () => ({ lines: [] }),
    diagnostics: () => ({}),
    setPaneAttached: (on: boolean) => attached.push(on),
    humanInput: async (b: Uint8Array) => {
      typed.push(Buffer.from(b).toString());
      return { accepted: true };
    },
    cancel: () => {
      move({ state: "CANCELLED", phase: "CANCELLED", reason: "cancelled" });
      return { changed: true, state: "CANCELLED" };
    },
  };
  function move(over: Partial<pane.PaneSnapshot>): void {
    const from = snap.state;
    const at = new Date().toISOString();
    snap = { ...snap, ...over };
    if (pane.isTerminalState(snap.state)) snap = { ...snap, endedAt: at };
    opts.onTransition?.({ from, to: snap.state, at, snap });
    if (pane.isTerminalState(snap.state)) terminal.resolve();
  }
  return { opts, move, attached, typed, session: session as unknown as pane.PaneSession };
}

function newManager(panes?: SessionPanes): SessionManager {
  return new SessionManager({
    sessionsDir: layout.sessionsDir,
    hostPid: 1,
    parentEnv: {
      HOME: layout.home,
      CLAUDE_CONFIG_DIR: layout.configDir,
      CLAUDISH_PANE_ROOT: join(layout.root, "panes"),
    },
    hookEngine: async () => null,
    ...(panes ? { panes } : {}),
  });
}

beforeEach(() => {
  layout = makeTempLayout("session-visible");
  launched = [];
  gate = Promise.resolve();
  onFollow = () => {};
  for (const spy of [
    spyOn(pane, "assertMagmuxAvailable").mockResolvedValue({ binary: "fake", version: "fake" }),
    spyOn(pane, "reservePanes").mockImplementation(() => {}),
    spyOn(pane, "startPaneSession").mockImplementation(async (opts) => {
      await gate;
      const made = fakePane(opts);
      launched.push(made);
      return made.session;
    }),
  ])
    undo.push(() => spy.mockRestore());
  manager = newManager({
    open: async () => null,
    close: async () => {},
    current: () => ({ status: "none", reason: "NOT VISIBLE: test" }),
    follow: (target) => onFollow(target),
  });
});

afterEach(async () => {
  await manager.shutdownAll();
  for (const u of undo.splice(0).reverse()) u();
  layout.cleanup();
});

const create = (sessionId: string, over: object = {}) =>
  manager.createSession({ sessionId, model: "fake", cwd: layout.cwd, prompt: "hi", ...over });

function settled(answer: string): pane.SettledTurn {
  return { index: 1, answer } as pane.SettledTurn;
}

test("the user's prompts are counted in the row, get_output and the record; never without a pane", async () => {
  await create("seen", { visible: true });
  await create("hidden");
  const [seen, hidden] = launched;
  expect(seen?.opts.visible).toBe(true);
  expect(manager.sessionRow("seen")?.human_inputs).toBe(0);
  expect(manager.getOutput("seen").human_inputs).toBe(0);
  seen?.move({ humanInputs: 2 });
  expect(manager.sessionRow("seen")?.human_inputs).toBe(2);
  seen?.move({ state: "COMPLETED", phase: "COMPLETED", humanInputs: 3 });
  expect(manager.getOutput("seen").human_inputs).toBe(3);
  hidden?.move({ state: "COMPLETED", phase: "COMPLETED" });
  expect(hidden?.opts).not.toHaveProperty("visible");
  expect(hidden?.opts).not.toHaveProperty("onTurnRecorded");
  // a server that never held them reads their records
  const other = newManager();
  expect(other.diskSessionRow("seen")?.human_inputs).toBe(3);
  expect(other.getOutput("seen").human_inputs).toBe(3);
  for (const m of [manager, other]) {
    expect(m.getOutput("hidden")).not.toHaveProperty("human_inputs");
    const row = m === manager ? m.sessionRow("hidden") : m.diskSessionRow("hidden");
    expect(row).not.toHaveProperty("human_inputs");
  }
});

test("a turn that waits for the user is readable at once, and a left conversation keeps it", async () => {
  await create("left", { visible: true });
  const [p] = launched;
  p?.opts.onTurnRecorded?.(settled("the answer so far"));
  expect(manager.getOutput("left").output).toContain("the answer so far");
  p?.move({ state: "COMPLETED", phase: "COMPLETED", reason: "conversation_left" });
  const shown = { state: "COMPLETED", reason: "conversation_left" };
  expect(manager.sessionRow("left")).toMatchObject({ ...shown, reason_detail: null });
  expect(manager.getDiagnostics("left").reason).toBe("conversation_left");
  const other = newManager();
  expect(other.diskSessionRow("left")).toMatchObject(shown);
  await create("plain", { visible: true });
  launched[1]?.move({ state: "COMPLETED", phase: "COMPLETED" });
  expect(manager.sessionRow("plain")?.reason).toBeNull();
});

test("the partial answer of a cancelled turn is found when the user's prompts ran turns before it", async () => {
  await create("cut", { visible: true });
  launched[0]?.opts.onTurnRecorded?.(settled("PEAR"));
  launched[0]?.move({ turnsCompleted: 3, settledIndex: 1, humanInputs: 2 });
  await manager.cancelSession("cut");
  expect(manager.getOutput("cut").output).toContain("PARTIAL");
  expect(manager.sessionRow("cut")?.turns_completed).toBe(3);
});

test("keys: starting before the session exists, then to it, ended after its record is gone", async () => {
  const open = Promise.withResolvers<void>();
  gate = open.promise;
  onFollow = (target) => manager.paneAttached(target.slice(2), true);
  const created = create("typed", { visible: true });
  const key = () => manager.paneInput("typed", Buffer.from("k"));
  while (!manager.sessionRow("typed")) await Bun.sleep(5);
  // the viewer attaches first: there is no session to tell yet
  manager.paneAttached("typed", true);
  expect(await key()).toEqual({ accepted: false, reason: "starting" });
  open.resolve();
  await created;
  expect(launched[0]?.attached).toEqual([true]);
  expect(await key()).toEqual({ accepted: true });
  expect(launched[0]?.typed).toEqual(["k"]);
  manager.paneAttached("typed", false);
  expect(launched[0]?.attached).toEqual([true, false]);
  expect(await manager.paneInput("nobody", Buffer.from("k"))).toEqual({
    accepted: false,
    reason: "ended",
  });
  // neither the key nor its number is in any record
  launched[0]?.move({ state: "COMPLETED", phase: "COMPLETED" });
  const dir = join(layout.sessionsDir, "typed");
  expect(readFileSync(join(dir, "events.jsonl"), "utf8")).not.toContain('"k"');
});
