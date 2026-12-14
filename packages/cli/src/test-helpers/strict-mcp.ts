/**
 * A JSON-RPC client over one MCP server child that keeps every stdout byte and parses every
 * nonempty line, so logging cannot silently corrupt the protocol. The shared client
 * (`McpServer` in contract-mcp.ts) ignores non-JSON stdout lines; this one fails on them.
 */

import { expect } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import type { OrphanReport } from "../pane/test-helpers/hermetic-env.js";

export type Rpc = {
  jsonrpc: string;
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
};
export type ToolAnswer = { content: Array<{ type: string; text: string }>; isError?: boolean };

/** How long a request waits for its answer before the client kills the child. */
export const STRICT_MCP_REQUEST_MS = 60_000;
/** How long `close()` waits for the child to exit before the client kills it. */
export const STRICT_MCP_CLOSE_MS = 15_000;
/**
 * How long an exited child's stderr is waited for. What the child itself wrote is already in
 * the pipe when it exits and is read within a turn of the event loop, so only another process
 * that inherited the pipe keeps it open longer. One second is far above that read on a loaded
 * machine, and far below the time a test keeps to report a child that ended.
 */
export const STRICT_MCP_STDERR_AFTER_EXIT_MS = 1_000;

export interface StrictMcpDeadlines {
  /** The deadline of one request. Default `STRICT_MCP_REQUEST_MS`. */
  requestMs?: number;
  /** The deadline of `initialize()`, the child's start. Default: the request deadline. */
  startMs?: number;
  /** The deadline of `close()`. Default `STRICT_MCP_CLOSE_MS`. */
  closeMs?: number;
  /** How long an exited child's stderr is waited for. Default `STRICT_MCP_STDERR_AFTER_EXIT_MS`. */
  stderrAfterExitMs?: number;
}

/**
 * The start deadline of a server inside a test: the test's timeout, less the time the test has
 * already used and the margin it keeps to report a start that ran into the deadline, and never
 * above the request deadline. Throws when nothing is left, so a setup that used the budget
 * fails inside its own test.
 */
export function startDeadlineMs(budget: {
  /** The test's own timeout. */
  testTimeoutMs: number;
  /** The time since the test began. */
  usedMs: number;
  /** What the test keeps after the start deadline. */
  marginMs: number;
}): number {
  const left = budget.testTimeoutMs - budget.usedMs - budget.marginMs;
  if (left <= 0) {
    throw new Error(
      `the setup before the server's start used the test's budget: ${budget.usedMs} ms of a ${budget.testTimeoutMs} ms timeout, which leaves no start deadline above the ${budget.marginMs} ms margin`
    );
  }
  return Math.min(STRICT_MCP_REQUEST_MS, left);
}

/** How much of the child's log an ended-child error carries. */
const LOG_TAIL_LINES = 40;
const LOG_TAIL_CHARS = 8_000;

