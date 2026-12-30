/**
 * The wall-clock limits of one slice (`runSlice` in ci-tests.ts), each on a stand-in test file
 * run by a real `bun test`, with limits of a second or less.
 *
 * Every stand-in slice starts at once, when the first test asks for one, and each test reads
 * its own: the file takes about as long as its slowest stand-in, not their sum.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failingTests } from "../../../scripts/weekly-macos-tests";
import { TEST_SLOT_DIR_ENV, TEST_SLOT_HELD_ENV } from "./test-slots";

const SCRIPT = join(import.meta.dir, "ci-tests.ts");
const dir = mkdtempSync(join(tmpdir(), "ci-tests-slice-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A `bun test` these tests start must never run this file again; a copy that has the marker
// skips every test here.
const NESTED = "CLAUDISH_CI_TESTS_NESTED";
/**
 * Bun prints no file header and no passing line when one of these says an agent started it;
 * the slice runner names the file from that header, as it does in a nightly run.
 */
const AGENT_MARKERS = ["CLAUDECODE", "REPL_ID", "AGENT"];

/**
 * The slice deadline of the stand-ins. The one test that depends on it needs Bun to print the
 * file's header first: `bun test` printed it 5 to 6 ms after its start on an idle 18-core Mac
 * (8 runs, Bun 1.4.0), so this leaves the header more than 150 times that.
 */
const DEADLINE_MS = 1_000;
const GRACE_MS = 200;
/** How long a run of the slice runner may take here before the test stops it itself. */
const BOUND_MS = 10_000;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const killQuietly = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
};
const pidIn = (file: string) =>
  existsSync(file) && readFileSync(file, "utf8").trim() !== ""
    ? Number(readFileSync(file, "utf8"))
    : undefined;

interface SliceRun {
  /** The process that ran `runSlice` ended by itself within `BOUND_MS`. */
  returned: boolean;
  seconds: number;
  text: string;
  /** What `runSlice` returned, when it returned. */
  code: string | undefined;
  /** The exit code of the process that ran `runSlice`. */
  exitCode: number | null;
  /** The stand-in's processes still alive a second after that process ended. */
  alive: string[];
  /** From the first signal sent to that process to its end, when one was sent. */
  afterSignalMs: number | undefined;
  /** How long `runSlice` took, when it returned. */
  tookMs: number | undefined;
  /** A watcher of the stand-in's slice was running while the stand-in ran (`watched` only). */
  watcherSeen: boolean | undefined;
  /** The pids of that slice's watchers still alive a second after that process ended. */
  watchersLeft: number[];
}

/** The pids of the watcher processes ci-tests.ts started for the slice led by `leader`. */
async function watchersOf(leader: number | undefined): Promise<number[]> {
  if (leader === undefined) return [];
  const ps = Bun.spawn(["/bin/ps", "-A", "-o", "pid=,command="], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "ignore",
  });
  return (await new Response(ps.stdout).text())
    .split("\n")
    .filter((line) => line.includes(`--watch-slice ${leader} `))
    .map((line) => Number.parseInt(line, 10));
}

/**
 * Runs `runSlice` on one stand-in test file, in a process of its own so its output can be
 * read. The stand-in writes its pid to `PIDFILE` and the pid of a child it leaves to
 * `CHILDFILE`; both processes are killed before this returns. With `interrupt`, the process
 * that runs `runSlice` forwards signals to its slices and gets SIGTERM once the stand-in runs:
 * `once`, or `twice`, the second after the stand-in's test process has exited on the first.
 * With `kill`, that process forwards nothing and gets SIGKILL once the stand-in runs. With
 * `watched`, the slice's watcher is looked for while the stand-in runs.
 */
