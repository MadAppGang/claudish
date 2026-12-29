/**
 * #2075 — the WALK HOLD: a session the overload walk served keeps that step
 * while its nominal bucket is still contended.
 *
 * The measurement that asks for it (hub usage ledger, sonnet role, 28/12):
 * a request that CHANGES model costs about four times one that stays (18 407
 * fresh tokens against 564 — 0,83 ¢ against 0,22 ¢ at DeepSeek's price), and
 * 11 % of the requests change model for 44 % of the fresh tokens. The cause is
 * ours: the #299-B walk serves "this request only" and writes no pin, so a
 * session is sent out again and again while the plan is contended, and every
 * return to the nominal pays the whole conversation again.
 *
 * The hold is the smallest thing that fixes the round trip: while the nominal
 * bucket is still refusing overloads, the session's next requests go straight
 * to the step that served it. It writes NO failure state (no arm, no mark, no
 * wall, no dwell pin) and it is OFF by default.
 *
 * One test per line of the issue's "Behaviour, precisely" (1 to 9):
 *   H1  1 — off by default (unset / empty / 0 / not all digits): nothing differs
 *   H1b 1 — the knob reads "0" and a non-numeric value as OFF
 *   H2  2 — the hold is keyed by role, nominal bucket and session: the next
 *          request of that session goes straight to the step that served it
 *   H3  2 — another session is not held
 *   H4  2 — the hold is written only when the walk's step SERVED
 *   H5  3 — the hold is read only while the contention signal is FRESH
 *   H6  4 — the expiry is fixed at the walk; a held request does not extend it
 *   H7  5 — the held step refuses ⇒ the hold is dropped, the request follows
 *          today's path (nominal first)
 *   H8  6 — never the LAST rung, unless CLAUDISH_FAILOVER_WALK_HOLD_LAST=1
 *   H9  7 — no failure state; a session under an ARMED cascade never reads it
 *   H9b 7 — #2102: a session that IS held (on a step that is NOT the
 *          cascade's first) stops reading the hold the moment its role is
 *          ARMED — and the step that serves it is the armed cascade's own
 *          first step, not the held one
 *   H10 8 — announced like a walk: the `[Failover] WALK-HOLD <role>` line and
 *          the notice that names the serving step
 *   H11 9 — excluded: no session, the liveness probe, x-claudish-no-failover
 *   H12 5 — the held step SKIPS this request (content refusal: a 200 turn with
 *          `x-claudish-step-skip: content`) ⇒ hold dropped, nominal first
 *   H13   — review, blocking (P1): after that skip, the answer the NOMINAL
 *          serves carries no notice naming the held step
 *   H14   — review, blocking (P2): after that skip, the nominal reads the
 *          request WITHOUT the held step's request-side note
 *   H15   — review (P2, the notes armed on the hub): same for the persistence
 *          note (#1751) and the compaction note (#2030)
 *
 * The route is exercised for real (an ephemeral port, a fetch stub for the
 * upstream) — no `Bun.serve` stub (#604): once a node:http server has lived in
 * the bun test process, every Bun.serve created afterwards is unreachable.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  classifyNominalBucket,
  isBucketWalled,
  isFailoverActive,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { readWalkHold, resetWalkHoldForTests } from "./fork/walk-hold.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { createProxyServer } from "./proxy-server.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — no fixed port: the proxy binds an ephemeral one and its URL
// is read from the running server.
let PROXY_PORT = 0;
const UPSTREAM_BASE = "http://127.0.0.1:19996";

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
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "DEEPSEEK_API_KEY",
  "CLAUDE_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_FABLE",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_SERVED_REOPENS",
  // #2075 — the hold's own knobs: a value leaking in from the host shell
  // would arm the hold inside the tests that must see it off.
  "CLAUDISH_FAILOVER_WALK_HOLD_MS",
  "CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS",
  "CLAUDISH_FAILOVER_WALK_HOLD_LAST",
  // #1751 / #2030 — the two other request-side notes a held attempt appends;
  // listed for the held step only by H15.
  "CLAUDISH_PERSISTENCE_NOTE_MODELS",
  "CLAUDISH_COMPACTION_NOTE_MODELS",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_CONNECT_RETRY_LINK",
  "CLAUDISH_CONNECT_RETRY_LINK_MAX",
  "CLAUDISH_CONNECT_RETRY_LINK_DELAYS_MS",
  "CLAUDISH_CONNECT_RETRY_MAX",
  "CLAUDISH_CONNECT_RETRY_DELAYS_MS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** `[Failover]` lines off BOTH channels: `log(msg, true)` markers go to
 *  stdout via console.log, `logStderr` lines carry the `[claudish]` prefix on
 *  stderr. The hold's marker is one of them. */
let failoverLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

/** Per-endpoint status override; unset ⇒ 200 (s0) or 529 (nm). */
let endpointStatus: Record<string, number> = {};
/** Per-endpoint body override: "content" makes the fake upstream answer the
 *  #1828 content refusal — a 400 SSE error frame naming `DataInspectionFailed`,
 *  which the handler turns into a labeled 200 turn carrying
 *  `x-claudish-step-skip: content; code=DataInspectionFailed`. */
let endpointShape: Record<string, "content" | undefined> = {};
/** The request bodies sent to each fake endpoint, in order — what the
 *  SERVING model reads (#747 / #2004 request-side notes). */
let sentBodies: Record<string, string[]> = {};

function healthySSE(): Response {
  const chunk = (delta: any, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse =
    chunk({ role: "assistant", content: "" }) +
    chunk({ content: "Hello from the cascade." }) +
    chunk({}, "stop") +
    "data: [DONE]\n\n";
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

/** #1828 — the measured content refusal: HTTP 400, a body that is an SSE
 *  error frame (never JSON) whose top-level `code` is the discriminator. The
 *  handler intercepts it and answers a labeled 200 turn with the skip header
 *  `content; code=DataInspectionFailed`. */
function contentRefusal400(): Response {
  const payload = JSON.stringify({
    request_id: "4f1c9e6a-2b7d-4c3a-9e15-8d0f6a2b3c41",
    code: "DataInspectionFailed",
    message: "Input text data may contain inappropriate content.",
  });
  return new Response(`event:error\ndata:${payload}`, {
    status: 400,
    headers: { "content-type": "text/event-stream" },
  });
}

/** sonnet walks s0→s1; the nominal is a fake custom endpoint (never a real key). */
const WALK_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;

const SONNET_NOMINAL = "nom-ep@fake-nom";
const bucketOfNominal = (nominal: string = SONNET_NOMINAL): string => {
  const nb = classifyNominalBucket(nominal, () => false);
  if (!("bucket" in nb))
    throw new Error("route test: custom-endpoint nominal must classify to a bucket");
  return nb.bucket;
};

/** The cascade under test — one step (s0) or two (s0→s1). `nominal` is the
 *  role's nominal (H9b: one that SHARES a step's bucket). */
function resetWalk(
  extra: Record<string, string> = {},
  steps = "s0-ep@fake-s0>s1-ep@fake-s1",
  nominal: string = SONNET_NOMINAL
): void {
  resetFailoverForTests({ ...WALK_ENV, CLAUDISH_FAILOVER_SONNET: steps, ...extra });
  setRoleNominalResolver((r) => (r === "sonnet" ? nominal : undefined));
}

function writeTestConfig(extra: Record<string, unknown> = {}): void {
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
        "nom-ep": ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        "s2-ep": ep("s2"),
      },
      ...extra,
    }),
    "utf-8"
  );
}

/** A turn of a NAMED session — the session is the hold's key. `text` replaces
 *  the user's message (H15 sends a condensation). */
async function postMessage(
  model: string,
  opts: { session?: string; headers?: Record<string, string>; text?: string } = {}
): Promise<Response> {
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
      stream: false,
      ...(opts.session ? { metadata: { user_id: { session_id: opts.session } } } : {}),
      messages: [{ role: "user", content: opts.text ?? "say hi" }],
    }),
  });
}

