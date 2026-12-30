// Boot dialog driving, explicit answers, and the boot deadline across a dialog wait.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { paneChangeKey } from "../view/change-key.js";
import type { GateInput } from "./input-gate.js";
import type { MagmuxReply } from "./magmux-client.js";
import { PaneSessionImpl, type PaneSessionOptions } from "./pane-session.js";
import { type MagmuxFrame, type ScreenState, emptyScreen } from "./screen-model.js";
import { dialogFieldsOf } from "./slot-row.js";
import { loadScreen } from "./test-helpers/fixtures.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  setSystemTime();
  for (const c of cleanups.splice(0).reverse()) await c();
});

const BOOT_TIMEOUT_MS = 90_000;
const BOOT_STATIC_MS = 5_000;
const TICK_MS = 250;
const TRUST_LABEL = "Yes, I trust this folder";
const MCP_OPTIONS = [
  "Use this MCP server",
  "Use this and all future MCP servers in this project",
  "Continue without using this MCP server",
];

type Message = Record<string, unknown>;
type RequestScript = (msg: Message) => MagmuxReply | undefined | Promise<MagmuxReply | undefined>;
type BootGate = Pick<GateInput, "reason" | "dialog">;
type BootInternals = {
  client: ReturnType<typeof fakeClient>["client"] | null;
  gateTrusted: boolean;
  gate: GateInput | null;
  trustedGen: number;
  lastFrameGen: number;
  trustedFramesFrom: number | null;
  screen: ScreenState;
  startedAtMs: number;
  reapPromise: Promise<void>;
  noteTrusted(gen: number): void;
  onFrame(frame: MagmuxFrame, gen: number): void;
  evalBoot(): void | Promise<void>;
  evaluate(): void;
};

const selectGate = { reason: "dialog:select", dialog: "select" } as const;
const trustGate = { reason: "dialog:trust", dialog: "trust" } as const;
const fakeSecret = "fake-pane-dialog-test-value";

const lostReply: MagmuxReply = { ok: false, code: "client_timeout", error: "no reply" };
const errorReply: MagmuxReply = { ok: false, code: "send_failed", error: "write failed" };

function fakeClient(onRequest?: RequestScript) {
  const requests: Message[] = [];
  const client = {
    isClosed: false,
    async request(msg: Message): Promise<MagmuxReply> {
      requests.push(msg);
      return (await onRequest?.(msg)) ?? { ok: true, result: {} };
    },
  };
  return { client, sends: () => requests.filter((msg) => msg.type === "send") };
}