async function slice(
  name: string,
  body: string,
  limits: Record<string, number>,
  how: {
    prefixed?: boolean;
    agentMarker?: boolean;
    interrupt?: "once" | "twice" | "kill";
    watched?: boolean;
  } = {}
): Promise<SliceRun> {
  const testFile = join(dir, `${name}.test.ts`);
  writeFileSync(testFile, body);
  const pidFile = join(dir, `${name}.pid`);
  const childFile = join(dir, `${name}.child`);
  const driver = join(dir, `${name}.driver.ts`);
  writeFileSync(
    driver,
    `import { forwardSignalsToSlices, runSlice } from ${JSON.stringify(SCRIPT)};\n` +
      (how.interrupt && how.interrupt !== "kill" ? `forwardSignalsToSlices(${GRACE_MS});\n` : "") +
      "const began = performance.now();\n" +
      `const code = await runSlice(${JSON.stringify(`${name}-1of1`)}, [${JSON.stringify(testFile)}], [], ${how.prefixed ?? true}, ${JSON.stringify(limits)});\n` +
      "console.log(`SLICE RETURNED ${code}`);\n" +
      "console.log(`SLICE TOOK ${Math.round(performance.now() - began)}`);\n" +
      "process.exit(0);\n"
  );
  const started = Date.now();
  const env: Record<string, string | undefined> = {
    ...process.env,
    [NESTED]: "1",
    [TEST_SLOT_DIR_ENV]: join(dir, "slots"),
    PIDFILE: pidFile,
    CHILDFILE: childFile,
    LOOKEDFILE: join(dir, `${name}.looked`),
  };
  delete env[TEST_SLOT_HELD_ENV];
  for (const marker of AGENT_MARKERS) delete env[marker];
  if (how.agentMarker) env.CLAUDECODE = "1";
  const proc = Bun.spawn([process.execPath, driver], { env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  try {
    let signalled: number | undefined;
    let watcherSeen: boolean | undefined;
    if (how.watched) {
      const until = Date.now() + BOUND_MS;
      while (pidIn(pidFile) === undefined && Date.now() < until) await Bun.sleep(10);
      // The runner starts the stand-in first, so the watcher can come up later than the pid.
      // The stand-in waits `BOUND_MS` from its own start, which is after `until` was set: a
      // look still running at `until` is given up, so it always hears that the look is over.
      do {
        watcherSeen = await Promise.race([
          watchersOf(pidIn(pidFile)).then((pids) => pids.length === 1),
          Bun.sleep(Math.max(0, until - Date.now())).then(() => false),
        ]);
        if (!watcherSeen) await Bun.sleep(10);
      } while (!watcherSeen && Date.now() < until);
      writeFileSync(join(dir, `${name}.looked`), "");
    }
    if (how.interrupt) {
      const until = Date.now() + BOUND_MS;
      while (pidIn(childFile) === undefined && Date.now() < until) await Bun.sleep(10);
      // A runner killed before it started the watcher leaves nothing to stop the slice.
      while (
        how.interrupt === "kill" &&
        (await watchersOf(pidIn(pidFile))).length === 0 &&
        Date.now() < until
      )
        await Bun.sleep(10);
      signalled = Date.now();
      proc.kill(how.interrupt === "kill" ? "SIGKILL" : "SIGTERM");
    }
    if (how.interrupt === "twice") {
      const leader = pidIn(pidFile);
      const until = Date.now() + BOUND_MS;
      while (leader !== undefined && isAlive(leader) && Date.now() < until) await Bun.sleep(5);
      // Long enough for the runner to see that exit and the end of the slice's output.
      await Bun.sleep(40);
      proc.kill("SIGTERM");
    }
    const returned = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(BOUND_MS).then(() => false),
    ]);
    const afterSignalMs = signalled === undefined ? undefined : Date.now() - signalled;
    const seconds = (Date.now() - started) / 1000;
    const standIns = { "test process": pidIn(pidFile), "its child": pidIn(childFile) };
    const gone = Date.now() + 1_000;
    const left = () =>
      Object.entries(standIns)
        .filter(([, pid]) => pid !== undefined && isAlive(pid))
        .map(([what]) => what);
    while (returned && left().length > 0 && Date.now() < gone) await Bun.sleep(10);
    const alive = left();
    const watchersLeft = await watchersOf(standIns["test process"]);
    for (const pid of watchersLeft) killQuietly(pid);
    killQuietly(proc.pid);
    for (const pid of Object.values(standIns)) killQuietly(pid);
    const text = (await output).join("");
    return {
      returned,
      seconds,
      text,
      code: /SLICE RETURNED (\d+)/.exec(text)?.[1],
      exitCode: proc.exitCode,
      alive,
      afterSignalMs,
      tookMs: Number(/SLICE TOOK (\d+)/.exec(text)?.[1] ?? Number.NaN),
      watcherSeen,
      watchersLeft,
    };
  } finally {
    killQuietly(proc.pid);
    killQuietly(pidIn(pidFile));
    killQuietly(pidIn(childFile));
  }
}