/** The end of the newest `claudish-mcp_*.log` under `home`, or why there is none. */
function mcpLogTail(home: string | undefined): string {
  if (!home) return "log tail: (the child's env has no HOME)";
  const dir = join(home, ".claudish", "logs");
  if (!existsSync(dir)) return `log tail: (the child made no ${dir})`;
  try {
    const newest = readdirSync(dir)
      .filter((name) => name.startsWith("claudish-mcp_") && name.endsWith(".log"))
      .map((name) => ({ path: join(dir, name), mtimeMs: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (!newest) return `log tail: (no claudish-mcp_*.log in ${dir})`;
    const tail = readFileSync(newest.path, "utf8")
      .trimEnd()
      .split("\n")
      .slice(-LOG_TAIL_LINES)
      .join("\n")
      .slice(-LOG_TAIL_CHARS);
    return `log tail (${newest.path}):\n${tail || "(empty)"}`;
  } catch (error) {
    return `log tail: (unreadable in ${dir}: ${(error as Error).message})`;
  }
}

export class StrictMcp {
  readonly child;
  private readonly reader;
  private readonly stderrReader;
  /** Settles when the child's stderr ends, or when `close()` stops reading it. */
  private readonly stderrEnded: Promise<void>;
  private stderrText = "";
  private readonly requestMs: number;
  private readonly closeMs: number;
  private readonly stderrAfterExitMs: number;
  private readonly startMs: number | undefined;
  private readonly home: string | undefined;
  /**
   * A request reports the end of a child that ends under it, so `close()` does not report the
   * exit again. Either of these says so, each set in the same turn as the event it records and
   * before any wait: `endSeenByRequest` once a request has read the end of stdout, and
   * `pendingRequests` for a request that has not read it yet.
   */
  private endSeenByRequest = false;
  private pendingRequests = 0;
  private buffer = "";
  private nextId = 1;
  stdout = "";

  constructor(
    env: Record<string, string>,
    cwd: string,
    argv: string[],
    deadlines: StrictMcpDeadlines = {}
  ) {
    this.requestMs = deadlines.requestMs ?? STRICT_MCP_REQUEST_MS;
    this.closeMs = deadlines.closeMs ?? STRICT_MCP_CLOSE_MS;
    this.stderrAfterExitMs = deadlines.stderrAfterExitMs ?? STRICT_MCP_STDERR_AFTER_EXIT_MS;
    this.startMs = deadlines.startMs;
    this.home = env.HOME;
    this.child = Bun.spawn(argv, {
      env,
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.reader = this.child.stdout.getReader();
    this.stderrReader = this.child.stderr.getReader();
    this.stderrEnded = this.collectStderr();
  }

  /** Keeps what the child writes to stderr as it arrives, so a wait that gives up has it. */
  private async collectStderr(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await this.stderrReader.read();
        if (chunk.done) return;
        this.stderrText += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      // A stderr that cannot be read ends here; what arrived before is kept.
    }
  }

  /**
   * Waits for the exited child's stderr to end, for at most `stderrAfterExitMs`. False when it
   * is still open then: a process the child started holds it.
   */
  private async stderrEndedAfterExit(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.stderrAfterExitMs);
    });
    try {
      return await Promise.race([this.stderrEnded.then(() => true), bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  private write(message: unknown): void {
    this.child.stdin.write(JSON.stringify(message) + "\n");
    this.child.stdin.flush();
  }

  /**
   * The one error for a child whose stdout ended before it answered: what was asked, how long
   * it took, how the child ended, whether this client ended it, how busy the machine was, and
   * what the child wrote. The log is read here, while the child's HOME still exists.
   *
   * Whether this client's timer ended the child is decided the moment the exit is known: the
   * timer sent its kill and the child died of SIGKILL. A timer that runs out later, during the
   * wait for stderr, changes nothing.
   */
  private async endedError(
    method: string,
    elapsedMs: number,
    deadline: string,
    timerSentKill: () => boolean
  ): Promise<Error> {
    await this.child.exited;
    const killedByOwnTimer = timerSentKill() && this.child.signalCode === "SIGKILL";
    const stderrEnded = await this.stderrEndedAfterExit();
    const stderr = this.stderrText.trimEnd();
    const stderrTitle = stderrEnded
      ? "stderr"
      : `stderr (still open ${this.stderrAfterExitMs} ms after the child's exit: a process the child started holds it)`;
    const load = loadavg()
      .map((value) => value.toFixed(2))
      .join(" ");
    return new Error(
      [
        `MCP server child ended during "${method}" after ${elapsedMs} ms`,
        `exitCode: ${this.child.exitCode}, signalCode: ${this.child.signalCode}`,
        `own timer: ${killedByOwnTimer ? "killed the child" : "did not end the child"} (${deadline})`,
        `load average: ${load}`,
        `${stderrTitle}:\n${stderr || "(empty)"}`,
        mcpLogTail(this.home),
      ].join("\n")
    );
  }

  async request(method: string, params: unknown): Promise<unknown> {
    return this.requestWithin(method, params, this.requestMs, "request deadline");
  }

  private async requestWithin(
    method: string,
    params: unknown,
    deadlineMs: number,
    deadlineName: string
  ): Promise<unknown> {
    const id = this.nextId++;
    const startedAt = Date.now();
    this.pendingRequests += 1;
    this.write({ jsonrpc: "2.0", id, method, params });
    let timerSentKill = false;
    const timer = setTimeout(() => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      timerSentKill = true;
      this.child.kill("SIGKILL");
    }, deadlineMs);
    try {
      for (;;) {
        const at = this.buffer.indexOf("\n");
        if (at < 0) {
          const chunk = await this.reader.read();
          if (chunk.done) {
            this.endSeenByRequest = true;
            throw await this.endedError(
              method,
              Date.now() - startedAt,
              `${deadlineName} ${deadlineMs} ms`,
              () => timerSentKill
            );
          }
          const text = new TextDecoder().decode(chunk.value);
          this.stdout += text;
          this.buffer += text;
          continue;
        }
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as Rpc;
        expect(message.jsonrpc).toBe("2.0");
        if (message.method && message.id !== undefined) {
          this.write({ jsonrpc: "2.0", id: message.id, result: {} });
        } else if (message.id === id) {
          expect(message.error).toBeUndefined();
          return message.result;
        }
      }
    } finally {
      clearTimeout(timer);
      this.pendingRequests -= 1;
    }
  }

  async initialize(): Promise<void> {
    await this.requestWithin(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "provider-fallback-test", version: "1.0.0" },
      },
      this.startMs ?? this.requestMs,
      this.startMs === undefined ? "request deadline" : "start deadline"
    );
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    return (await this.request("tools/call", { name, arguments: args })) as ToolAnswer;
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), this.closeMs);
    try {
      for (;;) {
        const chunk = await this.reader.read();
        if (chunk.done) break;
        this.stdout += new TextDecoder().decode(chunk.value);
      }
      await this.child.exited;
      const lines = this.stdout.split("\n");
      if (this.endSeenByRequest || this.pendingRequests > 0) {
        // The request the child ended under reports the exit; a killed child can also leave a
        // last line it never finished.
        lines.pop();
      } else {
        expect(this.child.exitCode).toBe(0);
      }
      for (const line of lines.filter((line) => line.trim())) {
        expect((JSON.parse(line) as Rpc).jsonrpc).toBe("2.0");
      }
    } finally {
      clearTimeout(timer);
      this.reader.releaseLock();
      // A process the child started can hold stderr open; nothing more is read from it then.
      if (!(await this.stderrEndedAfterExit())) await this.stderrReader.cancel().catch(() => {});
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Appends `text` to the message of a thrown error; a thrown non-error is left as it is. */
function addToMessage(error: unknown, text: string): void {
  if (error instanceof Error) error.message = `${error.message}\n\n${text}`;
}

/** The three steps that end a test which started a `StrictMcp` server. */
export interface StrictMcpTeardown {
  /** Closes the test's server, when it started one. */
  close: () => Promise<void>;
  /** Reports what outlived the test, and removes it. */
  orphans: () => Promise<OrphanReport>;
  /** Removes the test's temp layout. */
  cleanup: () => void;
}

/**
 * Closes the server, asserts that nothing outlived the test, and removes its layout. The
 * orphan check and the cleanup run whatever `close()` did; when `close()` threw, its error is
 * the one thrown, with what the orphan check found added to its message.
 */
export async function finishStrictMcpTest(steps: StrictMcpTeardown): Promise<void> {
  try {
    let closeFailure: { error: unknown } | undefined;
    try {
      await steps.close();
    } catch (error) {
      closeFailure = { error };
    }
    let report: OrphanReport | undefined;
    try {
      report = await steps.orphans();
    } catch (error) {
      if (!closeFailure) throw error;
      addToMessage(closeFailure.error, `the orphan check also failed: ${messageOf(error)}`);
    }
    if (closeFailure) {
      if (report && (report.processes.length || report.files.length)) {
        addToMessage(
          closeFailure.error,
          [
            "also left over after the test:",
            `processes: ${report.processes.join("; ") || "(none)"}`,
            `files: ${report.files.join("; ") || "(none)"}`,
          ].join("\n")
        );
      }
      throw closeFailure.error;
    }
    expect(report).toEqual({ processes: [], files: [] });
  } finally {
    steps.cleanup();
  }
}