/** #1515 — the OpenAI-compatible ingress: the notice rides the response
 *  header there (#229), never the content. The session rides the OpenAI
 *  `user` field — the conversion carries it into `metadata.user_id`
 *  (openai-request-to-anthropic.ts), so the hold's key is the same one the
 *  Anthropic ingress uses. */
async function postChat(model: string, session?: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { connection: "close", "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: false,
      ...(session ? { user: session } : {}),
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0 };
  failoverLog = [];
  endpointStatus = {};
  endpointShape = {};
  sentBodies = {};
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeTestConfig();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  resetWalkHoldForTests();
  resetOverflowCapsForTests();
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith("https://api.anthropic.com/")) return healthySSE();
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const which = url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3);
    calls[which] = (calls[which] ?? 0) + 1;
    if (!sentBodies[which]) sentBodies[which] = [];
    sentBodies[which].push(typeof init?.body === "string" ? init.body : "");
    const status = endpointStatus[which] ?? (which === "nm" ? 529 : 200);
    if (endpointShape[which] === "content") return contentRefusal400();
    if (status === 529) return overload529();
    if (status >= 400)
      return new Response(JSON.stringify({ error: "stub failure" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    return healthySSE();
  }) as typeof fetch;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]")) failoverLog.push(line);
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: any[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]")) failoverLog.push(line);
    }
    realConsoleLog(...args);
  }) as any;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    const prevGrace = process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
    process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "100";
    try {
      await activeProxy.shutdown();
    } finally {
      if (prevGrace === undefined) delete process.env.CLAUDISH_SHUTDOWN_GRACE_MS;
      else process.env.CLAUDISH_SHUTDOWN_GRACE_MS = prevGrace;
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
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetFailoverForTests();
  resetWalkHoldForTests();
});

async function spin(map?: Record<string, string>): Promise<void> {
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    map ?? { sonnet: SONNET_NOMINAL },
    {
      quiet: true,
    }
  );
  PROXY_PORT = activeProxy!.port;
}

// ---- the pins -------------------------------------------------------------------