/**
 * Leaves a child that ignores SIGTERM: on the test process's own output (`inherit`), or holding
 * none of it (`ignore`). The child writes its pid to `CHILDFILE` itself, once it ignores the
 * signal, so whoever waits for that file never signals it sooner.
 */
const leaveAChild = (output: "inherit" | "ignore") =>
  "const child = Bun.spawn(\n" +
  '  ["/bin/sh", "-c", "trap \'\' TERM; echo $$ > \\"$CHILDFILE\\"; exec sleep 600"],\n' +
  `  { stdin: "ignore", stdout: "${output}", stderr: "${output}" }\n` +
  ");\n" +
  "child.unref();\n";
const LEAVE_A_CHILD = leaveAChild("inherit");

/** A test file that writes its own pid, leaves a child, and whose load never ends. */
const neverLoads = (child: string) => `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
writeFileSync(process.env.PIDFILE as string, String(process.pid));
${child}setInterval(() => {}, 1000);
await new Promise(() => {});
test("never registered", () => {});
`;
const NEVER_LOADS = neverLoads(LEAVE_A_CHILD);

/** A test file that passes and leaves a child holding the test process's output. */
const LEAVES_A_CHILD = `import { test } from "bun:test";
test("leaves a child", () => {
${LEAVE_A_CHILD}});
`;

/** A test file that writes its own pid and passes once its watcher has been looked for. */
const WAITS_FOR_THE_LOOK = `import { test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("passes once looked at", async () => {
  writeFileSync(process.env.PIDFILE as string, String(process.pid));
  const until = Date.now() + ${BOUND_MS};
  while (!existsSync(process.env.LOOKEDFILE as string)) {
    if (Date.now() > until) throw new Error("nobody looked");
    await Bun.sleep(10);
  }
}, ${BOUND_MS + 5_000});
`;

/** A test file that writes its own pid and passes `PASS_MS` later. */
const PASS_MS = 300;
const PASSES = `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("passes", async () => {
  writeFileSync(process.env.PIDFILE as string, String(process.pid));
  await Bun.sleep(${PASS_MS});
});
`;

const limits = { deadlineMs: DEADLINE_MS, graceMs: GRACE_MS };
const STAND_INS = {
  neverLoads: () => slice("never-loads", NEVER_LOADS, limits),
  quiet: () => slice("quiet", NEVER_LOADS, limits, { agentMarker: true }),
  alone: () => slice("alone", NEVER_LOADS, limits, { prefixed: false }),
  leavesAChild: () =>
    slice("leaves-a-child", LEAVES_A_CHILD, { pipeWaitMs: 300, graceMs: GRACE_MS }),
  interrupted: () =>
    slice(
      "interrupted",
      NEVER_LOADS,
      { deadlineMs: 60_000, graceMs: GRACE_MS },
      { interrupt: "once" }
    ),
  // The test process ends on SIGTERM; the child it left ignores it and holds none of its output.
  interruptedTwice: () =>
    slice(
      "interrupted-twice",
      neverLoads(leaveAChild("ignore")),
      { deadlineMs: 60_000, graceMs: GRACE_MS },
      { interrupt: "twice" }
    ),
  // The runner's own timers die with it: only what watches the runner can still stop the slice.
  runnerKilled: () =>
    slice(
      "runner-killed",
      NEVER_LOADS,
      { deadlineMs: 60_000, graceMs: GRACE_MS },
      { interrupt: "kill" }
    ),
  passes: () => slice("passes", PASSES, { deadlineMs: 60_000, graceMs: GRACE_MS }),
  watched: () =>
    slice(
      "watched",
      WAITS_FOR_THE_LOOK,
      { deadlineMs: 60_000, graceMs: GRACE_MS },
      { watched: true }
    ),
};
let runs: Record<keyof typeof STAND_INS, Promise<SliceRun>> | undefined;
let watcherRun: Promise<WatcherRun> | undefined;
/** The run of one stand-in; the first call starts them all, and the watcher at its limit too. */
function run(name: keyof typeof STAND_INS): Promise<SliceRun> {
  if (!runs) {
    watcherRun = watcherAtItsLimit();
    watcherRun.catch(() => {});
    const all = {} as Record<keyof typeof STAND_INS, Promise<SliceRun>>;
    for (const key of Object.keys(STAND_INS) as (keyof typeof STAND_INS)[]) {
      all[key] = STAND_INS[key]();
      // Each test reads its own run; one that fails must not end the others as unhandled.
      all[key].catch(() => {});
    }
    runs = all;
  }
  return runs[name];
}

