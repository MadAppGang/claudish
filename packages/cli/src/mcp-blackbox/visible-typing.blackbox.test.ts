import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { type SessionRow, TERMINAL_STATES } from "../pane/contract.js";
import type { ViewErrorBody, ViewListResult } from "../pane/view-contract.js";
import { useBlackboxEnv } from "../test-helpers/blackbox-env.js";
import {
  FAKE_MODEL,
  MAGMUX_AVAILABLE,
  MCP_START_HOOK_MS,
  McpServer,
  NO_MAGMUX_MESSAGE,
  SERVER_ENTRY,
  type ToolResult,
  paneOrphans,
  paneRootOf,
  serverEnv,
} from "../test-helpers/contract-mcp.js";
import {
  type TempLayout,
  entries,
  makeTempLayout,
  readJson,
  sanitisedProjectName,
  waitFor,
} from "../test-helpers/contract-records.js";
import { HOLD, OTHER_ANSWER, typingAnswer } from "./visible-typing-standin.js";

type Json = Record<string, unknown>;
type Row = Omit<SessionRow, "reason"> & { reason: string | null; human_inputs?: number };
type Session = { id: string; pane?: string };
type FakeRecord = { path: string; id: string; draftClears: number; suspendKeys: number };
type TranscriptLine = {
  type: string;
  subtype?: string;
  operation?: string;
  message?: { content: unknown };
};
type ViewReply<T> = { id: number } & (
  | { ok: true; result: T }
  | { ok: false; error: ViewErrorBody }
);

const TTY_WAIT = 12_000;
const ROW_WAIT = 42_000;
const TEST_TIMEOUT = 90_000;
const TMUX = Bun.which("tmux");
const DRAFT = "private draft marker";
const QUEUED = "queued human prompt";
const WAITING_DRAFT = "waiting: the user has a draft in the box";

useBlackboxEnv();
if (!MAGMUX_AVAILABLE) console.warn(NO_MAGMUX_MESSAGE);
if (!TMUX) console.warn("tmux not installed; visible typing not checked");

let layout: TempLayout;
let server: McpServer | undefined;
let socket: string;
let muxEnv: Record<string, string>;

