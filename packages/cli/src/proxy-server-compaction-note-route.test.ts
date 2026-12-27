/**
 * #2030 — the compaction note, route level: through the REAL `/v1/messages`
 * and `/v1/chat/completions` routes and the real cascade loop, the
 * `## Compact Instructions` paragraph reaches the PROVIDER WIRE — and only
 * there — on a CONDENSATION request served by a concrete the gate lists.
 *
 * The pins, one per guard of the issue's list (each has a mutant, run and
 * named in the PR):
 *  - R1  the gate unset: the same upstream body, byte for byte;
 *  - R2  an ordinary request: unchanged, byte for byte;
 *  - R3  another model: unchanged — after a cascade too;
 *  - R4  a listed condensation: the note once, at the end, and NOTHING else
 *        differs from the gate-off body of the same request; the `[CompactionNote]`
 *        line follows the append (R4e);
 *  - R5  added once when the request is retried, skips or walks the cascade;
 *  - R6  the client's own section is respected — `system`, the condensation
 *        message or the FIRST user message (R6c); the client's built-in EXAMPLE
 *        is not a section (R4d);
 *  - R7  the capture keeps the client's original body.
 *
 * The oracle of R1–R4, R6 and R8a is the WHOLE upstream body: the proxy is
 * spun once, the same request is sent with the gate off, then on — the two
 * wire bodies must be equal, or differ by exactly the one insertion.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resetFailoverForTests, setRoleNominalResolver } from "./fork/failover.js";
import {
  compactionTextBlocksOf,
  resetCompactionNoteAnnouncementsForTests,
} from "./handlers/shared/compaction-note.js";
import { PERSISTENCE_NOTE_TEXT } from "./handlers/shared/persistence-note.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

let PROXY_PORT = 0;
const UPSTREAM_PORT = 20_000 + (process.pid % 20_000);
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "OPENAI_CODEX_BASE_URL",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_NOTICE_STRIP",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_MACHINE_NOMINAL",
  // The two note gates — a seat's value must never switch a note on here.
  "CLAUDISH_PERSISTENCE_NOTE_MODELS",
  "CLAUDISH_COMPACTION_NOTE_MODELS",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  "CLAUDISH_RELAY_UPSTREAM",
];
const sandboxKeys = (): string[] => [
  ...new Set([
    ...SANDBOX_ENV_KEYS,
    ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDISH_FAILOVER_")),
  ]),
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
let endpointStatus: Record<string, number> = {};
let endpointAnswer: Record<string, () => Response> = {};
/** Every upstream call, in order: its endpoint tag and its RAW request body. */
let wire: { tag: string; raw: string }[] = [];
let noteLog: string[] = [];
const realConsoleLog = console.log.bind(console);

const lastWire = (): string => wire.at(-1)?.raw ?? "";
const wireOf = (tag: string): string[] => wire.filter((w) => w.tag === tag).map((w) => w.raw);

/** The fleet sonnet nominal, NOT listed by the gate. */
const NOMINAL = "nom-ep@fake-nom";
/** A step the gate does not list. */
const OTHER = "s0-ep@fake-s0";
/** Two concretes the gate lists. */
const OPEN_A = "oa-ep@fake-swift";
const OPEN_B = "ob-ep@fake-swift-mini";
const GATE = "oa-ep@*, ob-ep@*";

const occurrences = (raw: string, needle: string): number => raw.split(needle).length - 1;