const TEST_MS = BOUND_MS + 10_000;

/** How a watcher started with its input held open ended, and what became of the group it watched. */
interface WatcherRun {
  leaderWasTheGroup: boolean;
  ended: boolean;
  watcherExit: number | null;
  elapsedMs: number;
}
const WATCHER_LIMIT_MS = 200;

/**
 * Starts a watcher on a stand-in process group whose leader ignores SIGTERM, as a slice's can.
 * The watcher's input stays open and never says `done`: its runner is there and does nothing.
 */
async function watcherAtItsLimit(): Promise<WatcherRun> {
  const pidFile = join(dir, "unwatched.pid");
  const group = spawn("/bin/sh", ["-c", `trap '' TERM; echo $$ > "$0"; exec sleep 600`, pidFile], {
    env: { ...process.env },
    stdio: "ignore",
    detached: true,
  });
  const groupEnded = new Promise<void>((resolve) => group.once("exit", () => resolve()));
  let watcher: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const until = Date.now() + BOUND_MS;
    while (pidIn(pidFile) === undefined && Date.now() < until) await Bun.sleep(10);
    const leader = pidIn(pidFile);
    const started = Date.now();
    watcher = Bun.spawn(
      [process.execPath, SCRIPT, "--watch-slice", String(leader), String(WATCHER_LIMIT_MS), "100"],
      { env: { ...process.env }, stdin: "pipe", stdout: "ignore", stderr: "ignore" }
    );
    const ended = await Promise.race([
      Promise.all([groupEnded, watcher.exited]).then(() => true),
      Bun.sleep(BOUND_MS).then(() => false),
    ]);
    return {
      leaderWasTheGroup: leader === group.pid,
      ended,
      watcherExit: watcher.exitCode,
      elapsedMs: Date.now() - started,
    };
  } finally {
    killQuietly(watcher?.pid);
    killQuietly(group.pid);
  }
}

