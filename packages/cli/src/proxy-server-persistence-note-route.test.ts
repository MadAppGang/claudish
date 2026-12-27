/**
 * #1751 — the persistence note, route level: through the REAL `/v1/messages`
 * and `/v1/chat/completions` routes and the real `handleWithCascade` loop, the
 * note reaches the PROVIDER WIRE — and only there — when the CONCRETE that
 * serves the request is one the gate lists.
 *
 * Contract pinned here (building blocks: src/handlers/shared/persistence-note.test.ts):
 *  - gate OFF by default (R1); read per request (R4b);
 *  - keyed on the SERVED concrete, never on a role, never on the id the client
 *    asked for (R3); a nominal (R2), a cascade step (R4/R5), a #299-B walk
 *    target (R7), a machine nominal (R8), a #681 jump's target-role nominal (R13)
 *    and an explicit `cx@` (R9) are all compared the same way;
 *  - LAST in the attempt's `system`, appended once, composed with the
 *    #747 serving note when both apply (R4), restored when the attempt fails
 *    (R5, R6, R7c — the next attempt never carries a note it did not earn) and
 *    taken back on a #431 context-skip, which answers 200 (R14a, R14b); on that
 *    same skip the skipped step's #747 serving note is restored too (#1773:
 *    R15a–R15e — the successor, or the nominal a #681 jump lands on, carries
 *    only what it earns);
 *  - never in the client's answer — JSON body, SSE stream or notice header (R2, R4, R11);
 *  - on Responses the note is the last input item, a developer message, on
 *    both ingresses (R9, R10); the serving note stays in instructions (R9b).
 *
 * Mutation proof — run, not asserted (22 mutants on the two production files,
 * 21 killed, exact single-occurrence byte replacements, files restored and
 * hash-checked). The pin that kills each clause:
 *  - main-site call dead ⇒ R2 R4 R5 R6 R8 R9 R10 R12 R13 red;
 *  - walk-site call dead ⇒ R7a R7b R7c red;
 *  - keyed on the REQUESTED model (the resolution replaced) ⇒ R2 R3 R4 R5 R6
 *    R8 R11 R13 red — R3 alone is the "listed id, unlisted concrete" case;
 *  - `attemptConcreteNow ??` dropped (step / delegated concrete) ⇒ R4 R5 R6 R11 red;
 *  - the #681 role clause dropped ⇒ R13 red; the machine header dropped ⇒ R8 red;
 *  - persistence appended BEFORE the serving note ⇒ R4 R6 red (main), R7a R7b red (walk);
 *  - `persistenceApplied` dropped from the main restore ⇒ R5 red (NOT R6: a
 *    cascade step restores through its serving note); from the walk restore ⇒
 *    R7c red (same reason — R7b restores through the walk note);
 *  - the skip-path take-back removed ⇒ R14a R14b red;
 *  - the pattern list ignored ⇒ R1 R3 R4 R5 R7a red (unit: U4 U5 U11).
 *  One mutant SURVIVES on purpose: the main-site `persistenceNoteArmed()` fast
 *  path forced true — equivalent by construction (`persistenceNoteAppliesTo`
 *  re-reads the gate); it only saves a nominal resolution when the gate is off,
 *  and `persistenceNoteArmed()` itself is pinned in the unit file (U4).
 *
 * #1773 — one restore for both notes on the skip path (`systemBeforeNotes`).
 * Mutation proof, run (main's own file plus 5 mutants on the restore — all red,
 * files restored and hash-checked):
 *  - main before the fix (a0eac7aa) ⇒ R13 R15a R15b R15c R15d R15f red — the
 *    leak, reproduced; R14a R14b R15e stay green there (the persistence note
 *    alone was already taken back);
 *  - the skip restore removed ⇒ those six AND R14a R14b R15e red (nine);
 *  - restore target read AFTER the notes were appended (a no-op restore) ⇒ the
 *    same nine;
 *  - restore armed by the persistence note alone ⇒ R13 R15a R15b R15d R15f red;
 *  - restore armed by the serving note alone ⇒ R15e red;
 *  - an absent `system` read as "nothing to restore" ⇒ R15f red.
 *
 * Review probes (independent review, comment 7790987706) — the two survivors
 * that review classified, now pinned. Mutation proof, run on this tree (the
 * source restored and hash-checked after each mutant):
 *  - the holder armed with NO target — the "null when it appended none" guard
 *    dropped ⇒ R16a R16b red (it survived all 42 pins that preceded them);
 *  - the serving note appended IN PLACE to a block array ⇒ R16c R16d red
 *    (survived before them as well).
 *
 * Harness: the proxy listens on an ephemeral port (#1702 — no fixed port is
 * claimed here), the upstream is a fetch stub — never `Bun.serve` (#604). The
 * Codex wire is the REAL transport (`openai-codex`, Responses API): its host is
 * intercepted in the same stub, so no request ever leaves the process.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isFailoverActive,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import {
  PERSISTENCE_NOTE_TEXT,
  resetPersistenceNoteAnnouncementsForTests,
} from "./handlers/shared/persistence-note.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// #1702 — NO fixed port is claimed here (same contract as
// proxy-server-step-skip-route.test.ts): the proxy binds an ephemeral port and
// its URL is read off the running server; the upstream is a fetch stub, whose
// port only shapes a URL.
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20_000 + (process.pid % 20_000);
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-overload-walk-route.test.ts.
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
  // The gate under test — a seat's value must never switch the note on here.
  "CLAUDISH_PERSISTENCE_NOTE_MODELS",
  "CLAUDISH_CODEX_TOOL_STRICT_FALSE",
  "CLAUDISH_CODEX_TURN_NOTE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_DEFAULT_PROVIDER",
  "CLAUDISH_RELAY_UPSTREAM",
];
/** Every `CLAUDISH_FAILOVER_*` of the seat is sandboxed too — rules, labels,
 * directions, resets: a value leaking in from the host shell would arm a
 * cascade this file never declared. */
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
/** Per-endpoint status override; unset ⇒ 200 healthy. */
let endpointStatus: Record<string, number> = {};
/** Per-endpoint scripted answer; checked before the status (#681's size refusal). */
let endpointAnswer: Record<string, () => Response> = {};
/** The raw upstream request body, per endpoint tag — THE instrument of this file. */
let upstreamBody: Record<string, string[]> = {};
/** `[PersistenceNote]` markers (forceConsole ⇒ console.log). */
let noteLog: string[] = [];
const realConsoleLog = console.log.bind(console);

