/**
 * A `PaneSessionImpl` that is never started, against a small stand-in for Claude Code in its pane:
 * an input box, a panel, a dialog, a transcript on disk and the session record. claudish's gated
 * sends and the user's keys reach the same box, so a test sees whose text is where.
 *
 * The stand-in is honest about the box: a gated send into a box that holds text types nothing, a
 * ctrl-u empties it, and Enter submits what it holds as a prompt a person typed.
 */

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MagmuxReply } from "../magmux-client.js";
import { PaneSessionImpl, type PaneSessionOptions } from "../pane-session.js";
import type { ScreenState } from "../screen-model.js";
import type { SettledTurn } from "../types.js";

const COLS = 80;
const ROWS = 24;
const TICK_MS = 25;

type Json = Record<string, unknown>;

function screenOf(rows: string[], cursor: { x: number; y: number }): ScreenState {
  const lines = Array.from({ length: ROWS }, (_, y) => rows[y] ?? "");
  return {
    seq: 1,
    cols: COLS,
    rows: ROWS,
    cursor,
    lines,
    spans: lines.map(() => []),
    alt: true,
    changedAt: Date.now(),
    aboveBoxChangedAt: 0,
    boxChangedAt: Date.now(),
  };
}

/** The input box between its two rules, as Claude Code draws it. */
function boxScreen(text: string): ScreenState {
  const rows: string[] = [];
  const rule = "─".repeat(COLS);
  rows[14] = rule;
  rows[15] = text ? `❯\xa0${text}` : "❯";
  rows[16] = rule;
  rows[17] = "  ? for shortcuts";
  return screenOf(rows, { x: 2 + text.length, y: 15 });
}

function permissionScreen(): ScreenState {
  const rows: string[] = [];
  rows[12] = " Bash command";
  rows[14] = " Do you want to proceed?";
  rows[15] = " ❯ 1. Yes";
  rows[16] = "   2. No";
  return screenOf(rows, { x: 0, y: 15 });
}

function panelScreen(): ScreenState {
  const rows: string[] = [];
  rows[2] = " Settings";
  rows[22] = " Esc to cancel";
  return screenOf(rows, { x: 0, y: 3 });
}

export interface AttachedPaneOptions {
  prompt?: string;
  shape?: PaneSessionOptions["shape"];
  onBlocked?: PaneSessionOptions["onBlocked"];
  timings?: PaneSessionOptions["timings"];
}

export class AttachedPane {
  readonly session: PaneSessionImpl;
  readonly sends: Json[] = [];
  /** what the user's keys wrote, in order */
  typed = "";
  box = "";
  panel = false;
  dialog = false;
  /** false: the published view still says what it said before the last key */
  viewFollows = true;
  /** false: no new gate reading arrives */
  gateReads = true;
  /** holds a gated send open until it is called */
  release: (() => void) | null = null;
  holdSends = false;
  readonly turns: SettledTurn[] = [];
  readonly recorded: SettledTurn[] = [];
  private readonly root: string;
  private readonly transcript: string;
  private readonly sessionId = crypto.randomUUID();
  private readonly timer: ReturnType<typeof setInterval>;
  private published: Json | null = null;
  private messages = 0;
  private latest: { deadline: number } | null = null;