function tmux(...args: string[]) {
  if (!TMUX || !socket) throw new Error("Private tmux is not configured");
  return Bun.spawnSync([TMUX, "-S", socket, "-f", "/dev/null", ...args], {
    env: muxEnv,
    cwd: layout.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function mux(...args: string[]): string {
  const r = tmux(...args);
  if (r.exitCode !== 0) throw new Error(`Private tmux ${args[0]}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

function api(): McpServer {
  if (!server) throw new Error("MCP server did not start");
  return server;
}

function ok(r: ToolResult): Json {
  if (r.isError || !r.json) throw new Error(`Expected MCP JSON: ${r.text}`);
  return r.json;
}

function call(tool: string, args: Json = {}): Promise<Json> {
  return api().callTool(tool, args).then(ok);
}

async function create(visible: boolean, prompt?: string): Promise<Session> {
  const r = await call("create_session", {
    model: FAKE_MODEL,
    ...(visible ? { visible: true } : {}),
    ...(prompt === undefined ? {} : { prompt }),
    timeout_seconds: 105,
  });
  expect(r.state).toBe("STARTING");
  if (typeof r.session_id !== "string") throw new Error("Missing session id");
  if (!visible) {
    expect(r).not.toHaveProperty("visible");
    return { id: r.session_id };
  }
  const pane = r.visible as Json | undefined;
  // Bun 1.3 `toMatchObject` puts each matcher into the object it checks: read the id first
  const paneId = pane?.pane_id as string;
  expect(pane).toMatchObject({
    status: "opened",
    mux: "tmux",
    pane_id: expect.stringMatching(/^%\d+$/),
  });
  return { id: r.session_id, pane: paneId };
}

function paneOf(s: Session): string {
  if (!s.pane) throw new Error("Expected a visible pane");
  return s.pane;
}

async function row(s: Session): Promise<Row | undefined> {
  const r = await call("list_sessions", { include_completed: true });
  return (r.sessions as Row[]).find((item) => item.session_id === s.id);
}

function state(s: Session, wanted: Row["state"], match: Partial<Row> = {}): Promise<Row> {
  return waitFor(
    async () => {
      const r = await row(s);
      if (!r) return;
      if (
        r.state === wanted &&
        Object.entries(match).every(([key, value]) => r[key as keyof Row] === value)
      )
        return r;
      if (TERMINAL_STATES.includes(r.state))
        throw new Error(`Expected ${wanted} ${JSON.stringify(match)}; got ${JSON.stringify(r)}`);
      return undefined;
    },
    {
      what: `session ${s.id} to reach ${wanted} ${JSON.stringify(match)}`,
      timeoutMs: ROW_WAIT,
      intervalMs: 100,
    }
  );
}

function screen(s: Session, marker: string) {
  return waitFor(
    () => {
      const frame = mux("capture-pane", "-p", "-t", paneOf(s));
      return frame.includes(marker) ? frame : undefined;
    },
    { what: `pane ${paneOf(s)} to show ${marker}`, timeoutMs: TTY_WAIT, intervalMs: 100 }
  );
}

function type(s: Session, text: string) {
  mux("send-keys", "-t", paneOf(s), "-l", "--", text);
}

function keys(s: Session, ...names: string[]) {
  mux("send-keys", "-t", paneOf(s), ...names);
}

function hex(s: Session, value: string) {
  mux(
    "send-keys",
    "-t",
    paneOf(s),
    "-H",
    ...Array.from(Buffer.from(value), (n) => n.toString(16).padStart(2, "0"))
  );
}

function output(s: Session) {
  return call("get_output", { session_id: s.id });
}

async function expectAnswer(s: Session, prompt: string, inputs: number) {
  const answer = await output(s);
  // a copy, so callers read the output itself and not the matcher (see `create`)
  expect({ ...answer }).toMatchObject({
    human_inputs: inputs,
    output: expect.stringContaining(typingAnswer(prompt)),
  });
  return answer;
}

function fakeRecord(path?: string): FakeRecord | undefined {
  const dir = join(layout.configDir, "sessions");
  const source =
    path ??
    entries(dir)
      .filter((name) => /^\d+\.json$/.test(name))
      .map((name) => join(dir, name))[0];
  if (!source) return;
  const r = readJson(source);
  if (!r || typeof r.sessionId !== "string") return;
  return {
    path: source,
    id: r.sessionId,
    draftClears: Number(r.draftClears),
    suspendKeys: Number(r.suspendKeys),
  };
}

function transcript(id: string): TranscriptLine[] {
  const path = join(layout.configDir, "projects", sanitisedProjectName(layout.cwd), `${id}.jsonl`);
  try {
    return readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TranscriptLine);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return [];
  }
}

function witness(accept: (line: TranscriptLine) => boolean, what: string) {
  return waitFor(
    () => {
      const r = fakeRecord();
      return r && transcript(r.id).find(accept);
    },
    { what, timeoutMs: TTY_WAIT, intervalMs: 50 }
  );
}

async function startInteractive() {
  const s = await create(true);
  await state(s, "AWAITING_INPUT");
  await screen(s, "bypass permissions on");
  return s;
}

async function startHeld() {
  const s = await create(true, HOLD);
  await state(s, "RUNNING");
  await screen(s, "bypass permissions on");
  return s;
}

async function holdWithDraft(draft = DRAFT) {
  const s = await startHeld();
  type(s, draft);
  await screen(s, draft);
  keys(s, "C-g");
  await state(s, "AWAITING_INPUT", { activity: "draft in the pane" });
  return s;
}

async function view<T>(op: string, args: Json = {}): Promise<ViewReply<T>> {
  const endpointDir = join(paneRootOf(layout), "endpoints");
  const path = await waitFor(
    () => {
      const name = entries(endpointDir).find(
        (name) => name.startsWith(`c${api().pid}-`) && name.endsWith(".sock")
      );
      return name ? join(endpointDir, name) : undefined;
    },
    { what: "local view endpoint" }
  );
  const peer = createConnection(path);
  try {
    return await new Promise<ViewReply<T>>((resolve, reject) => {
      let buffer = "";
      peer.setEncoding("utf8");
      peer.setTimeout(5000, () => reject(new Error(`No view reply to ${op}`)));
      peer.once("error", reject);
      peer.once("end", () => reject(new Error(`View socket closed before reply to ${op}`)));
      peer.once("connect", () => peer.write(`${JSON.stringify({ id: 1, op, args })}\n`));
      peer.on("data", (chunk: string) => {
        buffer += chunk;
        const at = buffer.indexOf("\n");
        if (at < 0) return;
        try {
          resolve(JSON.parse(buffer.slice(0, at)) as ViewReply<T>);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    peer.destroy();
  }
}

describe.skipIf(!MAGMUX_AVAILABLE || !TMUX)("visible session typing through private tmux", () => {
  beforeEach(async () => {
    layout = makeTempLayout("vt");
    socket = join(layout.root, "s");
    const bin = join(layout.root, "bin");
    const launcher = join(bin, "claudish");
    const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const bun = shellQuote(process.execPath);
    const child = shellQuote(join(import.meta.dir, "visible-typing-standin.ts"));
    mkdirSync(bin);
    writeFileSync(
      launcher,
      [
        "#!/bin/sh",
        `if [ "$1" = view ]; then exec ${bun} --no-env-file ${shellQuote(SERVER_ENTRY)} "$@"; fi`,
        `exec ${bun} --no-env-file ${child} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    // An allowlist: nothing identifies the developer's terminal or login.
    muxEnv = {
      HOME: layout.home,
      CLAUDE_CONFIG_DIR: layout.configDir,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHELL: "/bin/sh",
      LANG: "en_US.UTF-8",
    };
    const [owner, pid] = mux(
      "new-session",
      "-d",
      "-x",
      "200",
      "-y",
      "44",
      "-P",
      "-F",
      "#{pane_id} #{pid}",
      "exec /bin/sleep 180"
    )
      .trim()
      .split(" ");
    expect(owner).toMatch(/^%\d+$/);
    expect(pid).toMatch(/^\d+$/);
    server = await McpServer.start({
      cwd: layout.cwd,
      env: serverEnv(layout, {
        TMUX: `${socket},${pid},0`,
        TMUX_PANE: owner,
        PATH: muxEnv.PATH,
        CLAUDISH_BIN: launcher,
        XDG_CONFIG_HOME: join(layout.home, ".config"),
      }),
    });
  }, MCP_START_HOOK_MS);

  afterEach(async () => {
    try {
      await server?.close();
    } finally {
      // Kill only the private server, including any viewer left by a failing test.
      tmux("kill-server");
      try {
        expect(await paneOrphans(layout)).toEqual({ processes: [], files: [] });
      } finally {
        layout.cleanup();
        server = undefined;
        socket = "";
      }
    }
  }, MCP_START_HOOK_MS);

  test(
    "forwards the neighbours of all three ctrl-z encodings without forwarding ctrl-z",
    async () => {
      const s = await startInteractive();
      hex(s, "q\x1aA\x1b[122;5uB\x1b[27;5;122~C");
      await screen(s, "qABC");
      keys(s, "Enter");
      await witness(
        (r) => r.type === "user" && r.message?.content === "qABC",
        "exact submitted neighbours"
      );
      await state(s, "AWAITING_INPUT", { turns_completed: 1 });
      expect(fakeRecord()?.suspendKeys).toBe(0);
      await expectAnswer(s, "qABC", 1);
    },
    TEST_TIMEOUT
  );

  test(
    "denies input without attach and isolates two visible panes",
    async () => {
      const a = await startInteractive();
      const b = await startInteractive();
      for (const args of [{}, { target: `s:${b.id}` }]) {
        const refused = await view("input.bytes", {
          data: Buffer.from("unattached attempt\r").toString("base64"),
          ...args,
        });
        expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } });
      }
      expect(
        await view("send_input", { target: `s:${b.id}`, text: "mutator attempt" })
      ).toMatchObject({ ok: false, error: { code: "forbidden" } });

      type(a, "first pane only");
      keys(a, "Enter");
      await state(a, "AWAITING_INPUT", { turns_completed: 1 });
      expect(await row(b)).toMatchObject({
        state: "AWAITING_INPUT",
        turns_completed: 0,
        human_inputs: 0,
      });
      type(b, "second pane only");
      keys(b, "Enter");
      await state(b, "AWAITING_INPUT", { turns_completed: 1 });
      const first = await expectAnswer(a, "first pane only", 1);
      const second = await expectAnswer(b, "second pane only", 1);
      expect(first.output).not.toContain(typingAnswer("second pane only"));
      expect(second.output).not.toContain(typingAnswer("first pane only"));
    },
    TEST_TIMEOUT
  );

  test.each(["erase", "submit"] as const)(
    "a one-shot with a draft waits until the user can %s it",
    async (action) => {
      const s = await holdWithDraft();
      await expectAnswer(s, HOLD, 0);
      if (action === "erase") keys(s, ...Array.from(DRAFT, () => "BSpace"));
      else {
        keys(s, "Enter");
        await witness((r) => r.type === "user" && r.message?.content === DRAFT, "submitted draft");
      }
      const inputs = action === "erase" ? 0 : 1;
      await state(s, "COMPLETED", { turns_completed: inputs + 1, human_inputs: inputs });
      await expectAnswer(s, HOLD, inputs);
      if (action === "submit") await expectAnswer(s, DRAFT, 1);
    },
    TEST_TIMEOUT
  );

  test(
    "send_input waits behind an intact draft and delivers when the user empties the box",
    async () => {
      const s = await startInteractive();
      type(s, DRAFT);
      await screen(s, DRAFT);
      const sent = "prompt from send_input";
      expect(await call("send_input", { session_id: s.id, text: sent })).toMatchObject({
        success: true,
      });
      await state(s, "AWAITING_INPUT", {
        activity: WAITING_DRAFT,
        turns_completed: 0,
        human_inputs: 0,
      });
      await screen(s, DRAFT);
      const before = fakeRecord();
      expect(before?.draftClears).toBe(0);
      if (!before) throw new Error("Missing fake Claude Code process record");
      expect(transcript(before.id).filter((r) => r.type === "user")).toEqual([]);

      keys(s, ...Array.from(DRAFT, () => "BSpace"));
      await state(s, "AWAITING_INPUT", { turns_completed: 1 });
      await expectAnswer(s, sent, 0);
      expect(fakeRecord(before.path)?.draftClears).toBe(0);
    },
    TEST_TIMEOUT
  );

  test(
    "Escape interrupts a turn, a user prompt starts another, and cancel still works",
    async () => {
      const s = await startHeld();
      keys(s, "Escape");
      await state(s, "AWAITING_INPUT", { activity: "interrupted in the pane" });
      expect(await output(s)).toMatchObject({
        output: expect.stringContaining("TURN STARTED"),
        human_inputs: 0,
      });

      type(s, HOLD);
      keys(s, "Enter");
      await state(s, "RUNNING", { human_inputs: 1 });
      // Stop on a second interruption to verify cancel from the same waiting state.
      keys(s, "Escape");
      await state(s, "AWAITING_INPUT", { activity: "interrupted in the pane", human_inputs: 1 });
      expect(await call("cancel_session", { session_id: s.id })).toMatchObject({
        state: "CANCELLED",
        changed: true,
      });
      await state(s, "CANCELLED");
    },
    TEST_TIMEOUT
  );

  test.each([
    ["dequeue", "C-d"],
    ["remove", "C-r"],
    ["popAll", "C-p"],
  ] as const)(
    "a one-shot waits for the Claude Code queue to %s",
    async (operation, key) => {
      const s = await startHeld();
      const count = operation === "popAll" ? 2 : 1;
      for (let i = 0; i < count; i++) {
        type(s, `${QUEUED} ${i + 1}`);
        keys(s, "Enter");
        await screen(s, `Queued: ${QUEUED} ${i + 1}`);
      }
      keys(s, "C-g");
      await state(s, "AWAITING_INPUT", { turns_completed: 1 });
      keys(s, key);
      await witness(
        (r) => r.type === "queue-operation" && r.operation === operation,
        `queue operation ${operation}`
      );
      await state(s, "COMPLETED");
      const answer = await output(s);
      expect(answer.output).toContain(typingAnswer(HOLD));
      if (operation === "dequeue") {
        expect(answer.output).toContain(typingAnswer(`${QUEUED} 1`));
        expect(answer.human_inputs).toBe(1);
      } else {
        expect(answer.output).not.toContain(typingAnswer(`${QUEUED} 1`));
      }
    },
    TEST_TIMEOUT
  );

  test(
    "a human prompt opens a promptless session's first turn; a claudish prompt never counts",
    async () => {
      const s = await startInteractive();
      expect(await row(s)).toMatchObject({ turns_completed: 0, human_inputs: 0 });
      type(s, HOLD);
      keys(s, "Enter");
      await state(s, "RUNNING", { turns_completed: 0, human_inputs: 1 });
      keys(s, "C-g");
      await state(s, "AWAITING_INPUT", { turns_completed: 1, human_inputs: 1 });
      await expectAnswer(s, HOLD, 1);

      const caller = "follow-up from claudish";
      expect(await call("send_input", { session_id: s.id, text: caller })).toMatchObject({
        success: true,
      });
      await state(s, "AWAITING_INPUT", { turns_completed: 2, human_inputs: 1 });
      await expectAnswer(s, caller, 1);
    },
    TEST_TIMEOUT
  );

  test(
    "/clear ends the session with conversation_left and keeps only its original answer",
    async () => {
      const s = await startInteractive();
      const prompt = "answer before clear";
      type(s, prompt);
      keys(s, "Enter");
      await state(s, "AWAITING_INPUT", { turns_completed: 1 });
      const before = await waitFor(() => fakeRecord(), { what: "initial process session record" });
      type(s, "/clear");
      keys(s, "Enter");
      const switched = await waitFor(
        () => {
          const after = fakeRecord(before.path);
          return after && after.id !== before.id ? after : undefined;
        },
        { what: "same process record with a new conversation id" }
      );
      expect(JSON.stringify(transcript(switched.id))).toContain(OTHER_ANSWER);
      await state(s, "COMPLETED", { reason: "conversation_left" });
      expect((await expectAnswer(s, prompt, 1)).output).not.toContain(OTHER_ANSWER);
    },
    TEST_TIMEOUT
  );

  test(
    "closing the pane with a draft lets a one-shot finish with its answer",
    async () => {
      const s = await holdWithDraft();
      mux("kill-pane", "-t", paneOf(s));
      const done = await state(s, "COMPLETED", { human_inputs: 0 });
      expect(done.visible).toMatchObject({ status: "closed", pane_id: s.pane });
      await expectAnswer(s, HOLD, 0);
    },
    TEST_TIMEOUT
  );

  test(
    "a hidden draft-free one-shot completes without typing fields or activity",
    async () => {
      const prompt = "hidden one-shot prompt";
      const panes = mux("list-panes", "-F", "#{pane_id}");
      const s = await create(false, prompt);
      const done = await state(s, "COMPLETED", { turns_completed: 1, activity: null });
      const answer = await output(s);
      expect(done).not.toHaveProperty("human_inputs");
      expect(done).not.toHaveProperty("visible");
      expect(answer).not.toHaveProperty("human_inputs");
      expect(answer.output).toBe(typingAnswer(prompt));
      expect(mux("list-panes", "-F", "#{pane_id}")).toBe(panes);
    },
    TEST_TIMEOUT
  );

  test(
    "ordinary replies and records do not retain draft bytes or publish control sockets",
    async () => {
      const draft = "draft-only-visibility-marker";
      const s = await holdWithDraft(draft);
      const suppliedToken = "43".repeat(32);
      const badAttach = await view("pane.attach", {
        target: `s:${s.id}`,
        token: suppliedToken,
        cols: 100,
        rows: 35,
      });
      expect(badAttach).toMatchObject({ ok: false, error: { code: "forbidden" } });
      const listed = await view<ViewListResult>("list");
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error("Expected view list");
      const item = listed.result.items.find((i) => i.target === `s:${s.id}`);
      const readOnlyPath = item?.magmux?.view_socket;
      expect(readOnlyPath).toMatch(/\.view$/);
      const controlPath = readOnlyPath?.replace(/\.view$/, ".sock");
      if (!controlPath) throw new Error("Missing read-only socket path");

      const record = await waitFor(() => fakeRecord(), { what: "fake process session record" });
      const final = await expectAnswer(s, HOLD, 0);
      const recordDir = join(layout.sessionsDir, s.id);
      expect(entries(recordDir)).toContain("spawn.json");
      const publicRecords = entries(recordDir)
        .filter((name) => /\.(json|jsonl|txt|md)$/.test(name))
        .map((name) => readFileSync(join(recordDir, name), "utf8"));
      for (const value of [
        JSON.stringify(await row(s)),
        JSON.stringify(listed),
        JSON.stringify(badAttach),
        JSON.stringify(final),
        readFileSync(record.path, "utf8"),
        JSON.stringify(transcript(record.id)),
        api().stderrText,
        ...publicRecords,
      ]) {
        expect(value.includes(draft), "raw draft text must not leak").toBe(false);
        expect(
          value.includes(Buffer.from(draft).toString("base64")),
          "encoded draft must not leak"
        ).toBe(false);
        expect(value.includes(suppliedToken), "attach credential must not echo").toBe(false);
        expect(value.includes(controlPath), "control socket must not be published").toBe(false);
      }
    },
    TEST_TIMEOUT
  );
});