function healthySSE(): Response {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse = `${chunk({ role: "assistant", content: "" })}${chunk({ content: "Summary written." })}${chunk({}, "stop")}data: [DONE]\n\n`;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** The proxy's own synthesis of a transport failure (#298 A): 400 + connection_error. */
function connectionError400(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: "connection_error", message: "Connection to the upstream failed" },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** The vLLM context-overflow 400 (verbatim family): a #431 `context` skip. */
function vllmContextOverflow400(): Response {
  return new Response(
    JSON.stringify({
      object: "error",
      message:
        "This model's maximum context length is 262144 tokens. However, you requested 294816 tokens (294816 in the prompt and 0 in the completion), which exceeds the maximum context length.",
      type: "BadRequestError",
      param: null,
      code: 400,
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

function writeTestConfig(): void {
  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nm"), // fleet sonnet nominal (not listed)
        "oa-ep": ep("oa"), // a listed concrete (OPEN_A)
        "ob-ep": ep("ob"), // a second listed concrete (OPEN_B)
        "s0-ep": ep("s0"), // a step the gate does not list
        "h0-ep": ep("h0"), // the haiku cascade's step 0 (#431 skip)
        "h1-ep": ep("h1"), // its successor
      },
    }),
    "utf-8"
  );
}

type Block = Record<string, unknown>;
type Message = { role: string; content: unknown };

/** The note as the issue replays it — a LITERAL, never the constant it pins
 *  (the constant is pinned byte for byte in compaction-note.test.ts). */
const NOTE =
  "## Compact Instructions\n" +
  "The next context re-reads this summary on every request, so its length is paid each time: " +
  "keep it under 6,000 words. Keep in full the user's messages and instructions, the security " +
  "constraints, the pending tasks, the current work and what is needed to resume it. For work " +
  "that is finished and delivered, keep one line: what, where (PR, commit or file), and the " +
  "result of its checks. Leave out the commands, outputs and intermediate states of finished " +
  "work. Condense an earlier summary the same way instead of copying it.";
/** The note's first words after its heading — how it is told from a heading the client shows. */
const NOTE_BODY = "The next context re-reads this summary";

/** A condensation instruction carrying BOTH markers of `is_compaction`. */
const PROMPT =
  "Your task is to create a detailed summary of the conversation so far, paying close " +
  "attention to the user's explicit requests and your previous actions.\n\n" +
  "Do NOT call any tools. Your entire response must be plain text.";

/**
 * The client's built-in condensation prompt, assembled from its binary's
 * literals (Claude Code 2.1.353, read off them): both markers, and the form
 * `## Compact Instructions` shown as an EXAMPLE — not as a section the user wrote.
 */
const CLIENT_CLASSIC =
  "Please provide your summary based on the conversation so far, following this structure " +
  "and ensuring precision and thoroughness in your response. \n\n" +
  "Do NOT call any tools.\n\n" +
  "There may be additional summarization instructions provided in the included context. " +
  "If so, remember to follow these instructions when creating the above summary. " +
  "Examples of instructions include:\n" +
  "<example>\n## Compact Instructions\n" +
  "When summarizing the conversation focus on typescript code changes and also remember " +
  "the mistakes you made and how you fixed them.\n</example>\n\n" +
  "<example>\n# Summary instructions\n" +
  "When you are using compact - please focus on test output and code changes. " +
  "Include file reads verbatim.\n</example>";

const REMINDER = "<system-reminder>The file is open.</system-reminder>";
const AFTER = "Also keep the list of open pull requests.";

/** A three-message history whose last user message ends with `instruction`
 *  (after a tool result and a system reminder, as the client sends it). */
function history(instruction: string, after?: string): Message[] {
  return [
    { role: "user", content: "Fix the failing test." },
    { role: "assistant", content: [{ type: "text", text: "Reading the file first." }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "the file" },
        { type: "text", text: REMINDER },
        { type: "text", text: instruction },
        ...(after !== undefined ? [{ type: "text", text: after }] : []),
      ],
    },
  ];
}
/** A condensation request: the instruction carries both marks of `is_compaction`. */
const condensation = (instruction: string = PROMPT, after?: string): Message[] =>
  history(instruction, after);
/** An ordinary request: the same history, an ordinary last user message. */
const ordinary = (): Message[] => history("Go on, run the test now.");

type Opts = { system?: unknown; stream?: boolean; machine?: string };
type Sent = { status: number; text: string; notice: string; wire: string };

async function send(model: string, messages: Message[], opts: Opts = {}): Promise<Sent> {
  const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.machine ? { "x-claudish-machine": opts.machine } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: opts.stream ?? false,
      messages,
      ...(opts.system !== undefined ? { system: opts.system } : {}),
    }),
  });
  return {
    status: r.status,
    text: await r.text(),
    notice: r.headers.get("x-claudish-failover-notice") ?? "",
    wire: lastWire(),
  };
}

/** The OpenAI-compatible ingress. */
async function sendChat(model: string, messages: Message[]): Promise<Sent> {
  const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { connection: "close", "Content-Type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 64, stream: false, messages }),
  });
  return { status: r.status, text: await r.text(), notice: "", wire: lastWire() };
}

const gateOn = (value: string = GATE): void => {
  process.env.CLAUDISH_COMPACTION_NOTE_MODELS = value;
};

