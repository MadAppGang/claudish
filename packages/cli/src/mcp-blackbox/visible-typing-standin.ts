/**
 * A narrow copy of the fake interactive child's transcript and box routines, with a
 * controllable turn, a local queue, and a process session record that changes on /clear.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { wrapPrompt } from "../pane/test-helpers/repl-wrap.js";

export const HOLD = "hold until the test sends C-g";
export const OTHER_ANSWER = "TEXT FROM THE OTHER CONVERSATION";

export function typingAnswer(prompt: string): string {
  return `ANSWER ${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}`;
}

function main(): void {
  const at = process.argv.indexOf("--session-id");
  const initialId = at >= 0 ? process.argv[at + 1] : undefined;
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (!initialId || !configDir || !process.stdin.isTTY)
    throw new Error("Expected a sandboxed pane");
  const cwd = realpathSync(process.cwd());
  const projects = join(configDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const sessions = join(configDir, "sessions");
  mkdirSync(projects, { recursive: true });
  mkdirSync(sessions, { recursive: true });

  type RecordTemplate = Record<string, unknown> & {
    message?: Record<string, unknown>;
  };
  const data = join(import.meta.dir, "../pane/test-fixtures");
  const samples = readFileSync(join(data, "transcripts/tools-session.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as RecordTemplate);
  const queueSample = samples.find((r) => r.type === "queue-operation");
  const banner = (
    JSON.parse(readFileSync(join(data, "screens/repl-boot-empty.json"), "utf8")) as {
      lines: string[];
    }
  ).lines.slice(0, 3);

  let id = initialId;
  let parent: string | null = null;
  let box = "";
  let running: string | null = null;
  let lastAssistant: string | null = null;
  let clears = 0;
  let suspends = 0;
  let turn = 0;
  let cols = 100;
  let rows = 35;
  const history: string[] = [];
  const queue: string[] = [];

  function record() {
    const path = join(sessions, `${process.pid}.json`);
    writeFileSync(
      `${path}.tmp`,
      JSON.stringify({
        pid: process.pid,
        sessionId: id,
        cwd,
        draftClears: clears,
        suspendKeys: suspends,
      })
    );
    renameSync(`${path}.tmp`, path);
  }

  function emit(template: RecordTemplate | undefined, override: RecordTemplate = {}) {
    if (!template) throw new Error("Missing transcript test data");
    const r = {
      ...template,
      ...override,
      ...(Object.hasOwn(template, "session_id") ? { session_id: id } : {}),
      parentUuid: parent,
      uuid: randomUUID(),
      sessionId: id,
      timestamp: new Date().toISOString(),
      cwd,
    };
    appendFileSync(join(projects, `${id}.jsonl`), `${JSON.stringify(r)}\n`);
    if (Object.hasOwn(template, "parentUuid")) parent = r.uuid;
  }

  function assistant(template: number, content: unknown, stop_reason: string | null) {
    lastAssistant = `msg_fake_${randomUUID()}`;
    emit(samples[template], {
      message: { ...samples[template]?.message, id: lastAssistant, content, stop_reason },
    });
  }

  function render() {
    const boxRows = wrapPrompt(box, cols);
    const boxEnd = rows - 4;
    const first = boxEnd - boxRows.length + 1;
    const above = [
      ...banner,
      ...history,
      ...(running ? ["✶ Simmering… (thinking)"] : []),
      ...queue.map((line) => `  Queued: ${line}`),
    ].slice(0, first - 2);
    const lines = new Map(above.map((line, i) => [i + 1, line]));
    lines.set(first - 1, "─".repeat(cols));
    boxRows.forEach((line, i) => lines.set(first + i, line));
    lines.set(boxEnd + 1, "─".repeat(cols));
    lines.set(boxEnd + 3, "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents");
    let out = "\x1b[H\x1b[2J";
    for (const [row, line] of lines) out += `\x1b[${row};1H${line}`;
    out += `\x1b[${boxEnd};${Math.min(cols, 1 + Bun.stringWidth(boxRows.at(-1) ?? ""))}H`;
    process.stdout.write(out);
  }

  function resize() {
    const tty = spawnSync("stty", ["size"], { stdio: ["inherit", "pipe", "ignore"] });
    const [height, width] = tty.stdout?.toString().trim().split(/\s+/).map(Number) ?? [];
    if (height && width) [rows, cols] = [height, width];
    render();
  }

  function finish(interrupted = false) {
    if (running === null) return;
    if (interrupted) {
      emit(samples[98], { promptId: randomUUID(), interruptedMessageId: lastAssistant });
    } else {
      const text = typingAnswer(running);
      assistant(28, [{ type: "text", text }], "end_turn");
      history.push(`⏺ ${text}`, "✻ Cogitated for 1s");
    }
    emit(samples[29], { durationMs: 25 });
    running = null;
  }

  function submit(line: string) {
    const n = ++turn;
    emit(samples[4], {
      message: { role: "user", content: line },
      promptId: randomUUID(),
      turnPosition: { promptIndex: n, turnIndex: n },
    });
    history.push(...wrapPrompt(line, cols, true));
    const file = /^Your task is in the file `([^`]+)`\./.exec(line)?.[1];
    let prompt = line;
    if (file) {
      prompt = readFileSync(file, "utf8");
      const lines = prompt.split("\n");
      const tool = `toolu_fake_${randomUUID()}`;
      assistant(
        132,
        [{ type: "tool_use", id: tool, name: "Read", input: { file_path: file } }],
        "tool_use"
      );
      const source = parent;
      emit(samples[133], {
        promptId: randomUUID(),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: tool,
              content: lines.map((l, i) => `${i + 1}\t${l}`).join("\n"),
            },
          ],
        },
        toolUseResult: {
          type: "text",
          file: {
            filePath: file,
            content: prompt,
            numLines: lines.length,
            startLine: 1,
            totalLines: lines.length,
          },
        },
        sourceToolAssistantUUID: source,
      });
    }
    running = prompt;
    if (prompt === HOLD) {
      assistant(28, [{ type: "text", text: "TURN STARTED" }], null);
    } else {
      finish();
    }
  }

  function queueOperation(operation: string, content?: string) {
    emit(queueSample, { operation, content });
  }

  function enter() {
    if (!box.trim()) return;
    const line = box;
    box = "";
    if (running !== null) {
      queue.push(line);
      queueOperation("enqueue", line);
    } else if (line === "/clear") {
      id = randomUUID();
      parent = null;
      history.length = 0;
      assistant(28, [{ type: "text", text: OTHER_ANSWER }], "end_turn");
      emit(samples[29]);
      record();
    } else {
      submit(line);
    }
  }

  function dequeue() {
    const next = queue.shift();
    if (next === undefined) return;
    queueOperation("dequeue");
    submit(next);
  }

  function suspend() {
    suspends++;
    record();
  }

  function clearBox() {
    if (!box) return;
    clears++;
    box = "";
    record();
  }

  // These controls let the test choose the order of independent transcript events.
  const keyActions: Record<string, () => void> = {
    "\x07": () => finish(), // C-g: release the held turn
    "\x04": dequeue, // C-d: dequeue and run the next prompt
    "\x12": () => {
      // C-r: remove one queued prompt
      if (queue.pop() !== undefined) queueOperation("remove");
    },
    "\x10": () => {
      // C-p: remove all queued prompts
      queue.length = 0;
      queueOperation("popAll");
    },
    "\x1a": suspend,
    "\x1b[122;5u": suspend,
    "\x1b[27;5;122~": suspend,
    "\x1b": () => finish(true),
    "\r": enter,
    "\x15": clearBox,
    "\x7f": backspace,
    "\b": backspace,
  };

  function backspace() {
    box = Array.from(box).slice(0, -1).join("");
  }

  function key(ch: string) {
    const action = keyActions[ch];
    if (action) action();
    else if (ch >= " ") box += ch;
  }

  function firstKey(buffer: string): string | undefined {
    if (!buffer.startsWith("\x1b[") && !buffer.startsWith("\x1bO")) return Array.from(buffer)[0];
    const body = /^[0-?]*[ -/]*[@-~]/.exec(buffer.slice(2))?.[0];
    return body && buffer.slice(0, 2 + body.length);
  }

  const utf8 = new StringDecoder("utf8");
  let pending = "";
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  process.stdin.setRawMode(true);
  process.stdout.write("\x1b[?1049h\x1b[?2004h");
  record();
  resize();
  process.on("SIGWINCH", resize);
  process.stdin.on("data", (bytes: Buffer) => {
    clearTimeout(escapeTimer);
    pending += utf8.write(bytes);
    while (pending) {
      if (pending === "\x1b") {
        escapeTimer = setTimeout(() => {
          pending = "";
          key("\x1b");
          render();
        }, 50);
        break;
      }
      const ch = firstKey(pending);
      if (!ch) break;
      pending = pending.slice(ch.length);
      key(ch);
    }
    render();
  });
  setTimeout(() => process.exit(0), 120_000).unref();
}

if (import.meta.main) main();
