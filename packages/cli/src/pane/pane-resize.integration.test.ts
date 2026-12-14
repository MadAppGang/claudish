/** Real MCP stdio → real headless magmux → hermetic interactive fake child. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MCP_START_HOOK_MS,
  McpServer,
  type ToolResult,
  paneOrphans,
  serverEnv,
} from "../test-helpers/contract-mcp.js";
import {
  type TempLayout,
  WAIT_FOR_TIMEOUT_PREFIX,
  makeTempLayout,
  waitFor,
} from "../test-helpers/contract-records.js";
import type { CaptureResult, ResizeResult, TeamResizeResult } from "./contract.js";
import { MagmuxClient } from "./magmux-client.js";
import {
  MAGMUX,
  killLeftovers,
  makePaneTestEnv,
  waitNoOrphans,
} from "./test-helpers/hermetic-env.js";
import { probeAtLoad } from "./test-helpers/probe-limit.js";

let resizeUnavailableReason = MAGMUX
  ? "resolved magmux capabilities.verbs lacks resize; not checked"
  : "magmux not installed; not checked";

/**
 * How long the capability probe may take. It runs while this file loads, where none of Bun's
 * timeouts apply: without a limit a probe that stalls keeps the whole test process waiting. A
 * probe past it, or one that fails, is one failing test of this file (`probeAtLoad`), and the
 * tests that need its answer are skipped.
 */
const PROBE_LIMIT_MS = 60_000;

/**
 * Probe the resolved binary itself, independently of any feature test or version number. An
 * aborted `signal` stops the magmux the probe started and its pane child.
 */
async function resizeAvailable(signal: AbortSignal): Promise<boolean> {
  if (!MAGMUX) return false;
  const env = makePaneTestEnv({ COLUMNS: "80", LINES: "24" });
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let client: MagmuxClient | undefined;
  signal.addEventListener("abort", () => {
    client?.close();
    proc?.kill("SIGKILL");
    try {
      killLeftovers({ sockRoot: env.sockRoot });
    } catch {
      // The process table could not be read; the limit's own error is the one to report.
    }
  });
  try {
    mkdirSync(env.sockRoot, { recursive: true });
    proc = Bun.spawn(
      [MAGMUX, "--headless", "--no-status", "--sock-dir", env.sockRoot, "--", "/bin/sleep", "30"],
      { env: env.env, cwd: env.cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" }
    );
    const socket = await waitFor(
      () => {
        if (proc?.exitCode !== null)
          throw new Error("magmux capability probe exited before its socket appeared");
        try {
          return findSocket(env.sockRoot);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return undefined;
        }
      },
      { what: "capability probe socket", timeoutMs: 5_000, intervalMs: 50 }
    ).catch(async (error) => {
      proc?.kill("SIGTERM");
      const stderr =
        proc?.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "";
      throw new Error(`${String(error)}; magmux stderr: ${stderr}`);
    });
    client = await MagmuxClient.connect(socket);
    const reply = await client.request<{ verbs: string[] }>({ type: "capabilities" });
    if (!reply.ok) throw new Error(`magmux capabilities: ${reply.code}: ${reply.error}`);
    if (!Array.isArray(reply.result.verbs)) throw new Error("magmux capabilities lacks verbs");
    return reply.result.verbs.includes("resize");
  } catch (error) {
    // Restricted runners cannot bind unix sockets. This is not evidence about verbs.
    if (String(error).includes("bind: operation not permitted")) {
      resizeUnavailableReason = "capabilities not checked: sandbox denied magmux unix socket bind";
      return false;
    }
    throw error;
  } finally {
    client?.close();
    proc?.kill("SIGTERM");
    if (proc) {
      const ended = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(2_000).then(() => false),
      ]);
      if (!ended) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
    // The trivial pane child must also be gone before removing the probe's socket directory.
    killLeftovers({ sockRoot: env.sockRoot });
    const report = await waitNoOrphans({ sockRoot: env.sockRoot });
    try {
      expect(report).toEqual({ processes: [], files: [] });
    } finally {
      env.cleanup();
    }
  }
}