/** The same request with the gate OFF: the client's own bytes on the wire. */
async function gateOff(model: string, messages: Message[], opts: Opts = {}): Promise<string> {
  // biome-ignore lint/performance/noDelete: UNSET is the state under test — the gate must read "not set", not a value
  delete process.env.CLAUDISH_COMPACTION_NOTE_MODELS;
  const r = await send(model, messages, opts);
  expect(r.status).toBe(200);
  return r.wire;
}
async function gateOffChat(model: string, messages: Message[]): Promise<string> {
  // biome-ignore lint/performance/noDelete: UNSET is the state under test — the gate must read "not set", not a value
  delete process.env.CLAUDISH_COMPACTION_NOTE_MODELS;
  const r = await sendChat(model, messages);
  expect(r.status).toBe(200);
  return r.wire;
}

// ---- reading the wire ----------------------------------------------------------------

type WireMessage = { role?: string; content?: unknown };

const parseWire = (raw: string): WireMessage[] =>
  (JSON.parse(raw) as { messages?: WireMessage[] }).messages ?? [];

/** The text blocks of the wire's last user message (the upstream is OpenAI-format). */
function wireLastUserTexts(raw: string): string[] {
  const last = parseWire(raw)
    .filter((m) => m.role === "user")
    .at(-1);
  if (!last) throw new Error(`no user message on the wire: ${raw.slice(0, 200)}`);
  return compactionTextBlocksOf(last.content);
}

/** The wire's `system` text. */
const wireSystemText = (raw: string): string =>
  parseWire(raw)
    .filter((m) => m.role === "system")
    .map((m) => compactionTextBlocksOf(m.content).join("\n"))
    .join("\n");

const jsonInner = (s: string): string => JSON.stringify(s).slice(1, -1);

/** The WHOLE upstream body with the gate ON: the gate-OFF body of the same
 *  request, plus ONE insertion — the note after the client's last text. */
function withNote(gateOffBody: string, clientText: string): string {
  const needle = jsonInner(clientText);
  expect(
    occurrences(gateOffBody, needle),
    "the client's text is on the gate-off wire exactly once"
  ).toBe(1);
  return gateOffBody.replace(needle, jsonInner(`${clientText}\n\n${NOTE}`));
}

function bodyOf(init?: RequestInit): string {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  const named = (body as { constructor?: { name?: string } } | null | undefined)?.constructor?.name;
  return `<non-string body: ${named ?? typeof body}>`;
}

function upstreamStub(which: string, init?: RequestInit): Response {
  calls[which] = (calls[which] ?? 0) + 1;
  wire.push({ tag: which, raw: bodyOf(init) });
  const scripted = endpointAnswer[which];
  if (scripted) return scripted();
  const status = endpointStatus[which] ?? 200;
  if (status === 402) return quotaWall();
  if (status === 400) return connectionError400();
  if (status >= 400) {
    return new Response(JSON.stringify({ error: "stub failure" }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }
  return healthySSE();
}

/** Put one environment variable back the way this file found it. */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  calls = { nm: 0, oa: 0, ob: 0, s0: 0, h0: 0, h1: 0 };
  endpointStatus = {};
  endpointAnswer = {};
  wire = [];
  noteLog = [];
  resetCompactionNoteAnnouncementsForTests();
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeTestConfig();
  for (const k of sandboxKeys()) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // The proxy's OWN loopback door is the client's way in: pass it, and only it.
    if (url.startsWith(`http://127.0.0.1:${PROXY_PORT}/`)) return realFetch(input, init);
    if (!url.startsWith(`${UPSTREAM_BASE}/`)) {
      throw new Error(`hermetic stub: unexpected upstream ${url.split("/")[2]}`);
    }
    return upstreamStub(url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3), init);
  }) as typeof fetch;
  console.log = ((...args: unknown[]) => {
    for (const a of args) {
      const text = typeof a === "string" ? a : String(a);
      for (const line of text.split("\n")) {
        if (line.includes("[CompactionNote]")) noteLog.push(line);
      }
    }
    return realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    // A token grace, never the real 30 s shutdown gate.
    const prevGrace = process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
    process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
    try {
      await activeProxy.shutdown();
    } finally {
      restoreEnv("CLAUDISH_SHUTDOWN_GRACE_MS", prevGrace);
      activeProxy = null;
    }
  }
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of sandboxKeys()) restoreEnv(k, savedEnv[k]);
  resetFailoverForTests();
  resetCompactionNoteAnnouncementsForTests();
});

/** sonnet: one cascade step; auto-arm on so a refusal CAN arm a bucket. */
const ARM_ENV = { CLAUDISH_FAILOVER_AUTO: "1", CLAUDISH_FAILOVER_ARM_AFTER: "1" } as Record<
  string,
  string