/** The fleet sonnet nominal and the cascade's non-matching step. */
const NOMINAL = "nom-ep@fake-nom";
const OTHER = "s0-ep@fake-s0";
/** Two concretes the gate lists: custom endpoints standing for OpenAI-served models. */
const OPEN_A = "oa-ep@fake-gpt-6";
const OPEN_B = "ob-ep@fake-gpt-6-mini";
const GATE = "oa-ep@*, ob-ep@*";

/** The prefix of every serving note/banner (`failover.ts`). */
const SERVING_NOTE_PREFIX = "[claudish] You are serving this session as";
const occurrences = (raw: string, needle: string): number => raw.split(needle).length - 1;
/** The `system` message an OpenAI-shaped upstream receives for a client system:
 *  the client's text and nothing of ours in front of it (#2010). */
const wireClient = (client: string): string => client;
/** The same, with the persistence note last. */
const wireWithNote = (client: string): string => `${client}\n\n${PERSISTENCE_NOTE_TEXT}`;
/** The `system` message of an OpenAI-shaped upstream body (null when none). */
function systemText(raw: string | undefined): string | null {
  if (!raw) return null;
  const parsed = JSON.parse(raw) as { messages?: { role?: string; content?: unknown }[] };
  const system = (parsed.messages ?? []).find((m) => m.role === "system");
  return system ? String(system.content) : null;
}

function healthySSE(): Response {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null): string =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse = `${chunk({ role: "assistant", content: "" })}${chunk({ content: "Hello from upstream." })}${chunk({}, "stop")}data: [DONE]\n\n`;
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

/** MiniMax's real 02/10 shape: HTTP 529 with the `overloaded_error` code. */
function overload529(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "overloaded_error",
        code: "2064",
        message: "The server cluster is currently under high load",
      },
    }),
    { status: 529, headers: { "content-type": "application/json" } }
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

/** A minimal, valid Responses-API (Codex) stream. */
function responsesSSE(): Response {
  const sse = (type: string, payload: Record<string, unknown>) =>
    `data: ${JSON.stringify({ type, ...payload })}\n\n`;
  const body =
    sse("response.created", { response: { id: "resp_fake" } }) +
    sse("response.output_text.delta", {
      item_id: "msg_fake",
      output_index: 0,
      content_index: 0,
      delta: "Hello from codex.",
    }) +
    sse("response.completed", {
      response: { id: "resp_fake", usage: { input_tokens: 5, output_tokens: 2 } },
    });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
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
        "nom-ep": ep("nm"), // fleet sonnet nominal
        "oa-ep": ep("oa"), // a listed concrete (OPEN_A)
        "ob-ep": ep("ob"), // a second listed concrete (OPEN_B)
        "s0-ep": ep("s0"), // a step the gate does not list
        "h0-ep": ep("h0"), // the haiku cascade's step 0 (#681, R13)
        "h1-ep": ep("h1"), // its successor — never reached once the jump fires
      },
    }),
    "utf-8"
  );
}

type MessageOpts = {
  system?: unknown;
  tools?: unknown[];
  stream?: boolean;
  session?: string;
  headers?: Record<string, string>;
};

async function postMessage(model: string, opts: MessageOpts = {}): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: opts.stream ?? false,
      messages: [{ role: "user", content: "say hi" }],
      ...(opts.system !== undefined ? { system: opts.system } : {}),
      ...(opts.tools ? { tools: opts.tools } : {}),
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
    }),
  });
}

/** The OpenAI-compatible ingress: `system` arrives as a `system` message. */
async function postChat(model: string, system?: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { connection: "close", "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: false,
      messages: [
        ...(system !== undefined ? [{ role: "system", content: system }] : []),
        { role: "user", content: "say hi" },
      ],
    }),
  });
}

const lastOf = (tag: string): string | undefined => upstreamBody[tag]?.at(-1);

/** The body a stubbed upstream received — its text, or a visible marker when
 *  the transport sent something this file cannot read (the pin then fails). */
function bodyOf(init?: RequestInit): string {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  const named = (body as { constructor?: { name?: string } } | null | undefined)?.constructor?.name;
  return `<non-string body: ${named ?? typeof body}>`;
}

/** The Codex (Responses) wire: the real `openai-codex` transport computes
 *  `https://api.openai.com/v1/responses`; it is answered here. */
async function codexStub(req: Request): Promise<Response> {
  const url = req.url;
  if (!url.endsWith("/responses")) throw new Error(`hermetic stub: unexpected call ${url}`);
  calls.codex = (calls.codex ?? 0) + 1;
  upstreamBody.codex ??= [];
  upstreamBody.codex.push(await req.text());
  return responsesSSE();
}

/** A custom endpoint (its 2-char tag follows the base URL): the scripted
 *  status, else a healthy stream. */
