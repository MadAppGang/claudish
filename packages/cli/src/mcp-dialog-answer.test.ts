// The two ways an MCP caller answers a boot dialog: send_input {option} and team mode "answer".
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as prehydrate from "./auth/credentials/prehydrate.js";
import * as hooks from "./hooks/index.js";
import { enabledToolDefinitions, resolveToolGroups } from "./mcp-server.js";
import { SessionManager } from "./mcp-session/session-manager.js";
import { type ContractError, ContractErrorException } from "./pane/contract.js";
import * as pane from "./pane/index.js";
import { teamCommand } from "./team-cli.js";
import {
  resetTeamRegistryForTests,
  setupSession,
  shutdownAllTeamRuns,
} from "./team-orchestrator.js";
import { restoreEnv, useBlackboxEnv } from "./test-helpers/blackbox-env.js";
import {
  MCP_START_HOOK_MS,
  McpServer,
  paneOrphans,
  serverEnv,
} from "./test-helpers/contract-mcp.js";
import { type TempLayout, makeTempLayout } from "./test-helpers/contract-records.js";
import { finishStrictMcpTest } from "./test-helpers/strict-mcp.js";

useBlackboxEnv();

describe("dialog answers: argument checks without a pane", () => {
  let layout: TempLayout;
  let server: McpServer;

  beforeEach(async () => {
    layout = makeTempLayout("dlganswer");
    server = await McpServer.start({ env: serverEnv(layout), cwd: layout.cwd });
  }, MCP_START_HOOK_MS);

  afterEach(async () => {
    await finishStrictMcpTest({
      close: async () => server?.close(),
      orphans: () => paneOrphans(layout),
      cleanup: () => layout.cleanup(),
    });
  });

  const refused: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
    {
      name: "send_input with both text and option",
      tool: "send_input",
      args: { session_id: "missing", text: "hi", option: "Yes", dialog_id: "dialog" },
    },
    {
      name: "send_input with neither text nor option",
      tool: "send_input",
      args: { session_id: "missing" },
    },
    {
      name: "team answer without a slot",
      tool: "team",
      args: { mode: "answer", option: "Yes", dialog_id: "dialog" },
    },
    {
      name: "team answer without an option",
      tool: "team",
      args: { mode: "answer", slot: "01", dialog_id: "dialog" },
    },
  ];
  for (const { name, tool, args } of refused) {
    test(`${name} answers invalid_args`, async () => {
      const result = await server.callTool(tool, {
        ...args,
        ...(tool === "team" ? { path: join(layout.cwd, "no-run") } : {}),
      });
      expect((result.json as unknown as ContractError)?.error?.code).toBe("invalid_args");
    });
  }

  test("send_input option on an unknown session answers unknown_session", async () => {
    const result = await server.callTool("send_input", {
      session_id: "missing",
      option: "Yes",
      dialog_id: "dialog",
    });
    expect(result.json).toMatchObject({ success: false, reason: "unknown_session", state: null });
  });

  test("team answer on a path with no run answers unknown_run", async () => {
    const result = await server.callTool("team", {
      mode: "answer",
      slot: "01",
      option: "Yes",
      dialog_id: "dialog",
      path: join(layout.cwd, "no-run"),
    });
    expect((result.json as unknown as ContractError)?.error?.code).toBe("unknown_run");
  });
});

const choice = "Continue";
const currentDialog = {
  id: "current-dialog",
  header: "Choose an option",
  text: "Choose an option\n❯ Continue",
  options: [choice],
  defaultIndex: 0,
};

function fakePane(
  opts: pane.PaneSessionOptions,
  completeOnStart: boolean,
  onAnswer: (label: string, id: string | undefined) => void
): pane.PaneSession {
  const done = Promise.withResolvers<void>();
  let snap: pane.PaneSnapshot = {
    paneId: opts.sessionUuid,
    phase: "DIALOG",
    state: "AWAITING_DIALOG",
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
    dialog: currentDialog,
  };

  function finish(state: "COMPLETED" | "CANCELLED"): void {
    if (snap.endedAt) return;
    const from = snap.state;
    const at = new Date().toISOString();
    snap = {
      ...snap,
      phase: state,
      state,
      endedAt: at,
      dialog: null,
      reason: state === "CANCELLED" ? "cancelled" : null,
      turnsCompleted: state === "COMPLETED" ? 1 : 0,
    };
    try {
      opts.onTransition?.({ from, to: state, at, snap });
    } finally {
      done.resolve();
    }
  }

  // The manager and orchestrator store the pane before its completion callback.
  if (completeOnStart) setImmediate(() => finish("COMPLETED"));

  const session = {
    paneId: snap.paneId,
    snapshot: () => snap,
    ready: Promise.resolve(),
    terminal: done.promise,
    reaped: () => done.promise,
    turnAnswer: () => (snap.state === "COMPLETED" ? "A test response" : ""),
    assistantMessageIds: () => [],
    capture: () => ({ lines: [] }),
    cancel: () => finish("CANCELLED"),
    async answerDialog(label: string, dialogId?: string) {
      onAnswer(label, dialogId);
      if (snap.state !== "AWAITING_DIALOG") return { ok: false, reason: "no_dialog" } as const;
      if (dialogId !== undefined && dialogId !== currentDialog.id)
        return { ok: false, reason: "dialog_changed", dialog: currentDialog } as const;
      if (label !== choice) return { ok: false, reason: "unknown_option" } as const;
      snap = { ...snap, phase: "BOOTING", state: "STARTING", dialog: null };
      return { ok: true, chosen: label } as const;
    },
  };
  return session as unknown as pane.PaneSession;
}