>;

async function spin(
  map: Record<string, string>,
  failoverEnv: Record<string, string> = {}
): Promise<void> {
  const proxy = await createProxyServer(0, undefined, undefined, false, undefined, map, {
    quiet: true,
  });
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
  resetFailoverForTests({ ...ARM_ENV, ...failoverEnv });
  setRoleNominalResolver((r) => (r === "sonnet" ? (map.sonnet ?? NOMINAL) : undefined));
}

// ---- the pins -----------------------------------------------------------------------

describe("#2030 — the gate unset: nothing changes", () => {
  test("R1: unset, blank, separators, or a list that does not name the concrete — the SAME upstream body, byte for byte", async () => {
    await spin({ sonnet: OPEN_A });
    const base = await gateOff("claude-sonnet-5", condensation(), { system: "You are terse." });
    // The control: the wire carries the client's instruction, and no note.
    expect(base).toContain(jsonInner(PROMPT));
    expect(base).not.toContain("Compact Instructions");

    const notListing = [
      "", // present but empty
      "   ", // blank
      " , ; ,, ", // separators only — an empty list is not a wildcard
      "nom-ep@*", // lists another model
      "claude-sonnet-5, sonnet", // lists the id the client ASKED for, and its role
    ];
    for (const value of notListing) {
      process.env.CLAUDISH_COMPACTION_NOTE_MODELS = value;
      const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
      expect(r.status, `gate=${JSON.stringify(value)}`).toBe(200);
      expect(r.wire, `gate=${JSON.stringify(value)}`).toBe(base);
    }
    expect(noteLog).toEqual([]);
  }, 30_000);
});

describe("#2030 — an ordinary request is never touched", () => {
  test("R2: no mark, one mark, marks in an earlier message or in a tool result — byte for byte the gate-off body", async () => {
    await spin({ sonnet: OPEN_A });
    const toolMarks = ordinary();
    (toolMarks[2].content as Block[])[0] = {
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: PROMPT,
    };
    const cases: [string, Message[]][] = [
      ["no mark", ordinary()],
      ["first mark only", history("a detailed summary of the conversation so far")],
      ["second mark only", history("Do NOT call any tools.")],
      [
        "marks in an earlier user message",
        [
          ...condensation(),
          { role: "assistant", content: "Summary written." },
          { role: "user", content: "Go on." },
        ],
      ],
      [
        "marks on an assistant message",
        [
          { role: "user", content: "Fix the failing test." },
          { role: "assistant", content: PROMPT },
          { role: "user", content: "Go on." },
        ],
      ],
      ["marks in a tool result of the last user message", toolMarks],
    ];
    for (const [name, messages] of cases) {
      const base = await gateOff("claude-sonnet-5", messages, { system: "You are terse." });
      gateOn();
      const r = await send("claude-sonnet-5", messages, { system: "You are terse." });
      expect(r.status, name).toBe(200);
      expect(r.wire, name).toBe(base);
    }
    expect(noteLog).toEqual([]);
  }, 30_000);
});

describe("#2030 — another model: unchanged", () => {
  test("R3a: the concrete that serves is not listed — byte for byte the gate-off body, no marker", async () => {
    await spin({ sonnet: NOMINAL });
    const base = await gateOff("claude-sonnet-5", condensation(), { system: "You are terse." });
    gateOn();
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(2);
    expect(r.wire).toBe(base);
    expect(noteLog).toEqual([]);
  }, 30_000);

  test("R3b: a LISTED nominal refused → an UNLISTED step serves the condensation: the step's wire is the client's", async () => {
    await spin(
      { sonnet: OPEN_A },
      { CLAUDISH_FAILOVER_SONNET: OTHER, CLAUDISH_FAILOVER_SONNET_LABEL: "Other" }
    );
    gateOn();
    endpointStatus.oa = 402; // the listed nominal walls; the step takes over
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.s0).toBe(1);
    // The nominal attempt (a listed concrete): the note, once.
    expect(wireLastUserTexts(wireOf("oa")[0]).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    // THE PIN: the step that answered is not listed — it inherits nothing.
    const step = wireOf("s0")[0];
    expect(wireLastUserTexts(step).at(-1)).toBe(PROMPT);
    expect(occurrences(step, "Compact Instructions")).toBe(0);
    expect(r.text).not.toContain(NOTE_BODY);
  }, 30_000);
});