describe.skipIf(process.env[NESTED] === "1")("a slice that does not end", () => {
  test(
    "a test file whose load never ends is stopped at the slice deadline and reported as a failing file",
    async () => {
      const r = await run("neverLoads");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect(r.text).toMatch(/^\[never-loads-1of1\] \(fail\) \S*never-loads\.test\.ts: /m);
      // What the nightly runner puts into the RED marker's `failing`.
      expect(failingTests(r.text).filter((f) => f.includes("never-loads.test.ts"))).toHaveLength(1);
      expect(r.code).toBeDefined();
      expect(r.code).not.toBe("0");
    },
    TEST_MS
  );

  test(
    "at the deadline the slice's whole process group is stopped: a child that ignores SIGTERM goes too",
    async () => {
      const r = await run("neverLoads");
      expect({ returned: r.returned, alive: r.alive }).toEqual({ returned: true, alive: [] });
      expect(r.seconds).toBeLessThan(5);
    },
    TEST_MS
  );

  test(
    "a slice stopped before Bun printed a file header is reported under its label",
    async () => {
      // With an agent marker set Bun prints no file header, so no file can be named.
      const r = await run("quiet");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect(r.text).not.toMatch(/quiet\.test\.ts:$/m);
      expect(r.text).toMatch(/^\[quiet-1of1\] \(fail\) quiet-1of1: /m);
      expect(failingTests(r.text)).toHaveLength(1);
      expect(r.code).toBeDefined();
      expect(r.code).not.toBe("0");
      expect(r.alive).toEqual([]);
    },
    TEST_MS
  );

  test(
    "a single slice, run with no label in front of its lines, is stopped at the deadline too",
    async () => {
      const r = await run("alone");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect(r.text).toMatch(/^\(fail\) alone-1of1: /m);
      expect(failingTests(r.text).filter((f) => f.startsWith("alone-1of1: "))).toHaveLength(1);
      expect(r.code).toBeDefined();
      expect(r.code).not.toBe("0");
      expect(r.alive).toEqual([]);
    },
    TEST_MS
  );

  test(
    "a child left holding the slice's output after the test process exited is stopped, and the slice fails",
    async () => {
      const r = await run("leavesAChild");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect(r.text).toMatch(/^\[leaves-a-child-1of1\] \(fail\) /m);
      expect(r.code).toBeDefined();
      expect(r.code).not.toBe("0");
      expect(r.alive).toEqual([]);
      expect(r.seconds).toBeLessThan(5);
    },
    TEST_MS
  );

  test(
    "a signal to the runner stops every slice's process group before the runner exits",
    async () => {
      const r = await run("interrupted");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect({ exitCode: r.exitCode, alive: r.alive }).toEqual({ exitCode: 143, alive: [] });
      expect(r.seconds).toBeLessThan(5);
    },
    TEST_MS
  );

  test(
    "a second signal does not end the runner while a slice's group member that ignored the first is still there",
    async () => {
      const r = await run("interruptedTwice");
      expect({ returned: r.returned, output: r.text }).toMatchObject({ returned: true });
      expect({ exitCode: r.exitCode, alive: r.alive }).toEqual({ exitCode: 143, alive: [] });
      // The member ignored SIGTERM, so the runner waited the grace out before it killed the group.
      expect(r.afterSignalMs).toBeGreaterThanOrEqual(GRACE_MS - 20);
      expect(r.seconds).toBeLessThan(5);
    },
    TEST_MS
  );

  test(
    "SIGKILL of the runner: the slice's whole group is gone within a second, and so is its watcher",
    async () => {
      // The stand-in's load never ends and its child ignores SIGTERM; the runner's deadline of
      // 60 s died with the runner. `alive` is read at most 1 s after the runner's end.
      const r = await run("runnerKilled");
      expect({ returned: r.returned, alive: r.alive, watchersLeft: r.watchersLeft }).toEqual({
        returned: true,
        alive: [],
        watchersLeft: [],
      });
    },
    TEST_MS
  );

  test(
    "a watcher whose runner is still there but does not act stops the slice's group at its own limit",
    async () => {
      void run("passes");
      const w = await (watcherRun as Promise<WatcherRun>);
      expect({ ...w, elapsedMs: undefined }).toEqual({
        leaderWasTheGroup: true,
        ended: true,
        watcherExit: 0,
        elapsedMs: undefined,
      });
      expect(w.elapsedMs).toBeGreaterThanOrEqual(WATCHER_LIMIT_MS);
      expect(w.elapsedMs).toBeLessThan(WATCHER_LIMIT_MS + 2_000);
    },
    TEST_MS
  );

  test(
    "a slice that passes is watched while it runs, is not kept waiting, and leaves no watcher",
    async () => {
      const w = await run("watched");
      expect({ code: w.code, watcherSeen: w.watcherSeen, watchersLeft: w.watchersLeft }).toEqual({
        code: "0",
        watcherSeen: true,
        watchersLeft: [],
      });
      const r = await run("passes");
      expect({ code: r.code, watchersLeft: r.watchersLeft }).toEqual({
        code: "0",
        watchersLeft: [],
      });
      // The test body takes PASS_MS; the rest is the start and end of one `bun test`.
      expect(r.tookMs).toBeGreaterThanOrEqual(PASS_MS);
      expect(r.tookMs).toBeLessThan(PASS_MS + 1_200);
    },
    TEST_MS
  );
});
