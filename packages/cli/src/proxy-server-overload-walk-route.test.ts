/**
 * #299 part B — a nominal's TRANSIENT OVERLOAD walks the role cascade once,
 * writing no FAILURE state, through the real `handleWithCascade` loop.
 *
 * Measured driver (2026-10-02, hub, MiniMax-M3 = the haiku nominal): MiniMax
 * answered HTTP 529 `overloaded_error` on up to 30 % of attempts. A 529 is not
 * a quota wall, so nothing armed and nothing walked — every 529 reached the
 * client, one cron conversation was retried 12 times against the same
 * overloaded provider, then dropped. Part A (already merged) makes a relay
 * pass a hub 529 through instead of replaying it locally; part B is the hub's
 * own local serving: when the resolved target is the role's NOMINAL and it
 * fails with a transient-overload class, try the FIRST SERVABLE cascade step
 * ONCE for this request only — no arm, no stepFailures mark, no bucket wall,
 * no dwell pin. Same separation as the #170 re-forward (`no markFail`).
 *
 * Mutation proof (one per branch — each comment names its branch):
 *  - remove the walk (predicate forced false) ⇒ W1/W2/W9-W14 red (measured 10/8)
 *    (client gets the original refusal, step never called);
 *  - let the walk arm (`onNominalRefusal` on the overload) ⇒ W1 red at exactly
 *    `expect(isFailoverActive("sonnet")).toBe(false)`;
 *  - drop the kill-switch read ⇒ W3 red (s0 called with the walk off);
 *  - shrink the predicate to `s === 529` ⇒ P2 (503) + P3 (429-overloaded) +
 *    P5/W9 (400 connection_error) red, P4/W7 (burst, negative control) stay
 *    green — the 503/429 forms are pinned on the predicate, see the P block;
 *  - drop the native-bucket exclusion ⇒ W8 red (s0 called on a native 529);
 *  - walk to `steps[0]` instead of the first servable step ⇒ W10/W11 red
 *    (walk pays a dead step / routes a role name);
 *  - drop the walled-bucket skip (`isBucketWalled(providerBucketOf(concrete))
 *    continue;`) ⇒ W12 red — the clause was written but unpinned until
 *    review of #326 point 3 (mutation stayed 179/0);
 *  - drop the step arg at the TTL check (`isStepTtlFailed(fails?.[i])` —
 *    compiles, the param is optional) ⇒ W13 red — the #261 rebase hazard:
 *    a HEALTHY step closed by a future config _RESET reads servable, the
 *    closure living in the step's resetAt, not in the failure record;
 *  - rethrow in the walk's `catch` ⇒ W14 red — the client gets a terminal
 *    HTTP 400 routing error instead of the retryable 529 (review of #326);
 *  - drop the budget skip (#348) ⇒ W15 red — the walk fires into a request
 *    whose patience is already spent; drop the client-gone skip (#1209 2/2)
 *    ⇒ W16 red — the walk fires for a `stream:false` client that has left.
 *    (W16 used to pin the NEGATIVE result "no client-gone skip exists, an
 *    abort is undetectable pre-write on this stack". That was a measurement
 *    of bun 1.3.14, not a property of the stack: under bun >= 1.4 the
 *    request's signal aborts ~10 ms after the client's close — measured
 *    2026-11-26, official images, identical deps. The runtime the fix needs
 *    is published at boot as `/health` `clientGoneDetect`.)
 *  - drop the canonical bucketter for bare targets (#348) ⇒ W17 red — the
 *    wall on the route()-primary bucket is invisible to providerBucketOf;
 *  - drop the nominal-bucket skip (#348 part 3) ⇒ W18 red — the walk re-pays
 *    the same bucket whose capacity the 529 just refused.
 *  - (#1515, review of #1522) drop the walk's served-step record ⇒ W38/W38b/
 *    W39 red (the substitution is silent again); route the walk text through
 *    the ARMED banner builder ⇒ W41/W42 red (a connection error and a rung
 *    never called are announced as "exhausted"); drop the request-side note
 *    around the walk attempt ⇒ W40 red; drop its restore-on-failure ⇒ W41 red
 *    (the advanced step carries two stacked notes).
 *
 * #28 Groupe A — characterization (G1/G2 + P7): bare 502/504 on the nominal
 * are OUTSIDE the walk class today, so no walk, no arm, the bare status
 * surfaces. Widen the class to 502/504 (pending coordinator decision) and
 * these three go RED — that is their job: the widening must land as a
 * deliberate choice, not as predicate drift.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "./proxy-server.js";
import { isOverloadWalkClass, setPatientBackoffTimingsForTests } from "./handlers/composed-handler.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { hangUntilAborted } from "./test-support/stub-fetch.js";
import {
  armFailover,
  classifyNominalBucket,
  earliestWalledReprobeAt,
  isBucketWalled,
  isFailoverActive,
  markStepFailed,
  providerBucketOf,
  resetFailoverForTests,
  setRoleNominalBucketResolver,
  setRoleNominalResolver,
} from "./fork/failover.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702/#1719 — NO fixed port is claimed here. The proxy binds an ephemeral
// port (0) and its URL is read from the running server (`ProxyServer.port`,
// which `createProxyServer` resolves from `server.address()`).
let PROXY_PORT = 0;
const UPSTREAM_PORT = 19995;
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-role-failover-route.test.ts.
const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY", "ZAI_CODING_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY", "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY", "OPENAI_CODEX_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CODING_API_KEY", "LITELLM_API_KEY", "POE_API_KEY",
  "DEEPSEEK_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC", "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK", "CLAUDISH_FAILOVER_WALK_BUDGET_MS", "CLAUDISH_FAILOVER_1302_PATIENCE",
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_FAILOVER_SONNET", "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_AUTO", "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_REQUEST_NOTE",
  "CLAUDISH_FAILOVER_SERVED_REOPENS",
  "CLAUDISH_PROXY_KEY", "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  // #906 CR pin: the link ladder's scope is decided by these, so a value
  // leaking in from the host shell would silently arm it inside the walk tests.
  "CLAUDISH_RELAY_UPSTREAM", "CLAUDISH_CONNECT_RETRY_LINK",
  "CLAUDISH_CONNECT_RETRY_LINK_MAX", "CLAUDISH_CONNECT_RETRY_LINK_DELAYS_MS",
  "CLAUDISH_CONNECT_RETRY_MAX", "CLAUDISH_CONNECT_RETRY_DELAYS_MS",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** `[Failover]` lines off BOTH channels: `log(msg, true)` markers (WALK,
 *  STEP-ADVANCE…) go to stdout via console.log, `logStderr` lines (markStepFailed
 *  walls) carry the `[claudish]` prefix on stderr — the #274 file captured only
 *  the latter and would have been blind to this marker. */
let failoverLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

/** Per-endpoint status override; unset ⇒ 200 healthy (s0/s1) or 529 (nm). */
let endpointStatus: Record<string, number> = {};
/** Per-endpoint artificial latency (ms) before answering — W15/W16 need the
 *  nominal to answer LATE so the walk branch can observe a spent budget or a
 *  client that left while the nominal was still working. */
let endpointDelay: Record<string, number> = {};
/** #1209 2/2 (W22): endpoints that answer nothing until their attempt is
 *  aborted (the stub rejects on `init.signal`) — a still-generating upstream
 *  behind a `stream:false` client that has left. */
let endpointHang: Record<string, boolean> = {};
/** Endpoints whose 429 body is a BURST (no overload wording) rather than an
 *  overload-shaped 429 — W7's negative control needs both spellings. */
let burst429: Record<string, boolean> = {};
/** W33: when set to a bucket, the next `tr` hit walls it BEFORE answering —
 *  a concurrent request changing the delegation owner mid-attempt. */
let wallOnTrHit: string | null = null;
/** W34 (#906 CR): the nominal lives on a REMOTE host and its fetch THROWS
 *  ECONNREFUSED — the connect-blip shape the link ladder answers to. A
 *  loopback nominal could not pin the scope gate (the loopback guard alone
 *  nulls the policy), so the pin below needs a non-loopback URL. */
const REMOTE_NOM_BASE = "https://remote-nom.connect.test";
let nomRefused = false;
/** #1515: the raw upstream request body, per endpoint — the #747 (b)
 *  request-side serving note is read off it (which attempt carried one, and
 *  how many). */
let upstreamBody: Record<string, string[]> = {};
/** The prefix of every serving note/banner (`failover.ts`). */
const SERVING_NOTE_PREFIX = "[claudish] You are serving this session as";
const noteCount = (raw: string): number => raw.split(SERVING_NOTE_PREFIX).length - 1;
/** The block-0 text of a streamed `/v1/messages` answer — where a banner rides. */
function bannerOf(sse: string): string {
  let out = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let ev: any;
    try {
      ev = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    if (ev?.type === "content_block_delta" && ev.index === 0 && ev.delta?.type === "text_delta") out += ev.delta.text;
  }
  return out;
}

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