describe("#2030 — a listed condensation: the note once, at the end, and nothing else", () => {
  test("R4a: the whole upstream body is the gate-off body plus ONE insertion; the client never sees it", async () => {
    await spin({ sonnet: OPEN_A });
    const opts = { system: "You are terse." };
    const base = await gateOff("claude-sonnet-5", condensation(), opts);
    const baseStreamed = await gateOff("claude-sonnet-5", condensation(), {
      ...opts,
      stream: true,
    });
    gateOn();
    const r = await send("claude-sonnet-5", condensation(), opts);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(withNote(base, PROMPT));
    expect(occurrences(r.wire, NOTE_BODY)).toBe(1);
    expect(wireLastUserTexts(r.wire).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    // The client's answer is the model's own — none of it.
    expect(r.text).toContain("Summary written.");
    expect(r.text).not.toContain(NOTE_BODY);
    expect(r.notice).not.toContain(NOTE_BODY);
    // One operational marker per served concrete per process — not per request.
    expect(noteLog).toHaveLength(1);
    expect(noteLog[0]).toContain(`[CompactionNote] ${OPEN_A}`);
    expect(noteLog[0]).toContain("(#2030)");

    // The same request again (a re-send): the same wire, still no second marker.
    const again = await send("claude-sonnet-5", condensation(), opts);
    expect(again.wire).toBe(r.wire);
    expect(noteLog).toHaveLength(1);

    // Streamed: the same insertion.
    const streamed = await send("claude-sonnet-5", condensation(), { ...opts, stream: true });
    expect(streamed.status).toBe(200);
    expect(streamed.wire).toBe(withNote(baseStreamed, PROMPT));
    expect(streamed.text).toContain("Summary written.");
    expect(streamed.text).not.toContain(NOTE_BODY);
  }, 30_000);

  test("R4b: a later text block of the same message — the note ends the message's LAST text block", async () => {
    await spin({ sonnet: OPEN_A });
    const base = await gateOff("claude-sonnet-5", condensation(PROMPT, AFTER));
    gateOn();
    const r = await send("claude-sonnet-5", condensation(PROMPT, AFTER));
    expect(r.status).toBe(200);
    // Only the last text block changed — by exactly the note.
    const before = wireLastUserTexts(base);
    expect(before.length).toBeGreaterThan(1);
    expect(wireLastUserTexts(r.wire)).toEqual([
      ...before.slice(0, -1),
      `${before.at(-1)}\n\n${NOTE}`,
    ]);
  }, 30_000);

  test("R4c: string content, and no `system` at all — the note follows the string", async () => {
    await spin({ sonnet: OPEN_A });
    const messages: Message[] = [
      { role: "user", content: "Fix the failing test." },
      { role: "user", content: PROMPT },
    ];
    const base = await gateOff("claude-sonnet-5", messages);
    gateOn();
    const r = await send("claude-sonnet-5", messages);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(withNote(base, PROMPT));
    // (The OpenAI wire joins two consecutive user messages into one text block:
    // the instruction ends it, and the note ends the instruction.)
    const joined = wireLastUserTexts(r.wire).at(-1) ?? "";
    expect(joined.startsWith("Fix the failing test.")).toBe(true);
    expect(joined.endsWith(`${PROMPT}\n\n${NOTE}`)).toBe(true);
  }, 30_000);

  test("R4d: the client's built-in prompt — its EXAMPLE is not a section: the note is added after it", async () => {
    await spin({ sonnet: OPEN_A });
    const base = await gateOff("claude-sonnet-5", condensation(CLIENT_CLASSIC));
    // The control: the client's own prompt already shows the heading — once.
    expect(occurrences(base, "## Compact Instructions")).toBe(1);
    gateOn();
    const r = await send("claude-sonnet-5", condensation(CLIENT_CLASSIC));
    expect(r.status).toBe(200);
    expect(r.wire).toBe(withNote(base, CLIENT_CLASSIC));
    expect(occurrences(r.wire, "## Compact Instructions")).toBe(2);
    expect(wireLastUserTexts(r.wire).at(-1)).toBe(`${CLIENT_CLASSIC}\n\n${NOTE}`);
    expect(noteLog).toHaveLength(1);
  }, 30_000);

  test("R4e: nothing was appended → no marker, and the concrete stays announceable", async () => {
    await spin({ sonnet: OPEN_A });
    // The recogniser sees both marks, the user's section is absent — but the LAST
    // text block of the condensation message carries no string text, so the note
    // has nowhere to go. The `[CompactionNote]` line reports an append, not an attempt.
    const base = history(PROMPT);
    const last = base[base.length - 1] as { role: string; content: unknown[] };
    const messages: Message[] = [
      ...base.slice(0, -1),
      { role: "user", content: [...last.content, { type: "text" }] },
    ];
    const before = await gateOff("claude-sonnet-5", messages);
    gateOn();
    const r = await send("claude-sonnet-5", messages);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(before);
    expect(noteLog).toEqual([]);
    // The concrete was never marked announced: a real condensation after it logs once.
    const ok = await send("claude-sonnet-5", condensation());
    expect(ok.status).toBe(200);
    expect(occurrences(ok.wire, NOTE_BODY)).toBe(1);
    expect(noteLog).toHaveLength(1);
    expect(noteLog[0]).toContain(`[CompactionNote] ${OPEN_A}`);
  }, 30_000);
});

describe("#2030 — added once when the request is retried, skips or walks the cascade", () => {
  const HAIKU = "h0-ep@fake-h0>h1-ep@fake-h1";

  test("R5a: a listed nominal refused → a LISTED step serves: ONE note on the survivor, at the end", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: OPEN_A, CLAUDISH_FAILOVER_SONNET_LABEL: "Open A" }
    );
    gateOn();
    endpointStatus.nm = 402; // the nominal's plan wall arms; the same request walks to step 0
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.oa).toBe(1);
    // The nominal attempt was not listed: the client's text.
    expect(wireLastUserTexts(wireOf("nm")[0]).at(-1)).toBe(PROMPT);
    // THE PIN: the survivor carries its own single note.
    const survivor = wireOf("oa")[0];
    expect(wireLastUserTexts(survivor).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    expect(occurrences(survivor, NOTE_BODY)).toBe(1);
    expect(r.text).not.toContain(NOTE_BODY);
  }, 30_000);

  test("R5b: the #431 skip — a LISTED step skips on size, an UNLISTED successor serves: it inherits nothing", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    gateOn("h0-ep@*");
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await send("claude-haiku-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    // The control: the skipped step DID carry the note.
    expect(wireLastUserTexts(wireOf("h0")[0]).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    // THE PIN: the successor carries none.
    const successor = wireOf("h1")[0];
    expect(wireLastUserTexts(successor).at(-1)).toBe(PROMPT);
    expect(occurrences(successor, "Compact Instructions")).toBe(0);
    expect(r.text).not.toContain(NOTE_BODY);
  }, 30_000);

  test("R5c: the #431 skip, both steps listed — the successor carries exactly ONE: its own", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" }
    );
    gateOn("h0-ep@*, h1-ep@*");
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await send("claude-haiku-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    expect(wireLastUserTexts(wireOf("h0")[0]).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    const successor = wireOf("h1")[0];
    expect(wireLastUserTexts(successor).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    expect(occurrences(successor, NOTE_BODY)).toBe(1);
  }, 30_000);

  test("R5d: the #299-B walk — the walk's listed step dies, an UNLISTED step serves: nothing of the dead step rides", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OTHER}`, CLAUDISH_FAILOVER_SONNET_LABEL: "A>Other" }
    );
    gateOn();
    endpointStatus.nm = 400;
    endpointStatus.oa = 400; // #598: the walk advances ONE hop to the next servable step
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.s0).toBe(1);
    expect(wireLastUserTexts(wireOf("oa")[0]).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`); // its own, once
    // THE PIN: the advanced step is not listed — the walk restores too.
    const advanced = wireOf("s0")[0];
    expect(wireLastUserTexts(advanced).at(-1)).toBe(PROMPT);
    expect(occurrences(advanced, "Compact Instructions")).toBe(0);
    expect(r.text).not.toContain(NOTE_BODY);
  }, 30_000);

  test("R5e: the walk, both steps listed — the advanced step carries ONE, its own", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OPEN_B}`, CLAUDISH_FAILOVER_SONNET_LABEL: "A>B" }
    );
    gateOn();
    endpointStatus.nm = 400;
    endpointStatus.oa = 400;
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.ob).toBe(1);
    const advanced = wireOf("ob")[0];
    expect(wireLastUserTexts(advanced).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    expect(occurrences(advanced, NOTE_BODY)).toBe(1);
  }, 30_000);
});

describe("#2030 — the client's own `## Compact Instructions` section wins", () => {
  const OWN = `${PROMPT}\n\n## Compact Instructions\nFocus on the tests and nothing else.`;

  test("R6a: a section in the condensation message — nothing added, byte for byte, no marker", async () => {
    await spin({ sonnet: OPEN_A });
    const base = await gateOff("claude-sonnet-5", condensation(OWN));
    gateOn();
    const r = await send("claude-sonnet-5", condensation(OWN));
    expect(r.status).toBe(200);
    expect(r.wire).toBe(base);
    expect(noteLog).toEqual([]);
  }, 30_000);

  test("R6b: a section in the request's `system` — a string, or text blocks: nothing added", async () => {
    await spin({ sonnet: OPEN_A });
    const systems: unknown[] = [
      "You are terse.\n\n## Compact Instructions\nFocus on tests.",
      [
        { type: "text", text: "You are terse." },
        { type: "text", text: "### Compact Instructions\nFocus on tests." },
      ],
    ];
    for (const system of systems) {
      const base = await gateOff("claude-sonnet-5", condensation(), { system });
      gateOn();
      const r = await send("claude-sonnet-5", condensation(), { system });
      expect(r.status).toBe(200);
      expect(r.wire).toBe(base);
    }
    expect(noteLog).toEqual([]);
  }, 30_000);

  test("R6c: a section in the FIRST user message — where Claude Code sends a project's CLAUDE.md: nothing added", async () => {
    await spin({ sonnet: OPEN_A });
    const first: Message = {
      role: "user",
      content:
        "<system-reminder>Contents of D:/repo/CLAUDE.md:\n\n## Compact Instructions\nFocus on tests.\n</system-reminder>\n\nFix the failing test.",
    };
    const messages: Message[] = [first, ...history(PROMPT).slice(1)];
    const base = await gateOff("claude-sonnet-5", messages);
    gateOn();
    const r = await send("claude-sonnet-5", messages);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(base);
    expect(noteLog).toEqual([]);
  }, 30_000);
});

