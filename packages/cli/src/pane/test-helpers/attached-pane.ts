/**
 * A `PaneSessionImpl` that is never started, against a small stand-in for Claude Code in its pane:
 * an input box, a panel, a dialog, a transcript on disk and the session record. claudish's gated
 * sends and the user's keys reach the same box, so a test sees whose text is where. What the gate and
 * the session record say about a panel, a question and a permission dialog is what Claude Code 2.1.358
 * and magmux were measured to say.
 *
 * The stand-in is honest about the box: a gated send into a box that holds text types nothing, a
 * ctrl-u empties it, and Enter submits what it holds as a prompt a person typed. Escape before the
 * model's first word takes the prompt back into an empty box and writes no record; with text in the
 * box, or once the model spoke, it writes the interrupt marker.
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
function boxScreen(text: string, menu: readonly string[] = []): ScreenState {
  const rows: string[] = Array(14 - menu.length)
    .fill("")
    .concat(menu);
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

/** A dialog neither magmux nor claudish has a name for, over the box. */
function unnamedScreen(): ScreenState {
  const rows: string[] = [];
  rows[13] = "─".repeat(COLS);
  rows[14] = " Install this LSP plugin?";
  rows[16] = " ❯ 1. Yes, install it";
  rows[17] = "   2. No, not now";
  return screenOf(rows, { x: 1, y: 16 });
}

function panelScreen(footer: string): ScreenState {
  const rows: string[] = [];
  rows[2] = " Settings";
  rows[22] = ` ${footer}`;
  return screenOf(rows, { x: 0, y: 3 });
}

export interface AttachedPaneOptions {
  prompt?: string;
  shape?: PaneSessionOptions["shape"];
  onBlocked?: PaneSessionOptions["onBlocked"];
  timings?: PaneSessionOptions["timings"];
  /** true: the prompt is delivered as a task file the model has to read */
  readAvailable?: boolean;
}

export class AttachedPane {
  readonly session: PaneSessionImpl;
  readonly sends: Json[] = [];
  /** what the user's keys wrote, in order */
  typed = "";
  /** what an Enter of claudish's own, sent apart from its text, submitted */
  readonly entered: string[] = [];
  /** the commands the user ran with their own Enter; each opened its panel and left no record */
  readonly ran: string[] = [];
  box = "";
  /** the open `/` menu's rows over a command in the box; the one with `❯` is highlighted */
  menu: string[] = [];
  /** a panel the user opened (`/config`, `/model`, `/help`, the list of `/resume`) */
  panel = false;
  /** the open panel's footers; each Escape takes one, and the last one closes the panel */
  footers = ["Esc to cancel"];
  /** what the gate says over a panel */
  panelGate: "dialog:question" | "dialog:select" | "no_input_box" = "dialog:question";
  /** false: the session record says nothing about an open panel */
  panelRecorded = true;
  /** runs once a command of claudish's is typed into the box, before its Enter */
  onCommandTyped: (() => void) | null = null;
  /** a question a tool of the running turn asks */
  question = false;
  /** a permission dialog of the running turn */
  dialog = false;
  /** a dialog of Claude Code's own that the gate reads as `no_input_box` */
  unnamed = false;
  /** the box is not drawn where the cursor is, whatever the gate says */
  boxHidden = false;
  /** runs right after the user's keys `text` were written */
  onKeys: ((text: string) => void) | null = null;
  /** a background shell of an earlier turn still runs */
  shell = false;
  /** false: the published view still says what it said before the last key */
  viewFollows = true;
  /** false: no new gate reading arrives */
  gateReads = true;
  /** the gate's answer when it says nothing about the box, whatever Claude Code shows */
  gateReason: "terminal_not_ready" | "no_input_box" | null = null;
  /** true: Claude Code's session record is not there */
  recordGone = false;
  /** false: no new frame arrives, so the screen claudish has trails the pane */
  frameFollows = true;
  /** true: magmux answers nothing to the user's keys, which may still land later */
  losesKeys = false;
  /** the user's keys reach the pane only once this is done */
  keysAfter: Promise<void> | null = null;
  /** what Claude Code draws of claudish's text instead of it; magmux then withholds the Enter */
  drawsInstead: string | null = null;
  /** holds a gated send open until it is called */
  release: (() => void) | null = null;
  holdSends = false;
  readonly turns: SettledTurn[] = [];
  readonly recorded: SettledTurn[] = [];
  private readonly root: string;
  private readonly transcript: string;
  private readonly sessionId = crypto.randomUUID();
  /** the conversation Claude Code is in: this session's until the user leaves it */
  private conversation = this.sessionId;
  private recordText = "";
  private statusText = "";
  private statusAt = 0;
  /** the model works on a prompt */
  private busy = false;
  /** the prompt being worked on, until the model's first word */
  private unanswered: { text: string; parent: string | null } | null = null;
  /** the record the next one follows */
  private leaf: string | null = null;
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
    this.record();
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
        // by default the prompt is typed as it is, so a record's text is the prompt's
        readAvailable: o.readAvailable ?? false,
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