function quotaWall(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** #1883 — Kimi Coding's 5-hour wall, verbatim: HTTP 403, a window, no date.
 *  Stub key: endpointStatus[ep] = 4035. */
function kimiFiveHour403(): Response {
  return new Response(
    JSON.stringify({
      error: {
        type: "invalid_request_error",
        message:
          "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan",
      },
    }),
    { status: 403, headers: { "content-type": "application/json" } }
  );
}

/** The z.ai request-concurrency refusal on the wire (#679/#781): HTTP 429,
 *  `error.code 1302` in the body. ComposedHandler classifies the BODY and the
 *  re-enveloped response reaches the cascade carrying the busy;code=1302
 *  annotation — the walk opens through isConcurrencyRefusalWalk, exactly the
 *  hub-measured shape of #1124. Stub key: endpointStatus[ep] = 1302. */
function concurrencyRefusal429(): Response {
  return new Response(
    JSON.stringify({ error: { code: "1302", message: "Rate limit reached for requests" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }
  );
}

/** A prompt-size refusal (`classifyContextOverflow`). The client gets the #79 recovery
 *  turn: a 200 the proxy builds, marked `x-claudish-step-skip: context`.
 *  Stub key: endpointStatus[ep] = 1261. */
function contextOverflow400(): Response {
  return new Response(
    JSON.stringify({ error: { code: "1261", message: "Prompt exceeds max length" } }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** GLM Coding's real shape: a 429 whose body names the overload (isTransientOverload
 *  matches, so it is an overload — NOT a burst). */
function overload429(): Response {
  return new Response(
    JSON.stringify({
      error: { type: "rate_limit_error", message: "The server cluster is overloaded, try again later" },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

/** A per-minute BURST: same status, none of the overload wording — must NOT
 *  walk (and must NOT arm either: no quota/plan words). Carries a short
 *  Retry-After, as bursts do — that is also what keeps the transport's 429
 *  ladder fast in the test (1 s/retry instead of 2→30 s). */
function burst429Resp(): Response {
  return new Response(
    JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests — slow down" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } }
  );
}

/** The proxy's own synthesis of a transport failure to the nominal (#298 A):
 *  HTTP 400 + `"connection_error"` in the body (connection-error.ts). */
function connectionError400(): Response {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: "connection_error", message: "Connection to the upstream failed" },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** sonnet walks s0→s1; the nominal is a fake custom endpoint (never a real key). */
const WALK_ENV = {
  CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
  CLAUDISH_FAILOVER_AUTO: "1",
  CLAUDISH_FAILOVER_ARM_AFTER: "1",
} as Record<string, string>;

const SONNET_NOMINAL = "nom-ep@fake-nom";
const bucketOfNominal = () => {
  const nb = classifyNominalBucket(SONNET_NOMINAL, () => false);
  if (!("bucket" in nb)) throw new Error("route test: custom-endpoint nominal must classify to a bucket");
  return nb.bucket;
};

function resetWalk(extra: Record<string, string> = {}): void {
  resetFailoverForTests({ ...WALK_ENV, ...extra });
  setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
}

/** The three fake custom endpoints every test gets. Module scope so a test can
 *  rewrite the config BEFORE spin() with extra top-level fields — routing rules
 *  and endpoints both load at proxy startup, not per request (W17). */
function writeTestConfig(extra: Record<string, unknown> = {}, remoteNominal = false): void {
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
        // W34 (#906 CR): a REMOTE nominal, so the link-ladder scope gate —
        // not the loopback guard — is what the pin exercises.
        "nom-ep": remoteNominal
          ? { kind: "simple", url: `${REMOTE_NOM_BASE}/v1`, format: "openai", apiKey: "test-key" }
          : ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        // W20: the TARGET side of a `role:opus` delegation (opus's nominal
        // and its own cascade step); the fetch stub checks these FIRST.
        "tr-ep": ep("tr"),
        "t2-ep": ep("t2"),
        // W21 (#367): kw = the delegation's KEYWORD-BEARING concrete target
        // (its own bucket kw-ep), d0 = the prefill divert target, h5 = the
        // walking role's 529 nominal.
        "kw-ep": ep("kw"),
        "d0-ep": ep("d0"),
        "h5-ep": ep("h5"),
      },
      ...extra,
    }),
    "utf-8"
  );
}

async function postMessage(
  model: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    signal,
    headers: {
      "connection": "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** #1515: the OpenAI-compatible ingress — the notice rides the response
 *  header there (#229), never the content. */
async function postChat(model: string, stream = false): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
    method: "POST",
    headers: { connection: "close", "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

/** #1515: a STREAMING `/v1/messages` turn of a named session — the banner
 *  (block 0) path, which needs a session key to dedup per step. */
async function postMessageStream(model: string, sessionId: string): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      stream: true,
      metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0, native: 0 };
  failoverLog = [];
  endpointStatus = {};
  endpointDelay = {};
  endpointHang = {};
  burst429 = {};
  wallOnTrHit = null;
  nomRefused = false;
  upstreamBody = {};
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeTestConfig();
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  // #2004: the request-side serving note is OPT-IN. W40-W44 pin what the
  // walk's substitute reads on the request side, so the file turns it on
  // explicitly; W45 keeps the "0" spelling, and the DEFAULT (off) is pinned in
  // proxy-server-serving-note-route.test.ts.
  process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "1";
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    // The native lane (W8): stubbed so the test NEVER touches the real
    // api.anthropic.com, credential or not.
    if (url.startsWith("https://api.anthropic.com/")) {
      calls.native = (calls.native ?? 0) + 1;
      return overload529();
    }
    // W34 (#906 CR): the REMOTE nominal's host is refused at connect time —
    // the shape the link ladder answers to, on a non-loopback endpoint.
    if (url.startsWith(`${REMOTE_NOM_BASE}/`)) {
      calls.nm = (calls.nm ?? 0) + 1;
      if (nomRefused) {
        throw Object.assign(new Error("connect ECONNREFUSED 203.0.113.9:443"), {
          code: "ECONNREFUSED",
        });
      }
      return healthySSE();
    }
    // W17/W18 delegation targets: prefix matches, not the 2-char which-code.
    for (const key of ["tr", "t2"] as const) {
      if (url.startsWith(`${UPSTREAM_BASE}/${key}/`)) {
        calls[key] = (calls[key] ?? 0) + 1;
        // W33 (#628 review): a CONCURRENT request walls the target's nominal
        // bucket while this attempt is in flight, then the attempt serves 200
        // — the state change the delegation-owner resolution must not observe.
        if (key === "tr" && wallOnTrHit) {
          armFailover("opus", "W33: a concurrent request walled opus's nominal DURING the attempt", wallOnTrHit);
          wallOnTrHit = null;
        }
        const st = endpointStatus[key] ?? 200;
        if (st === 0 || st === 200) return healthySSE();
        if (st === 402) return quotaWall();
        if (st === 529) return overload529();
        if (st === 429) return burst429[key] ? burst429Resp() : overload429();
        return new Response(JSON.stringify({ error: "stub failure" }), { status: st, headers: { "content-type": "application/json" } });
      }
    }
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    const which = url.slice(UPSTREAM_BASE.length + 1, UPSTREAM_BASE.length + 3);
    calls[which] = (calls[which] ?? 0) + 1;
    (upstreamBody[which] ??= []).push(typeof init?.body === "string" ? init.body : String(init?.body ?? ""));
    // #1209 2/2 (W22): an endpoint that answers NOTHING until its attempt is
    // cancelled — the upstream is still generating, as the incident's were.
    // Unlike the delays and statuses below, it honours `init.signal` (it
    // rejects on abort): that is what lets a departed client's cancellation
    // reach the handler and produce the marked client-gone answer.
    if (endpointHang[which]) return hangUntilAborted(new Request(input, init));
    if (endpointDelay[which]) await new Promise((r) => setTimeout(r, endpointDelay[which]));
    const status = endpointStatus[which] ?? (which === "nm" ? 529 : 200);
    if (status === 1302) return concurrencyRefusal429();
    if (status === 1261) return contextOverflow400();
    if (status === 4035) return kimiFiveHour403();
    if (status === 402) return quotaWall();
    if (status === 529) return overload529();
    if (status === 429) return burst429[which] ? burst429Resp() : overload429();
    if (status === 400) return connectionError400();
    if (status >= 400) return new Response(JSON.stringify({ error: "stub failure" }), { status, headers: { "content-type": "application/json" } });
    return healthySSE();
  }) as typeof fetch;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]") || line.includes("[ClientGone]")) failoverLog.push(line);
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;
  console.log = ((...args: any[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (line.includes("[Failover]") || line.includes("[ClientGone]")) failoverLog.push(line);
    }
    // Re-emit so a failing run still shows the proxy's operator markers.
    realConsoleLog(...args);
  }) as any;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    // #630: W16/W22's abandoned request (client aborted, handler still
    // working) is CONSUMABLE work by the shutdown gate — it arrived complete
    // and its response is not yet written — so a default-grace shutdown waits
    // 30 s and blows the 5 s hook timeout. Cleanup pays a token grace, never
    // the real one.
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
});

async function spin(
  map?: Record<string, string>,
  anthropicApiKey?: string
): Promise<void> {
  // Default: the proxy owns the modelMap — sonnet resolves to the fake custom
  // endpoint that answers 529, so the NOMINAL attempt reaches a real upstream
  // (a bare claude-* with no map would go to the NativeHandler and 403 on
  // shape A). W8 passes NO map + a stub sk-ant key so the nominal IS native.
  activeProxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    anthropicApiKey,
    map ?? { sonnet: SONNET_NOMINAL },
    { quiet: true }
  );
  PROXY_PORT = activeProxy!.port;
}

// ---- the pins -------------------------------------------------------------------

describe("#299 B — nominal transient overload walks the cascade once, zero failure state", () => {
  test("W1: nominal 529 → step 0 serves; no arm, no bucket wall, one WALK marker", async () => {
    await spin();
    resetWalk();
    // nm answers 529; s0 answers 200.
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the overloaded nominal, paid once
    expect(calls.s0).toBe(1); // the walk's one attempt
    expect(calls.s1).toBe(0); // bounded — never deeper

    // THE PIN: no state changed. The 529 is not a wall, so the role is not
    // armed and the bucket is not walled — the NEXT request re-probes the
    // nominal instead of riding the cascade for a 10-min TTL.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);

    // The countable marker, one per walk.
    expect(
      failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("529"))
    ).toBe(true);
  }, 30_000);

  test("W2: nominal 529 then step 0 ALSO fails → the client gets the ORIGINAL 529, no further walk", async () => {
    await spin();
    resetWalk();
    endpointStatus.s0 = 500; // the step fails too
    const r1 = await postMessage("claude-sonnet-5");
    // The original overload surfaces — never the step's own incident.
    expect(r1.status).toBe(529);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // bounded to ONE walk
    // Still no state, even though the step failed.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W3: kill switch CLAUDISH_FAILOVER_OVERLOAD_WALK=0 → no walk, the 529 surfaces", async () => {
    await spin();
    resetWalk();
    // The kill switch is read per-request off process.env (like the other
    // per-request switches — CLAUDISH_NATIVE_MODEL_PIN): the fleet flips it
    // mid-flight and a cached value would need a proxy restart. So it is set
    // here directly, not through the initFailover env object.
    process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK = "0";
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(529);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // never walked
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W4 control: a QUOTA 402 on the nominal still ARMS (the walk is overload-only)", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 402; // quota wall, not an overload
    const r1 = await postMessage("claude-sonnet-5");
    // The existing armed behavior: ARM_AFTER=1 arms on the first quota refusal
    // and the retry serves step 0 — but the role is now ARMED, the exact
    // contrast the overload walk must NOT produce.
    expect(r1.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(true);
    expect(isBucketWalled(bucketOfNominal())).toBe(true);
    // No WALK marker on this path — the quota branch is untouched.
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
  }, 30_000);

  test("W7 negative: a 429 BURST (no overload wording) neither walks nor arms", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 429;
    burst429.nm = true; // "Too many requests — slow down" + Retry-After: 1
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(429);
    expect(calls.s0).toBe(0); // never walked
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false); // and never armed either
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
  }, 60_000);

  // #1477 scope — pin contributed by the #1478 review (po-2028). The
  // `concurrencyRefusal &&` gate on `walkOwnsIt` (composed-handler.ts) keeps a
  // NON-1302 overload on its pre-#1477 path: patience first, then the walk.
  // Without the gate every other pin stayed green (174 / 174 in that review),
  // because the walk pins drive the nominal with a direct 529, which never
  // enters the patience. Mutation: drop the gate ⇒ red here (nm=6, no
  // `patient retry` line). Pays the transport's 429 ladder (~60 s).
  test("W1477: a NON-1302 overload on the nominal pays the patience BEFORE the walk (#1477 scope)", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 429; // the mock answers overload429(): isTransientOverload
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    const inner = console.log;
    const seen: string[] = [];
    console.log = ((...a: any[]) => { seen.push(a.join(" ")); inner(...a); }) as typeof console.log;
    try {
      const r1 = await postMessage("claude-sonnet-5");
      expect(r1.status).toBe(200);
      expect(calls.s0).toBe(1);
      expect(seen.some(l => l.includes("patient retry"))).toBe(true);
    } finally {
      console.log = inner;
      setPatientBackoffTimingsForTests(null);
    }
  }, 150_000);

  // #28 Groupe A — CHARACTERIZATION, not a fix: a BARE 502/504 from the
  // nominal is outside isOverloadWalkClass (503/429-worded/529/400-conn only),
  // so today the walk never fires, nothing arms, and the client eats the bare
  // status. A gateway 502/504 is exactly the "infrastructure died between us
  // and the provider" shape (nginx up, backend down; LB timeout), but unlike
  // 503/529 it carries no provider-authored signal — widening the class is a
  // policy decision (#28, coordinator pending), and these pins document the
  // current edge so a widening shows up as a deliberate red here, forced to
  // choose walk-vs-arm explicitly, instead of drifting in silently.
  test("G1 (#28 A): bare 502 on the nominal does NOT walk — the client sees the 502, zero state", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 502; // stub branch `status >= 400`: bare JSON, no overload wording
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(502); // surfaced as-is
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // never walked
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
  }, 30_000);

  test("G2 (#28 A): bare 504 on the nominal does NOT walk — same shape, timeout tier", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 504;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(504);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
  }, 30_000);

  test("W8: a NATIVE-lane 529 does NOT walk — the client's own credential, announced substitutions only", async () => {
    // EMPTY modelMap (not undefined — `map ?? default` would restore it): bare
    // claude-sonnet-5 resolves to NativeHandler, whose bucket is
    // anthropic-native/<model>. The client SENDS an sk-ant- key (the ai-01
    // passthrough shape) so the #296 guard lets it through, and the fetch stub
    // answers 529 — no real network, ever.
    await spin({});
    resetWalk();
    const r1 = await postMessage("claude-sonnet-5", { "x-api-key": "sk-ant-test-walk" });
    expect(r1.status).toBe(529);
    expect(calls.native).toBe(1); // the nominal WAS reached and refused
    expect(calls.s0).toBe(0); // the walk is excluded on the native lane
    expect(calls.s1).toBe(0);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
  }, 30_000);

  test("W9: HTTP 400 connection_error on the nominal walks (#298 A, clause from #302)", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 400; // stub body: {"type":"connection_error",…}
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("400"))).toBe(true);
  }, 30_000);

  // ─── #906 CR (second round) — the link ladder stays OFF the hub ────────────
  //
  // The hub shape ai-01 asked to pin: no CLAUDISH_RELAY_UPSTREAM, a cascade
  // rule with one step, and the nominal's host REFUSED at connect time. The
  // first #906 cut armed the link ladder for "mono-candidate" (solo) handlers
  // — which is exactly what a cascade-backed role's nominal is (an explicit
  // provider@model comes back as a solo ComposedHandler). But the 400 that
  // synthesized is walk-class (#299 B, P5) and the walk serves the step in the
  // SAME request: the ladder only stacked up to 7.5 s of sleeps in front of a
  // walk that already recovers the turn, on every role, every time. The solo
  // arm is gone; these two pins are its tombstone.
  test("W34a (#906 CR): hub shape — a REFUSED remote nominal pays ONE fetch, the walk serves the step, no ladder", async () => {
    writeTestConfig({}, true); // nom-ep URL → REMOTE_NOM_BASE (non-loopback)
    await spin();
    resetWalk();
    nomRefused = true; // the nominal's host throws ECONNREFUSED on every fetch
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // the STEP served, not the connect 400
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // THE PIN: one fetch — no 1+3 ladder on the hub
    expect(calls.s0).toBe(1); // the walk's one attempt served
    // Still no plan state: a connect blip is transport, not a wall (#299 B).
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("400"))).toBe(true);
  }, 30_000);

  // The exact behavior a RE-ADDED scope arm would produce, produced here
  // through the operator force: 1 + LINK_MAX fetches at the refused nominal
  // before the walk even sees the 400. Delays zeroed so the pin costs no
  // sleep — the count is the assertion, not the wall clock.
  test("W34b (#906 CR): with CLAUDISH_CONNECT_RETRY_LINK=1 the same shape reads 4 fetches — the mutation the gate blocks", async () => {
    writeTestConfig({}, true);
    process.env.CLAUDISH_CONNECT_RETRY_LINK = "1";
    process.env.CLAUDISH_CONNECT_RETRY_LINK_DELAYS_MS = "0,0,0";
    await spin();
    resetWalk();
    nomRefused = true;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // the walk still recovers the turn…
    expect(calls.nm).toBe(4); // …but after 1 + LINK_MAX (3) refused fetches
    expect(calls.s0).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W10: step 0 already in per-step backoff → the walk serves the FIRST SERVABLE step (s1)", async () => {
    await spin();
    resetWalk();
    // A weekly wall on step 0's provider: the step is TTL-failed, so a walk to
    // steps[0] would be a round-trip at a target we know is dead.
    markStepFailed("sonnet", 0, "test: step 0 pre-failed (weekly wall)");
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // skipped — known dead
    expect(calls.s1).toBe(1); // the first SERVABLE step served the walk
    expect(isFailoverActive("sonnet")).toBe(false); // still no wall, no arm
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  test("W11: a role-step whose delegation cannot resolve is SKIPPED, never routed as a model id", async () => {
    await spin();
    // Cascade: step 0 = role:fable (no fable cascade, no nominal resolver for
    // fable ⇒ the delegation yields null), step 1 = a real endpoint.
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "role:fable>s1-ep@fake-s1" });
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // served by s1 — "fable" never hit the wire
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  // Review of #326 point 3 — the walled-bucket skip clause was written but
  // UNPINNED: ai-01's mutation deleting `if (isBucketWalled(providerBucketOf(
  // concrete))) continue;` ran 179/0. Distinct from W10, whose step 0 is dead
  // on the BACKOFF plane (a stepFailures record): here the step is HEALTHY on
  // that plane (no record, count 0) and dead on the WALL plane only — a
  // weekly wall on its provider bucket, armed exactly as production arms one.
  test("W12: step 0's provider bucket WALLED (healthy step, no failure record) → the walk serves step 1", async () => {
    await spin();
    resetWalk();
    // Bucket computed the way the walk computes it (providerBucketOf of the
    // concrete target), and the arm asserted so a silent no-op of the setup
    // fails HERE rather than as a misleading s0 count below. Requires
    // CLAUDISH_FAILOVER_AUTO=1 (WALK_ENV carries it — armFailover is a no-op
    // without it).
    const bucketOfStep0 = providerBucketOf("s0-ep@fake-s0");
    expect(armFailover("sonnet", "test: weekly wall on step 0's provider", bucketOfStep0)).toBe(true);
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the nominal's OWN bucket is unwalled — still probed first (#275: no contagion)
    expect(calls.s0).toBe(0); // skipped: walled bucket, exactly like the armed resolver
    expect(calls.s1).toBe(1); // the first SERVABLE step served the walk
    // The walk itself wrote no wall on the NOMINAL's bucket (the only wall
    // live is the test's own, on step 0's provider).
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  // Review of #326 point 2 — the #261 rebase hazard: resolveTransientStep
  // called isStepTtlFailed(fails?.[i]) WITHOUT the step. The param is
  // optional so it compiles, and the #261 closure plane lives in the step's
  // resetAt, not in the failure record — a HEALTHY step closed by a future
  // config _RESET therefore read servable here while the armed resolver
  // would never select it. No rebase conflict could ever surface this; only
  // the pin can.
  test("W13: step 0 CLOSED by a future _RESET (healthy, never failed) → the walk serves step 1 (#261 rebase)", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET_RESET: "2097-01-01T00:00:00Z" });
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // closed by _RESET — never selected, failure-free or not
    expect(calls.s1).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false); // a closure is not a wall
    // The #261 startup attestation fired — proves the env date parsed (an
    // unparseable one would warn and fall back to open, and s0 would be 1).
    expect(failoverLog.some((l) => l.includes("[Failover] CLOSED sonnet[0]"))).toBe(true);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  // The walk's `catch` is load-bearing, not defensive: a step whose provider
  // has no credential makes getHandlerForRequest THROW a RoutingError, zero
  // upstream calls paid. #769 — that is an IMPASSE, not an attempt failure:
  // the walk advances one hop exactly like a budget refusal, so a host-local
  // routing gap costs the request one step instead of the whole cascade.
  // Before #769 the catch swallowed the throw as a classless failure and the
  // ORIGINAL 529 surfaced. The kimi key vars are in SANDBOX_ENV_KEYS, so the
  // throw is guaranteed and hermetic.
  test("W14: the walk step UNROUTABLE (no credential) → the walk advances and serves the next step (#769)", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the overloaded nominal, paid once
    expect(calls.s1).toBe(1); // the unroutable step 0 was skipped, step 1 served
    expect(calls.native).toBe(0);
    // No fleet state from the skip (#769 AC d): the step is healthy, the host
    // simply cannot route it.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 0"))).toBe(true);
    expect(
      failoverLog.some((l) => l.includes("[Failover] WALK-SKIP sonnet") && l.includes("reason=unroutable"))
    ).toBe(true);
  }, 30_000);

  // #769 — the advance is bounded to ONE hop like everything the walk buys: a
  // second unroutable target surfaces the ORIGINAL overload (retryable 529),
  // never a routing 400 and never an unbounded scan of the cascade.
  test("W14b: BOTH walk targets unroutable → the ORIGINAL 529, no 400, no state (#769)", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>kimi@fake-kimi2" });
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(529); // the nominal's own overload, retryable
    const body = await r1.text();
    expect(body).toContain("server cluster is currently under high load"); // the ORIGINAL body
    expect(body).not.toContain("could not be routed"); // no routing refusal smuggled in
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(0); // nothing callable on either target
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // #769 Site A — the ARMED loop (not the walk) hitting an unroutable step.
  // The step is skipped through the SAME request-scoped `skippedSteps` set the
  // #431 family uses (no failure mark, no wall), and the next step serves.
  test("U1: an ARMED cascade whose step 0 is unroutable → step 1 serves, no mark (#769)", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    // Arm the NOMINAL's bucket so the loop resolves the cascade from attempt 0.
    expect(armFailover("sonnet", "test: nominal walled, cascade engaged", bucketOfNominal())).toBe(true);
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(0); // walled nominal — never probed
    expect(calls.s0).toBe(0); // unroutable — construction threw before any call
    expect(calls.s1).toBe(1); // the skip landed on the next step
    // The skip marker names the step and the reason (countable, forceConsole).
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] SKIP sonnet[0]") &&
          l.includes("reason=unroutable") &&
          l.includes("kimi@fake-kimi")
      )
    ).toBe(true);
    // No step marked failed: the marker for a marked step is STEP-ADVANCE.
    expect(failoverLog.some((l) => l.includes("STEP-UNROUTABLE sonnet"))).toBe(false);
  }, 30_000);

  // #769 AC 6 — the LAST step unroutable cannot skip: the cascade refuses in
  // the labelled overload form (529 + `x-claudish-step-skip: unroutable`), not
  // with a client-shaped routing 400 — the gap is host-local, not the
  // caller's fault.
  test("U2: LAST step unroutable → labelled 529 refusal, never a routing 400 (#769)", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>kimi@fake-kimi" });
    expect(armFailover("sonnet", "test: nominal walled, cascade engaged", bucketOfNominal())).toBe(true);
    // Step 0 benched through the plane the ARMED resolver reads (a live step
    // failure record — a bucket wall is a walk-only skip, W12), so the
    // resolver hands back the LAST (unroutable) one.
    markStepFailed("sonnet", 0, "test: step 0 benched", undefined, { concrete: "s0-ep@fake-s0" });
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(529); // the labelled refusal, retryable
    expect(r1.headers.get("x-claudish-step-skip")).toContain("unroutable");
    const body = await r1.text();
    const parsed = JSON.parse(body);
    expect(parsed.error.type).toBe("overloaded_error");
    expect(parsed.error.message).toContain("has no routable step on this host");
    expect(parsed.error.message).toContain("kimi@fake-kimi");
    // The env-var hint of the underlying RoutingError reaches the operator.
    expect(parsed.error.message).toContain("KIMI_API_KEY");
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(0);
    expect(failoverLog.some((l) => l.includes("[Failover] STEP-UNROUTABLE sonnet[1]"))).toBe(true);
  }, 30_000);

  // #769 review R1 (31/10) — an unroutable concrete is never PAID, and the
  // #609 walk's exclusion set was built only from what a request paid, so the
  // walk re-offered the SAME dead delegation concrete (with `attempt--`) until
  // the candidate bound was hit, and only then skipped the step — the
  // delegation's own routable steps were never tried (measured: two
  // `trying kimi@fake-kimi` lines, then SKIP, t2 never called). The catch now
  // records the dead concrete in `triedConcretes` BEFORE walking, so the very
  // first DELEGATION-WALK lands on the target's own step. RED when the
  // `excluded.add(concrete)` is dropped.
  test("U3: an unroutable DELEGATION nominal does not loop the walk — the target's own step serves (R1, #769)", async () => {
    // opus's failover-side nominal is UNROUTABLE (no kimi credential in the
    // sandbox — the resolver, not the modelMap, is what the delegation reads,
    // see resolveDelegationExcluding); opus's cascade step (t2) is healthy.
    await spin();
    resetWalk({
      CLAUDISH_FAILOVER_SONNET: "role:opus>s1-ep@fake-s1",
      CLAUDISH_FAILOVER_OPUS: "t2-ep@fake-t2",
    });
    setRoleNominalResolver((r) =>
      r === "sonnet" ? SONNET_NOMINAL
      : r === "opus" ? "kimi@fake-kimi"
      : undefined
    );
    // Wall the SONNET nominal's bucket so the cascade serves from attempt 0.
    expect(armFailover("sonnet", "test: nominal walled, cascade engaged", bucketOfNominal())).toBe(true);
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.t2).toBe(1); // the delegation advanced to the TARGET's step
    expect(calls.s1).toBe(0); // sonnet's step 1 never paid — t2 served first
    // The dead nominal is offered to the walk ZERO times (the pre-fix loop
    // logged `trying kimi@fake-kimi (opus nominal)` twice before skipping).
    expect(failoverLog.some((l) => l.includes("trying kimi@fake-kimi"))).toBe(false);
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] DELEGATION-WALK sonnet[0]") && l.includes("trying t2-ep@fake-t2 (opus step 0)")
      )
    ).toBe(true);
  }, 30_000);

  // Review of #331 (06/10) point 1 — the ONE-SHOT walk used bare
  // isStepTtlFailed at resolveTransientStep, the exact order resolveSkipping-
  // Failed was just fixed for. Setup: sonnet[0] = role:opus marked against
  // opus's nominal (tr) while that delegation still pointed there; since then
  // the wall crossed to opus's own step (t2), so the delegation resolves to t2
  // — the frozen concrete is LEFT, the step is probeable. Bare isStepTtlFailed
  // freezes it anyway: the walk then pays step 1 (s1) instead of serving the
  // delegation. RED under the mutation; green since stepTtlBinds replaced it.
  test("W20: a role-step frozen on a concrete its delegation LEFT is still servable by the walk", async () => {
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    try {
      await spin({ sonnet: SONNET_NOMINAL, opus: "tr-ep@fake-tr" });
      resetWalk({
        CLAUDISH_FAILOVER_SONNET: "role:opus>s1-ep@fake-s1",
        CLAUDISH_FAILOVER_OPUS: "t2-ep@fake-t2",
      });
      // The step is marked WHILE the delegation resolves to the target's
      // nominal (tr) — the concrete the record must name.
      markStepFailed("sonnet", 0, "test: role-step walled on the target's nominal", undefined, {
        concrete: "tr-ep@fake-tr",
      });
      // The delegation ADVANCES: opus's nominal is walled (ttl 24h > the
      // clock advance, so the wall is still up), opus resolves its own step.
      expect(
        armFailover("opus", "test: the delegation's nominal walled since the mark", providerBucketOf("tr-ep@fake-tr"))
      ).toBe(true);
      clock += 1000; // between requests — a delegation CAN move here
      const r1 = await postMessage("claude-sonnet-5");
      expect(r1.status).toBe(200);
      expect(calls.nm).toBe(1);
      expect(calls.tr).toBeUndefined(); // the frozen concrete is never re-paid
      expect(calls.t2).toBe(1); // the delegation's CURRENT concrete served the walk
      expect(calls.s1).toBe(0); // …and the walk did NOT jump past the step
      expect(
        failoverLog.some(
          (l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("t2-ep@fake-t2") && l.includes("step 0")
        )
      ).toBe(true);
    } finally {
      Date.now = realNow;
    }
  }, 30_000);

  // #367 — the walk's delegated SUCCESS books the owner bucket from an
  // ALREADY-CONCRETE target. The site used nominalBucketOfModel, whose
  // request-side mapping re-maps a role-keyworded concrete onto
  // modelMap[role] — here the delegation's concrete `kw-ep@fake-sonnet-kw`
  // (its OWN bucket: kw-ep) re-mapped onto modelMap.sonnet = nom-ep@fake-nom
  // (keyword-free) — the same defect class as the #348 walk bucketer (W19),
  // on the walk's DELEGATED-success branch this time. The observable: a
  // pending (opus|nom-ep) recovery seeded by a direct opus divert under a
  // nom-ep wall gets consumed by a walk success that drew on kw-ep — a
  // FALSE "RECOVERED opus (nom-ep)" announced while the wall is live.
  // RED under nominalBucketOfModel-as-bucketer.
  test("W21: a role-keyworded delegation CONCRETE books the owner bucket as ITSELF (walk success)", async () => {
    // Proxy modelMap: sonnet/opus map to nom-ep (so the request-side bucket
    // of a claude-opus-* request IS nom-ep), haiku maps to a dedicated 529
    // nominal. The FAILOVER-side nominals come from the injected resolver
    // below — opus's is keyword-bearing, the divergence #367 pins.
    await spin({ sonnet: "nom-ep@fake-nom", opus: "nom-ep@fake-nom", haiku: "h5-ep@fake-h5" });
    resetWalk({
      CLAUDISH_FAILOVER_HAIKU: "role:opus",   // the walk's delegated step
      CLAUDISH_FAILOVER_OPUS: "role:sonnet",  // the prefill divert's step
    });
    setRoleNominalResolver((r) =>
      r === "opus" ? "kw-ep@fake-sonnet-kw"
      : r === "sonnet" ? "d0-ep@fake-d0"
      : r === "haiku" ? "h5-ep@fake-h5"
      : undefined
    );
    endpointStatus.h5 = 529; // the walking role's nominal overloads
    // opus's REQUEST-side nominal bucket (nom-ep, via the proxy modelMap)
    // walled: a direct opus request diverts and seeds a pending recovery.
    expect(armFailover("opus", "test: request-side nominal bucket walled", "nom-ep")).toBe(true);

    // Request 1 (prefill): opus diverts under the nom-ep wall → its step
    // role:sonnet → sonnet's (failover-side) nominal d0 → 200. Seeds
    // servedUnderWall(opus|nom-ep).
    const r1 = await postMessage("claude-opus-5");
    expect(r1.status).toBe(200);
    expect(calls.d0).toBe(1);

    // Request 2 (THE PIN): haiku's nominal 529s → the walk takes the first
    // servable step (role:opus → kw, healthy, bucket kw-ep ≠ the walled
    // nom-ep) → delegated success → owner-side onNominalSuccess on the
    // target's OWN bucket (kw-ep) — nothing pending there.
    const r2 = await postMessage("claude-haiku-5");
    expect(r2.status).toBe(200);
    expect(calls.kw).toBe(1);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK haiku one-shot") && l.includes("kw-ep@fake-sonnet-kw"))).toBe(true);
    expect(failoverLog.find((l) => l.includes("RECOVERED opus"))).toBeUndefined(); // no false recovery
    expect(isBucketWalled("nom-ep")).toBe(true); // the wall is untouched

    // Control: opus still diverts — nothing really recovered.
    const r3 = await postMessage("claude-opus-5");
    expect(r3.status).toBe(200);
    expect(calls.d0).toBe(2);
    expect(calls.kw).toBe(1); // the walk target is not re-paid either
  }, 30_000);

  // ─── #348 — the walk is paid out of the client's REMAINING patience ──────────

  // A 429/503 overload reaches the walk only after the transport ladder and the
  // patient backoff have spent ~365 s; the relay's 360 s header deadline has
  // already expired under it and a direct client has < 235 s of its 600 s
  // budget left. The walk is therefore BOUNDED: past
  // CLAUDISH_FAILOVER_WALK_BUDGET_MS (default 300 s, read per request, 0=off)
  // the original overload surfaces instead of a walk nobody can wait for.
  test("W15: nominal 529 arriving PAST the walk budget → skip, original surfaces (one skip marker)", async () => {
    await spin();
    resetWalk();
    // Read per request like the kill switch — set directly on process.env.
    // 500 ms budget vs a nominal that takes 700 ms to answer its 529.
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "500";
    endpointDelay.nm = 700;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(529); // the original overload, not a late walk
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(0); // never walked — the budget was spent
    expect(calls.s1).toBe(0);
    expect(
      failoverLog.some((l) => l.includes("[Failover] WALK sonnet skipped") && l.includes("budget"))
    ).toBe(true);
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false); // the skip writes no state either
  }, 30_000);

  // #1209 (2/2) — the walk is paid work for a client: a `stream:false` client
  // that has already left gets NONE. The predicate is the request's own
  // signal (`syncClientAbortSignal`): @hono/node-server aborts it from the
  // response's 'close'. This pin used to hold the NEGATIVE result ("no
  // client-gone skip exists — an abort is undetectable pre-write on this
  // stack", with a 2x2 probe matrix). That matrix was a measurement of
  // bun 1.3.14, not a property of the stack. Re-measured 2026-11-26 on the
  // official images with identical deps: bun 1.3.14 → no incoming / socket /
  // outgoing event ever fires and the socket stays `open` (FIN and RST alike;
  // `resume()` / a `data` listener / `readable` reveal nothing); bun 1.4.5 →
  // `sock.end → signal.abort → outgoing.close → sock.close` within ~10 ms of
  // the client's close (win32 1.4.3: same). So the skip is real where the
  // runtime is >= 1.4 and inert where it is 1.3.14 — the process measures
  // which at boot and publishes it (`/health` `clientGoneDetect`), so a deploy
  // cannot look done on a runtime where the fix does nothing.
  //
  // Staging: the stub's `endpointDelay` ignores `init.signal`, so the nominal
  // still answers its 529 LATE — after the client is gone. That is exactly the
  // shape this site exists for: an overload that arrives for nobody.
  test("W16: a stream:false client that left → NO walk (one skip marker, step never called, no state)", async () => {
    await spin();
    resetWalk();
    endpointDelay.nm = 400; // the nominal answers its 529 after the client leaves
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    try {
      await postMessage("claude-sonnet-5", {}, ac.signal);
    } catch {
      // expected — the client-side fetch rejects on abort
    }
    await new Promise((r) => setTimeout(r, 600)); // the handler has reached the walk branch
    expect(calls.nm).toBe(1); // the nominal attempt was already in flight — nothing to save there
    expect(calls.s0).toBe(0); // the walk did NOT fire for a client that is gone
    expect(calls.s1).toBe(0);
    expect(
      failoverLog.some(
        (l) => l.includes("[Failover] WALK sonnet skipped — stream:false client gone") && l.includes("529")
      )
    ).toBe(true); // one countable marker, the budget skip's shape
    expect(failoverLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(failoverLog.some((l) => l.includes("budget"))).toBe(false); // not the #348 budget skip
    expect(isFailoverActive("sonnet")).toBe(false); // the skip writes no state either
  }, 30_000);

  // #1209 (2/2) — the marked client-gone answer is a NON-STATE for the
  // cascade. When the nominal's attempt is CANCELLED (the upstream was still
  // generating), the handler answers a marked 200 (`x-claudish-client-gone`:
  // the route always answers, never a 5xx a cascade would walk). Every
  // `response.ok` consumer used to read that as SUCCESS — and the first
  // nominal success after an expired wall is, by construction, the RECOVERY
  // PROBE: `servedUnderWall` is seeded at arm time and consumed by
  // onNominalSuccess. A departed probe would have emitted
  // `[Failover] RECOVERED sonnet`, lifted the wall and released every dwell
  // pin on an answer NO provider produced — bringing a dead nominal back.
  //
  // Staged on that exact state: a wall armed to lift by itself, the clock past
  // its reset, then (1) a DEPARTED probe — must recover nothing; (2) a LIVE
  // probe on the very same state — must. Without (2), (1) proves nothing: an
  // assertion of absence needs a witness that the event was reachable.
  test("W22: the marked client-gone answer books NO recovery — a departed probe is a non-state, the live one still recovers", async () => {
    await spin();
    resetWalk();
    const realNow = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => clock;
    try {
      // A wall that lifts in 1 s: `resetAt` shortens the ladder TTL to
      // untilReset + WALL_RESET_MARGIN_MS (30 s). Armed directly — the arm is
      // the precondition here, not the subject.
      expect(
        armFailover("sonnet", "W22: a wall that lifts by itself", bucketOfNominal(), new Date(clock + 1_000))
      ).toBe(true);
      expect(isBucketWalled(bucketOfNominal())).toBe(true);
      clock += 40_000; // past resetAt + margin: the nominal is probed again
      expect(isBucketWalled(bucketOfNominal())).toBe(false);

      // (1) the DEPARTED recovery probe: the nominal generates, the client
      // leaves at 150 ms, the attempt is cancelled, the handler answers the
      // marked 200.
      endpointHang.nm = true;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      try {
        await postMessage("claude-sonnet-5", {}, ac.signal);
      } catch {
        // expected — the client-side fetch rejects on abort
      }
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.nm).toBe(1); // the probe reached the nominal (the wall was down)
      expect(failoverLog.some((l) => l.includes("[ClientGone]"))).toBe(true); // the marked answer was produced
      expect(calls.s0).toBe(0); // nothing re-issued, nothing walked
      expect(failoverLog.some((l) => l.includes("RECOVERED sonnet"))).toBe(false); // ← the contract
      expect(failoverLog.some((l) => l.includes("WALK sonnet"))).toBe(false);

      // (2) the LIVE probe, on the state (1) left untouched.
      endpointHang.nm = false;
      endpointStatus.nm = 200;
      const live = await postMessage("claude-sonnet-5");
      expect(live.status).toBe(200);
      expect(calls.nm).toBe(2);
      expect(failoverLog.some((l) => l.includes("RECOVERED sonnet"))).toBe(true); // ← the witness
    } finally {
      Date.now = realNow;
    }
  }, 30_000);

  // #1209 (2/2) — the SAME non-state rule one level deeper: the answer that
  // comes back marked may be a WALK STEP's answer, not the nominal's. When the
  // walk's target is a delegation whose concrete is the owner role's nominal,
  // its success credits `onNominalSuccess(owner.role, ownerBucket)` — the site
  // that consumes `servedUnderWall` and announces the recovery. A client that
  // leaves mid-step used to book that credit on an answer nobody received.
  //
  // Staged on the walk's own credit bucket: a wall on kw-ep that lifts by
  // itself (seeded at arm time, consumed by the first nominal success on that
  // bucket), the clock past its reset, then (1) a DEPARTED walk step — must
  // credit nothing; (2) a LIVE walk step on the very same state — must credit
  // it. Without (2), (1) proves nothing: the event has to be reachable.
  test("W23: a client that leaves DURING a walk step books no owner recovery — the live attempt consumes it", async () => {
    const realNow = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => clock;
    try {
      await spin({ sonnet: "nom-ep@fake-nom", opus: "kw-ep@fake-sonnet-kw", haiku: "h5-ep@fake-h5" });
      resetWalk({
        CLAUDISH_FAILOVER_HAIKU: "role:opus", // the walking role's delegated step
        CLAUDISH_FAILOVER_OPUS: "s1-ep@fake-s1", // a rule for opus: an arm needs one
      });
      setRoleNominalResolver((r) =>
        r === "opus" ? "kw-ep@fake-sonnet-kw" : r === "haiku" ? "h5-ep@fake-h5" : undefined
      );
      // The wall sits on the bucket the walk's delegated success CREDITS
      // (kw-ep), and lifts by itself one second later.
      expect(
        armFailover("opus", "W23: the walk target's own bucket", "kw-ep", new Date(clock + 1_000))
      ).toBe(true);
      clock += 40_000; // past resetAt + margin: no longer walled, still pending
      expect(isBucketWalled("kw-ep")).toBe(false);

      endpointStatus.h5 = 529; // the walking role's nominal overloads at once
      endpointHang.kw = true; // …and the walked target is still generating
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      try {
        await postMessage("claude-haiku-5", {}, ac.signal);
      } catch {
        // expected — the client-side fetch rejects on abort
      }
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.h5).toBe(1); // the overload arrived before the departure
      expect(calls.kw).toBe(1); // the walk DID fire — this pin is about its bookkeeping
      expect(failoverLog.some((l) => l.includes("[ClientGone]"))).toBe(true); // the marked answer was produced
      expect(failoverLog.some((l) => l.includes("RECOVERED opus"))).toBe(false); // ← the contract

      // (2) the LIVE witness on the state (1) left untouched.
      endpointHang.kw = false;
      const live = await postMessage("claude-haiku-5");
      expect(live.status).toBe(200);
      expect(calls.h5).toBe(2);
      expect(calls.kw).toBe(2);
      expect(failoverLog.some((l) => l.includes("RECOVERED opus"))).toBe(true); // ← the witness
    } finally {
      Date.now = realNow;
    }
  }, 30_000);

  // #348 part 2 — the W12 gap on the BARE-NAME plane: providerBucketOf("glm-5.3")
  // reads `glm`, but the wall production arms sits on the route() primary the
  // routing chain actually serves (the `glm-coding` plan bucket — here the
  // custom endpoint a user routing rule sends glm-5.3 to). The walk buckets
  // steps through the SAME canonical resolver as the nominal
  // (nominalBucketOfModel, injected), or the wall is invisible to it.
  test("W17: bare step-0 target WALLED on its route()-primary bucket → skipped, step 1 serves", async () => {
    // The routing rule must be in config.json BEFORE spin(): rules load at
    // startup. It sends bare glm-5.3 to s0-ep, making the canonical bucket of
    // the step `s0-ep` — providerBucketOf still reads `glm`.
    writeTestConfig({ routing: { "glm-5.3": ["s0-ep"] } });
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "glm-5.3>s1-ep@fake-s1" });
    // Wall the CANONICAL bucket of the bare step — armed exactly as production
    // arms a plan wall. Asserted so a silent no-op of the setup fails here,
    // not as a misleading s0 count below.
    expect(armFailover("sonnet", "test: wall on the bare step's canonical bucket", "s0-ep")).toBe(true);
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the nominal's own bucket (nom-ep) is unwalled — probed (#275: no contagion)
    expect(calls.s0).toBe(0); // skipped: its canonical bucket is walled, `glm` is not what serves it
    expect(calls.s1).toBe(1); // the first canonically-servable step
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  // #348 part 3 — a step on the NOMINAL's own bucket re-pays the exact
  // capacity the 529 just refused: same endpoint, same meter, same overload.
  // The walk skips it (nominalBucket injected) and takes the next step.
  test("W18: step 0 on the NOMINAL's own bucket → skipped, step 1 serves (the 529 already refused that capacity)", async () => {
    // The nominal IS s0 (bucket `s0-ep`); the cascade's step 0 sits on the
    // same bucket under a second model id — healthy, unwalled, and useless.
    await spin({ sonnet: "s0-ep@fake-nom" });
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-b>s1-ep@fake-s1" });
    endpointStatus.s0 = 529; // the bucket's capacity is the overloaded thing
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(0);
    expect(calls.s0).toBe(1); // the nominal's OWN attempt — exactly once, never re-paid by the walk
    expect(calls.s1).toBe(1); // step 0 skipped on the bucket plane; step 1 served
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 1"))).toBe(true);
  }, 30_000);

  // Review of #348 (06/10) — BLOQUANT. The walk's injected bucketer was
  // nominalBucketOfModel, which runs resolveNominalTarget FIRST: a concrete
  // step target whose id carries a role keyword re-mapped onto
  // modelMap[role] — the NOMINAL's bucket — and the "same bucket as the
  // nominal" skip then jumped a healthy step drawing on a different meter.
  // Probe (ai-01, the harness's own shape): cascade `s0-ep@fake-sonnet-b >
  // s1-ep@fake-s1`, nominal nm → 529 — main served step 0 (s0=1), #354's
  // first cut served step 1 (s0 SKIPPED on a bucket it never drew on). The
  // fix buckets step targets through concreteStepBucketOf: classify + route,
  // no request-side mapping. RED under nominalBucketOfModel-as-bucketOf.
  test("W19: a role-keyworded STEP target buckets as ITSELF, not as the role's nominal (concrete-step bucketer)", async () => {
    await spin(); // modelMap.sonnet = nom-ep@fake-nom (the spin default)
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-sonnet-b>s1-ep@fake-s1" });
    const r1 = await postMessage("claude-sonnet-5"); // nominal nm answers 529 (default)
    expect(r1.status).toBe(200);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1); // step 0 SERVED — its own bucket (s0-ep) ≠ the nominal's (nom-ep)
    expect(calls.s1).toBe(0);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK sonnet one-shot") && l.includes("step 0"))).toBe(true);
  }, 30_000);
});