function upstreamStub(which: string, init?: RequestInit): Response {
  calls[which] = (calls[which] ?? 0) + 1;
  upstreamBody[which] ??= [];
  upstreamBody[which].push(bodyOf(init));
  const scripted = endpointAnswer[which];
  if (scripted) return scripted();
  const status = endpointStatus[which] ?? 200;
  if (status === 402) return quotaWall();
  if (status === 529) return overload529();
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
  calls = { nm: 0, oa: 0, ob: 0, s0: 0, codex: 0 };
  endpointStatus = {};
  endpointAnswer = {};
  upstreamBody = {};
  noteLog = [];
  resetPersistenceNoteAnnouncementsForTests();
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeTestConfig();
  for (const k of sandboxKeys()) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  // #2004: the request-side serving note is OPT-IN — this file pins the
  // COMPOSITION of the two notes (the serving note, then the persistence note),
  // so it turns the request-side one on explicitly. The DEFAULT (off) is
  // pinned in proxy-server-serving-note-route.test.ts; the tests that set it
  // back to "0" below keep their own spelling.
  process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
  installStubFetch(async (req) => {
    const url = req.url;
    if (url.startsWith("https://api.openai.com/")) return codexStub(req);
    // The client uses realFetch for the loopback proxy. No stubbed call can
    // reach the network, even if a transport picks an unexpected upstream.
    if (!url.startsWith(`${UPSTREAM_BASE}/`)) {
      throw new Error(`hermetic stub: unexpected upstream ${url.split("/")[2]}`);
    }
    return upstreamStub(url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3), {
      body: await req.text(),
    });
  });
  console.log = ((...args: unknown[]) => {
    for (const a of args) {
      const text = typeof a === "string" ? a : String(a);
      for (const line of text.split("\n")) {
        if (line.includes("[PersistenceNote]")) noteLog.push(line);
      }
    }
    return realConsoleLog(...args);
  }) as typeof console.log;
});