describe("#2075 — the walk hold: a served session keeps its step while the nominal is contended", () => {
  test("H1: OFF by default — the knob unset, the session's next request goes back to the nominal", async () => {
    await spin();
    resetWalk();
    const r1 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    // No knob: nothing differs from today — the next request re-probes the
    // nominal, which is exactly the round trip the hold exists to remove.
    const r2 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r2.status).toBe(200);
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(2);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD "))).toBe(false);
  }, 30_000);

  test("H1b: the knob reads '0' and a non-numeric value as OFF", async () => {
    await spin();
    resetWalk();
    for (const raw of ["0", "", "60s", "-1"]) {
      calls = { nm: 0, s0: 0, s1: 0 };
      process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = raw;
      await postMessage("claude-sonnet-5", { session: `sess-off-${raw}` });
      await postMessage("claude-sonnet-5", { session: `sess-off-${raw}` });
      expect(calls.nm).toBe(2);
      expect(calls.s0).toBe(2);
    }
  }, 30_000);

  test("H2: the knob on — the session's next request goes straight to the step that served it", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    const r1 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1); // the nominal refused (529)
    expect(calls.s0).toBe(1); // the walk served
    // The hold: the nominal is NOT called again — the session stays where it
    // was served, so the conversation is not re-read by a contended plan.
    const r2 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(2);
    // And a third one, still held.
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(3);
  }, 30_000);

  test("H3: the hold is keyed by session — another session is not held", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-a" });
    expect(calls.nm).toBe(1);
    const other = await postMessage("claude-sonnet-5", { session: "sess-b" });
    expect(other.status).toBe(200);
    expect(calls.nm).toBe(2); // another session re-probes the nominal
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("H4: the hold is written only when the walk's step SERVED", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    endpointStatus.s0 = 500; // the step fails too
    const r1 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r1.status).toBe(529); // the ORIGINAL overload surfaces
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    // No hold was written: the next request follows today's path.
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(2);
    // …and no hold was CONSULTED: a failed step leaves no trace, so the
    // second request never goes through the hold (neither the served line
    // nor the give-up line).
    expect(failoverLog.some((l) => l.includes("WALK-HOLD"))).toBe(false);
  }, 30_000);

  test("H5: the hold is read only while the contention signal is FRESH", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    // A zero freshness window: the contention must be simultaneous with the
    // request, which in practice means the hold is never read.
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS = "0";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("H6: the expiry is fixed at the walk — a held request does not extend it", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "800";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1); // held
    await new Promise((r) => setTimeout(r, 1100));
    // Past the expiry (measured from the WALK, not from the last read): the
    // session goes back to the nominal.
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(2);
  }, 30_000);

  test("H7: the held step refuses — the hold is dropped and the request follows today's path (nominal first)", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    endpointStatus.s0 = 500; // the held step is dead now
    const r2 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r2.status).toBe(529); // the ORIGINAL overload surfaces
    expect(calls.nm).toBe(2); // the nominal was tried FIRST, after the hold gave up
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD-GIVE-UP sonnet"))).toBe(true);
  }, 30_000);

  test("H8: never the LAST rung — the PAYG rung needs CLAUDISH_FAILOVER_WALK_HOLD_LAST=1", async () => {
    await spin();
    resetWalk({}, "s0-ep@fake-s0"); // a single-step cascade: s0 IS the last rung
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(2); // the last rung is not held without the switch
    expect(calls.s0).toBe(2);

    // The switch on: the same shape holds.
    calls = { nm: 0, s0: 0, s1: 0 };
    resetWalkHoldForTests();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_LAST = "1";
    await postMessage("claude-sonnet-5", { session: "sess-last" });
    expect(calls.nm).toBe(1);
    await postMessage("claude-sonnet-5", { session: "sess-last" });
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("H9: no failure state, and an ARMED cascade never reads the hold", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    // The hold wrote NO state: the role is not armed, the nominal's bucket is
    // not walled, the step is not marked.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("[Failover] ARM "))).toBe(false);
    expect(failoverLog.some((l) => l.includes("walled — count="))).toBe(false);

    // An armed cascade: the hold is not read at all (the cascade substitutes
    // on its own), and no WALK-HOLD line is printed.
    failoverLog = [];
    resetWalkHoldForTests();
    resetWalk({ CLAUDISH_FAILOVER_ACTIVE: "sonnet" });
    await postMessage("claude-sonnet-5", { session: "sess-armed" });
    await postMessage("claude-sonnet-5", { session: "sess-armed" });
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD "))).toBe(false);
  }, 30_000);

  test("H9b (#2102): a HELD session stops reading the hold the moment its role is ARMED", async () => {
    // H9 arms a session that was never held, so there is no hold to refuse.
    // Here the session IS held first — on a step that is NOT the cascade's
    // first, so the two paths are told apart by WHO SERVES: the nominal
    // shares step 0's bucket (it is the s0 endpoint), so the walk skips
    // step 0 (#348) and lands on step 1; a third step keeps step 1 off the
    // last rung, where no hold is written (H8).
    const NOMINAL_ON_S0 = "s0-ep@fake-nom";
    const CASCADE = "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2";
    await spin({ sonnet: NOMINAL_ON_S0 });
    resetWalk({}, CASCADE, NOMINAL_ON_S0);
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    endpointStatus.s0 = 529; // the nominal refuses
    const r1 = await postMessage("claude-sonnet-5", { session: "sess-held" });
    expect(r1.status).toBe(200);
    expect(calls.s0).toBe(1); // the nominal attempt
    expect(calls.s1).toBe(1); // the walk landed on step 1
    endpointStatus.s0 = 200;
    // Held: the next request goes straight to the step that served it.
    const r2 = await postMessage("claude-sonnet-5", { session: "sess-held" });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK-HOLD sonnet") && l.includes("s1-ep@fake-s1 (step 1)")
      )
    ).toBe(true);
    expect(calls.s1).toBe(2);
    expect(calls.s0).toBe(1);
    // The role is ARMED — and the hold is NOT reset: the arm and the hold
    // live in different stores (the hold in `walk-hold.ts`, the arm in
    // `failover.ts`), so this is exactly the state the guard arbitrates.
    failoverLog = [];
    resetWalk({ CLAUDISH_FAILOVER_ACTIVE: "sonnet" }, CASCADE, NOMINAL_ON_S0);
    expect(isFailoverActive("sonnet")).toBe(true);
    expect(readWalkHold("sonnet", bucketOfNominal(NOMINAL_ON_S0), "sess-held")).not.toBeNull();
    const r3 = await postMessage("claude-sonnet-5", { session: "sess-held" });
    expect(r3.status).toBe(200);
    await r3.text();
    // No hold was read: the armed cascade substitutes on its own, from ITS
    // first step.
    expect(failoverLog.some((l) => l.includes("WALK-HOLD"))).toBe(false);
    expect(calls.s1).toBe(2); // the HELD step did not serve
    expect(calls.s0).toBe(2); // the armed cascade's first step did
  }, 30_000);

  test("H10: announced like a walk — the WALK-HOLD line and the notice naming the serving step", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    const r = await postChat("claude-sonnet-5", "sess-hold");
    expect(r.status).toBe(200);
    await r.text();
    // The countable marker.
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD sonnet"))).toBe(true);
    // #1515 — the notice rides the header on the OpenAI ingress.
    const raw = r.headers.get("x-claudish-failover-notice");
    expect(raw).toBeTruthy();
    const text = Buffer.from(raw!, "base64").toString("utf-8");
    expect(text).toContain("s0-ep@fake-s0");
    expect(text).toContain("(HTTP 529 on the nominal attempt).");
    // The hold's scope, not the walk's "for this request only".
    expect(text).toContain("while the nominal stays contended");
  }, 30_000);

  test("H11: excluded — no session, the liveness probe and x-claudish-no-failover never read the hold", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    // A session to hold...
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.nm).toBe(1);

    // ...and a request WITHOUT a session: never held (there is nothing to
    // hold), and it re-probes the nominal.
    const noSession = await postMessage("claude-sonnet-5");
    expect(noSession.status).toBe(200);
    expect(calls.nm).toBe(2);

    // The liveness probe: the hold is not read for it.
    const probe = await postMessage("claude-sonnet-5", {
      session: "sess-hold",
      headers: { "x-claudish-probe": "1" },
    });
    await probe.text();
    expect(calls.nm).toBe(3);

    // The opted-out request: its nominal is its answer.
    const opted = await postMessage("claude-sonnet-5", {
      session: "sess-hold",
      headers: { "x-claudish-no-failover": "1" },
    });
    expect(opted.status).toBe(529);
    expect(calls.nm).toBe(4);
  }, 30_000);

  test("H12: a held step that SKIPS this request (content refusal, a 200 + skip header) drops the hold — nominal first again", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    const giveUps = () =>
      failoverLog.filter((l) => l.includes("[Failover] WALK-HOLD-GIVE-UP ")).length;
    const r1 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1); // served by s0 → the hold is written

    // The held step now REFUSES this request on the content class: the handler
    // answers a labeled 200 turn carrying `x-claudish-step-skip: content` — an
    // `ok` response the skip header is the only mark of (#2075 point 5).
    endpointShape.s0 = "content";
    const r2 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(r2.status).toBe(200); // today's path re-attempts and serves the labeled turn
    await r2.text();
    expect(calls.nm).toBe(2); // the hold was dropped: the nominal is tried first again
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK-HOLD-GIVE-UP sonnet") && l.includes("skip content")
      )
    ).toBe(true);
    expect(giveUps()).toBe(1);
    // No hold was written from a skip-labelled answer: the next request
    // re-probes the nominal again, no hold is read (one give-up, not two) and
    // no WALK-HOLD served line was ever printed.
    const r3 = await postMessage("claude-sonnet-5", { session: "sess-hold" });
    await r3.text();
    expect(calls.nm).toBe(3);
    expect(giveUps()).toBe(1);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD sonnet"))).toBe(false);
  }, 30_000);

  test("H13 (review P1): a held step that SKIPS leaves no notice on the answer the NOMINAL serves", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.s0).toBe(1); // served by s0 → the hold is written

    // The held step now refuses this request on the content class, and the
    // nominal — the plan that contended — answers. The hold gives up, today's
    // path runs, and the NOMINAL serves the request.
    endpointShape.s0 = "content";
    endpointStatus.nm = 200;
    const r = await postChat("claude-sonnet-5", "sess-hold");
    expect(r.status).toBe(200);
    await r.text();
    expect(calls.s0).toBe(2); // the held attempt, which refused…
    expect(calls.nm).toBe(2); // …then the nominal, which served
    expect(r.headers.get("x-claudish-served-model")).toBe("fake-nom");
    // #1515 — the notice rides the header on this ingress, and there is none
    // to ride: the held step did NOT serve this request and the nominal is not
    // a substitution. Before the fix the header named `s0-ep@fake-s0` "while
    // the nominal stays contended" on an answer the nominal had just produced.
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
    // The refusal is announced where it belongs: the countable give-up line.
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK-HOLD-GIVE-UP sonnet") && l.includes("skip content")
      )
    ).toBe(true);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-HOLD sonnet"))).toBe(false);
  }, 30_000);

  test("H14 (review P2): with the request note on, the nominal reads the request WITHOUT the held step's note", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1"; // #2004: the note the SERVING model reads
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.s0).toBe(1);

    endpointShape.s0 = "content";
    endpointStatus.nm = 200;
    sentBodies = {};
    const r = await postChat("claude-sonnet-5", "sess-hold");
    expect(r.status).toBe(200);
    await r.text();
    // The held step's own attempt DID read its note — that is the #747
    // contract for the model the request is sent to.
    expect(sentBodies.s0).toHaveLength(1);
    expect(sentBodies.s0[0]).toContain("s0-ep@fake-s0");
    // The nominal is another model: it receives the request the client sent.
    // The note names a step that refused, and "the nominal did not serve this
    // request" would be false of the very body it rides on.
    expect(sentBodies.nm).toHaveLength(1);
    expect(sentBodies.nm[0]).not.toContain("s0-ep@fake-s0");
    expect(sentBodies.nm[0]).not.toContain("while the nominal stays contended");
    expect(sentBodies.nm[0]).not.toContain("You are serving this session as");
  }, 30_000);

  test("H15 (review P2, the two notes armed on the hub): the nominal reads the request without the held step's persistence and compaction notes", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_HOLD_MS = "60000";
    // #1751 and #2030 — keyed on the concrete that serves, like the serving
    // note; listed for the HELD step only, so a note found on the nominal's
    // body can only have leaked from the held attempt.
    process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS = "fake-s0";
    process.env.CLAUDISH_COMPACTION_NOTE_MODELS = "fake-s0";
    await postMessage("claude-sonnet-5", { session: "sess-hold" });
    expect(calls.s0).toBe(1);

    endpointShape.s0 = "content";
    endpointStatus.nm = 200;
    sentBodies = {};
    // A condensation — the one request the compaction note (#2030) is for.
    const condensation =
      "Your task is to create a detailed summary of the conversation so far. Do not call any tools.";
    const r = await postMessage("claude-sonnet-5", { session: "sess-hold", text: condensation });
    expect(r.status).toBe(200);
    await r.text();
    // The held step's own attempt read both notes.
    expect(sentBodies.s0).toHaveLength(1);
    expect(sentBodies.s0[0]).toContain("Operator note (claudish)");
    expect(sentBodies.s0[0]).toContain("## Compact Instructions");
    // The nominal is not a listed target and did not refuse: its body carries
    // neither note — and it is the condensation the client sent.
    expect(sentBodies.nm).toHaveLength(1);
    expect(sentBodies.nm[0]).not.toContain("Operator note (claudish)");
    expect(sentBodies.nm[0]).not.toContain("## Compact Instructions");
    expect(sentBodies.nm[0]).toContain("create a detailed summary of the conversation so far");
  }, 30_000);
});