function session(onRequest?: RequestScript, dialogAnswerable: boolean | null = true) {
  const root = mkdtempSync("/tmp/pbd-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, "config");
  const ctlDir = join(root, "launch-ctl000");
  const turnDir = join(root, "launch-turn00");
  for (const dir of [configDir, ctlDir, turnDir]) mkdirSync(dir);
  const transitions: Array<{ from: string; to: string }> = [];
  const opts: PaneSessionOptions = {
    kind: "s",
    label: "boot-dialog-test",
    callerFlags: [],
    spawnModel: "boot-dialog-test",
    cwd: root,
    sessionUuid: crypto.randomUUID(),
    transcriptPath: join(root, "transcript.jsonl"),
    slotEnv: {},
    shape: "interactive",
    readAvailable: true,
    parentEnv: { HOME: root, CLAUDE_CONFIG_DIR: configDir },
    decide: () => "continue",
    onBlocked: () => "wait",
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    onTransition: ({ from, to }) => transitions.push({ from, to }),
    ...(dialogAnswerable === null ? {} : { dialogAnswerable }),
  };
  const s = new PaneSessionImpl(opts, {
    paneId: "boot-dialog",
    sockPath: join(root, "m.sock"),
    root,
    ctlDir,
    turnDir,
  });
  const boot = s as unknown as BootInternals;
  const { client, sends } = fakeClient(onRequest);
  boot.client = client;
  boot.noteTrusted(1);
  boot.startedAtMs = Date.now();
  cleanups.push(async () => {
    boot.client = null;
    boot.reapPromise = Promise.resolve();
    await s.shutdownReap("boot dialog test cleanup");
  });
  return { s, boot, sends, transitions };
}

function refreshGate(boot: BootInternals, gate: BootGate, ready = false): void {
  boot.gate = { ...gate, ready, detail: null, receivedAt: Date.now() };
}

function showStaticScreen(boot: BootInternals, screen: ScreenState, gate: BootGate): void {
  drawScreen(boot, screen, gate, BOOT_STATIC_MS + 1_000);
}

function drawScreen(boot: BootInternals, screen: ScreenState, gate: BootGate, age = 0): void {
  refreshGate(boot, gate);
  const changedAt = Date.now() - age;
  boot.lastFrameGen = boot.trustedGen;
  boot.trustedFramesFrom ??= changedAt;
  boot.screen = { ...screen, spans: screen.spans ?? [], seq: boot.screen.seq + 1, changedAt };
}

function receiveFrame(boot: BootInternals, screen: ScreenState, gen: number): void {
  boot.onFrame(
    {
      key: true,
      rows: screen.rows,
      cols: screen.cols,
      cur: screen.cursor,
      alt: screen.alt,
      lines: screen.lines.map((t, y) => ({ y, t, r: screen.spans?.[y] })),
    },
    gen
  );
}

function freezeClock(): number {
  const start = Date.now();
  setSystemTime(start);
  return start;
}

async function evalBoot(boot: BootInternals): Promise<void> {
  await boot.evalBoot();
  // Let a key write with an immediately resolved fake reply settle.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function dialogOf(s: PaneSessionImpl): NonNullable<ReturnType<typeof s.snapshot>["dialog"]> {
  const dialog = s.snapshot().dialog;
  if (!dialog) throw new Error("Expected a waiting dialog");
  expect(typeof dialog.id).toBe("string");
  return dialog;
}

function highlightedTrust(path?: string): ScreenState {
  const screen = loadScreen("dialog-trust");
  if (path !== undefined) screen.lines[7] = path;
  screen.lines[16] = "   No, exit";
  screen.lines[17] = ` ❯ ${TRUST_LABEL}`;
  return screen;
}

describe("pane session boot dialogs", () => {
  test("requires an id after a dialog is republished under the same header", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    const previous = dialogOf(s);
    showStaticScreen(boot, highlightedTrust(" /workspace/changed"), trustGate);
    boot.evaluate();
    const current = dialogOf(s);
    expect(current.header).toBe(previous.header);
    expect(current.id).not.toBe(previous.id);

    const result: unknown = await Reflect.apply(s.answerDialog, s, [TRUST_LABEL]);

    expect({ result, keys: sends().map((msg) => msg.keys) }).toEqual({
      result: { ok: false, reason: "dialog_id_required", dialog: current },
      keys: [],
    });
  });

  for (const bound of [false, true]) {
    const connection = bound ? "bound without a current frame" : "not bound";

    test(`refuses a dialog answer while the replacement connection is ${connection}`, async () => {
      const { s, boot, sends } = session();
      const screen = highlightedTrust();
      showStaticScreen(boot, screen, trustGate);
      await evalBoot(boot);
      const { id } = dialogOf(s);
      const replacement = fakeClient();
      boot.client = replacement.client;
      boot.gateTrusted = false;
      boot.gate = null;
      const gen = boot.trustedGen + 1;
      if (bound) {
        boot.noteTrusted(gen);
        refreshGate(boot, trustGate);
      }

      const result = await s.answerDialog(TRUST_LABEL, id);

      expect({
        result,
        oldKeys: sends().map((msg) => msg.keys),
        newKeys: replacement.sends().map((msg) => msg.keys),
      }).toMatchObject({
        result: { ok: false, reason: "not_ready" },
        oldKeys: [],
        newKeys: [],
      });

      if (!bound) boot.noteTrusted(gen);
      refreshGate(boot, trustGate);
      receiveFrame(boot, screen, gen);
      expect(await s.answerDialog(TRUST_LABEL, id)).toEqual({ ok: true, chosen: TRUST_LABEL });
      expect(sends()).toEqual([]);
      expect(replacement.sends().map((msg) => msg.keys)).toEqual([["enter"]]);
    });

    test(`withholds safe Enter while the replacement connection is ${connection}`, async () => {
      const start = freezeClock();
      const { s, boot, sends } = session();
      const screen = loadScreen("dialog-autocompact");
      showStaticScreen(boot, screen, selectGate);
      const replacement = fakeClient();
      boot.client = replacement.client;
      boot.gateTrusted = false;
      boot.gate = null;
      const gen = boot.trustedGen + 1;
      if (bound) {
        boot.noteTrusted(gen);
        refreshGate(boot, selectGate);
      }

      await evalBoot(boot);

      expect({
        state: s.snapshot().state,
        oldKeys: sends().map((msg) => msg.keys),
        newKeys: replacement.sends().map((msg) => msg.keys),
      }).toEqual({ state: "STARTING", oldKeys: [], newKeys: [] });

      if (!bound) boot.noteTrusted(gen);
      receiveFrame(boot, screen, gen);
      setSystemTime(start + BOOT_STATIC_MS + TICK_MS);
      refreshGate(boot, selectGate);
      await evalBoot(boot);
      expect(replacement.sends().map((msg) => msg.keys)).toEqual([["enter"]]);
    });
  }

  for (const [name, reply] of [
    ["a lost", lostReply],
    ["an error", errorReply],
  ] as const) {
    test(`locks further answers after Enter gets ${name} reply`, async () => {
      let firstWrite = true;
      const { s, boot, sends } = session((msg) => {
        if (msg.type === "send" && firstWrite) {
          firstWrite = false;
          return reply;
        }
        return undefined;
      });
      showStaticScreen(boot, highlightedTrust(), trustGate);
      await evalBoot(boot);
      const { id } = dialogOf(s);

      const first = await s.answerDialog(TRUST_LABEL, id);
      const second = await s.answerDialog(TRUST_LABEL, id);

      expect({ first, second, keys: sends().map((msg) => msg.keys) }).toMatchObject({
        first: { ok: false, reason: "key_unconfirmed" },
        second: { ok: false, reason: "key_unconfirmed" },
        keys: [["enter"]],
      });

      showStaticScreen(boot, highlightedTrust(), trustGate);
      boot.evaluate();
      expect(await s.answerDialog(TRUST_LABEL, dialogOf(s).id)).toEqual({
        ok: true,
        chosen: TRUST_LABEL,
      });
      expect(sends().map((msg) => msg.keys)).toEqual([["enter"], ["enter"]]);
    });
  }

  test("does not retry a safe Enter with a lost reply on the same frame", async () => {
    const { boot, sends } = session((msg) => (msg.type === "send" ? lostReply : undefined));
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);

    await evalBoot(boot);
    await evalBoot(boot);

    expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
  });

  for (const answerable of [true, false]) {
    test(`ends the no-redraw wait at the static bound when dialogAnswerable is ${answerable}`, async () => {
      const start = freezeClock();
      const reply = Promise.withResolvers<undefined>();
      const { s, boot, sends } = session((msg) => {
        return msg.type === "send" ? reply.promise : undefined;
      }, answerable);
      const screen = loadScreen("dialog-autocompact");
      screen.lines[1] = `NOTICE_TOKEN=${fakeSecret}`;
      showStaticScreen(boot, screen, selectGate);

      try {
        await evalBoot(boot);
        setSystemTime(start + 2 * BOOT_STATIC_MS);
        refreshGate(boot, selectGate);
        await evalBoot(boot);
        expect(s.snapshot().state).toBe("STARTING");
        expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
      } finally {
        reply.resolve(undefined);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const ackAt = Date.now();
      setSystemTime(ackAt + BOOT_STATIC_MS - TICK_MS);
      refreshGate(boot, selectGate);
      await evalBoot(boot);
      expect(s.snapshot().state).toBe("STARTING");

      setSystemTime(ackAt + BOOT_STATIC_MS + TICK_MS);
      refreshGate(boot, selectGate);
      await evalBoot(boot);

      const snap = s.snapshot();
      expect(Date.now() - start).toBeLessThan(BOOT_TIMEOUT_MS);
      expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
      if (answerable) {
        expect(snap.state).toBe("AWAITING_DIALOG");
        expect(snap.dialog?.text).toContain("NOTICE_TOKEN=***REDACTED***");
        expect(await s.answerDialog("Apply (all models)", dialogOf(s).id)).toEqual({
          ok: true,
          chosen: "Apply (all models)",
        });
        expect(sends().map((msg) => msg.keys)).toEqual([["enter"], ["enter"]]);
      } else {
        expect({ state: snap.state, reason: snap.reason }).toEqual({
          state: "FAILED",
          reason: "first_run_dialog",
        });
        expect(snap.detail).toContain("NOTICE_TOKEN=***REDACTED***");
        expect(snap.detail).not.toContain(fakeSecret);
      }
    });
  }

  test("refuses the republished dialog id after a late redraw removes the dialog", async () => {
    const start = freezeClock();
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    const first = dialogOf(s);

    expect(await s.answerDialog(TRUST_LABEL, first.id)).toEqual({ ok: true, chosen: TRUST_LABEL });
    expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);

    setSystemTime(start + BOOT_STATIC_MS + TICK_MS);
    refreshGate(boot, trustGate);
    await evalBoot(boot);
    expect(s.snapshot().state).toBe("AWAITING_DIALOG");
    const republished = dialogOf(s);
    expect(republished.id).not.toBe(first.id);

    refreshGate(boot, { reason: "starting", dialog: null });
    receiveFrame(boot, loadScreen("repl-boot-placeholder"), boot.trustedGen);

    expect(await s.answerDialog(TRUST_LABEL, republished.id)).toEqual({
      ok: false,
      reason: "dialog_changed",
    });
    expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
  });

  test("keeps boot pending past the static bound until the trusted replacement draws", async () => {
    const start = freezeClock();
    const { s, boot, sends } = session(undefined, false);
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);
    await evalBoot(boot);
    expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
    expect(s.snapshot()).toMatchObject({
      state: "STARTING",
      dialogsDriven: [{ name: "autocompact_default" }],
    });

    setSystemTime(start + TICK_MS);
    const replacement = fakeClient();
    boot.client = replacement.client;
    boot.gateTrusted = false;
    boot.gate = null;
    const gen = boot.trustedGen + 1;
    boot.noteTrusted(gen);

    setSystemTime(start + BOOT_STATIC_MS + TICK_MS);
    const bootGate = { reason: "starting", dialog: null } as const;
    refreshGate(boot, bootGate);
    await evalBoot(boot);

    expect(s.snapshot()).toMatchObject({ state: "STARTING", reason: null });
    receiveFrame(boot, loadScreen("repl-boot-placeholder"), gen);
    refreshGate(boot, { reason: null, dialog: null }, true);
    boot.evaluate();

    expect(s.snapshot()).toMatchObject({ state: "AWAITING_INPUT", reason: null });
    expect(replacement.sends()).toEqual([]);
  });

  test("retains the same dialog across a brief unreadable frame without reporting it answered", async () => {
    const start = freezeClock();
    const { s, boot, sends, transitions } = session();
    const screen = highlightedTrust();
    showStaticScreen(boot, screen, trustGate);
    await evalBoot(boot);
    const { id } = dialogOf(s);

    receiveFrame(boot, emptyScreen(screen.cols, screen.rows), boot.trustedGen);
    const during = s.snapshot();
    setSystemTime(start + 750);
    refreshGate(boot, trustGate);
    receiveFrame(boot, screen, boot.trustedGen);
    const after = s.snapshot();

    const stateAndId = (snap: typeof during) => ({ state: snap.state, id: snap.dialog?.id });
    const waiting = { state: "AWAITING_DIALOG", id } as const;
    expect({
      during: stateAndId(during),
      after: stateAndId(after),
      transitions,
      keys: sends().map((msg) => msg.keys),
    }).toEqual({
      during: waiting,
      after: waiting,
      transitions: [],
      keys: [],
    });
  });

  test("leaves DIALOG when the unreadable frame stays static for five seconds", async () => {
    const start = freezeClock();
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    drawScreen(boot, emptyScreen(80, 24), trustGate);
    setSystemTime(start + BOOT_STATIC_MS);
    refreshGate(boot, trustGate);

    boot.evaluate();

    expect(s.snapshot()).toMatchObject({ state: "STARTING", dialog: null });
    expect(sends()).toEqual([]);
  });

  test("leaves DIALOG at once when the gate reports ready on a fresh unreadable frame", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    drawScreen(boot, emptyScreen(80, 24), trustGate);
    refreshGate(boot, { reason: null, dialog: null }, true);

    boot.evaluate();

    expect(s.snapshot()).toMatchObject({ phase: "IDLE", state: "AWAITING_INPUT", dialog: null });
    expect(sends()).toEqual([]);
  });

  test("rejects an old id when different raw text redacts to the same published text", async () => {
    const { s, boot, sends } = session();
    const otherSecret = `${fakeSecret}-different`;
    showStaticScreen(
      boot,
      highlightedTrust(` /workspace PANE_TEST_TOKEN=${fakeSecret}`),
      trustGate
    );
    await evalBoot(boot);
    const previous = dialogOf(s);

    showStaticScreen(
      boot,
      highlightedTrust(` /workspace PANE_TEST_TOKEN=${otherSecret}`),
      trustGate
    );
    boot.evaluate();
    const current = dialogOf(s);
    const published = dialogFieldsOf(s.snapshot()).dialog;
    const result = await s.answerDialog(TRUST_LABEL, previous.id);

    expect(previous.text).toContain("PANE_TEST_TOKEN=***REDACTED***");
    expect(current.text).toBe(previous.text);
    expect(published?.text).toBe(current.text);
    expect(published?.text).not.toContain(fakeSecret);
    expect({
      idChanged: current.id !== previous.id,
      result,
      keys: sends().map((msg) => msg.keys),
    }).toMatchObject({
      idChanged: true,
      result: { ok: false, reason: "dialog_changed", dialog: { id: current.id } },
      keys: [],
    });
  });

  test("redacts a safe dialog's driven header in the snapshot and slot row", async () => {
    const { s, boot, sends } = session();
    const screen = loadScreen("dialog-autocompact");
    screen.lines[0] = `Autocompact now defaults to 400k tokens NOTICE_TOKEN=${fakeSecret}`;
    showStaticScreen(boot, screen, selectGate);

    await evalBoot(boot);

    const snap = s.snapshot();
    const header = "Autocompact now defaults to 400k tokens NOTICE_TOKEN=***REDACTED***";
    expect({
      keys: sends().map((msg) => msg.keys),
      snapshotHeader: snap.dialogsDriven?.[0]?.header,
      slotHeader: dialogFieldsOf(snap).dialogs_driven?.[0]?.header,
    }).toEqual({ keys: [["enter"]], snapshotHeader: header, slotHeader: header });
  });

  test("changes the view key when only the waiting dialog id changes", async () => {
    const { s, boot } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    const before = s.snapshot();
    const after = { ...before, dialog: { ...dialogOf(s), id: "replacement-dialog" } };

    expect(paneChangeKey(after)).not.toBe(paneChangeKey(before));
  });

  test("fails boot_blocked if a safe Enter gets a write error and nobody can answer", async () => {
    const { s, boot, sends } = session(
      (msg) => (msg.type === "send" ? errorReply : undefined),
      false
    );
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);

    await evalBoot(boot);

    expect({
      state: s.snapshot().state,
      reason: s.snapshot().reason,
      keys: sends().map((msg) => msg.keys),
    }).toEqual({
      state: "FAILED",
      reason: "boot_blocked",
      keys: [["enter"]],
    });
  });

  test("returns not_selected if the highlight never reaches the option and no Enter is written", async () => {
    const start = freezeClock();
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-trust"), trustGate);
    await evalBoot(boot);

    const answer = s.answerDialog(TRUST_LABEL, dialogOf(s).id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    setSystemTime(start + BOOT_STATIC_MS);

    expect(await answer).toMatchObject({ ok: false, reason: "not_selected" });
    expect(sends().map((msg) => msg.keys)).toEqual([["down"]]);
  });

  test("presses Enter once for a safe header, then waits if the same dialog stays", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-autocompact"), {
      reason: "dialog:select",
      dialog: "select",
    });

    await evalBoot(boot);

    expect(s.snapshot().state).toBe("STARTING");
    expect(sends()).toEqual([expect.objectContaining({ type: "send", keys: ["enter"] })]);
    expect(s.snapshot()).toMatchObject({
      dialog: null,
      dialogsDriven: [
        {
          name: "autocompact_default",
          header: "Autocompact now defaults to 400k tokens",
          chosen: "Apply (all models)",
        },
      ],
    });

    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);
    await evalBoot(boot);
    expect(sends()).toHaveLength(1);
    expect(s.snapshot()).toMatchObject({
      phase: "DIALOG",
      state: "AWAITING_DIALOG",
      dialog: { header: "Autocompact now defaults to 400k tokens" },
    });
  });

  test("keys typed for the box are dropped when claudish answers a safe dialog", async () => {
    // a gate that names no dialog: only the screen shows it
    const { s, boot, sends } = session((msg) =>
      msg.type === "call" ? { ok: true, result: {} } : undefined
    );
    s.setPaneAttached(true);
    expect(await s.humanInput(Buffer.from("2\r"))).toEqual({ accepted: true });
    showStaticScreen(boot, loadScreen("dialog-autocompact"), { reason: "starting", dialog: null });
    expect(s.snapshot().paneKeys).toBeNull();

    await evalBoot(boot);

    expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
    expect(s.snapshot()).toMatchObject({ state: "STARTING", paneKeys: "dropped" });
  });

  test("keeps boot pending on the same frame after the safe Enter", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);
    await evalBoot(boot);

    await evalBoot(boot);

    expect({ state: s.snapshot().state, keys: sends().map((msg) => msg.keys) }).toEqual({
      state: "STARTING",
      keys: [["enter"]],
    });
  });

  test("does not judge a newer frame until it is static", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);
    await evalBoot(boot);

    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);
    boot.screen.changedAt = Date.now();
    await evalBoot(boot);

    expect({ state: s.snapshot().state, keys: sends().map((msg) => msg.keys) }).toEqual({
      state: "STARTING",
      keys: [["enter"]],
    });
  });

  test("does not send a second Enter while the first reply is pending", async () => {
    const reply = Promise.withResolvers<undefined>();
    const { s, boot, sends } = session((msg) => (msg.type === "send" ? reply.promise : undefined));
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);

    const first = boot.evalBoot();
    let second: void | Promise<void> = undefined;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sends().map((msg) => msg.keys)).toEqual([["enter"]]);
      const newer = loadScreen("dialog-autocompact");
      newer.lines[0] = "Autocompact now defaults to 500k tokens";
      showStaticScreen(boot, newer, selectGate);
      second = boot.evalBoot();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect({ state: s.snapshot().state, keys: sends().map((msg) => msg.keys) }).toEqual({
        state: "STARTING",
        keys: [["enter"]],
      });
    } finally {
      reply.resolve(undefined);
      await Promise.all([first, second]);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  });

  test("answers the highlighted option with Enter and keeps boot pending on the same frame", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-trust"), trustGate);
    await evalBoot(boot);

    expect(await s.answerDialog("No, exit", dialogOf(s).id)).toEqual({
      ok: true,
      chosen: "No, exit",
    });
    await evalBoot(boot);

    expect({ state: s.snapshot().state, keys: sends().map((msg) => msg.keys) }).toEqual({
      state: "STARTING",
      keys: [["enter"]],
    });
  });

  for (const answerable of [false, null] as const) {
    test(`fails a trust dialog when dialogAnswerable is ${answerable ?? "omitted"}`, async () => {
      const { s, boot, sends } = session(undefined, answerable);
      const screen = loadScreen("dialog-trust");
      screen.lines[7] = ` /workspace PANE_TEST_TOKEN=${fakeSecret}`;
      showStaticScreen(boot, screen, trustGate);

      await evalBoot(boot);

      const { state, reason, detail } = s.snapshot();
      expect({ state, reason }).toEqual({ state: "FAILED", reason: "first_run_dialog" });
      expect(detail).toContain("/workspace PANE_TEST_TOKEN=***REDACTED***");
      expect(detail).not.toContain(fakeSecret);
      expect(sends()).toEqual([]);
    });
  }

  test("still presses a safe default when dialogAnswerable is false", async () => {
    const { s, boot, sends } = session(undefined, false);
    showStaticScreen(boot, loadScreen("dialog-autocompact"), selectGate);

    await evalBoot(boot);

    expect({ state: s.snapshot().state, keys: sends().map((msg) => msg.keys) }).toEqual({
      state: "STARTING",
      keys: [["enter"]],
    });
  });

  for (const surface of ["snapshot", "slot row"] as const) {
    test(`redacts dialog header, text and options on the ${surface}`, async () => {
      const { s, boot } = session();
      const screen = loadScreen("dialog-trust");
      screen.lines[5] = ` Accessing workspace: HEADER_TOKEN=${fakeSecret}`;
      screen.lines[7] = ` /workspace BODY_TOKEN=${fakeSecret}`;
      screen.lines[17] = `   Yes, I trust this folder OPTION_TOKEN=${fakeSecret}`;
      showStaticScreen(boot, screen, trustGate);

      await evalBoot(boot);

      const snap = s.snapshot();
      const dialog = surface === "snapshot" ? snap.dialog : dialogFieldsOf(snap).dialog;
      expect(dialog?.header).toBe("Accessing workspace: HEADER_TOKEN=***REDACTED***");
      expect(dialog?.text).toContain("/workspace BODY_TOKEN=***REDACTED***");
      expect(dialog?.options).toEqual([
        "No, exit",
        "Yes, I trust this folder OPTION_TOKEN=***REDACTED***",
      ]);
      expect(JSON.stringify(dialog)).not.toContain(fakeSecret);
    });
  }

  test("publishes a new dialog id when the workspace path changes", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    const oldId = dialogOf(s).id;

    showStaticScreen(boot, highlightedTrust(" /workspace/changed"), trustGate);
    boot.evaluate();

    const snap = s.snapshot();
    const newId = dialogOf(s).id;
    expect(snap.state).toBe("AWAITING_DIALOG");
    expect(snap.dialog?.text).toContain("/workspace/changed");
    expect(typeof oldId).toBe("string");
    expect(typeof newId).toBe("string");
    expect(newId).not.toBe(oldId);
    expect(dialogFieldsOf(snap).dialog).toMatchObject({ id: newId });
    expect(await s.answerDialog(TRUST_LABEL, oldId)).toMatchObject({
      ok: false,
      reason: "dialog_changed",
      dialog: { id: newId },
    });
    expect(sends()).toEqual([]);
  });

  test("refuses to write a key when the path changed before the next evaluation", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, highlightedTrust(), trustGate);
    await evalBoot(boot);
    showStaticScreen(boot, highlightedTrust(" /workspace/changed"), trustGate);

    const result = await s.answerDialog(TRUST_LABEL, dialogOf(s).id);

    expect({ result, keys: sends().map((msg) => msg.keys) }).toMatchObject({
      result: {
        ok: false,
        reason: "dialog_changed",
        dialog: { text: expect.stringContaining("/workspace/changed") },
      },
      keys: [],
    });
  });

  test("refuses to write any key when the dialog disappears before the answer", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-trust"), trustGate);
    await evalBoot(boot);
    showStaticScreen(boot, emptyScreen(80, 24), trustGate);

    const result = await s.answerDialog(TRUST_LABEL, dialogOf(s).id);

    expect({ ...result, keys: sends().map((msg) => msg.keys) }).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^(dialog_changed|no_dialog)$/),
      keys: [],
    });
  });

  test("proxies a Press Enter to continue dialog and answers it with one Enter", async () => {
    const { s, boot, sends } = session();
    const screen = emptyScreen(80, 24);
    screen.lines[0] = "Configuration notice";
    screen.lines[2] = "Press Enter to continue";
    showStaticScreen(boot, screen, selectGate);

    await evalBoot(boot);

    expect(s.snapshot()).toMatchObject({
      state: "AWAITING_DIALOG",
      dialog: { header: "Configuration notice", options: ["Enter"], defaultIndex: 0 },
    });
    expect(sends()).toEqual([]);
    expect(await s.answerDialog("Enter", dialogOf(s).id)).toEqual({ ok: true, chosen: "Enter" });
    expect(sends()).toEqual([expect.objectContaining({ type: "send", keys: ["enter"] })]);
    expect(s.snapshot().state).toBe("STARTING");
  });

  test("waits for the requested trust choice to be drawn before Enter and restarts boot", async () => {
    const downSent = Promise.withResolvers<void>();
    const { s, boot, sends } = session((msg) => {
      if (msg.type === "send" && Array.isArray(msg.keys) && msg.keys.includes("down")) {
        downSent.resolve();
      }
      return undefined;
    });
    showStaticScreen(boot, loadScreen("dialog-trust"), { reason: "dialog:trust", dialog: "trust" });
    await evalBoot(boot);

    expect(s.snapshot().state).toBe("AWAITING_DIALOG");
    expect(s.snapshot()).toMatchObject({ dialog: { options: ["No, exit", TRUST_LABEL] } });
    expect(sends()).toEqual([]);

    boot.startedAtMs = Date.now() - BOOT_TIMEOUT_MS;
    const answer = s.answerDialog(TRUST_LABEL, dialogOf(s).id);
    await Promise.race([downSent.promise, answer]);
    // Withhold the new frame across one selection poll.
    await Promise.race([Bun.sleep(125), answer]);
    expect(sends()).toEqual([expect.objectContaining({ type: "send", keys: ["down"] })]);

    const before = boot.screen;
    boot.screen = {
      ...before,
      seq: before.seq + 1,
      changedAt: Date.now(),
      lines: before.lines.map((row) => {
        if (row.trim() === "❯ No, exit") return "   No, exit";
        if (row.trim() === TRUST_LABEL) return ` ❯ ${TRUST_LABEL}`;
        return row;
      }),
    };

    expect(await answer).toEqual({ ok: true, chosen: TRUST_LABEL });
    expect(sends()).toEqual([
      expect.objectContaining({ type: "send", keys: ["down"] }),
      expect.objectContaining({ type: "send", keys: ["enter"] }),
    ]);
    expect(s.snapshot()).toMatchObject({ phase: "BOOTING", state: "STARTING", dialog: null });

    // The gate still says trust. Only the screen redraw and restarted clock keep boot pending.
    await evalBoot(boot);
    expect(s.snapshot()).toMatchObject({ state: "STARTING", reason: null });
  });

  test("proxies a kindless MCP server choice and refuses unknown labels without writing keys", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-unnamed-mcp-server"), {
      reason: "starting",
      dialog: null,
    });
    await evalBoot(boot);

    expect(s.snapshot().state).toBe("AWAITING_DIALOG");
    expect(sends()).toEqual([]);
    expect(await s.answerDialog("nope", dialogOf(s).id)).toEqual({
      ok: false,
      reason: "unknown_option",
      options: MCP_OPTIONS,
    });
    expect(sends()).toEqual([]);
  });

  test("keeps waiting for a dialog answer after the boot deadline", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(boot, loadScreen("dialog-trust"), { reason: "dialog:trust", dialog: "trust" });
    await evalBoot(boot);
    expect(s.snapshot().state).toBe("AWAITING_DIALOG");

    boot.startedAtMs = Date.now() - 10 * 60_000;
    boot.evaluate();

    expect(s.snapshot()).toMatchObject({ state: "AWAITING_DIALOG", endedAt: null });
    expect(sends()).toEqual([]);
  });

  test("still fails a static vim_mode screen as boot_blocked", async () => {
    const { s, boot, sends } = session();
    showStaticScreen(
      boot,
      { ...emptyScreen(80, 24), lines: ["-- INSERT --"] },
      { reason: "vim_mode", dialog: null }
    );
    await evalBoot(boot);

    expect(s.snapshot()).toMatchObject({ state: "FAILED", reason: "boot_blocked" });
    expect(sends()).toEqual([]);
  });

  test("refuses to answer when the session is not waiting on a dialog", async () => {
    const { s, sends } = session();

    expect(await s.answerDialog(TRUST_LABEL, "no-active-dialog")).toEqual({
      ok: false,
      reason: "no_dialog",
    });
    expect(sends()).toEqual([]);
  });
});
