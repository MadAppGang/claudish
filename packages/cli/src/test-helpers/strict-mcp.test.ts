/**
 * `StrictMcp` over a stand-in child that never answers. A child that ends during a request is
 * reported once, with what is needed to tell a slow machine from a broken server; `close()`
 * then adds no second error; and the teardown checks for leftovers whatever `close()` did.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "./contract-records.js";
import { STANDIN_STDERR_MARKER } from "./strict-mcp-standin.js";
import {
  STRICT_MCP_REQUEST_MS,
  StrictMcp,
  type StrictMcpDeadlines,
  finishStrictMcpTest,
  startDeadlineMs,
} from "./strict-mcp.js";

const STANDIN = join(import.meta.dir, "strict-mcp-standin.ts");
const LOG_MARKER = "last line the child logged before it stopped";

let home: string;
let mcp: StrictMcp | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "strict-mcp-"));
  mcp = undefined;
});

afterEach(async () => {
  mcp?.child.kill("SIGKILL");
  await mcp?.child.exited;
  const descendant = join(home, "ready.descendant");
  if (existsSync(descendant)) {
    try {
      process.kill(Number(readFileSync(descendant, "utf8")), "SIGKILL");
    } catch {
      // It has already ended.
    }
  }
  rmSync(home, { recursive: true, force: true });
});

/**
 * Starts a stand-in and waits for its ready file: its handlers are installed and its stderr
 * marker is written before any request, signal or deadline of the test touches it.
 */
async function startStandin(
  mode: string,
  deadlines: StrictMcpDeadlines = {},
  extraArgs: string[] = []
): Promise<StrictMcp> {
  const ready = join(home, "ready");
  mcp = new StrictMcp(
    { HOME: home, PATH: process.env.PATH ?? "" },
    home,
    [process.execPath, "--no-env-file", STANDIN, mode, ready, ...extraArgs],
    deadlines
  );
  await waitFor(() => existsSync(ready), { what: "the stand-in's ready file" });
  return mcp;
}

/** The error a promise rejects with; fails when it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection, got a result");
}

/** The elapsed time an ended-child error names, in ms. */
function elapsedIn(message: string): number {
  return Number(/after (\d+) ms/.exec(message)?.[1] ?? Number.NaN);
}

describe("a child whose stdout ends during a request", () => {
  test("killed by the request timer: one error names the method, the time, the exit, the timer, the load, the stderr and the log tail", async () => {
    mkdirSync(join(home, ".claudish", "logs"), { recursive: true });
    writeFileSync(
      join(home, ".claudish", "logs", "claudish-mcp_2026-01-01_00-00-00.log"),
      `first line\n${LOG_MARKER}\n`
    );
    const server = await startStandin("silent", { requestMs: 300 });

    const { message } = await rejectionOf(server.request("slow/method", {}));

    expect(message).toContain("slow/method");
    expect(elapsedIn(message)).toBeGreaterThanOrEqual(250);
    expect(elapsedIn(message)).toBeLessThan(5_000);
    expect(message).toMatch(/exitCode[:= ]+null/);
    expect(message).toMatch(/signalCode[:= ]+SIGKILL/);
    expect(message).toContain("own timer: killed the child (request deadline 300 ms)");
    expect(message).toMatch(/load average[:= ]+\d+\.\d+/);
    expect(message).toContain(STANDIN_STDERR_MARKER);
    expect(message).toContain(LOG_MARKER);
  }, 10_000);

  test("ended by a signal from outside: the error names exit code 143 and says the client's own timer did not end the child", async () => {
    const server = await startStandin("sigterm", { requestMs: 5_000 });
    const pending = rejectionOf(server.request("slow/method", {}));
    server.child.kill("SIGTERM");

    const { message } = await pending;

    expect(message).toContain("slow/method");
    expect(elapsedIn(message)).toBeLessThan(5_000);
    expect(message).toMatch(/exitCode[:= ]+143/);
    expect(message).toMatch(/signalCode[:= ]+null/);
    expect(message).toContain("own timer: did not end the child (request deadline 5000 ms)");
    expect(message).toMatch(/load average[:= ]+\d+\.\d+/);
    expect(message).toContain(STANDIN_STDERR_MARKER);
  }, 10_000);
});

describe("a child that exits by itself while a descendant keeps its stderr open", () => {
  test("the timer running out during the wait for stderr is not reported as what ended the child", async () => {
    const server = await startStandin(
      "exit-holding-stderr",
      { requestMs: 400, stderrAfterExitMs: 1_500 },
      ["8000"]
    );
    const started = Date.now();

    const { message } = await rejectionOf(server.request("slow/method", {}));

    expect(message).toMatch(/exitCode[:= ]+0/);
    expect(message).toMatch(/signalCode[:= ]+null/);
    expect(message).not.toContain("own timer: fired");
    expect(message).toContain("own timer: did not end the child (request deadline 400 ms)");
    // The error came after the request deadline, so its timer ran out before the report.
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(message).toContain("stderr (still open 1500 ms after the child's exit");
    expect(message).toContain(STANDIN_STDERR_MARKER);
  }, 15_000);

  test("the error waits for stderr no longer than the default bound, and close() does not wait for the descendant either", async () => {
    const server = await startStandin("exit-holding-stderr", { requestMs: 12_000 }, ["8000"]);
    const started = Date.now();

    const { message } = await rejectionOf(server.request("slow/method", {}));
    await server.close();

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(message).toMatch(/exitCode[:= ]+0/);
    expect(message).toContain("own timer: did not end the child (request deadline 12000 ms)");
    expect(message).toContain("stderr (still open 1000 ms after the child's exit");
    expect(message).toContain(STANDIN_STDERR_MARKER);
  }, 15_000);
});

