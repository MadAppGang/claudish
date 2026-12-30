import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PsSpawn,
  readLstartAsync,
  readProcessTableAsync,
  setPsSpawnForTest,
} from "./pane/process-identity.js";
import {
  KILL_PROCESS_GROUP,
  descendantsOf,
  killStillLiveMembers,
  signalProcessTree,
  terminateChildTree,
  waitForExit,
  watchDescendants,
} from "./process-tree.js";

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnChild(body: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", body], {
    env: { ...process.env },
    detached: KILL_PROCESS_GROUP,
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  return child;
}

function waitForOutput(child: ChildProcess, expected: string, timeoutMs = 1_000): Promise<void> {
  const stdout = child.stdout;
  if (!stdout) return Promise.reject(new Error("Child stdout is not piped"));

  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onData = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.includes(expected)) finish();
    };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(new Error(`Child exited before writing ${expected}: code=${code} signal=${signal}`));
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for child output: ${expected}`)),
      timeoutMs
    );

    stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  const trackedChildren = [...children];

  for (const child of trackedChildren) {
    signalProcessTree(child, "SIGKILL");
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
  await Promise.all(trackedChildren.map((child) => waitForExit(child, 400)));

  for (const child of trackedChildren) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  children.clear();

  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("descendantsOf", () => {
  const entry = (pid: number, ppid: number) => ({ pid, ppid, lstart: `started ${pid}` });
  const pidsOf = (members: { pid: number }[]) => members.map((m) => m.pid);

  test("walks every level below the root and nothing beside it", () => {
    const table = [entry(200, 100), entry(300, 200), entry(201, 100), entry(900, 800)];
    expect(pidsOf(descendantsOf(table, 100))).toEqual([200, 201, 300]);
  });

  test("keeps each descendant's start time", () => {
    expect(descendantsOf([entry(200, 100)], 100)).toEqual([{ pid: 200, lstart: "started 200" }]);
  });

  test("never lists the root, init or this process", () => {
    const table = [entry(100, 100), entry(1, 100), entry(process.pid, 100), entry(200, 100)];
    expect(pidsOf(descendantsOf(table, 100))).toEqual([200]);
  });

  test("ends on a parent cycle in a table read mid-change", () => {
    const table = [entry(200, 300), entry(300, 200), entry(201, 200)];
    expect(pidsOf(descendantsOf(table, 200)).sort()).toEqual([201, 300]);
  });
});

const row = (pid: number, ppid: number) =>
  `${pid} ${ppid} ${ppid} 00:01 Mon Oct  6 12:34:56 2026 cmd`;

async function withPs<T>(execFile: PsSpawn["execFile"], run: () => Promise<T>): Promise<T> {
  const previous = setPsSpawnForTest({
    execFile,
    execFileSync: () => {
      throw new Error("not used");
    },
  });
  try {
    return await run();
  } finally {
    setPsSpawnForTest(previous);
  }
}

async function waitUntil(what: string, predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

describe("watchDescendants asked before its first read", () => {
  const snapshotDescendants = (rootPid: number, budgetMs: number) =>
    watchDescendants(rootPid).latest(budgetMs);

  test("reads the tree from the process table", async () => {
    const table = [row(process.pid, 1), row(200, 100), row(300, 200), row(900, 800)].join("\n");
    const pids = await withPs(
      (_file, _args, _opts, cb) => cb(null, table),
      () => snapshotDescendants(100, 1_000)
    );
    expect(pids.map((m) => m.pid)).toEqual([200, 300]);
  });

  test("a plain table read, as the other callers make it, sets no cancel", async () => {
    let seen: { timeout?: number; killSignal?: string } | undefined;
    await withPs(
      (_file, _args, opts, cb) => {
        seen = opts;
        cb(null, row(process.pid, 1));
      },
      () => readProcessTableAsync()
    );
    expect(seen?.timeout).toBeUndefined();
    expect(seen?.killSignal).toBeUndefined();
  });

  test("is empty when ps cannot start", async () => {
    const pids = await withPs(
      () => {
        throw new Error("EPERM");
      },
      () => snapshotDescendants(100, 1_000)
    );
    expect(pids).toEqual([]);
  });

  test("is empty when ps fails", async () => {
    const pids = await withPs(
      (_file, _args, _opts, cb) => cb(new Error("exit 1"), ""),
      () => snapshotDescendants(100, 1_000)
    );
    expect(pids).toEqual([]);
  });

  test("cancels a ps that never answers, so it cannot outlive the read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudish-ps-cancel-"));
    tempDirs.add(dir);
    const pidFile = join(dir, "pid");
    const neverAnswers: PsSpawn["execFile"] = (_file, _args, opts, cb) =>
      execFile(
        "/bin/sh",
        ["-c", `echo $$ > "${pidFile}"; exec sleep 30`],
        { ...opts, env: opts.env },
        (err, stdout) => cb(err, String(stdout))
      );
    let pid = 0;
    try {
      await withPs(neverAnswers, () => snapshotDescendants(100, 200));
      expect(existsSync(pidFile)).toBe(true);
      pid = Number(readFileSync(pidFile, "utf8"));
      const deadline = Date.now() + 2_000;
      while (isRunning(pid) && Date.now() < deadline) await Bun.sleep(25);
      expect(isRunning(pid)).toBe(false);
    } finally {
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Cancelled, as it should have been.
        }
      }
    }
  });

  test("gives up on a ps that never answers, at its budget", async () => {
    const startedAt = Date.now();
    const pids = await withPs(
      () => undefined,
      () => snapshotDescendants(100, 100)
    );
    expect(pids).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(600);
  });
});

describe("watchDescendants", () => {
  /** What one stand-in `ps` was asked and how to answer it. */
  interface Read {
    args: string[];
    killed: NodeJS.Signals[];
    answer: (table: string) => void;
    fail: () => void;
  }

  /** A `ps` whose every run waits for the test to answer it. */
  function heldPs(): { reads: Read[]; execFile: PsSpawn["execFile"] } {
    const reads: Read[] = [];
    return {
      reads,
      execFile: (_file, args, _opts, cb) => {
        const killed: NodeJS.Signals[] = [];
        reads.push({
          args,
          killed,
          answer: (table) => cb(null, table),
          fail: () => cb(new Error("exit 1"), ""),
        });
        return { on: () => undefined, kill: (signal: NodeJS.Signals) => killed.push(signal) };
      },
    };
  }
  const tableWith = (pid: number) => [row(process.pid, 1), row(pid, 100)].join("\n");
  const pidsOf = (members: { pid: number }[]) => members.map((m) => m.pid);

  test("runs no ps when it is stopped promptly", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      watchDescendants(100).stop();
      await Bun.sleep(400);
    });
    expect(ps.reads.length).toBe(0);
  });

  test("reads one table at a time, and again after one finishes", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      await waitUntil("the first read", () => ps.reads.length === 1);
      await Bun.sleep(700);
      expect(ps.reads.length).toBe(1);
      ps.reads[0]?.answer(tableWith(200));
      await waitUntil("the second read", () => ps.reads.length === 2);
      watch.stop();
    });
  });

  test("stopping cancels the running ps and starts no other", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      await waitUntil("the first read", () => ps.reads.length === 1);
      watch.stop();
      expect(ps.reads[0]?.killed).toEqual(["SIGKILL"]);
      await Bun.sleep(700);
      expect(ps.reads.length).toBe(1);
    });
  });

  test("stopping settles a wait for the last read at once", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      const latest = watch.latest(60_000);
      watch.stop();
      expect(await latest).toEqual([]);
      expect(ps.reads[0]?.killed).toEqual(["SIGKILL"]);
    });
  });

  test("prefers the read started last, also when an older one finishes after it", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      await waitUntil("the first read", () => ps.reads.length === 1);
      const latest = watch.latest(60_000);
      expect(ps.reads.length).toBe(2);
      ps.reads[1]?.answer(tableWith(300));
      ps.reads[0]?.answer(tableWith(200));
      expect(pidsOf(await latest)).toEqual([300]);
    });
  });

  test("falls back to the newest finished read when the last one is late", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      await waitUntil("the first read", () => ps.reads.length === 1);
      ps.reads[0]?.answer(tableWith(200));
      await waitUntil("the second read", () => ps.reads.length === 2);
      ps.reads[1]?.answer(tableWith(201));
      expect(pidsOf(await watch.latest(50))).toEqual([201]);
      expect(ps.reads.at(-1)?.killed).toEqual(["SIGKILL"]);
    });
  });

  test("uses a read already running when only that one finishes in time", async () => {
    const ps = heldPs();
    await withPs(ps.execFile, async () => {
      const watch = watchDescendants(100);
      await waitUntil("the first read", () => ps.reads.length === 1);
      const latest = watch.latest(60_000);
      ps.reads[1]?.fail();
      await Bun.sleep(20);
      ps.reads[0]?.answer(tableWith(200));
      expect(pidsOf(await latest)).toEqual([200]);
    });
  });

  test("the real ps lists this process's child, and its start time matches a read of one pid", async () => {
    const child = spawnChild("setInterval(() => {}, 1000);");
    const members = await watchDescendants(process.pid).latest(20_000);
    const member = members.find((m) => m.pid === child.pid);
    expect(member?.lstart).toMatch(/^\w{3} \w{3} \d+ \d\d:\d\d:\d\d \d{4}$/);
    expect(await readLstartAsync(child.pid as number, 20_000)).toBe(member?.lstart as string);
  }, 30_000);
});

describe("killStillLiveMembers", () => {
  const lstart = "Mon Oct 6 12:34:56 2026";

  function sleepers(count: number): { child: ChildProcess; pid: number }[] {
    return Array.from({ length: count }, () => {
      const child = spawn("/bin/sleep", ["30"], {
        env: { PATH: process.env.PATH },
        stdio: "ignore",
      });
      children.add(child);
      return { child, pid: child.pid as number };
    });
  }
  const pidAsked = (args: string[]) => Number(args[args.indexOf("-p") + 1]);

  test("identifies each member with a ps of its own, a few at a time", async () => {
    const spawned = sleepers(9);
    const asked: number[] = [];
    let running = 0;
    let most = 0;
    const killed = await withPs(
      (_file, args, _opts, cb) => {
        asked.push(pidAsked(args));
        running += 1;
        most = Math.max(most, running);
        setTimeout(() => {
          running -= 1;
          cb(null, row(pidAsked(args), 1));
        }, 10);
      },
      () =>
        killStillLiveMembers(
          spawned.map(({ pid }) => ({ pid, lstart })),
          10_000
        )
    );
    expect(killed).toBe(9);
    expect(asked).toEqual(spawned.map(({ pid }) => pid));
    expect(most).toBeLessThanOrEqual(4);
    for (const { child } of spawned) {
      expect(await waitForExit(child, 2_000)).toBe(true);
      expect(child.signalCode).toBe("SIGKILL");
    }
  });

  test("signals an identified member while the ps of another hangs", async () => {
    const [hung, identified] = sleepers(2);
    if (!hung || !identified) throw new Error("two processes expected");
    let done = false;
    const kill = withPs(
      (_file, args, _opts, cb) => {
        if (pidAsked(args) === identified.pid) cb(null, row(identified.pid, 1));
      },
      () =>
        killStillLiveMembers(
          [
            { pid: hung.pid, lstart },
            { pid: identified.pid, lstart },
          ],
          3_000
        )
    ).then((killed) => {
      done = true;
      return killed;
    });
    expect(await waitForExit(identified.child, 2_500)).toBe(true);
    expect(done).toBe(false);
    expect(await kill).toBe(1);
    expect(isRunning(hung.pid)).toBe(true);
  });

  test("starts no ps and signals nothing once its budget is spent", async () => {
    const spawned = sleepers(6);
    let runs = 0;
    const killed = await withPs(
      (_file, args, _opts, cb) => {
        runs += 1;
        // Blocks past the budget, as a slow spawn does, then answers.
        const until = Date.now() + 150;
        while (Date.now() < until);
        setTimeout(() => cb(null, row(pidAsked(args), 1)), 100);
      },
      () =>
        killStillLiveMembers(
          spawned.map(({ pid }) => ({ pid, lstart })),
          100
        )
    );
    expect(runs).toBe(1);
    expect(killed).toBe(0);
    for (const { pid } of spawned) expect(isRunning(pid)).toBe(true);
  });

  test("leaves a member alone when ps answers for another start time or another pid", async () => {
    const [reused, other] = sleepers(2);
    if (!reused || !other) throw new Error("two processes expected");
    const killed = await withPs(
      (_file, args, _opts, cb) =>
        pidAsked(args) === reused.pid
          ? cb(null, `${reused.pid} 1 1 Mon Oct  6 12:35:57 2026 `)
          : cb(null, row(other.pid + 1, 1)),
      () =>
        killStillLiveMembers(
          [
            { pid: reused.pid, lstart },
            { pid: other.pid, lstart },
          ],
          5_000
        )
    );
    expect(killed).toBe(0);
    expect(isRunning(reused.pid)).toBe(true);
    expect(isRunning(other.pid)).toBe(true);
  });
});

describe("process tree termination", () => {
  test("waitForExit resolves true for a child that exits promptly", async () => {
    const child = spawnChild("process.exit(0);");

    expect(await waitForExit(child, 400)).toBe(true);
  });

  test("waitForExit resolves false when the child outlives the timeout", async () => {
    const child = spawnChild("setInterval(() => {}, 1000);");

    expect(await waitForExit(child, 200)).toBe(false);
    expect(await terminateChildTree(child, 200)).toBe(true);
  });

  test("terminateChildTree returns true for a child that exits on SIGTERM", async () => {
    const child = spawnChild('process.stdout.write("ready\\n"); setInterval(() => {}, 1000);');
    await waitForOutput(child, "ready");

    expect(await terminateChildTree(child, 200)).toBe(true);
  });

  test("terminateChildTree returns true after escalating past an ignored SIGTERM", async () => {
    const child = spawnChild(
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("ready\\n");'
    );
    await waitForOutput(child, "ready");

    expect(await terminateChildTree(child, 300)).toBe(true);
  });

  test("terminateChildTree sends SIGKILL to a non-detached child that ignores SIGTERM", async () => {
    if (process.platform === "win32") return;

    const child = spawn("sh", ["-c", "trap '' TERM; echo ready; while :; do sleep 0.1; done"], {
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    await waitForOutput(child, "ready");

    expect(await terminateChildTree(child, 300)).toBe(true);
    expect(child.signalCode).toBe("SIGKILL");
  });

  test("signalProcessTree does not throw for an already-exited child", async () => {
    const child = spawnChild("process.exit(0);");
    expect(await waitForExit(child, 400)).toBe(true);

    expect(() => signalProcessTree(child, "SIGTERM")).not.toThrow();
  });

  test("terminateChildTree kills a grandchild when process groups are enabled", async () => {
    if (!KILL_PROCESS_GROUP) return;

    const dir = mkdtempSync(join(tmpdir(), "claudish-process-tree-"));
    tempDirs.add(dir);
    const marker = join(dir, "grandchild-survived");
    const grandchildBody = [
      'const { writeFileSync } = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      `setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "survived"), 1500);`,
      'process.stdout.write("grandchild-ready\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const parentBody = [
      'const { spawn } = require("node:child_process");',
      // Keep the held parent alive through the grace period so termination escalates for the group.
      'process.on("SIGTERM", () => {});',
      `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildBody)}], { stdio: "inherit" });`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const parent = spawnChild(parentBody);
    await waitForOutput(parent, "grandchild-ready");

    expect(await terminateChildTree(parent, 200)).toBe(true);
    await delay(2_500);

    expect(existsSync(marker)).toBe(false);
  });
});
