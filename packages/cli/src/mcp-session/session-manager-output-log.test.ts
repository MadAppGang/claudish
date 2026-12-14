// Session shutdown drains output logs and contains their filesystem errors.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import * as pane from "../pane/index.js";
import { type TempLayout, makeTempLayout } from "../test-helpers/contract-records.js";
import { SessionManager } from "./session-manager.js";

const answer = "Last text from the pane";

function fakePane(opts: pane.PaneSessionOptions): pane.PaneSession {
  const terminal = Promise.withResolvers<pane.PaneSnapshot>();
  let snap: pane.PaneSnapshot = {
    paneId: opts.sessionUuid,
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
    liveAnswerBytes: Buffer.byteLength(answer),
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
  };
  const session = {
    snapshot: () => snap,
    terminal: terminal.promise,
    reaped: () => terminal.promise.then(() => undefined),
    turnAnswer: () => answer,
    assistantMessageIds: () => [],
    capture: () => ({ lines: [] }),
    cancel() {
      const from = snap.state;
      const at = new Date().toISOString();
      snap = { ...snap, phase: "CANCELLED", state: "CANCELLED", reason: "cancelled", endedAt: at };
      opts.onTransition?.({ from, to: snap.state, at, snap });
      terminal.resolve(snap);
    },
  };
  return session as unknown as pane.PaneSession;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? String(error);
}

function controlLog(operation: "open" | "write" | "close") {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const errors: string[] = [];
  return {
    operation,
    entered,
    release,
    closed,
    errors,
    stream: undefined as fs.WriteStream | undefined,
  };
}

let layout: TempLayout;
let manager: SessionManager;
const logs = new Map<string, ReturnType<typeof controlLog>>();
const restore: (() => void)[] = [];
const escapedErrors: string[] = [];
const recordEscape = (error: unknown) => escapedErrors.push(errorCode(error));

beforeEach(() => {
  layout = makeTempLayout("output-log");
  escapedErrors.length = 0;
  process.on("uncaughtException", recordEscape);
  process.on("unhandledRejection", recordEscape);
  manager = new SessionManager({
    sessionsDir: layout.sessionsDir,
    hostPid: 1,
    parentEnv: {
      HOME: layout.home,
      CLAUDE_CONFIG_DIR: layout.configDir,
      CLAUDISH_PANE_ROOT: join(layout.root, "panes"),
    },
    hookEngine: async () => null,
  });

  const createWriteStream = fs.createWriteStream;
  const spies = [
    spyOn(pane, "assertMagmuxAvailable").mockResolvedValue({ binary: "fake", version: "fake" }),
    spyOn(pane, "reservePanes").mockImplementation(() => {}),
    spyOn(pane, "startPaneSession").mockImplementation(async (opts) => fakePane(opts)),
    spyOn(fs, "createWriteStream").mockImplementation((path, options) => {
      const log = typeof path === "string" ? logs.get(path) : undefined;
      if (!log) return createWriteStream(path, options);

      const run = (operation: typeof log.operation, work: () => void) => {
        if (log.operation !== operation) {
          work();
          return;
        }
        log.entered.resolve();
        void log.release.promise.then(work);
      };
      const stream = createWriteStream(path, {
        ...(typeof options === "string" ? { encoding: options } : options),
        fs: {
          open: (file, flags, mode, done) => run("open", () => fs.open(file, flags, mode, done)),
          close: (fd, done) => run("close", () => fs.close(fd, done)),
          write: (fd, buffer, offset, length, position, done) =>
            run("write", () => {
              if (log.operation === "write") {
                done(
                  Object.assign(new Error("output log write failed"), { code: "EIO" }),
                  0,
                  buffer
                );
              } else {
                fs.write(fd, buffer, offset, length, position, done);
              }
            }),
          // A stream with several chunks queued writes them in one writev call.
          writev: (fd, buffers, position, done) =>
            run("write", () => {
              if (log.operation === "write") {
                done(
                  Object.assign(new Error("output log write failed"), { code: "EIO" }),
                  0,
                  buffers
                );
              } else {
                fs.writev(fd, buffers, position, done);
              }
            }),
        },
      });
      // Observe an unhandled emit without adding an error listener that would handle it.
      const emit = stream.emit.bind(stream);
      stream.emit = (event: string | symbol, ...args: unknown[]) => {
        if (event !== "error") return emit(event, ...args);
        log.errors.push(errorCode(args[0]));
        try {
          return emit(event, ...args);
        } catch (error) {
          recordEscape(error);
          return false;
        }
      };
      stream.once("close", () => log.closed.resolve());
      log.stream = stream;
      return stream;
    }),
  ];
  for (const spy of spies) restore.push(() => spy.mockRestore());
});