describe("close() after the child's end was reported", () => {
  test("a child the request timer killed: close() drains, waits and throws nothing", async () => {
    const server = await startStandin("silent", { requestMs: 300 });
    await rejectionOf(server.request("slow/method", {}));

    await server.close();

    expect(server.child.signalCode).toBe("SIGKILL");
  }, 10_000);

  test("a child a signal from outside ended during a request: close() throws nothing", async () => {
    const server = await startStandin("sigterm", { requestMs: 5_000 });
    const pending = rejectionOf(server.request("slow/method", {}));
    server.child.kill("SIGTERM");
    await pending;

    await server.close();

    expect(server.child.exitCode).toBe(143);
  }, 10_000);

  test("close() called while a request is still pending, the child then ended from outside: the request reports the end and close() throws nothing", async () => {
    const server = await startStandin("outlives-stdin", { requestMs: 5_000 });
    const pending = rejectionOf(server.request("slow/method", {}));
    const closing = server.close().then(
      () => "closed with no error",
      (error: Error) => `close() threw: ${error.message}`
    );
    server.child.kill("SIGTERM");

    const { message } = await pending;

    expect(await closing).toBe("closed with no error");
    expect(message).toMatch(/exitCode[:= ]+143/);
    expect(message).toContain("own timer: did not end the child");
  }, 10_000);

  test("a child that exits non-zero by itself, with no deadline involved, still fails close()", async () => {
    const server = await startStandin("exit-3");

    await rejectionOf(server.close());

    expect(server.child.exitCode).toBe(3);
  }, 10_000);
});

describe("the start deadline", () => {
  test("initialize() ends a silent child at its own deadline, below the request deadline, and reports it as one error", async () => {
    const server = await startStandin("silent", { requestMs: 3_000, startMs: 300 });
    const started = Date.now();

    const { message } = await rejectionOf(server.initialize());

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(message).toContain("initialize");
    expect(message).toContain("own timer: killed the child (start deadline 300 ms)");
    expect(message).toMatch(/exitCode[:= ]+null/);
    expect(message).toMatch(/signalCode[:= ]+SIGKILL/);
    expect(message).toContain(STANDIN_STDERR_MARKER);
  }, 10_000);
});

describe("startDeadlineMs", () => {
  test("is the test's timeout less the time already used and the margin", () => {
    expect(startDeadlineMs({ testTimeoutMs: 15_000, usedMs: 2_000, marginMs: 5_000 })).toBe(8_000);
  });

  test("never exceeds the request deadline", () => {
    expect(startDeadlineMs({ testTimeoutMs: 90_000, usedMs: 0, marginMs: 5_000 })).toBe(
      STRICT_MCP_REQUEST_MS
    );
  });

  test.each([10_000, 12_500])(
    "throws at once when the setup used the budget (%d ms of 15000 ms, margin 5000 ms)",
    (usedMs) => {
      const attempt = (): number =>
        startDeadlineMs({ testTimeoutMs: 15_000, usedMs, marginMs: 5_000 });

      expect(attempt).toThrow(
        `the setup before the server's start used the test's budget: ${usedMs} ms of a 15000 ms timeout, which leaves no start deadline above the 5000 ms margin`
      );
    }
  );
});

describe("finishStrictMcpTest", () => {
  test("a close() that throws still runs the orphan check and the cleanup, and its error is the one reported", async () => {
    const ran: string[] = [];

    const error = await rejectionOf(
      finishStrictMcpTest({
        close: async () => {
          ran.push("close");
          throw new Error("close failed");
        },
        orphans: async () => {
          ran.push("orphans");
          return { processes: [], files: [] };
        },
        cleanup: () => {
          ran.push("cleanup");
        },
      })
    );

    expect(ran).toEqual(["close", "orphans", "cleanup"]);
    expect(error.message).toBe("close failed");
  });

  test("a close() that throws beside leftovers: its error is the one thrown, with the leftovers added to its message", async () => {
    const closeError = new Error("close failed");

    const error = await rejectionOf(
      finishStrictMcpTest({
        close: async () => {
          throw closeError;
        },
        orphans: async () => ({
          processes: ["4242 leftover-child"],
          files: ["panes/leftover.sock"],
        }),
        cleanup: () => {},
      })
    );

    expect(error).toBe(closeError);
    expect(error.message).toStartWith("close failed");
    expect(error.message).toContain("4242 leftover-child");
    expect(error.message).toContain("panes/leftover.sock");
  });

  test("a close() that throws beside an orphan check that throws: close()'s error is the one thrown, with the check's failure added", async () => {
    const closeError = new Error("close failed");

    const error = await rejectionOf(
      finishStrictMcpTest({
        close: async () => {
          throw closeError;
        },
        orphans: async () => {
          throw new Error("process table unavailable");
        },
        cleanup: () => {},
      })
    );

    expect(error).toBe(closeError);
    expect(error.message).toStartWith("close failed");
    expect(error.message).toContain("process table unavailable");
  });

  test("leftovers fail the teardown with their own text, and the cleanup still runs", async () => {
    const ran: string[] = [];

    const error = await rejectionOf(
      finishStrictMcpTest({
        close: async () => {},
        orphans: async () => ({ processes: ["4242 leftover-child"], files: [] }),
        cleanup: () => {
          ran.push("cleanup");
        },
      })
    );

    expect(ran).toEqual(["cleanup"]);
    expect(error.message).toContain("4242 leftover-child");
  });
});