describe("#2030 — the capture keeps the client's original body", () => {
  let capDir = "";

  beforeEach(() => {
    capDir = join(tmpdir(), `claudish-compaction-note-${process.pid}-${Date.now()}`);
    mkdirSync(capDir, { recursive: true });
    process.env.CLAUDISH_CAPTURE_DIR = capDir;
  });

  afterEach(() => {
    try {
      rmSync(capDir, { recursive: true, force: true });
    } catch {}
  });

  /**
   * The COMPLETED captures, oldest first. The write is async, so settle on
   * read+parse (#831 class) and wait for at least `minFiles`: a gate-off
   * request sent first has a capture of its own, and reading THAT one in place
   * of the request under test is how a pin goes blind (found by a surviving
   * mutant, 27/12).
   */
  async function waitForCaptures(minFiles: number, timeoutMs = 4000): Promise<string[] | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ordered = readdirSync(capDir)
        .filter((f) => f.startsWith("req-") && f.endsWith(".json"))
        .sort((a, b) => statSync(join(capDir, a)).mtimeMs - statSync(join(capDir, b)).mtimeMs);
      const done: string[] = [];
      for (const f of ordered) {
        try {
          const raw = readFileSync(join(capDir, f), "utf-8");
          JSON.parse(raw);
          done.push(raw);
        } catch {
          // still being written — keep polling
        }
      }
      if (done.length === ordered.length && done.length >= minFiles) return done;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  }

  /** The captures of ONE request under test: exactly one file, holding `messages`. */
  function messagesOf(captured: string): Message[] {
    return (JSON.parse(captured) as { body: { messages: Message[] } }).body.messages;
  }
  const lastUserOf = (messages: Message[]): Message | undefined =>
    messages.filter((m) => m.role === "user").at(-1);

  test("R7a: /v1/messages — the note rode the wire; the capture holds the client's text and no note", async () => {
    await spin({ sonnet: OPEN_A });
    gateOn();
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    // The control: the note DID ride this very request.
    expect(wireLastUserTexts(r.wire).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);

    const captures = await waitForCaptures(1);
    expect(captures).not.toBeNull();
    expect(captures).toHaveLength(1); // one request, one capture: nothing to read in its place
    const captured = captures?.[0] ?? "";
    expect((lastUserOf(messagesOf(captured))?.content as Block[]).at(-1)).toEqual({
      type: "text",
      text: PROMPT,
    });
    expect(captured).not.toContain("Compact Instructions");
  }, 30_000);

  test("R7b: /v1/chat/completions — same wire, same capture: the client's string, no note", async () => {
    await spin({ sonnet: OPEN_A });
    const messages: Message[] = [
      { role: "user", content: "Fix the failing test." },
      { role: "assistant", content: "Reading the file first." },
      { role: "user", content: PROMPT },
    ];
    const base = await gateOffChat("claude-sonnet-5", messages);
    gateOn();
    const r = await sendChat("claude-sonnet-5", messages);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(withNote(base, PROMPT));

    // TWO requests reached this route: the gate-off one first, then the one under
    // test. Both captures are read — the second is the one that carries the note
    // on the wire; neither may hold it.
    const captures = await waitForCaptures(2);
    expect(captures).not.toBeNull();
    expect(captures).toHaveLength(2);
    const [gateOffCapture, captured] = captures ?? ["", ""];
    const lastUser = lastUserOf(messagesOf(captured));
    // The ingress captures the request in the house shape (a string becomes a
    // text block) — the client's text all the same, and no note.
    expect(lastUser?.content).toEqual([{ type: "text", text: PROMPT }]);
    for (const c of captures ?? []) expect(c).not.toContain("Compact Instructions");
    // The reader saw two different requests (the same text twice would be one read twice).
    expect(gateOffCapture === captured).toBe(false);
  }, 30_000);
});