afterEach(async () => {
  try {
    for (const log of logs.values()) log.release.resolve();
    await manager.shutdownAll();
    await Promise.all(
      [...logs.values()].filter((log) => log.stream).map((log) => log.closed.promise)
    );
  } finally {
    for (const undo of restore.splice(0).reverse()) undo();
    process.off("uncaughtException", recordEscape);
    process.off("unhandledRejection", recordEscape);
    logs.clear();
    layout.cleanup();
  }
});

async function start(sessionId: string, operation: "open" | "write" | "close") {
  const path = join(layout.sessionsDir, sessionId, "output.log");
  const log = controlLog(operation);
  logs.set(path, log);
  await manager.createSession({ sessionId, model: "fake", cwd: layout.cwd });
  if (!log.stream) throw new Error("Session did not open the controlled output.log stream");
  return { ...log, stream: log.stream, path, sessionId };
}

test("shutdownAll waits for every output.log to close", async () => {
  const first = await start("first", "close");
  const last = await start("last", "close");

  let shutdownResolved = false;
  const shutdown = manager.shutdownAll().then(() => {
    shutdownResolved = true;
  });
  await Promise.all([first.entered.promise, last.entered.promise]);
  await setImmediate();
  const resolvedWithBothOpen = shutdownResolved;
  first.release.resolve();
  await first.closed.promise;
  await setImmediate();
  const resolvedWithOneOpen = shutdownResolved;
  last.release.resolve();

  await shutdown;
  expect(resolvedWithBothOpen, "shutdownAll resolved with both output.log closes held").toBe(false);
  expect(resolvedWithOneOpen, "shutdownAll resolved with one output.log close held").toBe(false);
  for (const log of [first, last]) {
    expect(log.stream.closed).toBe(true);
    expect(fs.readFileSync(log.path, "utf-8")).toBe(
      `${answer}\n\n[claudish] CANCELLED cancelled\n`
    );
  }
  fs.rmSync(layout.sessionsDir, { recursive: true });
  await setImmediate();
  expect([...first.errors, ...last.errors, ...escapedErrors]).toEqual([]);
});

test("an output.log open error does not escape a live session", async () => {
  const log = await start("missing-dir", "open");
  await log.entered.promise;
  expect(manager.getSession(log.sessionId).state).toBe("RUNNING");

  fs.rmSync(dirname(log.path), { recursive: true });
  log.release.resolve();
  await log.closed.promise;
  fs.mkdirSync(dirname(log.path));
  expect(manager.getSession(log.sessionId).state).toBe("RUNNING");
  await manager.shutdownAll();
  await setImmediate();

  expect(manager.getSession(log.sessionId).state).toBe("CANCELLED");
  expect(log.errors).toEqual(["ENOENT"]);
  expect(escapedErrors).toEqual([]);
});

test("an output.log write error does not escape shutdownAll", async () => {
  const log = await start("failed-write", "write");

  const shutdown = manager.shutdownAll();
  await log.entered.promise;
  log.release.resolve();
  await shutdown;
  await log.closed.promise;
  await setImmediate();

  expect(manager.getSession(log.sessionId).state).toBe("CANCELLED");
  expect(log.errors).toEqual(["EIO"]);
  expect(escapedErrors).toEqual([]);
});