describe("dialog answers and launch options through registered tool handlers", () => {
  let manager: SessionManager;
  let layout: TempLayout;
  let runRoot: string;
  let completeOnStart: boolean;
  let launches: Array<pane.PaneSessionOptions & { dialogAnswerable?: boolean }>;
  let answerAttempts: Array<{ label: string; id: string | undefined }>;
  const cleanup: Array<() => void> = [];

  beforeEach(() => {
    layout = makeTempLayout("fake-dialog");
    const scratch = join(process.cwd(), "ai-docs", "sessions");
    mkdirSync(scratch, { recursive: true });
    runRoot = mkdtempSync(join(scratch, "dialog-answer-"));
    const isolate: Record<string, string | undefined> = {
      CLAUDE_CONFIG_DIR: layout.configDir,
      CLAUDISH_PANE_ROOT: join(layout.root, "panes"),
      CLAUDISH_DISABLE_BUNDLED_LIST: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      CLAUDISH_PANE_CHILD: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
    };
    for (const [key, value] of Object.entries(isolate)) {
      const previous = process.env[key];
      cleanup.push(() => restoreEnv(key, previous));
      restoreEnv(key, value);
    }
    manager = new SessionManager({
      sessionsDir: layout.sessionsDir,
      hostPid: 1,
      parentEnv: { ...process.env, HOME: layout.home },
      hookEngine: async () => null,
    });
    launches = [];
    answerAttempts = [];
    completeOnStart = false;

    const stubs = [
      spyOn(pane, "assertMagmuxAvailable").mockResolvedValue({ binary: "fake", version: "fake" }),
      spyOn(pane, "reservePanes").mockImplementation(() => {}),
      spyOn(pane, "installPaneShutdownHooks").mockImplementation(() => {}),
      spyOn(prehydrate, "prehydrateCredentialsForSpawn").mockResolvedValue({ pinned: new Map() }),
      spyOn(hooks, "loadHooksOnce").mockRejectedValue(new Error("hooks disabled for this test")),
      spyOn(pane, "startPaneSession").mockImplementation(async (opts) => {
        launches.push(opts);
        return fakePane(opts, completeOnStart, (label, id) => answerAttempts.push({ label, id }));
      }),
    ];
    for (const stub of stubs) cleanup.push(() => stub.mockRestore());
  });

  afterEach(async () => {
    try {
      await manager.shutdownAll();
      await shutdownAllTeamRuns();
    } finally {
      resetTeamRegistryForTests();
      for (const restore of cleanup.splice(0).reverse()) restore();
      rmSync(runRoot, { recursive: true, force: true });
      layout.cleanup();
    }
  });

  async function invoke(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ json: Record<string, unknown>; isError: boolean }> {
    const tool = enabledToolDefinitions(manager, false, resolveToolGroups("all")).find(
      (entry) => entry.name === name
    );
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    try {
      const result = await tool.handler(args, {
        reportProgress: () => {},
        signal: new AbortController().signal,
      });
      const text = result.content.find((part) => part.type === "text")?.text;
      if (typeof text !== "string") throw new Error(`${name}: ${text}`);
      return { json: JSON.parse(text) as Record<string, unknown>, isError: !!result.isError };
    } catch (e) {
      if (!(e instanceof ContractErrorException)) throw e;
      return { json: { ...e.toContractError() }, isError: true };
    }
  }

  async function call(name: string, args: Record<string, unknown>) {
    const { json, isError } = await invoke(name, args);
    if (isError) throw new Error(`${name}: ${JSON.stringify(json)}`);
    return json;
  }

  async function openSession(): Promise<string> {
    const opened = await call("create_session", {
      model: "haiku",
      work_dir: layout.cwd,
      setup_from: null,
    });
    const id = opened.session_id;
    expect(opened.state).toBe("AWAITING_DIALOG");
    if (typeof id !== "string" || id.length === 0)
      throw new Error("create_session did not return a session id");
    return id;
  }

  async function openTeam(): Promise<{ path: string; slot: string }> {
    const path = join(runRoot, "team");
    const opened = await call("team", {
      mode: "run",
      path,
      models: ["haiku"],
      input: "Give a test response",
    });
    const slot = (opened.slots as Record<string, unknown> | undefined)?.haiku;
    expect(opened).toMatchObject({
      started: true,
      run: { slots: [{ state: "AWAITING_DIALOG" }] },
    });
    if (typeof slot !== "string" || slot.length === 0)
      throw new Error("team run did not return a slot id");
    return { path, slot };
  }

  test("send_input chooses an option on a waiting session", async () => {
    const session_id = await openSession();

    expect(
      await call("send_input", { session_id, option: choice, dialog_id: currentDialog.id })
    ).toMatchObject({
      success: true,
      chosen: choice,
      state: "STARTING",
    });
  });

  test("team answer chooses an option on a waiting slot", async () => {
    const address = await openTeam();

    expect(
      await call("team", {
        mode: "answer",
        ...address,
        option: choice,
        dialog_id: currentDialog.id,
      })
    ).toMatchObject({
      ok: true,
      chosen: choice,
      ...address,
    });
  });

  test("send_input requires dialog_id before asking the pane to answer", async () => {
    const session_id = await openSession();

    const result = await invoke("send_input", { session_id, option: choice });

    expect({ ...result, answerAttempts }).toMatchObject({
      isError: true,
      json: { error: { code: "invalid_args", message: expect.stringContaining("dialog_id") } },
      answerAttempts: [],
    });
  });

  test("team answer requires dialog_id before asking the slot to answer", async () => {
    const address = await openTeam();

    const result = await invoke("team", { mode: "answer", ...address, option: choice });

    expect({ ...result, answerAttempts }).toMatchObject({
      isError: true,
      json: { error: { code: "invalid_args", message: expect.stringContaining("dialog_id") } },
      answerAttempts: [],
    });
  });

  test("team answer records the selected option in the slot's records", async () => {
    const address = await openTeam();

    expect(
      await call("team", {
        mode: "answer",
        ...address,
        option: choice,
        dialog_id: currentDialog.id,
      })
    ).toMatchObject({ ok: true, chosen: choice });
    const answers = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: address.path })].flatMap(
      (file) => {
        const namesSlot = file.split(/[/._-]/).includes(address.slot);
        return readFileSync(join(address.path, file), "utf8")
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line))
          .filter(
            (record) =>
              record.type === "dialog" &&
              record.action === "answered" &&
              (namesSlot || record.slot === address.slot)
          );
      }
    );

    expect(answers).toEqual([
      expect.objectContaining({
        type: "dialog",
        action: "answered",
        header: currentDialog.header,
        chosen: choice,
        at: expect.any(String),
      }),
    ]);
  });

  test("send_input forwards the caller's stale dialog id", async () => {
    const session_id = await openSession();

    expect(
      await call("send_input", { session_id, option: choice, dialog_id: "old-dialog" })
    ).toMatchObject({ success: false, reason: "dialog_changed", state: "AWAITING_DIALOG" });
  });

  test("team answer forwards the caller's stale dialog id", async () => {
    const address = await openTeam();

    expect(
      await call("team", { mode: "answer", ...address, option: choice, dialog_id: "old-dialog" })
    ).toMatchObject({ ok: false, reason: "dialog_changed", dialog: { id: currentDialog.id } });
  });

  test("create_session enables dialog answers at the pane launch", async () => {
    await openSession();

    expect(launches.map((opts) => opts.dialogAnswerable)).toEqual([true]);
  });

  test("MCP team run enables dialog answers at the pane launch", async () => {
    await openTeam();

    expect(launches.map((opts) => opts.dialogAnswerable)).toEqual([true]);
  });

  test("MCP team run-and-judge disables dialog answers for every pane", async () => {
    completeOnStart = true;

    await call("team", {
      mode: "run-and-judge",
      path: join(runRoot, "pipeline"),
      models: ["haiku", "sonnet"],
      judges: ["haiku"],
      input: "Give a test response",
    });

    expect(launches.map((opts) => opts.dialogAnswerable)).toEqual([false, false, false]);
  });

  test("MCP team judge disables dialog answers at the pane launch", async () => {
    completeOnStart = true;
    const path = join(runRoot, "judged");
    setupSession(path, ["haiku", "sonnet"], "Give a test response");
    writeFileSync(join(path, "response-01.md"), "First response");
    writeFileSync(join(path, "response-02.md"), "Second response");

    await call("team", { mode: "judge", path, judges: ["haiku"] });

    expect(launches.map((opts) => opts.dialogAnswerable)).toEqual([false]);
  });

  test("CLI team run disables dialog answers at the pane launch", async () => {
    completeOnStart = true;
    const quiet = spyOn(console, "log").mockImplementation(() => {});
    try {
      await teamCommand([
        "run",
        "--path",
        join(runRoot, "cli"),
        "--models",
        "haiku",
        "--input",
        "Give a test response",
      ]);
    } finally {
      quiet.mockRestore();
    }

    expect(launches.map((opts) => opts.dialogAnswerable)).toEqual([false]);
  });
});