  constructor(o: AttachedPaneOptions = {}) {
    this.root = mkdtempSync("/tmp/atp-");
    this.transcript = join(this.root, "transcript.jsonl");
    writeFileSync(this.transcript, "");
    const dirs = { ctlDir: join(this.root, "ctl"), turnDir: join(this.root, "turns") };
    for (const d of [dirs.ctlDir, dirs.turnDir, join(this.root, "config", "sessions")])
      mkdirSync(d, { recursive: true });
    this.record(this.sessionId);
    this.session = new PaneSessionImpl(
      {
        kind: "s",
        label: "attached",
        callerFlags: [],
        spawnModel: "m",
        cwd: this.root,
        sessionUuid: this.sessionId,
        transcriptPath: this.transcript,
        slotEnv: {},
        shape: o.shape ?? "one-shot",
        ...(o.prompt ? { initialPrompt: o.prompt } : {}),
        // the prompt is typed as it is, so a record's text is the prompt's
        readAvailable: false,
        parentEnv: { HOME: this.root, CLAUDE_CONFIG_DIR: join(this.root, "config") },
        decide: (turn) => {
          this.turns.push(turn);
          return turn.shape === "one-shot" ? { state: "COMPLETED" } : "continue";
        },
        onBlocked: o.onBlocked ?? (() => "wait"),
        onTurnRecorded: (turn) => {
          this.recorded.push(turn);
        },
        visible: true,
        timings: {
          corroborationMs: 60,
          gateGraceMs: 2_500,
          pollDebounceMs: 0,
          pollBackstopMs: 0,
          ...o.timings,
        },
      },
      { paneId: "attached", sockPath: join(this.root, "m.sock"), root: this.root, ...dirs }
    );
    const any = this.inside;
    any.reapPromise = Promise.resolve();
    any.client = this.client();
    any.gateTrusted = true;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  // biome-ignore lint/suspicious/noExplicitAny: the parts a started session sets for itself
  private get inside(): any {
    return this.session;
  }

  /** Claude Code's box is up: the first prompt, when there is one, is delivered. */
  boot(): void {
    this.inside.step(() => this.inside.bootReady());
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.session.shutdownReap("test over");
    rmSync(this.root, { recursive: true, force: true });
  }

  attach(on = true): void {
    this.session.setPaneAttached(on);
  }

  type(text: string) {
    return this.session.humanInput(Buffer.from(text));
  }

  get state(): string {
    return this.session.snapshot().state;
  }

  get activity(): string | null {
    return this.session.snapshot().activity;
  }

  /** When the latest send gives up; still readable once it is over. */
  get deadline(): number {
    this.latest = this.inside.admission ?? this.latest;
    return this.latest?.deadline ?? 0;
  }

  /** How often claudish pressed ctrl-u. */
  get cleared(): number {
    return this.sends.filter((m) => ((m.keys as string[]) ?? []).includes("ctrl-u")).length;
  }

  get prompts(): string[] {
    return this.sends.filter((m) => typeof m.text === "string").map((m) => String(m.text));
  }

  async until(probe: () => boolean, what: string, ms = 8_000): Promise<void> {
    const end = Date.now() + ms;
    while (!probe()) {
      if (Date.now() > end)
        throw new Error(`${what} not seen: ${this.state} ${this.activity} box=${this.box}`);
      await Bun.sleep(10);
    }
  }

  /* what Claude Code writes */

  append(...records: Json[]): void {
    const at = new Date().toISOString();
    appendFileSync(
      this.transcript,
      records.map((r) => `${JSON.stringify({ timestamp: at, ...r })}\n`).join("")
    );
  }

  prompt(text: string): void {
    this.append({ type: "user", message: { content: text }, origin: { kind: "human" } });
  }

  answer(text: string): void {
    this.append({
      type: "assistant",
      message: {
        id: `m${++this.messages}`,
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      },
    });
  }

  tool(name: string): void {
    this.append({
      type: "assistant",
      message: {
        id: `m${++this.messages}`,
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `t${this.messages}`, name, input: {} }],
      },
    });
  }

  endTurn(): void {
    this.append({ type: "system", subtype: "turn_duration", durationMs: 10 });
  }

  interrupt(): void {
    this.append({
      type: "user",
      message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
    });
  }

  queue(operation: "enqueue" | "dequeue" | "remove" | "popAll"): void {
    this.append({ type: "queue-operation", operation, content: "later" });
  }

  /** The session record Claude Code keeps for its own process. */
  record(sessionId: string): void {
    writeFileSync(
      join(this.root, "config", "sessions", `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId, status: "idle" })
    );
  }

  private view(): Json {
    if (this.dialog)
      return { ready: false, reason: "dialog:permission", dialog: "permission", detail: null };
    if (this.panel) return { ready: false, reason: "no_input_box", dialog: null, detail: null };
    if (this.box) return { ready: false, reason: "box_not_empty", dialog: null, detail: null };
    return { ready: true, reason: null, dialog: null, detail: null };
  }

  private tick(): void {
    const any = this.inside;
    if (this.viewFollows || !this.published) this.published = this.view();
    if (this.gateReads) any.gate = { ...this.published, receivedAt: Date.now() };
    const drawn = this.dialog
      ? permissionScreen()
      : this.panel
        ? panelScreen()
        : boxScreen(this.box);
    if (any.screen.lines.join() !== drawn.lines.join()) any.screen = drawn;
    if (any.phase !== "BOOTING") any.step(() => any.evaluate());
  }

  private client() {
    return {
      isClosed: false,
      close() {},
      request: (message: Json) => this.request(message),
    };
  }

  private async request(message: Json): Promise<MagmuxReply> {
    if (message.type === "call" && message.op === "input") {
      this.keysIn(String((message.args as Json).text));
      return { ok: true, result: {} };
    }
    this.sends.push(message);
    if (message.noGate === true) {
      if (((message.keys as string[]) ?? []).includes("ctrl-u")) this.box = "";
      return { ok: true, result: {} };
    }
    if (this.holdSends)
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    if (this.box || this.panel || this.dialog) {
      const v = this.view();
      return { ok: false, code: "busy", reason: String(v.reason), error: "not ready" };
    }
    this.prompt(String(message.text));
    return { ok: true, result: { accept: "confirmed", evidence: "history", enter: true } };
  }

  private keysIn(text: string): void {
    this.typed += text;
    for (const c of text) {
      if (c === "\x15") this.box = "";
      else if (c === "\r") {
        if (this.box) this.prompt(this.box);
        this.box = "";
      } else this.box += c;
    }
  }
}