// ─── #598 — a walk into a CONNECTION-DEAD step advances once ──────────────────
//
// RED ON PURPOSE until the #598 fix lands (the code deliberately follows
// #609): these pins state the DESIRED behavior, not today's. Measured driver
// (2026-10-22, hub, 194/194 sonnet walks): the site-wide egress/DNS outage
// killed the nominal with a connect-class failure (#298 A synthesizes HTTP
// 400 connection_error), the walk fired, and its step 0 (same z.ai family,
// same dead egress) died connect-class too — transport failures deliberately
// write no state (#299 B), so the walk's firstServable kept re-picking step 0
// and step 1 (qwen, alive on its own egress) was NEVER tried: the original
// 400 surfaced 194 times while a servable step sat one position deeper.
//
//  - W30: a walk step that dies CONNECTION-class advances ONCE to the next
//    servable step, same request — RED today (the original surfaces, W2
//    semantics: one walk attempt, bounded);
//  - W31: a walk step that dies QUOTA-class (402 plan wall) does NOT
//    advance — that is state, not transport; GREEN today and it must STAY
//    green (the guard against widening the advance to every refusal);
//  - W32: every walkable step dead connection-class → at most ONE advance,
//    then the ORIGINAL error surfaces unchanged, still zero state — RED
//    today only on `calls.s1`; the surfaced status and the zero-state pins
//    are already today's behavior.
// NOT proposed (issue #598): writing plan state on a transport failure, or
// an unbounded walk — the one-advance bound and the W15 budget pin hold.
// ── #1515 — the WALK substitutes the model, and says so ──────────────────────
// Measured on ai-01 (06/12, 19:22Z, AUTONOMOUS sidecar): a client asked
// `glm-5.3` and got `deepseek-flash` back with NO notice header and no banner.
// The serve was the #299 B walk, which by contract writes no arm — so the
// stream-notice gate (`isFailoverActive`) could never fire for it. Doctrine:
// every substitution is announced. The walk now records the served step with a
// `walk` mark, which is the one licence honoured while nothing is armed.
//
// Review of #1522 (po-2025) — two blocking findings, both pinned here:
//  (1) the walk gets its OWN text. The armed banner's "… are also temporarily
//      exhausted" is a claim the walk cannot make: it opens on a 529, a 400
//      connection_error or a 1302, and steps over rungs it never called (W13's
//      healthy step closed by a future _RESET, an unroutable one). Its notice
//      states the measured facts only — who served, its rank, the status the
//      nominal attempt ended with, "for this request only" — and no instruction.
//  (2) the walk's substitute gets the #747 (b) request-side note, scoped to
//      the attempt and restored when the attempt does not serve.
describe("#1515 — a WALK-served turn is announced (header and banner), state unchanged", () => {
  /** What no walk notice may claim or say. */
  const BANNED = /exhaust|continue the work|keep working|Failover model active/i;

  test("W38: OpenAI ingress, streamed — the walk-served response carries the notice header", async () => {
    await spin();
    resetWalk();
    const r = await postChat("claude-sonnet-5", true);
    expect(r.status).toBe(200);
    await r.text(); // drain the SSE so the server can close
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    const raw = r.headers.get("x-claudish-failover-notice");
    expect(raw).toBeTruthy();
    const text = Buffer.from(raw!, "base64").toString("utf-8");
    // Names the step that ACTUALLY served, not the nominal that refused.
    expect(text).toContain("s0-ep@fake-s0");
    expect(text).toContain("for this request only.");
    expect(text).toContain("(HTTP 529 on the nominal attempt).");
    expect(text).not.toMatch(BANNED);
    // The announcement changes nothing in the failover state (#299 B).
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W38 control: the walk does NOT serve (step 500) → original 529, no notice header", async () => {
    await spin();
    resetWalk();
    endpointStatus.s0 = 500;
    const r = await postChat("claude-sonnet-5", true);
    expect(r.status).toBe(529);
    await r.text();
    expect(r.headers.get("x-claudish-failover-notice")).toBeNull();
  }, 30_000);

  test("W38b: the same turn NON-streamed (JSON) carries the header too — the walk's text, not the armed form", async () => {
    await spin();
    resetWalk();
    const r = await postChat("claude-sonnet-5", false);
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(body.choices?.[0]?.message?.content ?? "").toContain("Hello from the cascade.");
    const raw = r.headers.get("x-claudish-failover-notice");
    expect(raw).toBeTruthy();
    const text = Buffer.from(raw!, "base64").toString("utf-8");
    expect(text).toContain("s0-ep@fake-s0");
    expect(text).toContain("for this request only.");
    // The non-streamed builder's armed form ("the requests that follow it are
    // not being served by the nominal model") is false for a one-request walk.
    expect(text).not.toMatch(BANNED);
    expect(text).not.toContain("requests that follow it");
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W39: /v1/messages, streamed — the banner rides block 0, once per session and step", async () => {
    await spin();
    resetWalk();
    const r1 = await postMessageStream("claude-sonnet-5", "walk-notice-sess");
    expect(r1.status).toBe(200);
    const sse1 = await r1.text();
    const banner = bannerOf(sse1);
    expect(banner).toContain("s0-ep@fake-s0");
    expect(banner).toContain("for this request only.");
    expect(banner).not.toMatch(BANNED);
    expect(calls.s0).toBe(1);
    // The NEXT turn of the same session walks again but does not repeat it.
    const r2 = await postMessageStream("claude-sonnet-5", "walk-notice-sess");
    expect(r2.status).toBe(200);
    const sse2 = await r2.text();
    expect(sse2).not.toContain("[claudish]");
    expect(calls.s0).toBe(2);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // ── blocking finding 2 — the #747 (b) request-side note on a walk ──────────
  test("W40: the walk's substitute gets the request-side note — the banner's own text; the nominal attempt carries none", async () => {
    await spin();
    resetWalk();
    const r = await postMessageStream("claude-sonnet-5", "walk-note-sess");
    const banner = bannerOf(await r.text());
    expect(banner).toContain("for this request only.");
    // The nominal attempt: no serving note (a nominal carries none).
    expect(upstreamBody.nm).toHaveLength(1);
    expect(noteCount(upstreamBody.nm[0])).toBe(0);
    // The walk attempt: exactly ONE, and it is the banner's text — the client
    // and the serving model read the same facts.
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(1);
    expect(upstreamBody.s0[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W41: CONNECTION class — nominal 400, step 0 dead: the advanced step carries ONE note (the failed attempt's was restored) and the banner states the 400", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 400;
    endpointStatus.s0 = 400;
    const r = await postMessageStream("claude-sonnet-5", "walk-conn-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s1).toBe(1);
    expect(banner).toContain("s1-ep@fake-s1");
    expect(banner).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    // A connection error is not a plan event: the text says who did not serve
    // THIS request, and stops there.
    expect(banner).toContain(
      "The nominal Sonnet model did not serve this request (HTTP 400 on the nominal attempt). The 1st fallback did not serve this request either."
    );
    expect(banner).not.toMatch(BANNED);
    // Each attempt carried its own single note: the dead step's was restored
    // before the advance, so nothing stacks on the step that served.
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(1);
    expect(upstreamBody.s1).toHaveLength(1);
    expect(noteCount(upstreamBody.s1[0])).toBe(1);
    expect(upstreamBody.s1[0]).toContain("s1-ep@fake-s1");
    expect(upstreamBody.s1[0]).not.toContain("s0-ep@fake-s0");
    expect(upstreamBody.s1[0]).toContain(JSON.stringify(banner).slice(1, -1));
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  // ── blocking finding 1 — the skip classes: a rung never called is not "exhausted" ──
  test("W42: SKIP class — step 0 CLOSED by a future _RESET (healthy, never called, W13's shape): the notice does not call it exhausted", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET_RESET: "2097-01-01T00:00:00Z" });
    const r = await postMessageStream("claude-sonnet-5", "walk-skip-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s0).toBe(0); // never called — all the walk knows about it
    expect(calls.s1).toBe(1);
    expect(banner).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    expect(banner).toContain("(HTTP 529 on the nominal attempt). The 1st fallback did not serve this request either.");
    expect(banner).not.toMatch(BANNED);
    expect(upstreamBody.s1[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W43: SKIP class — step 0 UNROUTABLE (zero calls, #769): the walk advances; the JSON header carries the walk text and the serving step one note", async () => {
    await spin();
    resetWalk({ CLAUDISH_FAILOVER_SONNET: "kimi@fake-kimi>s1-ep@fake-s1" });
    const r = await postChat("claude-sonnet-5", false);
    expect(r.status).toBe(200);
    await r.json();
    const raw = r.headers.get("x-claudish-failover-notice");
    expect(raw).toBeTruthy();
    const text = Buffer.from(raw!, "base64").toString("utf-8");
    expect(text).toContain("the 2nd fallback of the `sonnet` cascade, for this request only.");
    expect(text).not.toMatch(BANNED);
    expect(upstreamBody.s0).toBeUndefined(); // unroutable: construction threw, no call
    expect(upstreamBody.s1).toHaveLength(1);
    expect(noteCount(upstreamBody.s1[0])).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
  }, 30_000);

  test("W44: CONCURRENCY class — a 1302 on the nominal: the notice states the status the nominal attempt ended with", async () => {
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0"; // walk at once, no wait (#1477)
    await spin();
    resetWalk();
    endpointStatus.nm = 1302;
    const r = await postMessageStream("claude-sonnet-5", "walk-1302-sess");
    const banner = bannerOf(await r.text());
    expect(calls.s0).toBe(1);
    expect(banner).toContain("the 1st fallback of the `sonnet` cascade, for this request only.");
    expect(banner).toMatch(/\(HTTP \d+ on the nominal attempt\)\./);
    expect(banner).not.toMatch(BANNED);
    expect(upstreamBody.s0[0]).toContain(JSON.stringify(banner).slice(1, -1));
  }, 30_000);

  test("W45: kill switch CLAUDISH_FAILOVER_REQUEST_NOTE=0 — no note upstream, the client's banner is unchanged", async () => {
    process.env.CLAUDISH_FAILOVER_REQUEST_NOTE = "0";
    await spin();
    resetWalk();
    const r = await postMessageStream("claude-sonnet-5", "walk-kill-sess");
    expect(bannerOf(await r.text())).toContain("for this request only.");
    expect(upstreamBody.s0).toHaveLength(1);
    expect(noteCount(upstreamBody.s0[0])).toBe(0);
  }, 30_000);
});

describe("#598 — a walk into a connection-dead step advances once (RED until the fix)", () => {
  test("W30: walk step 0 dies connection_error → step 1 serves in the SAME request", async () => {
    await spin();
    resetWalk();
    // The nominal's egress died (#298 A shape) AND the walk's step 0 sits on
    // the same dead egress; step 1 draws on a different one and is alive.
    endpointStatus.nm = 400;
    endpointStatus.s0 = 400;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200); // RED today: 400 (the original) surfaces
    expect(await r1.text()).toContain("Hello from the cascade.");
    expect(calls.nm).toBe(1); // the dead nominal, paid once
    expect(calls.s0).toBe(1); // the walk's first attempt — paid, and dead
    expect(calls.s1).toBe(1); // RED today: 0 — the advance never fires
    // The advance is NOT a plan event: still zero state on every plane.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W31 control: walk step 0 dies QUOTA (402 plan wall) → NO advance, original surfaces", async () => {
    await spin();
    resetWalk();
    // Nominal overloads (529, the stub default); step 0 answers a plan wall.
    // A quota refusal is STATE, not transport — the advance must stay
    // connection-class-only, or it re-buys the exact behavior #299 B
    // rejected (walking past state the resolver owns).
    endpointStatus.s0 = 402;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(529); // the original overload, never the step's wall
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // GREEN today, must STAY green after the fix
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W32: EVERY walkable step dead connection-class → ONE advance, then the original, zero state", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 400;
    endpointStatus.s0 = 400;
    endpointStatus.s1 = 400; // the advance target dies too
    const r1 = await postMessage("claude-sonnet-5");
    // The ORIGINAL connection error surfaces — unchanged, never the step's.
    expect(r1.status).toBe(400);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1); // RED today: 0 — the one advance, paid once
    expect(calls.native).toBe(0); // never deeper, never native
    // Bounded: one advance per request, and still no state on any plane.
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  // #628 review (ai-01, 23:45Z) — the delegation owner is STATE-DEPENDENT
  // (resolveRoleStep reads the target nominal's bucket wall), so RESOLVING IT
  // AFTER the upstream attempt credits an owner that did not serve — the #331
  // class: a step comes back benched-free on someone else's success. The first
  // version of #598 moved the resolution into the success branch, one full
  // round-trip later than `main` did it.
  //
  // Shape: sonnet[0] = role:opus, opus's nominal = tr, opus[0] = t2 (marked,
  // count 1, TTL 10 min). The walk serves tr and answers 200. DURING the
  // attempt a concurrent request walls tr's bucket. Resolved after the attempt,
  // the owner of sonnet[0] becomes opus's step 0 (TTL-failed ⇒ skipped by
  // resolveSkippingFailed, then served by the all-failed last-step fallback),
  // and `resetStepSuccess("opus", 0)` clears a record this request never paid.
  //
  // Instrument: `earliestWalledReprobeAt("opus")` reads `lastFailure + ttl` off
  // every live step record — the record the late resolution clears is the ONLY
  // thing this request can change there. RED under the mutation (resolution
  // moved back after the `await`); green with the resolution at the top of the
  // attempt + the `concrete === target.concrete` guard.
  test("W33 (#628): a concurrent wall mid-attempt must not re-point the owner credit", async () => {
    await spin({ sonnet: SONNET_NOMINAL, opus: "tr-ep@fake-tr" });
    resetWalk({
      CLAUDISH_FAILOVER_SONNET: "role:opus>s1-ep@fake-s1",
      CLAUDISH_FAILOVER_OPUS: "t2-ep@fake-t2",
    });
    setRoleNominalResolver((r) =>
      r === "sonnet" ? SONNET_NOMINAL : r === "opus" ? "tr-ep@fake-tr" : undefined
    );
    // One bucketter on both sides: the arm below and resolveRoleStep's own
    // `nominalBucket` lookup must name the SAME key, or the concurrent wall is
    // invisible to the delegation and this pin measures nothing (measured:
    // green under the mutant until this line was added).
    setRoleNominalBucketResolver((nominal) => providerBucketOf(nominal));
    markStepFailed("opus", 0, "W33: opus's step 0 benched before the walk");
    expect(earliestWalledReprobeAt("opus")).toBeDefined(); // the record this pin defends
    // The mid-attempt state change: tr's bucket is walled while the walk's
    // attempt is in flight, and the attempt still answers 200.
    const bucketOfTr = providerBucketOf("tr-ep@fake-tr");
    wallOnTrHit = bucketOfTr;

    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(200);
    expect(await r1.text()).toContain("Hello from the cascade.");
    // The walk served opus's NOMINAL — the attempt's own concrete.
    expect(calls.nm).toBe(1);
    expect(calls.tr).toBe(1);
    expect(calls.s1).toBe(0);
    expect(calls.t2).toBeUndefined(); // the target's step was never paid
    // THE PIN: no step record was cleared by a success that did not serve it.
    expect(earliestWalledReprobeAt("opus")).toBeDefined();
    // And the wall the CONCURRENT request made is untouched by this result:
    // a success credits the owner, it never disarms a bucket (TTL owns that).
    expect(isBucketWalled(bucketOfTr)).toBe(true);
  }, 30_000);
});

// ─── #1124 — a walk step's own quota refusal is recorded on the STEP ─────
//
// Hub-measured 18-20/11: every 1302 opens the #299-B/#781 walk, rung 0
// (mistral) answers 402 budget-exhausted, but the walk writes NO state —
// nobody else records the fact either — so firstServable finds the dead
// rung "servable" forever. 3 441 useless round-trips, rung 1 never reached,
// the client eats the 429. The fix: a quota-class death of a WALK STEP
// benches that step (markStepFailed, per-step backoff, concrete-bound
// #331). Nothing on the nominal: no arm, no wall, no pin. W31 holds — no
// advance in THIS request; the NEXT one skips the benched rung.
describe("#1124 — the walk's rung-0 quota wall benches the rung, not the role", () => {
  test("W35: walk rung 0 answers a quota wall → rung marked (WALK-MARK), next request serves rung 1", async () => {
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0"; // retain the #1124 last-rung walk control
    await spin();
    resetWalk();
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 402;
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(429);
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // W31 holds: no advance in the SAME request
    expect(
      failoverLog.some(
        (l) =>
          l.includes("[Failover] WALK-MARK sonnet step 0") &&
          l.includes("s0-ep@fake-s0") &&
          l.includes("quota-class 402")
      )
    ).toBe(true);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain("Hello from the cascade.");
    expect(calls.s0).toBe(1); // unchanged — the dead rung is never re-paid
    expect(calls.s1).toBe(1);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  test("W35b (#1883): a walk step refusing on its 5-hour window is WALK-MARKed on the first rung", async () => {
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0"; // same control as W35
    await spin();
    resetWalk();
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 4035;
    expect((await postMessage("claude-sonnet-5")).status).toBe(429);
    expect(failoverLog.some((l) => l.includes("[Failover] WALK-MARK sonnet step 0"))).toBe(true);
    const marks = failoverLog.filter((l) => l.includes("[Failover] step sonnet[0]"));
    expect(marks.length).toBe(1);
    expect(marks[0]).toContain("ttl=10min short-window");
  }, 30_000);

  // CR blocking 1 (#1125 c.7034073287): the negative side of the quota/transport
  // distinction was unpinned — mutation M2 (guard widened to EVERY walk-step
  // failure) stayed 39/39 green, i.e. nothing would go red if an overloaded step
  // got benched for 10 min then 30 min... W36 pins the #299-B contract this PR
  // carves its single exception into: a TRANSPORT-class step death writes no
  // state, and the next request re-picks the same step.
  test("W36: walk step 0 dies TRANSPORT-class (529) → no WALK-MARK, no bench — the next request re-picks step 0", async () => {
    await spin();
    resetWalk();
    endpointStatus.nm = 1302;
    endpointStatus.s0 = 529; // transport-class: the walk's own founding contract
    const r1 = await postMessage("claude-sonnet-5");
    expect(r1.status).toBe(429); // the ORIGINAL overload surfaces (#299-B)
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0); // no advance — a 529 is not connection-class
    expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false); // no arm
    expect(isBucketWalled(bucketOfNominal())).toBe(false); // no wall
    const r2 = await postMessage("claude-sonnet-5");
    expect(r2.status).toBe(429); // still the surfaced overload
    expect(calls.s0).toBe(2); // THE PIN: the rung was NOT benched — re-picked
    expect(calls.s1).toBe(0);
    expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
    expect(isFailoverActive("sonnet")).toBe(false);
    expect(isBucketWalled(bucketOfNominal())).toBe(false);
  }, 30_000);

  // The stateless walk is one explicit 0 away (review not-blocking 1, #1125):
  // the mark writes failure state from a path designed stateless, so a
  // misclassification must be reversible without a redeploy. The switch is
  // read per request, container-injected (compose-env-coverage cross-checks
  // the compose line).
  test("W37: kill switch CLAUDISH_FAILOVER_WALK_MARK=0 — the quota wall surfaces stateless, rung re-picked", async () => {
    await spin();
    resetWalk();
    process.env.CLAUDISH_FAILOVER_WALK_MARK = "0";
    try {
      endpointStatus.nm = 1302;
      endpointStatus.s0 = 402; // the exact W35 shape — quota-class
      const r1 = await postMessage("claude-sonnet-5");
      expect(r1.status).toBe(429);
      expect(failoverLog.some((l) => l.includes("WALK-MARK"))).toBe(false);
      const r2 = await postMessage("claude-sonnet-5");
      expect(r2.status).toBe(429);
      expect(calls.s0).toBe(2); // no bench under the switch — re-picked
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_MARK;
    }
  }, 30_000);
});

// ─── the same model, benched in one cascade and serving in another ───────────
//
// The unit pins (failover.test.ts, "noteConcreteServed") cover the record. These
// hold the two sites that report a served attempt, and the instant they report.
describe("#2064 — a model that answers another role reopens the sonnet step benched on it", () => {
  const S0 = "s0-ep@fake-s0";
  const realNow = Date.now;
  /** sonnet[0] refused three times; the last mark, 20 min ago, benches it 60 min. */
  function benchSonnetStep0(): void {
    try {
      for (const minutesAgo of [120, 90, 20]) {
        Date.now = () => realNow() - minutesAgo * 60_000;
        markStepFailed("sonnet", 0, "Token Plan usage limit reached (2056)", undefined, { concrete: S0, walkMark: true });
      }
    } finally {
      Date.now = realNow;
    }
  }
  const reopened = () => failoverLog.some((l) => l.includes("step sonnet[0] SERVED-ELSEWHERE") && l.includes(S0));

  test("SE0 (control): nobody else is served by the model → the walk goes to step 1", async () => {
    await spin();
    resetWalk();
    benchSonnetStep0();
    expect((await postMessage("claude-sonnet-5")).status).toBe(200);
    expect(calls.s0).toBe(0);
    expect(calls.s1).toBe(1);
    expect(reopened()).toBe(false);
  }, 30_000);

  test("SE1: it serves as another role's NOMINAL → sonnet returns to step 0", async () => {
    await spin({ sonnet: SONNET_NOMINAL, haiku: S0 });
    resetWalk({ CLAUDISH_FAILOVER_HAIKU: "s1-ep@fake-s1" });
    benchSonnetStep0();
    expect((await postMessage("claude-haiku-5")).status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(reopened()).toBe(true);
    expect((await postMessage("claude-sonnet-5")).status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test("SE2: it serves on another role's WALK → sonnet returns to step 0", async () => {
    await spin({ sonnet: SONNET_NOMINAL, haiku: "h5-ep@fake-h5" });
    resetWalk({ CLAUDISH_FAILOVER_HAIKU: `${S0}>s1-ep@fake-s1` });
    benchSonnetStep0();
    endpointStatus.h5 = 529;
    expect((await postMessage("claude-haiku-5")).status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(reopened()).toBe(true);
    expect((await postMessage("claude-sonnet-5")).status).toBe(200);
    expect(calls.s0).toBe(2);
    expect(calls.s1).toBe(0);
  }, 30_000);

  test.each([
    ["SE3 (nominal site)", { haiku: S0 }, "s1-ep@fake-s1"],
    ["SE4 (walk site)", { haiku: "h5-ep@fake-h5" }, `${S0}>s1-ep@fake-s1`],
  ])("%s: an answer already in flight when the refusal lands reopens nothing", async (_n, haiku, cascade) => {
    await spin({ sonnet: SONNET_NOMINAL, ...haiku });
    resetWalk({ CLAUDISH_FAILOVER_HAIKU: cascade });
    endpointStatus.h5 = 529;
    endpointDelay.s0 = 600;
    const inFlight = postMessage("claude-haiku-5");
    while (calls.s0 === 0) await new Promise((r) => setTimeout(r, 10));
    // Two rungs, so that a wrongly accepted answer would have a bench to shorten.
    for (const minutesAgo of [30, 0]) {
      Date.now = () => realNow() - minutesAgo * 60_000;
      try {
        markStepFailed("sonnet", 0, "Token Plan usage limit reached (2056)", undefined, { concrete: S0, walkMark: true });
      } finally {
        Date.now = realNow;
      }
    }
    expect((await inFlight).status).toBe(200);
    expect(reopened()).toBe(false);
  }, 30_000);

  test.each([
    ["SE5 (nominal site)", { haiku: S0 }, "s1-ep@fake-s1"],
    ["SE6 (walk site)", { haiku: "h5-ep@fake-h5" }, `${S0}>s1-ep@fake-s1`],
  ])("%s: a recovery turn the proxy built itself reopens nothing", async (_n, haiku, cascade) => {
    await spin({ sonnet: SONNET_NOMINAL, ...haiku });
    resetWalk({ CLAUDISH_FAILOVER_HAIKU: cascade });
    benchSonnetStep0();
    endpointStatus.h5 = 529;
    endpointStatus.s0 = 1261;
    resetOverflowCapsForTests();
    try {
      const r = await postMessage("claude-haiku-5");
      expect(r.status).toBe(200);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toStartWith("context");
      expect(calls.s0).toBe(1);
      expect(reopened()).toBe(false);
    } finally {
      resetOverflowCapsForTests();
    }
  }, 30_000);
});

// ─── predicate pins ───────────────────────────────────────────────────────────
//
// The 503 and 429-with-overloaded-body clauses CANNOT be produced at route
// level in a sane test: a 429 first climbs the transport's own 5-rung ladder
// (2s→30s, openai.ts), then ComposedHandler's patient backoff retries the
// same provider for ~5 min, and what finally reaches the cascade is the
// CONVERTED 529 — the documented design ("the 429/503 overload forms convert
// to 529 above", composed-handler.ts). Those clauses are the defense-in-depth
// for whatever path bypasses the patient backoff, so they are pinned HERE, on
// the exported predicate itself — which is also exactly what the shrink
// mutation (isOverloadWalkClass = s => s === 529) attacks.

describe("#299 B — isOverloadWalkClass pins every clause the walk answers to", () => {
  test("P1: a bare 529 is the walk class (the post-backoff shape)", () => {
    expect(isOverloadWalkClass(529, "")).toBe(true);
    expect(isOverloadWalkClass(529, '{"error":{"type":"overloaded_error"}}')).toBe(true);
  });

  test("P2: 503 by status alone is the walk class", () => {
    expect(isOverloadWalkClass(503, "")).toBe(true);
    expect(isOverloadWalkClass(503, "service unavailable")).toBe(true);
  });

  test("P3: a 429 whose body names the overload is the walk class", () => {
    expect(isOverloadWalkClass(429, "The server cluster is overloaded")).toBe(true);
    expect(isOverloadWalkClass(429, "try again later")).toBe(true);
    expect(isOverloadWalkClass(429, "concurrency limit reached")).toBe(true);
  });

  test("P4: a 429 BURST (no overload wording) is NOT the walk class", () => {
    expect(isOverloadWalkClass(429, "Too many requests — slow down")).toBe(false);
    expect(isOverloadWalkClass(429, "")).toBe(false);
  });

  test("P5: HTTP 400 + connection_error is the walk class (#298 A, from #302)", () => {
    expect(isOverloadWalkClass(400, '{"type":"error","error":{"type":"connection_error"}}')).toBe(true);
  });

  test("P6: any other 400 is NOT the walk class (it is the user's own bad request)", () => {
    expect(isOverloadWalkClass(400, '{"type":"error","error":{"type":"invalid_request_error"}}')).toBe(false);
    expect(isOverloadWalkClass(400, "")).toBe(false);
  });

  test("P7 (#28 A): bare 502/504 are NOT the walk class — by status AND by body", () => {
    expect(isOverloadWalkClass(502, "")).toBe(false);
    expect(isOverloadWalkClass(504, "")).toBe(false);
    // No provider-authored signal on these tiers: even overload-style wording
    // cannot rescue them — the wording branch only exists at 429, the
    // status branch only at 503/529. See G1/G2 for the end-to-end shape.
    expect(isOverloadWalkClass(502, "The server cluster is overloaded")).toBe(false);
    expect(isOverloadWalkClass(504, "gateway timeout — try again later")).toBe(false);
  });
});