afterEach(async () => {
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    // A token grace, never the real 30 s shutdown gate (same as the walk suite).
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
  resetPersistenceNoteAnnouncementsForTests();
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

// ---- the pins -------------------------------------------------------------------

describe("#1751 — the gate is off until a list of served models is set", () => {
  test("R1: default — the listed-looking concrete serves, NO note upstream, no marker", async () => {
    await spin({ sonnet: OPEN_A });
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(systemText(lastOf("oa"))).toBe(wireClient("You are terse.")); // the client's system, untouched
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(noteLog).toEqual([]);

    // Present but inert spellings: empty, blank, separators only.
    for (const inert of ["", "   ", " , "]) {
      process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = inert;
      const again = await postMessage("claude-sonnet-5", { system: "You are terse." });
      expect(again.status).toBe(200);
      expect(systemText(lastOf("oa"))).toBe(wireClient("You are terse."));
    }
    expect(noteLog).toEqual([]);
  }, 30_000);
});

describe("#1751 — a listed NOMINAL carries the note, last in `system`, once", () => {
  test("R2: absent, string and block-array `system` — the note is the last bytes; the client never sees it", async () => {
    await spin({ sonnet: OPEN_A });
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;

    const withText = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(withText.status).toBe(200);
    expect(systemText(lastOf("oa"))).toBe(wireWithNote("You are terse."));

    const withoutSystem = await postMessage("claude-sonnet-5");
    expect(withoutSystem.status).toBe(200);
    // No client system at all: the note becomes the whole `system`.
    expect(systemText(lastOf("oa"))).toBe(PERSISTENCE_NOTE_TEXT);

    const withBlocks = await postMessage("claude-sonnet-5", {
      system: [
        { type: "text", text: "First block." },
        { type: "text", text: "Second block." },
      ],
    });
    expect(withBlocks.status).toBe(200);
    expect(systemText(lastOf("oa"))).toBe(wireWithNote("First block.\n\nSecond block."));

    // Exactly once in each upstream request, in the `system` message only.
    expect(upstreamBody.oa).toHaveLength(3);
    for (const raw of upstreamBody.oa) {
      expect(occurrences(raw, PERSISTENCE_NOTE_TEXT)).toBe(1);
      expect(occurrences(raw, "Operator note (claudish)")).toBe(1);
    }
    // The client's answer carries none of it.
    for (const r of [withText, withoutSystem, withBlocks]) {
      const body = await r.text();
      expect(body).toContain("Hello from upstream.");
      expect(body).not.toContain("Operator note (claudish)");
    }
    // One operational marker per served concrete per process — not per request.
    expect(noteLog).toHaveLength(1);
    expect(noteLog[0]).toContain(`[PersistenceNote] ${OPEN_A}`);
    expect(noteLog[0]).toContain("(#1751)");
  }, 30_000);

  test("R3: never keyed on the id the client asked for, nor on a role", async () => {
    await spin({ sonnet: NOMINAL });
    // The client's id and its role are "listed" — the concrete that serves
    // (`nom-ep@fake-nom`) is not: no note.
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "claude-sonnet-5, sonnet, claude-*";
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(systemText(lastOf("nm"))).toBe(wireClient("You are terse."));
    expect(noteLog).toEqual([]);
  }, 30_000);
});

describe("#1751 — the cascade: the note follows the concrete that serves", () => {
  test("R4: non-listed nominal refused → a LISTED step serves: serving note AND persistence note, once each, persistence last", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: OPEN_A, CLAUDISH_FAILOVER_SONNET_LABEL: "Open A" }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 402; // the nominal's plan wall arms; the same request walks to step 0
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.oa).toBe(1);
    // The nominal attempt: a nominal carries no serving note, and it is not listed.
    expect(occurrences(lastOf("nm") ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    expect(occurrences(lastOf("nm") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    // The step: the #747 serving note once, the persistence note once — AFTER it.
    const stepRaw = lastOf("oa") ?? "";
    expect(occurrences(stepRaw, SERVING_NOTE_PREFIX)).toBe(1);
    expect(occurrences(stepRaw, PERSISTENCE_NOTE_TEXT)).toBe(1);
    const stepSystem = systemText(stepRaw) ?? "";
    // Order on the wire: the identity prelude, the client's system, the
    // serving note, then the persistence note — always the LAST bytes.
    expect(stepSystem.startsWith(wireClient("You are terse."))).toBe(true);
    expect(stepSystem.indexOf(SERVING_NOTE_PREFIX)).toBeGreaterThan(
      wireClient("You are terse.").length - 1
    );
    expect(stepSystem.indexOf(SERVING_NOTE_PREFIX)).toBeLessThan(
      stepSystem.indexOf(PERSISTENCE_NOTE_TEXT)
    );
    expect(stepSystem.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    // The client gets the #747 banner — and never the note.
    const text = await r.text();
    expect(text).toContain("Hello from upstream.");
    expect(text).toContain("Open A");
    expect(text).not.toContain("Operator note (claudish)");
    expect(r.headers.get("x-claudish-failover-notice") ?? "").not.toContain("Operator note");

    // R4b: the two mechanisms are independent — the serving note's kill switch
    // (read per request) drops ITS note and leaves the persistence note.
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0";
    const again = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(again.status).toBe(200);
    expect(calls.oa).toBe(2);
    expect(systemText(lastOf("oa"))).toBe(wireWithNote("You are terse."));
    expect(occurrences(lastOf("oa") ?? "", SERVING_NOTE_PREFIX)).toBe(0);
  }, 30_000);

  test("R5: a LISTED nominal refused → a non-listed step serves: the step carries NO persistence note", async () => {
    await spin(
      { sonnet: OPEN_A },
      { CLAUDISH_FAILOVER_SONNET: OTHER, CLAUDISH_FAILOVER_SONNET_LABEL: "Other" }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.oa = 402; // the listed nominal walls; the step takes over
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.s0).toBe(1);
    // The nominal attempt (it was served-attempt by a listed concrete): the note, once.
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(occurrences(lastOf("oa") ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    // THE PIN: the step that answered is not listed — serving note only.
    expect(occurrences(lastOf("s0") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(occurrences(lastOf("s0") ?? "", SERVING_NOTE_PREFIX)).toBe(1);
    const text = await r.text();
    expect(text).toContain("Hello from upstream.");
    expect(text).not.toContain("Operator note (claudish)");
  }, 30_000);

  test("R6: two listed steps, the first refused — the survivor carries ONE note (restored on failure, never stacked)", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OPEN_B}`,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Open A>Open B",
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 402;
    endpointStatus.oa = 402;
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.oa).toBe(1); // paid once, refused
    expect(calls.ob).toBe(1); // and answered
    // The dead step carried its own single note…
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    // …and the survivor does NOT inherit it: the mutation never outlives the
    // attempt that earned it.
    const survivor = lastOf("ob") ?? "";
    expect(occurrences(survivor, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(occurrences(survivor, SERVING_NOTE_PREFIX)).toBe(1);
    expect(systemText(survivor)?.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    const text = await r.text();
    expect(text).toContain("Hello from upstream.");
    expect(text).not.toContain("Operator note (claudish)");
  }, 30_000);
});

describe("#1751 — the #299-B walk and the #1490 machine nominal", () => {
  test("R7a: nominal overload → the walk's LISTED step serves: walk notice + persistence note, once each, no state", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OPEN_B}`,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Open A>Open B",
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 529; // a transient overload: the one-shot walk opens
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.oa).toBe(1);
    expect(calls.ob).toBe(0);
    // The nominal attempt: no note of either kind.
    expect(occurrences(lastOf("nm") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(occurrences(lastOf("nm") ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    // The walk target: its own walk notice once, the persistence note once, last.
    const walked = lastOf("oa") ?? "";
    expect(occurrences(walked, SERVING_NOTE_PREFIX)).toBe(1);
    expect(occurrences(walked, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(systemText(walked)?.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    expect((await r.text()).includes("Operator note (claudish)")).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false); // the walk wrote no state
  }, 30_000);

  test("R7b: the walk's first step dies connection-class → the advanced step carries ONE note (restored in the walk too)", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OPEN_B}`,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Open A>Open B",
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 400;
    endpointStatus.oa = 400; // #598: the walk advances ONE hop to the next servable step
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.ob).toBe(1);
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1); // its own, once
    const advanced = lastOf("ob") ?? "";
    expect(occurrences(advanced, PERSISTENCE_NOTE_TEXT)).toBe(1); // not two
    expect(occurrences(advanced, SERVING_NOTE_PREFIX)).toBe(1);
    expect(systemText(advanced)?.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    expect((await r.text()).includes("Operator note (claudish)")).toBe(false);
  }, 30_000);

  test("R7c: the walk restore is the persistence note's OWN — no walk serving note, first step dies, the advance inherits nothing", async () => {
    await spin({ sonnet: NOMINAL }, { CLAUDISH_FAILOVER_SONNET: `${OPEN_A}>${OTHER}` });
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0"; // the #747 note is off: only the persistence note mutates `system`
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 400;
    endpointStatus.oa = 400; // the listed walk step dies connection-class → the walk advances
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    expect(calls.s0).toBe(1);
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1); // its own, once
    // THE PIN: the step that answered is not listed — a restore that leaned on
    // the serving note would hand it the dead step's note.
    expect(occurrences(lastOf("s0") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(systemText(lastOf("s0"))).toBe(wireClient("You are terse."));
    expect((await r.text()).includes("Operator note (claudish)")).toBe(false);
  }, 30_000);

  test("R8: a machine nominal (#1490) is a concrete like any other — the override machine gets the note, unannounced; another machine does not", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Other",
        CLAUDISH_MACHINE_NOMINAL: `sonnet@seat-a=${OPEN_A}`,
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    const mine = await postMessage("claude-sonnet-5", {
      system: "You are terse.",
      headers: { "x-claudish-machine": "seat-a" },
    });
    expect(mine.status).toBe(200);
    expect(calls.oa).toBe(1); // served by ITS nominal — a listed concrete
    expect(calls.nm).toBe(0);
    expect(systemText(lastOf("oa"))).toBe(wireWithNote("You are terse."));
    expect(occurrences(lastOf("oa") ?? "", SERVING_NOTE_PREFIX)).toBe(0); // not a substitution
    expect((await mine.text()).includes("Operator note (claudish)")).toBe(false);

    const other = await postMessage("claude-sonnet-5", {
      system: "You are terse.",
      headers: { "x-claudish-machine": "seat-b" },
    });
    expect(other.status).toBe(200);
    expect(calls.nm).toBe(1); // the fleet nominal — not listed
    expect(systemText(lastOf("nm"))).toBe(wireClient("You are terse."));
  }, 30_000);

  test("R13: after a #681 role jump the note follows the TARGET role's nominal — not the id asked for, not the role asked for", async () => {
    await spin(
      { sonnet: OPEN_A }, // the sonnet nominal is a LISTED concrete
      {
        // Only haiku is armed (J2's shape): its step 0 refuses on size — a skip
        // needs a successor, hence a second haiku step that must never be paid —
        // and the jump serves the sonnet NOMINAL. The sonnet rule needs ≥ 1 step.
        CLAUDISH_FAILOVER_HAIKU: "h0-ep@fake-h0>h1-ep@fake-h1",
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1); // paid once, refused on size — not listed: no note
    expect(occurrences(lastOf("h0") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    expect(calls.h1 ?? 0).toBe(0); // the jump, never the local advance
    // THE PIN: the sonnet nominal served the jump, note and all
    expect(calls.oa, text.slice(0, 600)).toBe(1);
    // The nominal that served the jump is a NOMINAL attempt: it carries no
    // #747 serving note. Until #1773 the one occurrence here was the skipped
    // haiku step's, leaked through the #431 skip — R13 had pinned the leak as
    // if it were an announcement (R15b pins it shut). So the persistence note
    // is the whole of what was added — last.
    const jumped = systemText(lastOf("oa")) ?? "";
    expect(jumped.startsWith(wireClient("You are terse."))).toBe(true);
    expect(occurrences(jumped, SERVING_NOTE_PREFIX)).toBe(0);
    expect(occurrences(jumped, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(jumped).toBe(wireWithNote("You are terse."));
    expect(noteLog.some((l) => l.includes(`[PersistenceNote] ${OPEN_A}`))).toBe(true);
    expect(text.includes("Operator note (claudish)")).toBe(false);
  }, 30_000);
});

describe("#1751 — a #431 context-skip answers 200: the skipped step's note is taken back before the next attempt", () => {
  const HAIKU = "h0-ep@fake-h0>h1-ep@fake-h1";

  test("R14a: local advance — a LISTED step skips on size, its successor is not listed: the successor carries NO note", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "h0-ep@*";
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    expect(occurrences(lastOf("h0") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1); // the skipped step: its own, once
    // THE PIN: the step that answered is not listed — and inherits nothing.
    expect(occurrences(lastOf("h1") ?? "", PERSISTENCE_NOTE_TEXT), text.slice(0, 400)).toBe(0);
    expect(text.includes("Operator note (claudish)")).toBe(false);
  }, 30_000);

  test("R14b: #681 jump — the skipped step is listed, the sonnet nominal that serves is not: no note rides the jump", async () => {
    await spin(
      { sonnet: OPEN_A },
      {
        CLAUDISH_FAILOVER_HAIKU: HAIKU,
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "h0-ep@*";
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.oa).toBe(1);
    expect(occurrences(lastOf("h0") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    // THE PIN: the nominal that served the jump is not listed.
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT), text.slice(0, 400)).toBe(0);
    expect(text.includes("Operator note (claudish)")).toBe(false);
  }, 30_000);
});

describe("#1773 — a #431 context-skip answers 200: the skipped step's #747 serving note is taken back too", () => {
  const HAIKU = "h0-ep@fake-h0>h1-ep@fake-h1";
  const H0 = "`h0-ep@fake-h0`";
  const H1 = "`h1-ep@fake-h1`";
  /** A serving note names its step's concrete, backticked (`failover.ts`). */
  const names = (raw: string | undefined, target: string): boolean =>
    (systemText(raw) ?? "").includes(target);

  test("R15a: local advance — the successor carries ITS OWN serving note, once, and nothing of the step that skipped", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    // The control: the step that skipped DID carry its note (a substitute is
    // told what it is — #747 b), once.
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(1);
    expect(names(lastOf("h0"), H0), text.slice(0, 400)).toBe(true);
    // THE PIN: the successor's `system` is the client's, then its own note —
    // exactly once. Before #1773 it opened on h0's note and stacked its own
    // on top of it.
    const successor = systemText(lastOf("h1")) ?? "";
    expect(successor.startsWith(wireClient("You are terse."))).toBe(true);
    expect(names(lastOf("h1"), H1), text.slice(0, 400)).toBe(true);
    expect(names(lastOf("h1"), H0), text.slice(0, 400)).toBe(false);
    expect(occurrences(successor, SERVING_NOTE_PREFIX)).toBe(1);
  }, 30_000);

  test("R15b: #681 jump — the sonnet nominal that serves the jump is a NOMINAL attempt: no serving note at all, least of all the skipped step's", async () => {
    await spin(
      { sonnet: OPEN_A },
      {
        CLAUDISH_FAILOVER_HAIKU: HAIKU,
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      }
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1 ?? 0).toBe(0); // the jump, never the local advance
    expect(calls.oa, text.slice(0, 600)).toBe(1);
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(1);
    expect(names(lastOf("h0"), H0), text.slice(0, 400)).toBe(true);
    // THE PIN: `system` exactly as the client sent it (through the identity
    // filter). Before #1773 the nominal that served the jump was told it was
    // serving as "… h0-ep@fake-h0 — the 1st fallback for the Haiku role".
    expect(systemText(lastOf("oa"))).toBe(wireClient("You are terse."));
  }, 30_000);

  test("R15c: both notes on the skipped step — after the skip the successor carries exactly its own two, composed as ever", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "h0-ep@*, h1-ep@*";
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    // The control: the skipped step carried the pair, serving note first.
    const skipped = systemText(lastOf("h0")) ?? "";
    expect(occurrences(skipped, SERVING_NOTE_PREFIX)).toBe(1);
    expect(occurrences(skipped, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(skipped.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
    // THE PIN: the skip restored the PAIR, not one of its halves — one serving
    // note, one persistence note, serving first, persistence last.
    const successor = systemText(lastOf("h1")) ?? "";
    expect(names(lastOf("h1"), H1), text.slice(0, 400)).toBe(true);
    expect(names(lastOf("h1"), H0), text.slice(0, 400)).toBe(false);
    expect(occurrences(successor, SERVING_NOTE_PREFIX)).toBe(1);
    expect(occurrences(successor, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(successor.indexOf(SERVING_NOTE_PREFIX)).toBeLessThan(
      successor.indexOf(PERSISTENCE_NOTE_TEXT)
    );
    expect(successor.endsWith(`\n\n${PERSISTENCE_NOTE_TEXT}`)).toBe(true);
  }, 30_000);

  test("R15d: #681 jump onto an ARMED sonnet cascade — sonnet's step serves with ITS OWN serving note, once; the origin role's note does not ride the jump", async () => {
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_HAIKU: HAIKU,
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
      }
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1 ?? 0).toBe(0); // the jump, never the local advance
    expect(calls.s0, text.slice(0, 600)).toBe(1); // sonnet's step 0 served the jump
    expect(calls.nm ?? 0).toBe(0); // armed: no nominal detour
    // THE PIN: before #1773 the sonnet step read TWO serving notes — the
    // haiku step's, leaked through the skip, and its own on top of it.
    const jumpedStep = systemText(lastOf("s0")) ?? "";
    expect(jumpedStep.startsWith(wireClient("You are terse."))).toBe(true);
    expect(names(lastOf("s0"), "`s0-ep@fake-s0`"), text.slice(0, 400)).toBe(true);
    expect(names(lastOf("s0"), H0), text.slice(0, 400)).toBe(false);
    expect(occurrences(jumpedStep, SERVING_NOTE_PREFIX)).toBe(1);
  }, 30_000);

  test("R15e: serving note switched off (`CLAUDISH_FAILOVER_REQUEST_NOTE=0`) — a LISTED step skips on size: its persistence note is still taken back", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0"; // read per request
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "h0-ep@*";
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h1).toBe(1);
    // The control: no serving note anywhere — only the persistence note rode
    // the skipped step.
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    expect(occurrences(systemText(lastOf("h0")) ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    // THE PIN: the skip restore is armed by EITHER note — with the serving
    // note off, the persistence note alone must still be taken back.
    expect(
      occurrences(systemText(lastOf("h1")) ?? "", PERSISTENCE_NOTE_TEXT),
      text.slice(0, 400)
    ).toBe(0);
  }, 30_000);

  test("R15f: a request with NO `system` — the skipped step's note does not make the successor's `system` two notes deep", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5"); // no `system` from the client
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h1).toBe(1);
    // The control: the step that skipped received a `system` made of its own
    // note alone.
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(1);
    // THE PIN: `undefined` is a legitimate "before" — the restore is armed by
    // the notes even when there was nothing to put back but absence. A holder
    // that reads "absent" as "nothing to restore" leaks here and only here.
    const successor = systemText(lastOf("h1")) ?? "";
    expect(names(lastOf("h1"), H1), text.slice(0, 400)).toBe(true);
    expect(names(lastOf("h1"), H0), text.slice(0, 400)).toBe(false);
    expect(occurrences(successor, SERVING_NOTE_PREFIX)).toBe(1);
  }, 30_000);
});

describe("#1773 — review probes (7790987706): no note at all, and a block-array `system`", () => {
  const HAIKU = "h0-ep@fake-h0>h1-ep@fake-h1";
  const H0 = "`h0-ep@fake-h0`";
  const H1 = "`h1-ep@fake-h1`";
  /** A serving note names its step's concrete, backticked (`failover.ts`). */
  const names = (raw: string | undefined, target: string): boolean =>
    (systemText(raw) ?? "").includes(target);
  /** The `system` shape Claude Code sends: a block array, not a string. */
  const BLOCKS = [
    { type: "text", text: "You are terse." },
    { type: "text", text: "Second block." },
  ];
  /** What those blocks make on an OpenAI-shaped wire (R2: joined by a blank line). */
  const CLIENT_BLOCKS = "You are terse.\n\nSecond block.";

  test("R16a: NO note at all (serving note off, gate off) — local advance: the successor carries the client's `system` byte-exact", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0"; // read per request
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    await r.text(); // drained: this probe asserts on the wire, not the answer
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    // The control: the step that skipped carried NO note of either kind — so
    // the holder had nothing to take down.
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    expect(occurrences(systemText(lastOf("h0")) ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    // THE PIN: "null when it appended none" — a holder armed with no target
    // would empty the client's `system` for the successor.
    expect(systemText(lastOf("h1"))).toBe(wireClient("You are terse."));
  }, 30_000);

  test("R16b: NO note at all — #681 jump: the nominal that serves the jump carries the client's `system` byte-exact", async () => {
    await spin(
      { sonnet: OPEN_A },
      {
        CLAUDISH_FAILOVER_HAIKU: HAIKU,
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      }
    );
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0";
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: "You are terse." });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1 ?? 0).toBe(0); // the jump, never the local advance
    expect(calls.oa, text.slice(0, 600)).toBe(1);
    // The control: no note of either kind rode the step that skipped.
    expect(occurrences(systemText(lastOf("h0")) ?? "", SERVING_NOTE_PREFIX)).toBe(0);
    expect(occurrences(systemText(lastOf("h0")) ?? "", PERSISTENCE_NOTE_TEXT)).toBe(0);
    // THE PIN: the same, on the path a #681 jump lands on.
    expect(systemText(lastOf("oa"))).toBe(wireClient("You are terse."));
  }, 30_000);

  test("R16c: block-array `system` — local advance: the client's two blocks, then the successor's own note, once", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_HAIKU: HAIKU, CLAUDISH_FAILOVER_ACTIVE: "haiku" } // no sonnet rule ⇒ no #681 jump
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const r = await postMessage("claude-haiku-5", { system: BLOCKS });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    // THE PIN: the restore is a reference swap, so it holds on an array only
    // because `appendSystemNote` copies. An in-place append would leave the
    // skipped step's note block inside the client's array — and so inside the
    // successor's `system`.
    const successor = systemText(lastOf("h1")) ?? "";
    expect(names(lastOf("h1"), H1), text.slice(0, 400)).toBe(true);
    expect(names(lastOf("h1"), H0), text.slice(0, 400)).toBe(false);
    expect(occurrences(successor, SERVING_NOTE_PREFIX)).toBe(1);
    expect(successor.startsWith(wireClient(CLIENT_BLOCKS))).toBe(true);
  }, 30_000);

  test("R16d: block-array `system` — #681 jump: the nominal that serves gets what the same blocks make with no skip", async () => {
    await spin(
      { sonnet: OPEN_A },
      {
        CLAUDISH_FAILOVER_HAIKU: HAIKU,
        CLAUDISH_FAILOVER_SONNET: OTHER,
        CLAUDISH_FAILOVER_ACTIVE: "haiku",
      }
    );
    endpointAnswer.h0 = vllmContextOverflow400;
    const jumped = await postMessage("claude-haiku-5", { system: BLOCKS });
    expect(jumped.status).toBe(200);
    expect(calls.h0).toBe(1);
    expect(calls.h1 ?? 0).toBe(0); // the jump, never the local advance
    expect(calls.oa).toBe(1);
    // The oracle: the SAME blocks on a nominal request that never skips —
    // measured in this test, not spelled out here.
    const reference = await postMessage("claude-sonnet-5", { system: BLOCKS });
    expect(reference.status).toBe(200);
    expect(calls.oa).toBe(2);
    const oracle = systemText(upstreamBody.oa?.[1]);
    expect(oracle).toBe(wireClient(CLIENT_BLOCKS)); // the oracle is checked too
    // THE PIN: the nominal that served the jump received exactly that.
    expect(systemText(upstreamBody.oa?.[0])).toBe(oracle);
  }, 30_000);
});

describe("#2027 — the persistence note on the Codex Responses wire", () => {
  const developerNote = {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: PERSISTENCE_NOTE_TEXT }],
  };

  test("R9: explicit `cx@` on /v1/messages — the note is the last input item", async () => {
    process.env.OPENAI_CODEX_API_KEY = "test-key"; // the API-key wire: api.openai.com, stubbed
    await spin({ sonnet: NOMINAL });

    // Control first: gate off ⇒ the client's system, verbatim.
    const control = await postMessage("cx@gpt-6.1-terra", { system: "You are terse." });
    expect(control.status).toBe(200);
    expect(calls.codex).toBe(1);
    const controlPayload = JSON.parse(lastOf("codex") ?? "{}");
    expect(controlPayload.instructions).toBe("You are terse.");
    expect("system" in controlPayload).toBe(false);
    expect(controlPayload.model).toBe("gpt-6.1-terra");
    expect(await control.text()).toContain("Hello from codex.");

    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "cx@gpt-6*"; // `cx@` ≡ `openai-codex@`
    const r = await postMessage("cx@gpt-6.1-terra", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.codex).toBe(2);
    const payload = JSON.parse(lastOf("codex") ?? "{}");
    expect(payload.instructions).toBe("You are terse.");
    expect(payload.input.at(-2)).toMatchObject({ type: "message", role: "user" });
    expect(payload.input.at(-1)).toEqual(developerNote);
    expect("system" in payload).toBe(false); // on this wire `system` IS `instructions`
    expect(occurrences(lastOf("codex") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(r.headers.get("x-claudish-served-model")).toContain("gpt-6.1-terra");
    expect((await r.text()).includes("Operator note (claudish)")).toBe(false);
    expect(noteLog.some((l) => l.includes("[PersistenceNote] cx@gpt-6.1-terra"))).toBe(true);
  }, 30_000);

  test("R9b: on a cx@ cascade step, the serving note stays in instructions and Bash keeps only command required", async () => {
    process.env.OPENAI_CODEX_API_KEY = "test-key";
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "cx@gpt-6*";
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: "cx@gpt-6.1-terra",
        CLAUDISH_FAILOVER_ACTIVE: "sonnet",
      }
    );
    const r = await postMessage("claude-sonnet-5", {
      system: [{ type: "text", text: "You are terse." }],
      tools: [
        {
          name: "Bash",
          description: "Run a command",
          input_schema: {
            type: "object",
            properties: {
              command: { type: "string" },
              timeout: { type: "number" },
              description: { type: "string" },
              run_in_background: { type: "boolean" },
              dangerouslyDisableSandbox: { type: "boolean" },
            },
            required: ["command"],
          },
        },
      ],
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Hello from codex.");
    expect(calls.codex).toBe(1);
    const payload = JSON.parse(lastOf("codex") ?? "{}");
    expect(payload.instructions).toStartWith(`You are terse.\n\n${SERVING_NOTE_PREFIX}`);
    expect(payload.instructions).not.toContain(PERSISTENCE_NOTE_TEXT);
    expect(payload.input.at(-1)).toEqual(developerNote);
    expect(payload.tools[0]).toMatchObject({
      type: "function",
      name: "Bash",
      strict: false,
      parameters: { required: ["command"] },
    });
  }, 30_000);

  test("R10: the OpenAI-compatible ingress reaches the same Responses placement", async () => {
    process.env.OPENAI_CODEX_API_KEY = "test-key";
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "openai-codex@gpt-6*"; // the canonical spelling
    await spin({ sonnet: NOMINAL });
    const r = await postChat("cx@gpt-6.1-terra", "You are terse.");
    expect(r.status).toBe(200);
    expect(calls.codex).toBe(1);
    const payload = JSON.parse(lastOf("codex") ?? "{}");
    expect(payload.instructions).toBe("You are terse.");
    expect(payload.input.at(-2)).toMatchObject({ type: "message", role: "user" });
    expect(payload.input.at(-1)).toEqual(developerNote);
    expect("system" in payload).toBe(false);
    // The client's JSON answer and the notice header carry none of it (#229).
    const body = await r.json();
    expect(JSON.stringify(body)).toContain("Hello from codex.");
    expect(JSON.stringify(body)).not.toContain("Operator note (claudish)");
    expect(r.headers.get("x-claudish-failover-notice") ?? "").not.toContain("Operator note");
  }, 30_000);
});

describe("#1751 — the note never rides the client's stream; a sub-agent request is a request", () => {
  test("R11: streamed cascade serve — the SSE carries the banner, never the note", async () => {
    await spin(
      { sonnet: NOMINAL },
      { CLAUDISH_FAILOVER_SONNET: OPEN_A, CLAUDISH_FAILOVER_SONNET_LABEL: "Open A" }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "fake-gpt-6*"; // model-only pattern
    endpointStatus.nm = 402;
    const r = await postMessage("claude-sonnet-5", {
      system: "You are terse.",
      stream: true,
      session: "sess-r11",
    });
    expect(r.status).toBe(200);
    const sse = await r.text();
    expect(sse).toContain("Hello from upstream.");
    expect(sse).toContain(SERVING_NOTE_PREFIX); // the #747 banner is for the human
    expect(sse).not.toContain("Operator note (claudish)");
    // Upstream, the model read it.
    expect(occurrences(lastOf("oa") ?? "", PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(r.headers.get("x-claudish-failover-notice") ?? "").not.toContain("Operator note");
  }, 30_000);

  test("R12: a sub-agent request served by a listed concrete carries the note like any other", async () => {
    await spin({ sonnet: OPEN_A });
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    const r = await postMessage("claude-sonnet-5", {
      system: "You are a search sub-agent.",
      session: JSON.stringify({ session_id: "sess-r12", cc_is_subagent: true }),
    });
    expect(r.status).toBe(200);
    expect(systemText(lastOf("oa"))).toBe(wireWithNote("You are a search sub-agent."));
  }, 30_000);
});

describe("#2004 — a step `_NOTE` that restates the #1751 instruction", () => {
  test("R17: the request-side note OFF (the default) — the persistence note rides once, and the step's `_NOTE` rides no request", async () => {
    // The duplication the inventory of #2004 found (issuecomment-8080001802):
    // a step `_NOTE` that restates the persistence instruction rode the request
    // BESIDE the persistence note — the serving note ended with the `_NOTE`,
    // and `appendPersistenceNoteOnce` compares the whole last `system` block,
    // so it did not see it. Ask 1 (default off) removes the case; this pin
    // keeps it from coming back.
    const NOTE = "Operator note: continue working until the task in hand is complete.";
    Reflect.deleteProperty(process.env, "CLAUDISH_FAILOVER_REQUEST_NOTE"); // the default since #2004
    await spin(
      { sonnet: NOMINAL },
      {
        CLAUDISH_FAILOVER_SONNET: OPEN_A,
        CLAUDISH_FAILOVER_SONNET_LABEL: "Open A",
        CLAUDISH_FAILOVER_SONNET_NOTE: NOTE,
      }
    );
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = GATE;
    endpointStatus.nm = 402; // the nominal's plan wall arms; the same request walks to step 0
    const r = await postMessage("claude-sonnet-5", { system: "You are terse." });
    expect(r.status).toBe(200);
    expect(calls.oa).toBe(1);
    const stepRaw = lastOf("oa") ?? "";
    // No request-side serving note at all…
    expect(occurrences(stepRaw, SERVING_NOTE_PREFIX)).toBe(0);
    // …and the step's own `_NOTE` rides no request: the instruction rides ONCE.
    expect(occurrences(stepRaw, NOTE)).toBe(0);
    expect(occurrences(stepRaw, PERSISTENCE_NOTE_TEXT)).toBe(1);
    expect(systemText(stepRaw)).toBe(wireWithNote("You are terse."));
    // The human channel is unchanged — the notice names the substitute.
    const text = await r.text();
    expect(text).toContain("Open A");
  }, 30_000);
});