describe("#2030 — the OpenAI-compatible ingress, and the #1490 machine nominal", () => {
  test("R8a: /v1/chat/completions — a listed condensation gets the note once; an ordinary message does not", async () => {
    await spin({ sonnet: OPEN_A });
    const condensationChat: Message[] = [
      { role: "user", content: "Fix the failing test." },
      { role: "assistant", content: "Reading the file first." },
      { role: "user", content: PROMPT },
    ];
    const base = await gateOffChat("claude-sonnet-5", condensationChat);
    gateOn();
    const r = await sendChat("claude-sonnet-5", condensationChat);
    expect(r.status).toBe(200);
    expect(r.wire).toBe(withNote(base, PROMPT));
    expect(r.text).toContain("Summary written.");
    expect(r.text).not.toContain(NOTE_BODY);

    const plain: Message[] = [
      { role: "user", content: "Fix the failing test." },
      { role: "user", content: "Go on, run the test now." },
    ];
    const plainBase = await gateOffChat("claude-sonnet-5", plain);
    gateOn();
    const again = await sendChat("claude-sonnet-5", plain);
    expect(again.wire).toBe(plainBase);
  }, 30_000);

  test("R8b: a machine nominal (#1490) is a concrete like any other — the override machine gets the note, another does not", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Other",
        CLAUDISH_MACHINE_NOMINAL: `sonnet@seat-a=${OPEN_A}`,
      }
    );
    gateOn();
    const mine = await send("claude-sonnet-5", condensation(), { machine: "seat-a" });
    expect(mine.status).toBe(200);
    expect(calls.oa).toBe(1); // served by ITS nominal — a listed concrete
    expect(calls.nm).toBe(0);
    expect(wireLastUserTexts(mine.wire).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);

    const other = await send("claude-sonnet-5", condensation(), { machine: "seat-b" });
    expect(other.status).toBe(200);
    expect(calls.nm).toBe(1); // the fleet nominal — not listed
    expect(wireLastUserTexts(other.wire).at(-1)).toBe(PROMPT);
  }, 30_000);
});

describe("#2030 — with the two other notes on the same attempt, each is once, in its own place", () => {
  test("R9: serving note (#747) and persistence note (#1751) in `system`; the compaction note at the end of the user text", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: OPEN_A, CLAUDISH_FAILOVER_SONNET_LABEL: "Open A" }
    );
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    gateOn();
    endpointStatus.nm = 402;
    const r = await send("claude-sonnet-5", condensation(), { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    const step = wireOf("oa")[0];
    const system = wireSystemText(step);
    expect(system).toContain("You are terse.");
    expect(system).toContain(OPEN_A); // the serving note names its step
    expect(system.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    expect(occurrences(step, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(wireLastUserTexts(step).at(-1)).toBe(`${PROMPT}\n\n${NOTE}`);
    // `system` carries no compaction note, the user text no persistence note.
    expect(occurrences(system, NOTE_BODY)).toBe(0);
    expect(occurrences(wireLastUserTexts(step).join("\n"), PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(r.text).not.toContain(NOTE_BODY);
    expect(r.text).not.toContain("Operator note (claudish)");
  }, 30_000);
});