  /** A frame came while Claude Code still starts: the session looks at its pane again. */
  look(): void {
    this.inside.step(() => {});
  }

  /** Claude Code never took the first prompt. */
  refuseFirst(): void {
    this.inside.step(() => this.inside.admitExpired(this.inside.admission));
  }

  /** A boot dialog waits for the user's answer. */
  bootDialog(): void {
    this.inside.step(() => this.inside.fire("boot_dialog_wait"));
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

  /** How often claudish pressed Escape. */
  get escapes(): number {
    return this.sends.filter((m) => ((m.keys as string[]) ?? []).includes("escape")).length;
  }

  /** The time of claudish's send is over. */
  spendDeadline(): void {
    this.inside.admission.deadline = Date.now();
  }

  /** claudish's send has `ms` left. */
  leaveTime(ms: number): void {
    this.inside.admission.deadline = Date.now() + ms;
  }

  /** Another panel took the open one's place: Claude Code's record waits since now. */
  replacePanel(): void {
    this.statusText = "";
    this.record();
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
    const timestamp = new Date().toISOString();
    for (const r of records) {
      const uuid = crypto.randomUUID();
      const line = { timestamp, uuid, parentUuid: this.leaf, ...r };
      appendFileSync(this.transcript, `${JSON.stringify(line)}\n`);
      this.leaf = uuid;
    }
  }

  prompt(text: string): void {
    this.unanswered = { text, parent: this.leaf };
    this.work(true);
    this.append({ type: "user", message: { content: text }, origin: { kind: "human" } });
  }

  /** Claude Code stops before the model's first word: the prompt is in the box again. */
  withdraw(): void {
    if (!this.unanswered) throw new Error("no prompt to withdraw");
    this.box = this.unanswered.text;
    this.leaf = this.unanswered.parent;
    this.unanswered = null;
    this.work(false);
  }

  private work(busy: boolean): void {
    this.busy = busy;
    this.record();
  }

  /** The model reads the whole task file its prompt names. */
  readTask(): void {
    const file = /`([^`]+\/turn-\d+\.md)`/.exec(this.prompts.at(-1) ?? "")?.[1] ?? "";
    const content = readFileSync(file, "utf8");
    this.tool("Read", { file_path: file });
    this.toolDone({
      file: { filePath: file, content, startLine: 1, numLines: content.split("\n").length },
    });
  }

  answer(text: string): void {
    this.unanswered = null;
    this.append({
      type: "assistant",
      message: {
        id: `m${++this.messages}`,
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      },
    });
  }

  tool(name: string, input: Json = {}): void {
    this.unanswered = null;
    this.append({
      type: "assistant",
      message: {
        id: `m${++this.messages}`,
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `t${this.messages}`, name, input }],
      },
    });
  }

  /** The latest tool call has its result. */
  toolDone(toolUseResult?: Json): void {
    this.append({
      type: "user",
      ...(toolUseResult ? { toolUseResult } : {}),
      message: {
        content: [{ type: "tool_result", tool_use_id: `t${this.messages}`, content: "done" }],
      },
    });
  }

  endTurn(): void {
    this.append({ type: "system", subtype: "turn_duration", durationMs: 10 });
    this.work(false);
  }

  interrupt(): void {
    this.append({
      type: "user",
      message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
    });
    this.unanswered = null;
    this.work(false);
  }

  queue(operation: "enqueue" | "dequeue" | "remove" | "popAll"): void {
    this.append({ type: "queue-operation", operation, content: "later" });
  }

  /** The session record Claude Code keeps for its own process. */
  record(sessionId = this.conversation): void {
    this.conversation = sessionId;
    const waitingFor = this.waitingFor();
    const status = waitingFor ? "waiting" : this.busy ? "busy" : this.shell ? "shell" : "idle";
    if (status !== this.statusText) this.statusAt = Date.now();
    this.statusText = status;
    const state = { status, statusUpdatedAt: this.statusAt, ...(waitingFor ? { waitingFor } : {}) };
    const text = this.recordGone ? "" : JSON.stringify({ pid: process.pid, sessionId, ...state });
    if (text === this.recordText) return;
    this.recordText = text;
    const file = join(this.root, "config", "sessions", `${process.pid}.json`);
    if (text) writeFileSync(file, text);
    else rmSync(file);
  }

  private waitingFor(): string | null {
    if (this.dialog) return "permission prompt";
    if (this.question) return "input needed";
    return this.panel && this.panelRecorded ? "dialog open" : null;
  }

  private view(): Json {
    if (this.gateReason)
      return { ready: false, reason: this.gateReason, dialog: null, detail: null };
    if (this.dialog)
      return { ready: false, reason: "dialog:permission", dialog: "permission", detail: null };
    if (this.unnamed) return { ready: false, reason: "no_input_box", dialog: null, detail: null };
    if (this.panel && !this.question && this.panelGate !== "dialog:question")
      return {
        ready: false,
        reason: this.panelGate,
        dialog: this.panelGate === "dialog:select" ? "select" : null,
        detail: null,
      };
    if (this.question || this.panel)
      return {
        ready: false,
        reason: "dialog:question",
        dialog: "question",
        detail: `Claude's session registry says waiting (${this.waitingFor()})`,
      };
    if (this.box) return { ready: false, reason: "box_not_empty", dialog: null, detail: null };
    return { ready: true, reason: null, dialog: null, detail: null };
  }

  /** What Claude Code shows now reaches claudish; also runs on its own every `TICK_MS`. */
  tick(): void {
    const any = this.inside;
    this.record();
    if (this.viewFollows || !this.published) this.published = this.view();
    if (this.gateReads) any.gate = { ...this.published, receivedAt: Date.now() };
    const drawn = this.dialog
      ? permissionScreen()
      : this.unnamed
        ? unnamedScreen()
        : this.panel || this.question
          ? panelScreen(this.footers[0] ?? "")
          : this.boxHidden
            ? screenOf([], { x: 0, y: 0 })
            : boxScreen(this.box, this.box.startsWith("/") ? this.menu : []);
    if (this.frameFollows && any.screen.lines.join() !== drawn.lines.join()) any.screen = drawn;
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
      if (this.losesKeys) return { ok: false, code: "client_lost", error: "no reply" };
      await this.keysAfter;
      this.keysIn(String((message.args as Json).text));
      return { ok: true, result: {} };
    }
    this.sends.push(message);
    if (message.noGate === true) {
      const keys = (message.keys as string[]) ?? [];
      if (keys.includes("ctrl-u")) this.box = "";
      if (keys.includes("escape") && this.panel) this.escapePanel();
      return { ok: true, result: {} };
    }
    if (this.holdSends)
      await new Promise<void>((resolve) => {
        this.release = resolve;
      });
    const covered =
      this.panel || this.question || this.dialog || this.unnamed || this.gateReason !== null;
    if (!covered && this.box && ((message.keys as string[]) ?? []).includes("enter")) {
      const item = this.menu.find((row) => row.includes("❯"))?.match(/\/\S+/)?.[0];
      this.entered.push(item ?? this.box);
      this.box = "";
      this.panel = true;
      return { ok: false, code: "not_accepted", reason: "unconfirmed", error: "no evidence" };
    }
    if (!covered && message.keys) {
      // an Enter for text that has left the box is not pressed
      return { ok: false, code: "not_accepted", reason: "empty_box", error: "the box is empty" };
    }
    if (this.box || covered) {
      const v = this.view();
      return { ok: false, code: "busy", reason: String(v.reason), error: "not ready" };
    }
    if (this.drawsInstead !== null) {
      this.box = this.drawsInstead;
      return {
        ok: false,
        code: "not_accepted",
        reason: "text_mismatch",
        typed: true,
        error: "the box shows other text",
      };
    }
    if (message.enter === false) {
      this.box = String(message.text);
      this.onCommandTyped?.();
      return { ok: true, result: { accept: "in_box" } };
    }
    this.prompt(String(message.text));
    return { ok: true, result: { accept: "confirmed", evidence: "history", enter: true } };
  }

  private escapePanel(): void {
    if (this.footers.length > 1) this.footers.shift();
    else this.panel = false;
  }

  private keysIn(text: string): void {
    this.typed += text;
    this.takeKeys(text);
    this.onKeys?.(text);
  }

  private takeKeys(text: string): void {
    if (this.panel) {
      if (text === "\x1b") this.escapePanel();
      return;
    }
    if (text === "\x1b" && this.busy) {
      if (this.unanswered && !this.box) this.withdraw();
      else this.interrupt();
      return;
    }
    if (text === "\x1b[B" && this.menu.length > 0) {
      const at = this.menu.findIndex((row) => row.includes("❯"));
      this.menu = this.menu.map((row, y) => (y === at + 1 ? "  ❯ " : "    ") + row.slice(4));
      return;
    }
    for (const c of text) {
      if (c === "\x15") {
        this.box = "";
        this.menu = [];
      } else if (c === "\r") {
        if (this.box.startsWith("/")) {
          this.ran.push(this.box);
          this.panel = true;
        } else if (this.box) this.prompt(this.box);
        this.box = "";
      } else this.box += c;
    }
  }
}