function findSocket(dir: string): string | undefined {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isSocket()) return path;
    if (stat.isDirectory()) {
      const socket = findSocket(path);
      if (socket) return socket;
    }
  }
  return undefined;
}

const resizeAnswer = await probeAtLoad(
  "pane-resize.integration.test.ts: magmux capability probe",
  PROBE_LIMIT_MS,
  resizeAvailable,
  test
);
const RESIZE_AVAILABLE = resizeAnswer ?? false;
if (resizeAnswer === false) console.warn(`pane resize SKIPPED — ${resizeUnavailableReason}`);

const T_TEST = 60_000;
/**
 * How long a redraw wait that timed out pauses before it reads the fake child's marker file, so
 * a line written just after the deadline is in the report.
 */
const LATE_LINE_GRACE_MS = 250;
/** One SIGWINCH line of the fake child's marker file. */
interface WinchLine {
  at: number;
  pid: number;
  /** `enter`, `stty status=<n>` or `render <cols>x<rows>`. */
  what: string;
}
/** The SIGWINCH lines of a text, in order; any other line is skipped. */
function winchLines(text: string): WinchLine[] {
  const found: WinchLine[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+) pid=(\d+) SIGWINCH (.+)$/.exec(line);
    if (m) found.push({ at: Number(m[1]), pid: Number(m[2]), what: m[3] as string });
  }
  return found;
}
type Json = Record<string, unknown>;
function ok(r: ToolResult): Json {
  expect(r.isError).toBe(false);
  expect(r.json).toBeDefined();
  return r.json as Json;
}

// Hooks are inside the gated suite: an unsupported magmux starts no MCP server.
describe.skipIf(!RESIZE_AVAILABLE)("pane resize through MCP (requires magmux resize verb)", () => {
  let layout: TempLayout;
  let server: McpServer | undefined;
  /** The fake child appends a line here for each signal it handles. */
  let signalMarker: string;
  /** While this file exists the fake child draws nothing on SIGWINCH. */
  let noRenderSwitch: string;
  /**
   * The last `resize_session` answer of each session and when it was received (`Date.now()`),
   * for the redraw wait's timeout error.
   */
  const resizeAnswers = new Map<string, { answer: ResizeResult; at: number }>();
  beforeEach(async () => {
    resizeAnswers.clear();
    layout = makeTempLayout("paneresize");
    signalMarker = join(layout.root, "fake-child-signals.log");
    noRenderSwitch = join(layout.root, "fake-child-no-render");
    server = await McpServer.start({
      env: serverEnv(layout, {
        CONTRACT_FAKE_MAX_MS: "120000",
        CONTRACT_FAKE_SIGTERM_MARKER: signalMarker,
        FAKE_SIGWINCH_NO_RENDER_FILE: noRenderSwitch,
      }),
      cwd: layout.cwd,
    });
  }, MCP_START_HOOK_MS);
  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      const report = await paneOrphans(layout);
      layout.cleanup();
      server = undefined;
      expect(report).toEqual({ processes: [], files: [] });
    }
  });

  async function call(name: string, args: Json): Promise<Json> {
    return ok(await (server as McpServer).callTool(name, args));
  }
  async function row(id: string): Promise<Json | undefined> {
    const list = await call("list_sessions", { include_completed: true });
    return (list.sessions as Json[]).find((s) => s.session_id === id);
  }
  async function create(model = "contract-fake-model"): Promise<string> {
    const created = await call("create_session", { model });
    const id = created.session_id as string;
    await waitFor(async () => (await row(id))?.state === "AWAITING_INPUT", {
      what: "promptless session ready",
      timeoutMs: 20_000,
      intervalMs: 100,
    });
    return id;
  }
  async function capture(id: string): Promise<CaptureResult> {
    return (await call("capture_session", { session_id: id })) as unknown as CaptureResult;
  }
  async function resize(id: string, cols: number, rows: number): Promise<ResizeResult> {
    const answer = (await call("resize_session", {
      session_id: id,
      cols,
      rows,
    })) as unknown as ResizeResult;
    resizeAnswers.set(id, { answer, at: Date.now() });
    return answer;
  }
  /** What the fake child wrote about its signals, one indented line each. */
  function childSignalLines(): string {
    try {
      const lines = readFileSync(signalMarker, "utf8").split("\n").filter(Boolean);
      return lines.length ? lines.map((l) => `  ${l}`).join("\n") : "  (empty)";
    } catch (error) {
      return `  (not read: ${String(error)})`;
    }
  }
  /**
   * A redraw wait that times out says which stage lost the redraw. Every `at=` and the number
   * that starts a child line are `Date.now()` ms on this machine, so they order against each
   * other.
   *
   * - `last capture`: the old size = the pane was never resized; the new size with the old rows
   *   = nothing was drawn into it. Its `at` is when the last poll's capture came back.
   * - `last resize answer`: `pending` = magmux was not asked yet. Its `at` is when the answer
   *   was received, so a child line stamped long after it is a signal that came late.
   * - the child's marker file, read once, `LATE_LINE_GRACE_MS` after the timeout. A
   *   `SIGWINCH render` line at the new size stamped after `timed out at` is a redraw that came
   *   late. No such line proves only that the child had not finished a draw when the file was
   *   read (`read at`): a draw later than that is not in the report, so "never drew" needs the
   *   last `enter` or `stty` line and its age as well. A render line that is there proves the
   *   child's write returned, not that magmux read the bytes or that a capture showed them.
   */
  async function redrawn(
    id: string,
    cols: number,
    rows: number,
    timeoutMs = 10_000
  ): Promise<CaptureResult> {
    let last: { capture: CaptureResult; at: number } | undefined;
    const startedAt = Date.now();
    try {
      return await waitFor(
        async () => {
          const c = await capture(id);
          last = { capture: c, at: Date.now() };
          return c.cols === cols &&
            c.rows === rows &&
            c.lines.some((l) => new RegExp(`─{${cols - 1},}`).test(l))
            ? c
            : undefined;
        },
        { what: "fake child SIGWINCH redraw", timeoutMs, intervalMs: 100 }
      );
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith(WAIT_FOR_TIMEOUT_PREFIX))
        throw error;
      const timedOutAt = Date.now();
      // `last` is assigned only inside the poll callback, which flow analysis does not follow.
      const seen = last as { capture: CaptureResult; at: number } | undefined;
      const resized = resizeAnswers.get(id);
      await Bun.sleep(LATE_LINE_GRACE_MS);
      const markerReadAt = Date.now();
      const childLines = childSignalLines();
      throw new Error(
        [
          error.message,
          `wait: started at=${startedAt} timed out at=${timedOutAt}`,
          seen
            ? `last capture: at=${seen.at} cols=${seen.capture.cols} rows=${seen.capture.rows} seq=${seen.capture.seq} final=${seen.capture.final}`
            : "last capture: none",
          ...(seen?.capture.lines ?? []).map((l) => `  |${l}`),
          resized
            ? `last resize answer: at=${resized.at} cols=${resized.answer.cols} rows=${resized.answer.rows} changed=${resized.answer.changed} seq=${resized.answer.seq}${resized.answer.pending ? " pending=true" : ""}`
            : "last resize answer: none",
          `fake child marker file: read at=${markerReadAt}`,
          childLines,
        ].join("\n"),
        { cause: error }
      );
    }
  }

  test(
    "resize reports coherent capture geometry, seq and a full-width box rule",
    async () => {
      const id = await create();
      const before = await capture(id);
      const r = await resize(id, 100, 40);
      expect(r).toMatchObject({ session_id: id, cols: 100, rows: 40, changed: true });
      expect(typeof r.seq).toBe("number");
      expect(r.seq).toBeGreaterThan(before.seq);
      const c = await capture(id);
      expect(c.cols).toBe(100);
      expect(c.rows).toBe(40);
      expect(c.seq).toBeGreaterThanOrEqual(r.seq);
      expect((await redrawn(id, 100, 40)).lines.some((l) => /─{99,}/.test(l))).toBe(true);
    },
    T_TEST
  );

  for (const growth of [
    { name: "160x50 → 160x60", from: undefined, cols: 160 },
    { name: "100x40 → 220x60", from: { cols: 100, rows: 40 }, cols: 220 },
  ]) {
    test(
      `row grow ${growth.name} preserves the input box and settles the next turn`,
      async () => {
        const id = await create();
        expect(await capture(id)).toMatchObject({ cols: 160, rows: 50 });
        const firstPrompt = "answer before growing the pane";
        await call("send_input", { session_id: id, text: firstPrompt });
        await waitFor(
          async () => {
            const s = await row(id);
            return s?.state === "AWAITING_INPUT" && (s.turns_completed as number) >= 1;
          },
          { what: "first turn settled before grow", timeoutMs: 25_000, intervalMs: 100 }
        );

        if (growth.from) {
          await resize(id, growth.from.cols, growth.from.rows);
          await redrawn(id, growth.from.cols, growth.from.rows);
        }
        await resize(id, growth.cols, 60);
        const c = await redrawn(id, growth.cols, 60);
        expect(c).toMatchObject({ cols: growth.cols, rows: 60 });
        const rule = new RegExp(`─{${growth.cols - 1},}`);
        expect(c.lines.slice(-6).some((l) => rule.test(l))).toBe(true);
        expect(
          c.lines.some((l) => l.includes("─") && /cwd • fake|bypass permissions on/.test(l))
        ).toBe(false);

        const prompt = "answer after growing the pane";
        await call("send_input", { session_id: id, text: prompt });
        const answer = `ANSWER contract-fake-model ${createHash("sha1").update(prompt).digest("hex").slice(0, 8)}`;
        await waitFor(
          async () => {
            const s = await row(id);
            const screen = await capture(id);
            return (
              s?.state === "AWAITING_INPUT" &&
              (s.turns_completed as number) >= 2 &&
              screen.lines.some((l) => l.includes(answer))
            );
          },
          { what: "grown pane turn settled with answer", timeoutMs: 25_000, intervalMs: 100 }
        );
      },
      T_TEST
    );
  }

  test(
    "same size leaves the idle capture seq unchanged",
    async () => {
      const id = await create();
      await resize(id, 100, 40);
      await redrawn(id, 100, 40);
      const stable = await waitFor(
        async () => {
          const a = await capture(id);
          await Bun.sleep(400);
          const b = await capture(id);
          return a.seq === b.seq ? b : undefined;
        },
        { what: "stable resized screen", timeoutMs: 10_000, intervalMs: 100 }
      );
      const r = await resize(id, 100, 40);
      expect(r).toMatchObject({
        cols: 100,
        rows: 40,
        changed: false,
        seq: stable.seq,
        view: {
          holder: "claude_code",
          label: "Claude Code",
          since: expect.any(String),
          claim_id: expect.any(String),
        },
      });
      expect(await call("capture_session", { session_id: id, since_seq: stable.seq })).toEqual({
        unchanged: true,
        seq: stable.seq,
        final: false,
        view: r.view,
      });
    },
    T_TEST
  );

  test(
    "small dimensions clamp to 40 columns and 24 rows",
    async () => {
      const id = await create();
      expect(await resize(id, 5, 5)).toMatchObject({ cols: 40, rows: 24, changed: true });
      await redrawn(id, 40, 24);
    },
    T_TEST
  );

  test(
    "a redraw that never arrives is reported with the last capture, the resize answer and the child's SIGWINCH lines",
    async () => {
      const id = await create();
      await resize(id, 100, 40);
      await redrawn(id, 100, 40);

      // How many SIGWINCH the child had entered before the resize under test: every check of
      // the second signal below starts after these.
      const entersBefore = winchLines(readFileSync(signalMarker, "utf8")).filter(
        (l) => l.what === "enter"
      ).length;
      expect(entersBefore).toBeGreaterThanOrEqual(1);
      /** The lines of the first SIGWINCH after `entersBefore`, from its `enter` on. */
      const secondSignal = (all: WinchLine[]): WinchLine[] => {
        const enters = all.flatMap((l, i) => (l.what === "enter" ? [i] : []));
        const start = enters[entersBefore];
        return start === undefined ? [] : all.slice(start);
      };

      writeFileSync(noRenderSwitch, "");
      const resizeCalledAt = Date.now();
      const answer = await resize(id, 5, 5);
      expect(answer).toMatchObject({ cols: 40, rows: 24, changed: true });
      // The child got the second signal and read the size: no line of the first resize counts.
      await waitFor(
        () =>
          secondSignal(winchLines(readFileSync(signalMarker, "utf8"))).some(
            (l) => l.what === "stty status=0"
          ),
        { what: "the second SIGWINCH's stty line", timeoutMs: 10_000, intervalMs: 50 }
      );
      const failure = await redrawn(id, 40, 24, 1_000).then(
        () => undefined,
        (error: unknown) => error
      );
      const failedAt = Date.now();
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain("waiting for fake child SIGWINCH redraw");
      const report = message.split("\n");
      const captureAt = report.findIndex((l) => l.startsWith("last capture:"));
      const answerAt = report.findIndex((l) => l.startsWith("last resize answer:"));
      const markerAt = report.findIndex((l) => l.startsWith("fake child marker file:"));
      expect(captureAt).toBeGreaterThan(0);
      expect(answerAt).toBeGreaterThan(captureAt);
      expect(markerAt).toBeGreaterThan(answerAt);
      const captureLine = report[captureAt] as string;
      const answerLine = report[answerAt] as string;
      const field = (line: string, name: string): number =>
        Number(new RegExp(`\\b${name}=(\\d+)\\b`).exec(line)?.[1]);

      // The resize answer, as magmux and claudish gave it, on its own line.
      expect(answerLine).toMatch(/\bcols=40\b/);
      expect(answerLine).toMatch(/\brows=24\b/);
      expect(answerLine).toMatch(/\bchanged=true\b/);
      expect(field(answerLine, "seq")).toBe(answer.seq);
      expect(field(answerLine, "at")).toBeGreaterThanOrEqual(resizeCalledAt);

      // The last capture, on its own line: the pane has the new size. Its seq is read from this
      // line and bounded by seqs that only grow: the resize answer's below, a later capture's
      // above.
      expect(captureLine).toMatch(/\bcols=40\b/);
      expect(captureLine).toMatch(/\brows=24\b/);
      const after = await capture(id);
      expect(after).toMatchObject({ cols: 40, rows: 24 });
      expect(field(captureLine, "seq")).toBeGreaterThanOrEqual(answer.seq);
      expect(field(captureLine, "seq")).toBeLessThanOrEqual(after.seq);
      expect(field(captureLine, "at")).toBeGreaterThanOrEqual(field(answerLine, "at"));
      expect(field(captureLine, "at")).toBeLessThanOrEqual(failedAt);
      // Under it, the rows that capture held: still the ones drawn before the resize.
      const rows = report.slice(captureAt + 1, answerAt);
      expect(rows.length).toBe(24);
      for (const r of rows) expect(r.startsWith("  |")).toBe(true);
      const shown = rows.join("\n");
      const drawn = after.lines.map((l) => l.trim()).filter((l) => l !== "");
      expect(drawn.length).toBeGreaterThan(0);
      for (const line of drawn) expect(shown).toContain(line);

      // The child's own account, under the marker line: before the second signal it drew at 100
      // columns by 40 rows; the second signal entered after the resize was asked for, read the
      // size and drew nothing.
      expect(field(report[markerAt] as string, "at")).toBeGreaterThanOrEqual(
        field(captureLine, "at")
      );
      const told = winchLines(report.slice(markerAt + 1).join("\n"));
      const second = secondSignal(told);
      const first = told.slice(0, told.length - second.length);
      expect(first.map((l) => l.what)).toContain("render 100x40");
      expect(second[0]?.what).toBe("enter");
      expect(second[0]?.at).toBeGreaterThanOrEqual(resizeCalledAt);
      expect(second.map((l) => l.what)).toContain("stty status=0");
      expect(second.filter((l) => l.what.startsWith("render"))).toEqual([]);
      expect(new Set(told.map((l) => l.pid)).size).toBe(1);
      expect(message).not.toMatch(/SIGWINCH render 40x24\b/);
    },
    T_TEST
  );

  test(
    "a running slow turn survives resize and completes with its answer",
    async () => {
      const id = await create("fake-tool_slow");
      const prompt = "answer after the slow tool";
      await call("send_input", { session_id: id, text: prompt });
      await waitFor(
        async () => {
          const s = await row(id);
          return s?.state === "RUNNING" && s.activity === "Bash";
        },
        { what: "slow Bash tool running", timeoutMs: 20_000, intervalMs: 100 }
      );
      expect(await resize(id, 100, 40)).toMatchObject({ cols: 100, rows: 40, changed: true });
      const answer = `ANSWER fake-tool_slow ${createHash("sha1").update(prompt).digest("hex").slice(0, 8)}`;
      await waitFor(
        async () => {
          const s = await row(id);
          const c = await capture(id);
          return (
            s?.state === "AWAITING_INPUT" &&
            (s.turns_completed as number) >= 1 &&
            c.lines.some((l) => l.includes(answer))
          );
        },
        { what: "resized turn settled with answer", timeoutMs: 25_000, intervalMs: 100 }
      );
      await call("send_input", { session_id: id, text: "/exit" });
      await waitFor(async () => (await row(id))?.state === "COMPLETED", {
        what: "answered session COMPLETED",
        timeoutMs: 15_000,
        intervalMs: 100,
      });
    },
    T_TEST
  );

  test(
    "concurrent resize calls leave the last caller's dimensions",
    async () => {
      const id = await create();
      const calls = [resize(id, 120, 40), resize(id, 90, 30), resize(id, 140, 45)];
      const results = await Promise.all(calls);
      for (const r of results) expect(typeof r.seq).toBe("number");
      const c = await capture(id);
      expect(c).toMatchObject({ cols: 140, rows: 45 });
      await redrawn(id, 140, 45);
    },
    T_TEST
  );

  test(
    "team resize addresses one live slot and its capture",
    async () => {
      const path = join(layout.cwd, "resize-team");
      const started = await call("team", {
        mode: "run",
        path,
        models: ["contract-fake-model"],
        input: "stay running @@HANG@@",
      });
      const r = (await call("team", {
        mode: "resize",
        path,
        slot: "01",
        cols: 110,
        rows: 35,
      })) as unknown as TeamResizeResult;
      expect(r).toMatchObject({
        run_id: started.run_id,
        path,
        slot: "01",
        cols: 110,
        rows: 35,
        changed: true,
      });
      expect(typeof r.seq).toBe("number");
      const c = await call("team", { mode: "capture", path, slot: "01" });
      expect(c).toMatchObject({ cols: 110, rows: 35 });
      expect(c.seq as number).toBeGreaterThanOrEqual(r.seq);
    },
    T_TEST
  );

  test(
    "cancelled session resize preserves the final capture's size",
    async () => {
      const id = await create();
      await resize(id, 100, 40);
      await redrawn(id, 100, 40);
      await call("cancel_session", { session_id: id });
      const final = await waitFor(
        async () => {
          const c = await capture(id);
          return c.final ? c : undefined;
        },
        { what: "cancelled final capture", timeoutMs: 15_000, intervalMs: 100 }
      );
      expect(await resize(id, 140, 45)).toMatchObject({
        session_id: id,
        cols: final.cols,
        rows: final.rows,
        changed: false,
        seq: final.seq,
      });
      expect(await capture(id)).toEqual(final);
    },
    T_TEST
  );
});
