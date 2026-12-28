/**
 * #431 route pins — a cascade step that cannot take THIS request skips
 * forward: context overflow (vLLM "maximum context length" 400, or the
 * learned-cap short-circuit) and a saturated endpoint limiter (bounded busy
 * wait) advance to the next step with NO failure mark and NO dwell pin on the
 * skipped step. The recovery turn stays the client's answer on the last step
 * and on the non-cascade path, exactly as before.
 *
 * The two vllm-lane asks (ai-01 #4154 relay, 23:27Z): on a 400 "maximum
 * context length", route THAT request onward — never a local retry of the
 * skipped step (pinned as exactly-one-upstream-call), and compaction is the
 * covered shape (CC compacts at 0.95 × its window = 266k/313.5k > Swift's
 * 262 144, and /compact is the stream:false caller — pinned as a JSON answer
 * that is the successor's, never the recovery notice "as its summary").
 *
 * Mutation proofs (one per guard — remove the guard, exactly its pins go red):
 *  - m1: delete the loop's skip-advance block ⇒ K1/K2/K3/K8/K11 red (the
 *    recovery turn / the busy wait becomes the client's answer).
 *  - m2: drop the skippedSteps threading into the resolutions ⇒ K1 red — the
 *    walk re-pays the skipped step (short-circuit) on every remaining attempt
 *    and surfaces the recovery turn while a healthy successor existed.
 *  - m3: remove the maxOutputTokens clamp ⇒ K7 red (32000 on the wire).
 *  - m4: remove the busy bound (ConcurrencyLimiter.run's budget) ⇒ K8 red
 *    (r2 waits for the holder and answers from s0, not s1).
 *  - m5: remove the kill-switch gate ⇒ K11 red (skip fires with
 *    CLAUDISH_FAILOVER_STEP_SKIP=0 where today's behavior is required).
 *  - m6 (CR B1): null the loop's recordServedStepForNotices call ⇒ K1/K2's
 *    "served by **s1**" name asserts red — the notices fall back to the
 *    general resolver, which announces the SKIPPED step's name.
 *  - m7 (CR S2/S3): restore the bound on the last step (drop the else-re-mark)
 *    ⇒ K12 red (bounded 529 at ~100 ms instead of the unbounded wait).
 *  - m8 (CR S5a): drop the stepIndex >= 0 term from the skip predicate ⇒ K13
 *    red (a nominal overflow diverts to step 0's answer).
 *  - m9 (CR S1): let the busy bound ride the 429-retry ladder ⇒ the gate
 *    asserts in K8 stay green (its holder never 429s) — pinned instead by the
 *    transport-level suite; the route-level contract is documented, not
 *    re-derived here.
 *  - m10 (#441): disable the contextLimit clamp ⇒ K15 red (the oversized ask
 *    ships 16384 on the wire, > the 8 400 bound).
 *  - m11 (#441): default an ABSENT contextLimit to 262144 ⇒ K15's
 *    absent-field assert red (a plain endpoint ships 8361, not the verbatim
 *    16384) — the byte-identical-when-absent property bites.
 *
 * #1651 (the role NOMINAL's bounded slot wait, `describe` "#1651"), one
 * mutant per guard, each run against this file:
 *  - n1: drop the `?? nominalQueueWaitMs(c)` read in composed-handler ⇒ N1,
 *    N2, N4 red (the nominal waits unbounded, no 529).
 *  - n2: drop the relayed-upstream marker on the nominal 529 ⇒ N1 red.
 *  - n3: drop the `finally` clear around the nominal call ⇒ N4 red (the walk
 *    step inherits the nominal's bound: a second `[NominalQueue]`, a 529).
 *  - n4: drop the `role &&` term of the mark ⇒ N3 red (a role-less caller is
 *    bounded).
 *  - n5: drop the `stepIndex === -1` term of the mark ⇒ N5 red (the LAST
 *    step, which #431 leaves unbounded, is bounded by the nominal's value).
 *  - reader strictness: `step-skip.test.ts` (#1651 describe).
 *
 * #1808 (b) — a bounded nominal slot wait that OVERFLOWS into the cascade's
 * non-last steps (`describe` "#1808 (b)", `CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS`,
 * off by default), one mutant per guard, each run against this file:
 *  - o1: arm the bound on an unset / `0` knob (a default value) ⇒ O1 red
 *    (the waiter is cut at the bound instead of serving from the nominal).
 *  - o2: drop the non-last-servable probe (arm on the structural conditions
 *    alone) ⇒ O3 red (a bounded 529 / a PAYG walk where today's wait is
 *    required) and O6 red.
 *  - o3: drop the at-expiry last-rung withhold ⇒ O4 red (the walk pays the
 *    PAYG last rung).
 *  - o4: drop the walk-switch term of the arming ⇒ O5 red (a bound no walk
 *    catches: the 529 arrives earlier than today).
 *  - o5: drop the `stepIndex === -1` term at BOTH sites (the arming and the
 *    #1651 mark) ⇒ O7 red (a cascade step is bounded by the nominal's
 *    overflow value: served in 150 ms with the nominal's own line).
 *  - o6: arm the overflow value where both bounds are set (drop the min) ⇒
 *    O8 red (150 ms armed where #1651 says 100 ms).
 *  - o7 (review R1, CR 7869104022): key both overflow branches on the armed
 *    flag alone — drop the `isNominalQueueExpiry` token ⇒ O9 red (a free-slot
 *    503 logs OVERFLOW and no WALK line), O10 red (the last rung is withheld
 *    from an upstream 503) and O11 red (the nominal 1302's busy 529 reads as
 *    an overflow).
 *  - o8 (review R1): weaken the token to `reason === "busy"` (529) ⇒ O11 red
 *    — a concurrency refusal's 529 wears `busy; code=1302`; O9/O10 stay green
 *    (a 503 conversion carries no skip header at all).
 *  - reader strictness: `step-skip.test.ts` (#1808 describe, and
 *    `isNominalQueueExpiry`'s own).
 *  - Not pinned: the native-lane term of the arming — the native transport
 *    builds no limiter, so no native request can queue today; the term
 *    mirrors the walk's own guard (a future limiter must not reopen it).
 *
 * Same harness contract as proxy-server-wall-surface-route.test.ts.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createProxyServer, lagProbeWindows, WALK_BUDGET_DEFAULT_MS } from "./proxy-server.js";
import {
  resetFailoverForTests,
  markStepFailed,
  setRoleNominalResolver,
  getSessionDwellPinForTests,
} from "./fork/failover.js";
import { resetOverflowCapsForTests } from "./handlers/shared/context-overflow.js";
import { resetTokenizerMemoForTests } from "./providers/transport/openai.js";
import { setPatientBackoffTimingsForTests, patientRungsWithin } from "./handlers/composed-handler.js";
import {
  clearEndpointTokenBudgets,
  estimateBudgetTokens,
} from "./handlers/shared/endpoint-token-budget.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import type { ProxyServer } from "./types.js";

// #1702 — NO fixed port is claimed here. The proxy binds an ephemeral port
// (0) and its URL is taken from the running server (`ProxyServer.port`, which
// `createProxyServer` resolves from `server.address()`). The upstream is a
// fetch stub, never a socket: its port only shapes a URL and is derived per
// process. Two concurrent `bun test` processes on one seat therefore cannot
// take each other's server (measured: 15 of 16 red runs, 43-82 failures each,
// every one of them in this file, all fixed by this change).
let PROXY_PORT = 0;
const UPSTREAM_PORT = 20_000 + (process.pid % 20_000);
const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Same hermeticism contract as proxy-server-wall-surface-route.test.ts, plus
// the #431 knobs (stripped per test so a previous test's setting cannot leak).
const SANDBOX_ENV_KEYS = [
  "ZAI_API_KEY", "ZAI_CODING_API_KEY", "GLM_API_KEY", "ZHIPU_API_KEY",
  "GLM_CODING_API_KEY", "MOONSHOT_API_KEY", "KIMI_API_KEY", "KIMI_CODING_API_KEY",
  "OPENAI_API_KEY", "OPENAI_CODEX_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY", "MINIMAX_CODING_API_KEY", "LITELLM_API_KEY", "POE_API_KEY",
  "DEEPSEEK_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY",
  "CLAUDISH_NO_ANTHROPIC", "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY", "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_FAILOVER_STEP_SKIP", "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS",
  // #781 — the nominal-1302 walk switch and the walk switch it rides on.
  "CLAUDISH_FAILOVER_1302_WALK",
  "CLAUDISH_FAILOVER_1302_PATIENCE",
  // #1545 — the patience bound: a host value would cut the K1477 ladders.
  "CLAUDISH_FAILOVER_1302_PATIENCE_MS",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  // K1477f shrinks the walk budget; a host value must not leak into the pins.
  "CLAUDISH_FAILOVER_WALK_BUDGET_MS",
  // #1651 — the nominal slot-wait bound: a host value would bound K9/K12.
  "CLAUDISH_NOMINAL_QUEUE_WAIT_MS",
  // #1808 (b) — the nominal overflow bound: a host value would cut the
  // unbounded FIFO waits K9/K12/N3/N5 pin.
  "CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS",
  "CLAUDISH_CONTEXT_ADMISSION",
  "CLAUDISH_HEALTH_ARRIVAL_LOG",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
const realFetch = globalThis.fetch;
let calls: Record<string, number> = {};
/** Captured upstream request bodies by endpoint tag (nm/s0/s1/b0/b1/cap/capa). */
let upstreamBodies: Record<string, any[]> = {};
/** All countable markers — [Failover], [StepBusy], [ContextGuard], [EventLoop]
 * and [MediaCap] (both
 * console.log and stderr are hooked: `log(..., true)` reaches console.log
 * while logStderr reaches stderr). */
let markerLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realConsoleLog = console.log.bind(console);

/** The vLLM refusal, verbatim family (Swift v0.31): counts prompt + max_tokens
 * against --max-model-len and never trims. */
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

/** #575 — the engine's per-prompt image cap, verbatim from
 * `test-fixtures/upstream-errors/vllm-image-cap-400.json` (10 hits, 12–20/10). */
function vllmImageCap400(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: "At most 4 image(s) may be provided in one prompt. (parameter=image)",
        type: "BadRequestError",
        param: "image",
        code: 400,
      },
    }),
    { status: 400, headers: { "content-type": "application/json" } }
  );
}

/** #679 — the z.ai plan REQUEST-concurrency refusal, verbatim family: direct
 * HTTP 429 with `error.code 1302`. Two measured wordings; the code is the
 * contract (see classifyConcurrencyRefusal). */
function zai1302(message = "Rate limit reached for requests"): Response {
  return new Response(JSON.stringify({ error: { code: "1302", message } }), {
    status: 429,
    headers: { "content-type": "application/json" },
  });
}

/** #1808 (b) review R1 — an UPSTREAM overload, never our queue: HTTP 503
 * `server_error`, a shape `isOverloadWalkClass` answers to on the nominal. */
function upstreamOverloaded503(): Response {
  return new Response(
    JSON.stringify({ error: { type: "server_error", message: "The server is overloaded" } }),
    { status: 503, headers: { "content-type": "application/json" } }
  );
}

/** #679 — the control sibling: the 5-hour USAGE wall (1308) is a quota wall
 * and must keep arming/failing the step — never a busy skip. */
function zai1308(): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: "1308",
        message: "Usage limit reached for 5 hour. Your limit will reset at 2026-10-25 20:04:03",
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

/** Minimal healthy openai-wire SSE answer carrying `text`. */
function okSse(text: string, model: string): Response {
  const chunk = (delta: any, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const body =
    chunk({ role: "assistant", content: text }, null) +
    chunk({}, "stop") +
    `data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":1,"model":${JSON.stringify(model)}, "choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}]}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Mistral-style quota 402 — arms/holds the role the way the other route
 * tests do (status alone, no reset). */
function quotaWall402(): Response {
  return new Response(
    JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
    { status: 402, headers: { "content-type": "application/json" } }
  );
}

/** The incident env: a 2-step sonnet cascade; K4 (last step) uses the 1-step
 * variant. AUTO arm from the start — attempt 0 IS step 0, no nominal detour. */
function cascadeEnv(steps: string): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_SONNET: steps,
    CLAUDISH_FAILOVER_AUTO: "1",
    CLAUDISH_FAILOVER_ARM_AFTER: "1",
  };
}
const TWO_STEP = "s0-ep@fake-s0>s1-ep@fake-s1";

/** The sonnet nominal, as the proxy's own resolver would inject it. */
const SONNET_NOMINAL = "nom-ep@fake-nom";

/** Per-test upstream behaviors, keyed by endpoint tag. Default: everything
 * healthy. */
let upstreamAnswer: Record<string, () => Response | Promise<Response>> = {};

/** #674 — the exact-count probe answer. Default: 404 (no tokenizer route), the
 * shipping shape of every endpoint but a vLLM one. */
let tokenizeAnswer: (() => Response) | null = null;

function resetCascade(env?: Record<string, string>): void {
  resetFailoverForTests(env ?? cascadeEnv(TWO_STEP));
  const nominals: Record<string, string | undefined> = { sonnet: SONNET_NOMINAL };
  setRoleNominalResolver((r) => nominals[r]);
}

async function postMessage(
  opts: {
    model?: string;
    session?: string;
    content?: string;
    /** K16 (#442 CR): raw Anthropic content blocks (e.g. a base64 image). */
    contentBlocks?: unknown[];
    stream?: boolean;
    maxTokens?: number;
  } = {}
): Promise<Response> {
  return realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01", "connection": "close" },
    body: JSON.stringify({
      model: opts.model ?? "claude-sonnet-5",
      max_tokens: opts.maxTokens ?? 64,
      stream: opts.stream ?? false,
      ...(opts.session ? { metadata: { user_id: opts.session } } : {}),
      messages: [{ role: "user", content: opts.contentBlocks ?? opts.content ?? "say hi" }],
    }),
  });
}

/** Read the assistant text out of a non-streaming (collected) response. */
async function responseText(r: Response): Promise<string> {
  const body: any = await r.json();
  return (body?.content ?? [])
    .filter((b: any) => b?.type === "text")
    .map((b: any) => b.text)
    .join("");
}

/** Concatenated text_delta payloads out of a streaming SSE response — the
 * stream-notice channel (block 0) lands in the same text, so name asserts
 * work identically on both channels. */
async function responseSseText(r: Response): Promise<string> {
  const raw = await r.text();
  let out = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr || jsonStr === "[DONE]") continue;
    try {
      const ev = JSON.parse(jsonStr);
      if (ev?.type === "content_block_delta" && ev?.delta?.type === "text_delta") out += ev.delta.text ?? "";
    } catch {
      /* not json */
    }
  }
  return out;
}

beforeEach(() => {
  calls = {};
  upstreamBodies = {};
  markerLog = [];
  upstreamAnswer = {};
  tokenizeAnswer = null;
  resetOverflowCapsForTests();
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const ep = (name: string, extra: Record<string, unknown> = {}) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
    ...extra,
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: {
        "nom-ep": ep("nm"),
        "s0-ep": ep("s0"),
        "s1-ep": ep("s1"),
        // K7: the AC2 clamp endpoints — one openai, one anthropic wire.
        "cap-ep": ep("cap", { maxOutputTokens: 8192 }),
        "cap-anthropic-ep": {
          kind: "simple",
          url: `${UPSTREAM_BASE}/capa/v1`,
          format: "anthropic",
          apiKey: "test-key",
          maxOutputTokens: 8192,
        },
        // K8/K9/K11b: the busy endpoints — s0-shaped but with their own names
        // so their limiters are built with maxConcurrency from the first use.
        "b0-ep": ep("b0", { maxConcurrency: 1 }),
        "b1-ep": ep("b1"),
        // N4 (#1651): a second single-slot endpoint, so the nominal and the
        // walk step can BOTH be saturated in one request.
        "q0-ep": ep("q0", { maxConcurrency: 1 }),
        // K15 (#441): the dynamic contextLimit endpoints.
        "ctx-ep": ep("ctx", { contextLimit: 262144 }),
        "ctx-both-ep": ep("ctxb", { contextLimit: 262144, maxOutputTokens: 8000 }),
        // K22 (#565): a SMALL declared window that must not drive the census.
        "small-ep": ep("sm", { contextLimit: 32768 }),
        // K23 (#651): an endpoint whose window comes from its OWN /v1/models,
        // and a control that declares nothing at all.
        "drv-ep": ep("drv", { deriveContextLimit: true }),
        "nodrv-ep": ep("ndr"),
        // K30 (#1998): the origin (haiku) walk a #681 ROLE-JUMP starts from,
        // and the haiku nominal that maps the jump (C11's endpoints).
        "h0-ep": ep("h0"),
        "h1-ep": ep("h1"),
        "h2-ep": ep("h2"),
        "hn-ep": ep("hn"),
      },
    }),
    "utf-8"
  );
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: any, init: any) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "");
    if (url.startsWith("https://api.anthropic.com/")) {
      calls.native = (calls.native ?? 0) + 1;
      return new Response(
        JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "account usage limit" } }),
        { status: 429, headers: { "content-type": "application/json" } }
      );
    }
    if (!url.startsWith(UPSTREAM_BASE)) return realFetch(input, init);
    // #674 — the exact-count probe: `{root}/tokenize`, never under `/v1`
    // (measured 404 there, 200 at the root). Counted apart from the chat tags
    // so a pin can assert "no chat round-trip" without the probe inflating it.
    if (url.endsWith("/tokenize")) {
      calls.tokenize = (calls.tokenize ?? 0) + 1;
      if (tokenizeAnswer) return tokenizeAnswer();
      return new Response("not found", { status: 404 });
    }
    // #651 — the derivation probe. Answered for every endpoint (the stub cannot
    // know which ones opted in), counted apart from the chat tags so a pin can
    // assert "no chat round-trip" without the probe inflating it.
    if (url.endsWith("/v1/models")) {
      calls.models = (calls.models ?? 0) + 1;
      return new Response(JSON.stringify({ data: [{ id: "fake-drv", max_model_len: 2000 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const tag = url
      .slice(UPSTREAM_BASE.length + 1)
      .split("/")[0]
      .slice(0, 4); // nm / s0 / s1 / b0 / b1 / cap / capa
    calls[tag] = (calls[tag] ?? 0) + 1;
    if (init?.body) {
      try {
        (upstreamBodies[tag] ??= []).push(JSON.parse(init.body));
      } catch {
        // not JSON — ignore
      }
    }
    const answer = upstreamAnswer[tag];
    if (answer) return answer();
    return okSse(`ok-from-${tag}`, `fake-${tag}`);
  }) as typeof fetch;
  (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
    const text = typeof chunk === "string" ? chunk : String(chunk);
    for (const line of text.split("\n")) {
      if (
        line.includes("[Failover]") ||
        line.includes("[StepBusy]") ||
        line.includes("[NominalQueue]") || // #1651
        line.includes("[ContextGuard]") ||
        line.includes("[ContextAdmission]") ||
        line.includes("[EventLoop]") || // #615 review point 1
        line.includes("[MediaCap]") || // #575
        line.includes("[EndpointBudget]") || // #654
        line.includes("[ConcurrencyRefusal]") || // #679
        line.includes("[ExactCount]") || // #674
        line.includes("[Health]") || // v27 arrival marker
        line.includes("bounded patience exhausted —") // #1545/#1646 [Overload] exhaustion line
      ) {
        markerLog.push(line);
      }
    }
    return realStderrWrite(chunk, ...rest);
  }) as any;  console.log = ((...args: any[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
    for (const line of text.split("\n")) {
      if (
        line.includes("[Failover]") ||
        line.includes("[StepBusy]") ||
        line.includes("[NominalQueue]") || // #1651
        line.includes("[ContextGuard]") ||
        line.includes("[ContextAdmission]") ||
        line.includes("[EventLoop]") || // #615 review point 1
        line.includes("[MediaCap]") || // #575
        line.includes("[EndpointBudget]") || // #654
        line.includes("[ConcurrencyRefusal]") || // #679
        line.includes("[ExactCount]") || // #674
        line.includes("[Health]") || // v27 arrival marker
        line.includes("bounded patience exhausted —") // #1545/#1646 [Overload] exhaustion line
      ) {
        markerLog.push(line);
      }
    }
    realConsoleLog(...args);
  }) as any;
});

afterEach(async () => {
  (process.stderr as any).write = realStderrWrite;
  console.log = realConsoleLog;
  globalThis.fetch = realFetch;
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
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

async function spin(map?: Record<string, string>): Promise<void> {
  const proxy = await createProxyServer(
    0,
    undefined,
    undefined,
    false,
    undefined,
    map ?? { sonnet: SONNET_NOMINAL },
    { quiet: true }
  );
  activeProxy = proxy;
  PROXY_PORT = proxy.port;
}

// ---- the pins -------------------------------------------------------------------

describe("#431 — a cascade step that cannot take the request skips forward", () => {
  test("K1: vLLM context-overflow 400 on a non-last step → successor serves, no re-attempt, no failure mark, dwell yields", async () => {
    await spin();
    resetCascade();
    // The nominal must WALL for the cascade to engage (AUTO arms on a
    // qualifying refusal, it is not always-armed) — same contract as the
    // wall-surface harness.
    upstreamAnswer.nm = () => quotaWall402();
    // First a healthy s0 turn (pins the session at step 0), then the overflow.
    let s0Calls = 0;
    upstreamAnswer.s0 = () => (s0Calls++ === 0 ? okSse("ok-from-s0", "fake-s0") : vllmContextOverflow400());

    // 1. Healthy request from sess-one — served by s0, session pinned at 0.
    const r0 = await postMessage({ session: "sess-one" });
    expect(r0.status).toBe(200);
    expect(await responseText(r0)).toContain("ok-from-s0");
    expect(getSessionDwellPinForTests("sonnet", "sess-one")?.stepIndex).toBe(0);

    // 2. THE PIN: the oversized request is answered by the SUCCESSOR, never
    //    the recovery notice, never a second s0 round-trip.
    const big = "x".repeat(400_000); // est ≈ 100k+ tokens — over any 262k cap when doubled? est = len/4 ≈ 100k; the refusal is the upstream's word, not ours.
    const r1 = await postMessage({ session: "sess-one", content: `read: ${big}` });
    expect(r1.status).toBe(200);
    // CR B1: the condensation notice names the step that SERVED the turn. The
    // "served by **…**" anchor is load-bearing — the correct notice still
    // names s0 in its "ahead of it" enumeration, so a bare label assert would
    // pass on the defect too (the general resolver announced s0's name here).
    const t1 = await responseText(r1);
    expect(t1).toContain("ok-from-s1"); // (the armed failover notice rides block 0)
    expect(t1).toContain("served by **s1-ep@fake-s1**");
    expect(t1).not.toContain("served by **s0-ep@fake-s0**");
    // Exactly ONE overflow round-trip to s0 (the vllm ask: no local retry, no
    // re-attempt of the skipped step for the same request).
    expect(calls.s0).toBe(2); // healthy turn + the refused one
    expect(calls.s1).toBe(1);
    expect(calls.nm).toBe(1); // armed once, then the bucket wall holds
    // AC4: the countable marker, forceConsole, with the estimate and the cap.
    const skipLine = markerLog.find((l) => l.includes("[Failover] SKIP sonnet[0]"));
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("reason=context");
    expect(skipLine).toContain("est=");
    expect(skipLine).toContain("cap=262144");
    // AC1: no dwell pin on the SKIPPED step — the pin yielded at the skip and
    // re-pinned at the successor that now serves this session.
    const pin = getSessionDwellPinForTests("sonnet", "sess-one");
    expect(pin === null || pin.stepIndex !== 0).toBe(true);
    expect(
      markerLog.some((l) => l.includes("DWELL sonnet") && l.includes("skipped for this request"))
    ).toBe(true);

    // 2b. CR B1, STREAM channel: a follow-up streaming request of the same
    // session is served by s1 (dwell pin) — the block-0 notice names s1. The
    // "as " anchor matters: the correct notice enumerates s0 in its "ahead of
    // you" tail, exactly like the condensation one.
    const r1s = await postMessage({ session: "sess-one", stream: true, content: "streaming follow-up" });
    const sse1 = await responseSseText(r1s);
    expect(sse1).toContain("ok-from-s1");
    expect(sse1).toContain("as s1-ep@fake-s1");
    expect(sse1).not.toContain("as s0-ep@fake-s0");
    expect(calls.s1).toBe(2);

    // 3. No failure mark: a FRESH session's next request resolves step 0
    //    again (a markStepFailed would TTL-freeze it for 10 min). The learned
    //    cap must be reset first — the cap, not a mark, is what legitimately
    //    short-circuits an identical-size request.
    resetOverflowCapsForTests();
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-two" });
    expect(await responseText(r2)).toContain("ok-from-s0-again");
    expect(calls.s0).toBe(3);
  }, 30_000);

  test("K2 (compaction, stream:false): the JSON answer is the successor's, never the recovery notice as the summary", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmContextOverflow400();

    // /compact is the stream:false caller; CC's compact threshold (0.95 ×
    // 280k window) is above Swift's 262 144, so the compact request IS the
    // oversized one by construction.
    const r1 = await postMessage({ session: "sess-comp", stream: false, content: "summarize " + "y".repeat(400_000) });
    expect(r1.status).toBe(200);
    const text = await responseText(r1);
    expect(text).toContain("ok-from-s1");
    // CR B1: the appended notice names the SERVED step (same anchor rule as K1).
    expect(text).toContain("served by **s1-ep@fake-s1**");
    expect(text).not.toContain("served by **s0-ep@fake-s0**");
    // The recovery notice must not ride as the summary — the successor's own
    // words are the answer, and the marker proves the skip fired.
    expect(text).not.toContain("exceeded the serving model's maximum prompt size");
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=context"))).toBe(true);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
  }, 30_000);

  test("K3: the learned-cap short-circuit skips forward with ZERO upstream round-trips", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmContextOverflow400();

    // First oversized request: pays one round-trip, learns the cap, skips.
    const r1 = await postMessage({ session: "sess-sc", content: "z".repeat(400_000) });
    expect(await responseText(r1)).toContain("ok-from-s1"); // notice rides block 0

    expect(calls.s0).toBe(1);

    // Second oversized request: same (provider, model). #674: the canned 400
    // STATES its window (262 144), so the resubmission must corroborate — a
    // body merely over the LEARNED CAP (~100k est) but under the stated window
    // is the marginal band K3b pins as served, and goes upstream. This body is
    // over the window on both pieces of evidence: the cap short-circuits
    // BEFORE any fetch, and the skip still advances. A FRESH session: r1's
    // dwell pin points at s1 and would bypass s0 entirely — the short-circuit
    // is only consulted when step 0 is resolved.
    const r2 = await postMessage({ session: "sess-sc-2", content: "w".repeat(1_200_000) });
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(calls.s0).toBe(1); // unchanged — zero new round-trips
    expect(
      markerLog.some((l) => l.includes("[ContextGuard] short-circuit"))
    ).toBe(true);
    expect(markerLog.filter((l) => l.includes("[Failover] SKIP sonnet[0] reason=context")).length).toBe(2);
  }, 30_000);

  // #674: with a KNOWN window below-cap, `est >= cap` alone must not refuse —
  // the [cap, window) band mixes doomed and served prompts (measured 25/10:
  // 21 SERVED bodies at est >= 230k, real 209k-262k). ctx-ep declares
  // contextLimit 262144, so the window is known; K3 above pins the
  // no-window fallback (est >= cap) unchanged.
  test("K3b (#674): est in [cap, window) goes upstream — never refused on the estimate alone", async () => {
    await spin();
    resetCascade(cascadeEnv("ctx-ep@ctx>s1-ep@fake-s1"));
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.ctx = () => vllmContextOverflow400();
    upstreamAnswer.s1 = () => okSse("ok-from-s1", "fake-s1");

    // r1 (~150k est): the canned 400 teaches the cap at r1's estimate.
    // (Role route — no `model:` override, or the explicit route has no steps
    // to skip to and the census answers before the handler.)
    const r1 = await postMessage({ session: "k3b-1", content: "a".repeat(600_000) });
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(calls.ctx).toBe(1);

    // r2 (~200k est): >= cap but < window 262144 — must NOT short-circuit;
    // the upstream answers (canned 400 again) and the skip still serves s1.
    const r2 = await postMessage({ session: "k3b-2", content: "b".repeat(800_000) });
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(calls.ctx).toBe(2); // went upstream — no local refusal on the estimate
    expect(markerLog.some((l) => l.includes("[ContextGuard] short-circuit"))).toBe(false);
  }, 30_000);

  // #674, other side of the same rule: the corroboration does not disarm the
  // guard. est >= window keeps the zero-round-trip skip (K3's benefit) for the
  // bodies that are over the wall on BOTH pieces of evidence.
  test("K3c (#674): est >= window still short-circuits (corroboration, not disarmament)", async () => {
    await spin();
    resetCascade(cascadeEnv("ctx-ep@ctx>s1-ep@fake-s1"));
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.ctx = () => vllmContextOverflow400();
    upstreamAnswer.s1 = () => okSse("ok-from-s1", "fake-s1");

    // r1 (~150k est) teaches the cap; r2 (~300k est) is over the KNOWN window
    // 262144 → gate = window → fires with zero new round-trips. (The nominal
    // nm-ep declares no window, so the #565 census falls open and the handler
    // — not the census — makes this call.)
    await postMessage({ session: "k3c-1", content: "a".repeat(600_000) });
    expect(calls.ctx).toBe(1);
    const r2 = await postMessage({ session: "k3c-2", content: "c".repeat(1_200_000) });
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(calls.ctx).toBe(1); // unchanged — the corroborated gate fired
    expect(
      markerLog.some(
        (l) =>
          l.includes("[ContextGuard] short-circuit") &&
          l.includes("window=262144") &&
          l.includes("(corroborated)")
      )
    ).toBe(true);
  }, 30_000);

  test("K4: overflow on the LAST step keeps the recovery turn (today's behavior), single round-trip", async () => {
    await spin();
    resetCascade(cascadeEnv("s0-ep@fake-s0")); // single-step cascade
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmContextOverflow400();

    const r1 = await postMessage({ session: "sess-last" });
    // The recovery turn IS the answer on the last step: HTTP 200, factual
    // notice, usage advanced so the client's gauge crosses its threshold.
    expect(r1.status).toBe(200);
    const body: any = await r1.json(); // read ONCE — a clone after the body is consumed is empty
    const text = (body?.content ?? [])
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("");
    expect(text).toContain("exceeded the serving model's maximum prompt size");
    expect(body?.usage?.input_tokens).toBeGreaterThan(0);
    // No retry loop: exactly one round-trip, no SKIP marker (nothing to skip TO).
    expect(calls.s0).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);

  test("K5: non-cascade path unchanged — the nominal's overflow is the recovery turn", async () => {
    await spin();
    resetCascade(); // cascade configured, but the request names a concrete model
    upstreamAnswer.nm = () => vllmContextOverflow400();

    const r1 = await postMessage({ model: "nom-ep@fake-nom", session: "sess-direct" });
    expect(r1.status).toBe(200);
    const text = await responseText(r1);
    expect(text).toContain("exceeded the serving model's maximum prompt size");
    expect(calls.nm).toBe(1);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);

  test("K7 (AC2): maxOutputTokens clamps max_tokens on the wire — openai and anthropic formats", async () => {
    await spin();
    resetFailoverForTests({}); // no cascade — the direct endpoint is the point
    setRoleNominalResolver(() => undefined);

    // OpenAI wire: 32000 → 8192 before it leaves.
    const r1 = await postMessage({ model: "cap-ep@fake-cap", maxTokens: 32000 });
    expect(r1.status).toBe(200);
    expect(upstreamBodies.cap?.length).toBe(1);
    expect(upstreamBodies.cap[0].max_tokens).toBe(8192);
    // Never clamps UP: a smaller ask passes verbatim.
    await postMessage({ model: "cap-ep@fake-cap", maxTokens: 100 }); // body inspected, answer unused
    expect(upstreamBodies.cap[1].max_tokens).toBe(100);

    // Anthropic wire: same clamp from the same field.
    upstreamAnswer.capa = () => vllmContextOverflow400();
    const r3 = await postMessage({ model: "cap-anthropic-ep@fake-capa", maxTokens: 32000 });
    expect(r3.status).toBe(200); // recovery turn — the clamp is the pin, not the answer
    expect(upstreamBodies.capa?.length).toBe(1);
    expect(upstreamBodies.capa[0].max_tokens).toBe(8192);
    // And an endpoint WITHOUT the field keeps the verbatim passthrough.
    await postMessage({ model: "s0-ep@fake-s0", maxTokens: 32000 }); // body inspected, answer unused
    expect(upstreamBodies.s0[0].max_tokens).toBe(32000);
  }, 30_000);

  test("K15 (#441): contextLimit clamps max_tokens to the window remainder — dynamic, composed, inert when absent", async () => {
    await spin();
    resetFailoverForTests({}); // direct endpoints, no cascade
    setRoleNominalResolver(() => undefined);

    // The RX95 compaction shape: ~249 850 prompt tokens (999 400 chars / 4,
    // the house estimator's convention) against a 262 144 Swift window —
    // vLLM refuses any prompt + max_tokens over the window without trimming
    // (vllm#110). Fleet-standard compact ask: max_tokens 16384.
    const rx95Prompt = "y".repeat(999_400);

    // 1. THE DoD PIN: the shipped max_tokens fits the remainder.
    //    262144 − est(~249 880) − max(2048, est/64 ≈ 3 905) ≈ 8 360 — the
    //    margin is PROPORTIONAL (pre-review #442): a fixed 2048 would ship
    //    ~10 246 and turn this assert red. Bounds [7 500, 8 400] absorb the
    //    envelope-JSON drift of the /4 estimate without touching either class.
    await postMessage({ model: "ctx-ep@fake-ctx", maxTokens: 16384, content: rx95Prompt });
    expect(upstreamBodies.ctx?.length).toBe(1);
    const shipped = upstreamBodies.ctx[0].max_tokens;
    expect(shipped).toBeLessThanOrEqual(8_400);
    expect(shipped).toBeGreaterThan(7_500);
    expect(shipped).toBeLessThan(16_384); // actually clamped

    // 2. Byte-identical when the field is absent: same oversized prompt on a
    //    plain endpoint ships max_tokens verbatim (pre-#441 behavior).
    await postMessage({ model: "s0-ep@fake-s0", maxTokens: 16384, content: rx95Prompt });
    expect(upstreamBodies.s0[0].max_tokens).toBe(16_384);

    // 3. Composition with the #431 static cap: smallest wins (8000 < ~10246).
    await postMessage({ model: "ctx-both-ep@fake-ctxb", maxTokens: 16384, content: rx95Prompt });
    expect(upstreamBodies.ctxb[0].max_tokens).toBe(8_000);

    // 4. Never clamps down a small ask: 100 < remainder → verbatim.
    await postMessage({ model: "ctx-ep@fake-ctx", maxTokens: 100, content: "say hi" });
    expect(upstreamBodies.ctx[1].max_tokens).toBe(100);

    // 5. Stand-down when the prompt leaves no output budget: the clamp must not
    //    fire (max_tokens verbatim); the upstream refusal + context-overflow
    //    recovery own it. #565 moved the boundary this case probes: a prompt
    //    ABOVE the window by more than the proportional margin is now refused
    //    at admission (K20) and never reaches the endpoint, so the stand-down
    //    is pinned in the band that still reaches upstream — est just under the
    //    window, where `contextLimit − est − max(2048, est/64)` goes negative
    //    (262 144 − 258 250 − 4 035 ≈ −141 body-only; ≈ −160 with the JSON
    //    wrapper, review 21/10 — same sign, same stand-down branch) but the census does not refuse.
    await postMessage({ model: "ctx-ep@fake-ctx", maxTokens: 16384, content: "z".repeat(1_033_000) });
    expect(upstreamBodies.ctx[2].max_tokens).toBe(16_384);
  }, 30_000);

  test("K16 (#442 CR): a base64 image does not eat the window — the clamp estimate allocates 1600/block, not base64/4", async () => {
    await spin();
    resetFailoverForTests({}); // direct endpoints, no cascade
    setRoleNominalResolver(() => undefined);

    // The review's measured shape (c.6114982206): "describe this screenshot"
    // + a ~1 MB base64 PNG — the /4 estimate charges ~250k for a block whose
    // real cost is ~1.5k (vision lane) or ~0 (described/stripped by the
    // vision fallback). With the fixed 1600-allocation the estimate stays
    // ~2k → the ask ships VERBATIM (no clamp), the turn is not truncated.
    //
    // Calibration note: the image is 1.00 MB (not the review's 1.03) so the
    // MUTATION stays visible — with the useful-floor guard in force, a
    // base64/4 estimate of ~258k yields dynamicCap ~113 < 4096 and the
    // stand-down would mask the bug (verbatim in BOTH worlds). At 1.00 MB
    // the mutated dynamicCap lands at ~8 200 ≥ 4 096: fix = verbatim 16384,
    // mutation = clamped ~8 200. The pin bites.
    const oneMbPng = "A".repeat(1_000_000);
    await postMessage({
      model: "ctx-ep@fake-ctx",
      maxTokens: 16384,
      contentBlocks: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: oneMbPng } },
        { type: "text", text: "describe this screenshot" },
      ],
    });
    expect(upstreamBodies.ctx?.length).toBe(1);
    // THE PIN: not clamped — an image block is worth MEDIA_BLOCK_TOKENS, not
    // its base64 length / 4.
    expect(upstreamBodies.ctx[0].max_tokens).toBe(16_384);
  }, 30_000);

  test("K17 (#442 CR): below a useful floor the clamp stands down — the refusal stays skippable", async () => {
    await spin();
    resetFailoverForTests({});
    setRoleNominalResolver(() => undefined);

    // est = 1_024_000/4 = 256_000 → margin = max(2048, 4000) = 4_000 →
    // dynamicCap = 262_144 − 256_000 − 4_000 = 2_144 ∈ [1, 4_096). The old
    // guard (dynamicCap ≥ 1) clamped 16384 → 2144: a truncated 200 standing
    // in for a recoverable refusal — the exact shape #431 closed (SKIP
    // reason=context must stay reachable on a non-last step; on /compact a
    // truncated "summary"). The floor min(asked, 4096) stands the clamp down.
    await postMessage({ model: "ctx-ep@fake-ctx", maxTokens: 16384, content: "w".repeat(1_024_000) });
    expect(upstreamBodies.ctx?.length).toBe(1);
    expect(upstreamBodies.ctx[0].max_tokens).toBe(16_384); // verbatim — floor stands down
  }, 30_000);

  test("K8 (AC3): saturated limiter on a non-last step → bounded wait, skip to the successor, no failure mark", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0>b1-ep@fake-b1"));
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    // Call #0 holds b0's single slot until released; later calls answer ok —
    // a per-call holder would leave EVERY later fetch pending forever.
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => { holderResolve = resolve; })
        : Promise.resolve(okSse("ok-from-b0", "fake-b0"));

    const r1p = postMessage({ session: "sess-hold", content: "hold the slot" });
    // Let r1 reach b0 and take the slot (nm → armed → step 0 dispatch).
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "sess-two-busy" });
    const waited = Date.now() - t0;
    // THE PIN: r2 is served by the SUCCESSOR after a bounded wait — not held
    // for the holder's whole lease, not answered from b0.
    expect(await responseText(r2)).toContain("ok-from-b1");
    expect(waited).toBeLessThan(1000); // ~the 100 ms bound, never the 1.2 s lease
    expect(calls.b1).toBe(1);
    expect(
      markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy") && l.includes("wait=100ms"))
    ).toBe(true);
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(true);
    // No failure mark: a fresh session's request resolves b0 again once the
    // slot is free (a mark would TTL-freeze it for 10 min).
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    await r1p;
    const r3 = await postMessage({ session: "sess-three-busy" });
    expect(await responseText(r3)).toContain("ok-from-b0");
    expect(calls.b0).toBe(2);
  }, 30_000);

  test("K9 (AC3): the nominal path keeps its unbounded FIFO — a saturated nominal waits, no busy 529", async () => {
    await spin();
    resetFailoverForTests({}); // NO cascade — the endpoint is the nominal target
    setRoleNominalResolver(() => undefined);
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => { holderResolve = resolve; })
        : Promise.resolve(okSse("ok-from-b0", "fake-b0"));

    const r1p = postMessage({ model: "b0-ep@fake-b0", content: "hold" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    // With the bound wrongly applied here, this would 529 at ~100 ms. It must
    // WAIT for the slot and serve — that is today's nominal behavior.
    let r2done = false;
    const r2p = postMessage({ model: "b0-ep@fake-b0", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(r2done).toBe(false); // still queued — no silent timeout
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(false);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
    await r1p;
  }, 30_000);

  test("K11: kill switch CLAUDISH_FAILOVER_STEP_SKIP=0 restores today's behavior — context and busy", async () => {
    await spin();
    resetCascade();
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    upstreamAnswer.nm = () => quotaWall402();

    // Context: the overflow recovery turn IS the client's answer again.
    upstreamAnswer.s0 = () => vllmContextOverflow400();
    const r1 = await postMessage({ session: "sess-ks", content: "k".repeat(400_000) });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("exceeded the serving model's maximum prompt size");
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);

    // Busy: the marking is suppressed too — a step attempt keeps its
    // unbounded FIFO instead of a busy 529.
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    resetCascade(cascadeEnv("b0-ep@fake-b0>b1-ep@fake-b1"));
    resetOverflowCapsForTests();
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => { holderResolve = resolve; })
        : Promise.resolve(okSse("ok-late-b0", "fake-b0"));
    const rh = postMessage({ session: "sess-ks-hold", content: "hold" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);
    let r2done = false;
    const r2p = postMessage({ session: "sess-ks-busy" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(r2done).toBe(false); // still queued — the switch suppressed the bound
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    const r2 = await r2p;
    expect(await responseText(r2)).toContain("ok-late-b0"); // waited for the slot — no skip
    expect(markerLog.some((l) => l.includes("reason=busy"))).toBe(false);
    await rh;
  }, 30_000);

  test("K12 (CR S2/S3): busy on the LAST step waits unbounded — no 529 skip, the turn itself is the answer", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0")); // single-step: b0 IS the last step
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => { holderResolve = resolve; })
        : Promise.resolve(okSse("ok-from-b0", "fake-b0"));

    const r1p = postMessage({ session: "sess-last-hold", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    // Pre-CR marking armed the bound on the last step too: this 529'd at
    // ~100 ms with no successor to advance to — the skip predicate refusing
    // to advance is what kept it from looping, so the client just lost the
    // wait AND the turn. The last step keeps the unbounded FIFO (the re-mark
    // clears any bound an earlier attempt of the SAME request set).
    let r2done = false;
    const r2p = postMessage({ session: "sess-last-wait", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(r2done).toBe(false); // still queued — no bounded 529
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(false);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
  }, 30_000);

  test("K13 (CR S5a): overflow on the NOMINAL with a cascade configured — the recovery turn is the answer, the skip never fires", async () => {
    await spin();
    resetCascade(); // TWO_STEP configured — the request resolves the NOMINAL first
    upstreamAnswer.nm = () => vllmContextOverflow400();

    // The skip predicate requires stepIndex >= 0: a nominal (stepIndex -1)
    // overflow never advances, even with two healthy steps configured beneath
    // it. Without that guard the loop would divert a nominal context overflow
    // to step 0 — the client asked for the nominal and got a substitute with
    // no refusal to justify it.
    const r1 = await postMessage({ session: "sess-nom-ovf", content: "n".repeat(400_000) });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("exceeded the serving model's maximum prompt size");
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);

  test("K25 (#575): the engine's image cap skips forward — no failure mark, no bench", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmImageCap400();

    // Five screenshots: the cap counts BLOCKS, so the marker must report 5
    // against the engine's stated 4 — the number the client can act on.
    const five = Array.from({ length: 5 }, () => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(1024) },
    }));
    const r1 = await postMessage({
      session: "sess-media",
      contentBlocks: [...five, { type: "text", text: "what do these show?" }],
    });
    // The successor's answer, never the engine's 400 — a 400 here would end the
    // agent turn on a shape the next step serves perfectly.
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(1);
    const skipLine = markerLog.find((l) => l.includes("[Failover] SKIP sonnet[0]"));
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("reason=media");
    expect(skipLine).toContain("images=5");
    expect(skipLine).toContain("cap=4");
    expect(skipLine).toContain("param=image");
    expect(markerLog.some((l) => l.includes("[MediaCap]"))).toBe(true);

    // No failure mark (#553's bench is exactly what this class must not arm):
    // a FRESH session's next request resolves step 0 again.
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-media-2" });
    expect(await responseText(r2)).toContain("ok-from-s0-again");
    expect(calls.s0).toBe(2);
  }, 30_000);

  test("K26 (#575): on the LAST step the 400 surfaces with the exact label and the skip header", async () => {
    await spin();
    resetCascade(cascadeEnv("s0-ep@fake-s0")); // single-step cascade — nothing to advance to
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmImageCap400();

    const r1 = await postMessage({
      session: "sess-media-last",
      contentBlocks: [
        ...Array.from({ length: 5 }, () => ({
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "A".repeat(1024) },
        })),
        { type: "text", text: "what do these show?" },
      ],
    });
    expect(r1.status).toBe(400);
    // The marker rides the surface path too (harmless to a client that ignores
    // it, greppable for one that looks — same doctrine as the failover notice).
    expect(r1.headers.get("x-claudish-step-skip")).toContain("media");
    const body: any = await r1.json();
    const message = String(body?.error?.message ?? "");
    // The exact label replaced BOTH the engine's jargon and the generic
    // "Request format may be incompatible with provider" that sent the 20/10
    // diagnosis thread hunting a translation bug.
    expect(message).toContain("at most 4 image(s)");
    expect(message).toContain("carries 5");
    expect(message).not.toContain("Request format may be incompatible");
    // Single round-trip, no SKIP marker: there is no successor to advance to.
    expect(calls.s0).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
  }, 30_000);
});

/**
 * #1998 — a walk that skipped a step on the request's IMAGES touches no dwell pin.
 *
 * Measured on the hub 25/12 (issue #1998): a haiku session pinned at step 0
 * (`vllm-myia@swift-1.5-27b`, image cap 0) sent ONE request carrying an image.
 * The #431 yield deleted that pin and the walk re-pinned the session at step 2
 * (`gpt-6-luna`) exactly as it does for a context skip — and, a skip writing
 * no failure mark, that pin had no exit: #619's recovery stamp predates
 * `pinnedAt` (#625), so the sliding renewal held 968 requests on the paid
 * step for 9 h 48, until the pinned step died of an unrelated non-quota error.
 *
 * The image count is a property of the REQUEST, not of the session. A walk
 * that skipped a step on it writes NO pin where it landed, and keeps the pin
 * that sat on the skipped step exactly as it was: the session's next
 * image-free request resolves that step again. The cost, stated: an
 * image-carrying request pays one refused round-trip on the skipped step (the
 * engine counts images before any token arithmetic; no learned media cap
 * exists).
 *
 * Mutation proofs (one per guard — remove the guard, exactly its pins go red;
 * the seam's own are in failover.test.ts §#1998, and each header line below is
 * the measured set from the bench run on the final code):
 *  - k1: drop the `mediaSkips?.has(pin.stepIndex)` branch in
 *    resolveFailoverTargetForSession ⇒ K27 red (the pin is gone after the
 *    image) and K28 red; seam: "pinned at the skipped step", "mixed" and "a
 *    pin a WALL wrote" red.
 *  - k2: drop the no-write return ⇒ K27, K28, K30 red (a pin on the successor
 *    is written again — the measured defect); seam: all but the non-media
 *    control red.
 *  - k3: drop the `mediaSkips.add(stepIndex)` at the skip site ⇒ today's
 *    behaviour line for line: K27, K28, K30 red (the seam stays green — the
 *    loop then never marks a skip media).
 *  - k4: drop `mediaSkips` from ONE of the two resolutions ⇒ loop read (k4a):
 *    K27, K28, K30 red; handler swap (k4b): K27, K28 red.
 *  - k5: widen the guard to every skip class ⇒ K1 red (a context skip stops
 *    pinning), K1545h red; seam: the #1828 control, the #1998 control and two
 *    #619 pins red. (K29 pinned the busy class here until #2080 gave it its
 *    own hold: mutation b3, drop `holdBusyStep` at the skip site ⇒ K29 red.)
 *  - k6: `mediaSkips.clear()` dropped at the #681 ROLE-JUMP ⇒ K30 red.
 *  - k7 (seam level): the per-request WeakSet dropped ⇒ the seam's marker pin
 *    red, K27 and K28 red (the marker repeats per resolution).
 * Unchanged by construction: K1 step 2b (a context skip still pins the
 * follow-up on s1), proxy-server-dwell-pin-route.test.ts R1–R3, and K29.
 */
describe("#1998 — a media step-skip touches no dwell pin", () => {
  const images = (n: number) =>
    Array.from({ length: n }, () => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "A".repeat(1024) },
    }));
  const noPinMarkers = (role: string) =>
    markerLog.filter(
      (l) => l.includes(`DWELL ${role} `) && l.includes("media skip wrote no pin") && l.includes("(#1998)")
    ).length;

  test("K27: one image request skips step 0 — the SAME session's image-free requests are served by step 0 again, each inside the dwell", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    let s0Mode: "ok" | "cap" = "ok";
    upstreamAnswer.s0 = () => (s0Mode === "ok" ? okSse("ok-from-s0", "fake-s0") : vllmImageCap400());

    // Until the image: every request of the session is served by step 0, which
    // holds its ordinary dwell pin (the measured 117 requests of the 00 h).
    const r0 = await postMessage({ session: "sess-1998" });
    expect(r0.status).toBe(200);
    expect(await responseText(r0)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinBefore?.stepIndex).toBe(0);

    // THE IMAGE (01:30:16Z): step 0 refuses on the media count and the
    // successor serves this request — under the session's OWN pin, untouched.
    s0Mode = "cap";
    const r1 = await postMessage({
      session: "sess-1998",
      contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
    });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(calls.s0).toBe(2); // the refused round-trip, the stated cost
    expect(calls.s1).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=media"))).toBe(true);
    const pinAfterImage = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinAfterImage?.stepIndex).toBe(0); // RED under k1 (null), k2/k3/k4 (step 1)
    expect(pinAfterImage?.pinnedAt).toBe(pinBefore!.pinnedAt); // the same pin — none written afresh
    expect(markerLog.filter((l) => l.includes("DWELL sonnet") && l.includes("pinned to step")).length).toBe(1); // step 0's, once
    expect(markerLog.some((l) => l.includes("DWELL sonnet") && l.includes("yielded"))).toBe(false);
    expect(noPinMarkers("sonnet")).toBe(1); // once per REQUEST: the swap resolution does not repeat the loop read's line
    expect(markerLog.some((l) => l.includes("; pin kept on step 0 (#1998)"))).toBe(true);

    // 01:30:30Z → the measured 968: image-free requests, each arriving inside
    // the dwell window of the one before. Before #1998 every one rode s1.
    s0Mode = "ok";
    for (let i = 0; i < 5; i++) {
      const r = await postMessage({ session: "sess-1998" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0"); // RED under k2/k3/k4: ok-from-s1
    }
    expect(calls.s0).toBe(2 + 5);
    expect(calls.s1).toBe(1); // the paid successor served the image request, nothing else
    // One pin for the whole sequence: step 0's, never re-written.
    const pinEnd = getSessionDwellPinForTests("sonnet", "sess-1998");
    expect(pinEnd?.stepIndex).toBe(0);
    expect(pinEnd?.pinnedAt).toBe(pinBefore!.pinnedAt);
  }, 30_000);

  test("K28: a session that keeps sending images pays ONE refused round-trip per request and never pins the successor (the stated cost)", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => vllmImageCap400();
    for (let i = 0; i < 2; i++) {
      const r = await postMessage({
        session: "sess-1998-b",
        contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
      });
      expect(await responseText(r)).toContain("ok-from-s1");
      // Step 0's ordinary pinch (written by the request's own first resolution,
      // before any skip): the walk skips it, the pin keeps its place.
      expect(getSessionDwellPinForTests("sonnet", "sess-1998-b")?.stepIndex).toBe(0); // RED under k2/k3/k4: step 1
    }
    expect(calls.s0).toBe(2); // one refusal per request, never a token of work
    expect(calls.s1).toBe(2);
    expect(noPinMarkers("sonnet")).toBe(2); // once per request, two requests
    expect(markerLog.filter((l) => l.includes("DWELL sonnet") && l.includes("pinned to step 1")).length).toBe(0);
  }, 30_000);

  test("K29 (#2080): a BUSY skip pins nothing — the session leaves the step for the hold without re-paying the wait, then comes back", async () => {
    await spin();
    resetCascade({ ...cascadeEnv("b0-ep@fake-b0>b1-ep@fake-b1"), CLAUDISH_FAILOVER_BUSY_HOLD_MS: "1500" });
    process.env.CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    // Call #0 holds b0's single slot until released; later calls answer ok.
    let holderResolve: ((r: Response) => void) | undefined;
    let b0Call = 0;
    upstreamAnswer.b0 = () =>
      b0Call++ === 0
        ? new Promise<Response>((resolve) => { holderResolve = resolve; })
        : Promise.resolve(okSse("ok-from-b0", "fake-b0"));

    const r1p = postMessage({ session: "sess-hold-1998", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r2)).toContain("ok-from-b1");
    expect(markerLog.filter((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy")).length).toBe(1);
    // The successor holds no pin: the session's own one stayed on step 0.
    expect(getSessionDwellPinForTests("sonnet", "sess-busy-1998")?.stepIndex).toBe(0); // RED under b1/b3: 1
    expect(markerLog.filter((l) => l.includes("busy hold — step 0") && l.includes("(#2080)")).length).toBe(1);
    expect(noPinMarkers("sonnet")).toBe(0);

    // The slot is STILL held: the same session's next request is served by the
    // successor at once — no second bounded wait on b0, no second skip line.
    const r3 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r3)).toContain("ok-from-b1");
    expect(markerLog.filter((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy")).length).toBe(1); // RED without the hold: 2
    expect(calls.b1).toBe(2);

    // The slot is free again; the hold lapses; the session is back on step 0.
    holderResolve?.(okSse("ok-from-b0", "fake-b0"));
    await responseText(await r1p);
    await new Promise((r) => setTimeout(r, 1600));
    const r4 = await postMessage({ session: "sess-busy-1998" });
    expect(await responseText(r4)).toContain("ok-from-b0"); // RED under b1/b3: ok-from-b1
    expect(calls.b1).toBe(2);
  }, 30_000);

  test("K30: a #681 ROLE-JUMP clears the origin role's media indexes — the sonnet pin at a colliding index holds and renews", async () => {
    await spin();
    // Both roles armed from the start: attempt 0 IS step 0 on each role's walk.
    // The haiku walk keeps a third step behind the context-refusing one: a skip
    // is acted on only for a NON-LAST step (the jump's own precondition).
    const nominals: Record<string, string | undefined> = {
      sonnet: SONNET_NOMINAL,
      haiku: "hn-ep@fake-hn",
    };
    resetFailoverForTests({
      CLAUDISH_FAILOVER_HAIKU: "h0-ep@fake-h0>h1-ep@fake-h1>h2-ep@fake-h2",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1>s2-ep@fake-s2",
      CLAUDISH_FAILOVER_ACTIVE: "haiku,sonnet",
    });
    setRoleNominalResolver((r) => nominals[r]);

    // 1. A healthy sonnet turn pins this session on sonnet[0].
    const r1 = await postMessage({ session: "sess-k30" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s0");
    const pinBefore = getSessionDwellPinForTests("sonnet", "sess-k30");
    expect(pinBefore?.stepIndex).toBe(0);

    // Let the clock move: the sliding-dwell renewal is only observable after it.
    await new Promise((r) => setTimeout(r, 20));

    // 2. Same session, haiku walk, an image request: haiku[0] refuses the
    //    images (media index 0), haiku[1] context-overflows → ROLE-JUMP into
    //    the sonnet cascade, where this session's pin sits at index 0 — the
    //    same index. Sonnet refused nothing here.
    upstreamAnswer.h0 = () => vllmImageCap400();
    upstreamAnswer.h1 = () => vllmContextOverflow400();
    const r2 = await postMessage({
      model: "claude-haiku-5",
      session: "sess-k30",
      contentBlocks: [...images(5), { type: "text", text: "what do these show?" }],
    });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0"); // the pinned sonnet step served

    // Both skips of the haiku walk happened, then the jump — never haiku's last step.
    expect(calls.h0).toBe(1);
    expect(calls.h1).toBe(1);
    expect(calls.h2 ?? 0).toBe(0);
    expect(calls.s0).toBe(2);
    expect(calls.hn ?? 0).toBe(0); // armed: no nominal detour on either role
    expect(markerLog.some((l) => l.includes("[Failover] SKIP haiku[0] reason=media"))).toBe(true);
    expect(markerLog.some((l) => l.includes("ROLE-JUMP sonnet") && l.includes("#681"))).toBe(true);
    expect(noPinMarkers("haiku")).toBeGreaterThanOrEqual(1); // the haiku walk's own line is real

    // The media index is haiku's: the sonnet phase must not inherit it. The
    // state first (the sliding dwell), then the marker: each signal alone goes
    // red without the clear (k6) — sonnet's pinned step would be "kept" without
    // its renewal, under a line for a role that refused nothing.
    const pinAfter = getSessionDwellPinForTests("sonnet", "sess-k30");
    expect(pinAfter?.stepIndex).toBe(0);
    expect(pinAfter!.until).toBeGreaterThan(pinBefore!.until);
    expect(noPinMarkers("sonnet")).toBe(0);
  }, 30_000);
});

/**
 * #565 — admission census over DECLARED windows.
 *
 * Incident 2026-10-20: a 1.2k-message `/compact` turn (~1.1M tokens) reached the
 * hub and came back as MiniMax's opaque `400 Input too large` — a diagnosis
 * thread went looking for a remap that did not exist. No lane here has a window
 * near that size, so the request was doomed at admission; the proxy can say so
 * itself, with numbers, before paying the round-trip.
 *
 * Mutation proofs:
 *  - n1: drop the census block ⇒ K20 red (the request reaches the endpoint).
 *  - n2: weigh the SMALLEST declared window instead of the largest ⇒ K22 red
 *    (a servable 100k prompt is refused because a 32k step sits on the path).
 *  - n3: stop counting a bare/native target as an undeclared candidate ⇒ K24
 *    red (a bare claude-* nominal is overruled by a cascade step's declared
 *    bound).
 *  - n4: drop the kill-switch gate ⇒ K23 red.
 *  - n5 (hub 22/10): ignore the undeclared count (weigh the declared subset)
 *    ⇒ K25 red — the CoursIA-2 shape, refused while its nominal could serve.
 *  - n6: collect a `role:` step as its last-refreshed `target` instead of its
 *    target role's whole path ⇒ K26 red (a doomed, fully-declared delegation
 *    pays its round-trips); n6b: skip the target role's nominal ⇒ K26b red.
 */
describe("#1651 — the role nominal's slot wait is bounded, the 529 is relayed", () => {
  /** The nominal is a single-slot endpoint; the sonnet cascade sits beneath
   * it, NOT armed (attempt 0 is the nominal — no AUTO, same shape as K1477f). */
  function nominalOn(nominal: string, steps: string): void {
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: steps });
    setRoleNominalResolver((r) => (r === "sonnet" ? nominal : undefined));
  }
  /** Every holder of this block, released after each test even when an
   * assert failed first: a slot left held would saturate the endpoint's
   * limiter for the NEXT test and turn one red pin into five. */
  let holders: Array<() => void> = [];
  afterEach(() => {
    for (const release of holders.splice(0)) release();
  });
  /** Call #0 of `tag` holds the single slot until released; later calls
   * answer ok (a per-call holder would leave EVERY later fetch pending). */
  function holdFirst(tag: string): () => void {
    let resolveHeld: ((r: Response) => void) | undefined;
    let n = 0;
    upstreamAnswer[tag] = () =>
      n++ === 0
        ? new Promise<Response>((resolve) => { resolveHeld = resolve; })
        : Promise.resolve(okSse(`ok-from-${tag}`, `fake-${tag}`));
    const release = () => {
      resolveHeld?.(okSse(`ok-from-${tag}`, `fake-${tag}`));
      resolveHeld = undefined;
    };
    holders.push(release);
    return release;
  }

  // AC2 + AC3 (bound ABOVE the walk budget, the deploy shape: 330 s > 300 s).
  test("N1: bound above the walk budget → marked 529 after the bound, `skipped — budget`, no walk, no state", async () => {
    await spin({ sonnet: "b0-ep@fake-b0" });
    nominalOn("b0-ep@fake-b0", "s0-ep@fake-s0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150";
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "20";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n1-hold", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "n1-wait" });
    const waited = Date.now() - t0;
    expect(r2.status).toBe(529);
    // THE PIN: a relay passes this through (#1213) instead of replaying it on
    // the sidecar's own concurrency.
    expect(r2.headers.get("x-claudish-upstream-error")).toBe("1");
    expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
    expect(waited).toBeGreaterThanOrEqual(140);
    expect(waited).toBeLessThan(2000); // the bound, never the holder's lease
    const line = markerLog.filter((l) => l.includes("[NominalQueue]"));
    expect(line.length).toBe(1);
    expect(line[0]).toContain("bound=150ms");
    expect(line[0]).toContain("(#1651)");
    expect(markerLog.some((l) => l.includes("WALK sonnet skipped — budget") && l.includes("HTTP 529"))).toBe(true);
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);

    // No markFail / wall / arm / step mark: once the slot frees, a fresh
    // session resolves the nominal again and is served by it.
    release();
    await r1p;
    const r3 = await postMessage({ session: "n1-after" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-b0");
    expect(calls.b0).toBe(2);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // AC3, second half: a bound BELOW the walk budget walks — today's #299-B.
  test("N2: bound below the walk budget → the #299-B walk serves the turn from the first step", async () => {
    await spin({ sonnet: "b0-ep@fake-b0" });
    nominalOn("b0-ep@fake-b0", "s0-ep@fake-s0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150"; // walk budget: default 300 s
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n2-hold", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "n2-wait" });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(markerLog.some((l) => l.includes("[NominalQueue]") && l.includes("bound=150ms"))).toBe(true);
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(true);
    expect(markerLog.some((l) => l.includes("WALK sonnet skipped"))).toBe(false);
    expect(calls.s0).toBe(1);
    release();
    await r1p;
  }, 30_000);

  // AC1: unset keeps the FIFO, and the bound is the ROLE nominal's only.
  test("N3: a role-less caller keeps the unbounded FIFO with the bound set; a role nominal with it unset too", async () => {
    await spin({ sonnet: "b0-ep@fake-b0" });
    resetFailoverForTests({}); // no cascade — K9's shape
    setRoleNominalResolver(() => undefined);
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    let release = holdFirst("b0");

    const r1p = postMessage({ model: "b0-ep@fake-b0", content: "hold" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);
    let r2done = false;
    const r2p = postMessage({ model: "b0-ep@fake-b0", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(r2done).toBe(false); // still queued: an explicit provider@model has no role
    release();
    expect((await r2p).status).toBe(200);
    await r1p;
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);

    // Same shape, ROLE nominal, knob unset ⇒ today's FIFO.
    delete process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS;
    nominalOn("b0-ep@fake-b0", "s0-ep@fake-s0>s1-ep@fake-s1");
    calls = {};
    release = holdFirst("b0");
    const r3p = postMessage({ session: "n3-hold", content: "hold" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);
    let r4done = false;
    const r4p = postMessage({ session: "n3-wait" }).then((r) => {
      r4done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(r4done).toBe(false);
    release();
    const r4 = await r4p;
    expect(r4.status).toBe(200);
    expect(await responseText(r4)).toContain("ok-from-b0");
    await r3p;
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // The walk reuses the nominal's Context: the mark must not ride into it.
  test("N4: the walk step is not bounded by the nominal's mark — it waits for its own slot", async () => {
    await spin({ sonnet: "q0-ep@fake-q0" });
    nominalOn("q0-ep@fake-q0", "b0-ep@fake-b0>s1-ep@fake-s1");
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "150"; // below the 300 s budget: it walks
    const releaseB0 = holdFirst("b0");
    const releaseQ0 = holdFirst("q0");

    // Saturate the walk step through a role-less caller (unbounded, no walk).
    const rb = postMessage({ model: "b0-ep@fake-b0", content: "hold b0" });
    // Saturate the nominal through a first sonnet turn.
    const rq = postMessage({ session: "n4-hold", content: "hold q0" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);
    expect(calls.q0).toBe(1);

    let r2done = false;
    const r2p = postMessage({ session: "n4-wait" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 900));
    // The nominal's bound expired once and the walk started; the step is
    // queued behind its holder, unbounded (#431 never marks a walk attempt).
    expect(markerLog.filter((l) => l.includes("[NominalQueue]")).length).toBe(1);
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(true);
    expect(r2done).toBe(false);
    releaseB0();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    expect(markerLog.filter((l) => l.includes("[NominalQueue]")).length).toBe(1);
    releaseQ0();
    await rb;
    await rq;
  }, 30_000);

  // AC1: cascade steps keep their #431 budget — here the LAST step, which
  // #431 leaves unbounded, must not borrow the nominal's bound.
  test("N5: the last cascade step keeps its unbounded wait with the nominal bound set", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0")); // armed, single step: b0 IS the last step
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    upstreamAnswer.nm = () => quotaWall402();
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "n5-hold", content: "hold the slot" });
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.b0).toBe(1);
    let r2done = false;
    const r2p = postMessage({ session: "n5-wait", content: "waiter" }).then((r) => {
      r2done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(r2done).toBe(false); // still queued — no bounded 529 on a step
    expect(markerLog.some((l) => l.includes("[NominalQueue]"))).toBe(false);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
  }, 30_000);
});

describe("#1808 (b) — a bounded nominal slot wait overflows into the NON-LAST steps", () => {
  /** Same single-slot shapes as the #1651 block above (its helpers are local
   * to that describe, so they are restated here unchanged). The nominal is a
   * single-slot endpoint; the sonnet cascade sits beneath it, NOT armed
   * (attempt 0 is the nominal). */
  const NOMINAL = "b0-ep@fake-b0";
  const TWO_STEPS = "s0-ep@fake-s0>s1-ep@fake-s1";
  function nominalOn(nominal: string, steps: string): void {
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: steps });
    setRoleNominalResolver((r) => (r === "sonnet" ? nominal : undefined));
  }
  /** Every holder of this block, released after each test even when an
   * assert failed first: a slot left held would saturate the endpoint's
   * limiter for the NEXT test and turn one red pin into five. */
  let holders: Array<() => void> = [];
  afterEach(() => {
    for (const release of holders.splice(0)) release();
  });
  /** Call #0 of `tag` holds the single slot until released; later calls
   * answer ok (a per-call holder would leave EVERY later fetch pending). */
  function holdFirst(tag: string): () => void {
    let resolveHeld: ((r: Response) => void) | undefined;
    let n = 0;
    upstreamAnswer[tag] = () =>
      n++ === 0
        ? new Promise<Response>((resolve) => { resolveHeld = resolve; })
        : Promise.resolve(okSse(`ok-from-${tag}`, `fake-${tag}`));
    const release = () => {
      resolveHeld?.(okSse(`ok-from-${tag}`, `fake-${tag}`));
      resolveHeld = undefined;
    };
    holders.push(release);
    return release;
  }
  const queueLines = () => markerLog.filter((l) => l.includes("[NominalQueue]"));
  const overflowLines = () => markerLog.filter((l) => l.includes("[Failover] OVERFLOW"));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** await `p`, never past `ms` — resolves `"timeout"` instead. A pin whose
   * bound was not armed would otherwise hang on the unbounded FIFO it asserts. */
  async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ms);
    });
    try {
      return await Promise.race([p, guard]);
    } finally {
      clearTimeout(timer);
    }
  }

  // THE DEFAULT — unset, then the explicit `0`: nothing differs from today.
  test("O1: off (unset, then `0`) — the nominal's FIFO wait is unbounded, no 529, no overflow", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    delete process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS;
    let release = holdFirst("b0");

    const r1p = postMessage({ session: "o1-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o1-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500); // past any bound this block arms elsewhere
    expect(done).toBe(false); // still queued: today's unbounded FIFO
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    expect(markerLog.some((l) => l.includes("WALK"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);

    // The explicit `0` is off too, same shape.
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "0";
    calls = {};
    release = holdFirst("b0");
    const r3p = postMessage({ session: "o1-hold-b", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);
    done = false;
    const r4p = postMessage({ session: "o1-wait-b" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false);
    release();
    const r4 = await r4p;
    expect(r4.status).toBe(200);
    expect(await responseText(r4)).toContain("ok-from-b0");
    await r3p;
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // THE FEATURE — the bound is paid, then the turn is served by step 0.
  test("O2: on, bound exceeded → served by step 0, one countable OVERFLOW line, no failure state", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o2-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "o2-wait" });
    const waited = Date.now() - t0;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(waited).toBeGreaterThanOrEqual(140);
    expect(waited).toBeLessThan(2000); // the bound, never the holder's lease
    // The handler's line: #1651's mark carried the OVERFLOW bound.
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=150ms");
    // THE PIN — the countable line of the overflow, naming the step.
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("[Failover] OVERFLOW sonnet");
    expect(lines[0]).toContain("within 150ms");
    expect(lines[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(lines[0]).toContain("no failure state (#1808)");
    // The two populations stay apart: no upstream of ours said "overloaded".
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(markerLog.some((l) => l.includes("STEP-ADVANCE") || l.includes("WALK-MARK"))).toBe(false);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0); // never the last rung
    // No dwell pin (the reader answers null for "none"): an overflow writes
    // none, so the very next turn of the SAME session re-probes the nominal —
    // and is served by it once free.
    expect(getSessionDwellPinForTests("sonnet", "o2-wait")).toBeNull();
    release();
    await r1p;
    const r3 = await postMessage({ session: "o2-wait" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-b0");
    expect(calls.b0).toBe(2);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // NEVER THE LAST RUNG — decided before the wait is paid.
  test("O3: on, but only the LAST step is servable → the bound is not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    // The walk's own resolver skips a TTL-failed step: step 0 benched, only
    // step 1 (the PAYG last rung) is servable.
    markStepFailed("sonnet", 0, "o3: step 0 benched");
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o3-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o3-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500); // past the bound that was NOT armed
    expect(done).toBe(false); // still queued on the nominal — no bounded 529
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(calls.s1 ?? 0).toBe(0); // PAYG never called
    expect(calls.s0 ?? 0).toBe(0);
  }, 30_000);

  // NEVER THE LAST RUNG — re-decided at expiry (the race).
  test("O4: the race — step 0 stops being servable while the request waits → withheld at expiry; the 529 is the answer, PAYG never called", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "500";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o4-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    // Armed (step 0 servable at the probe), THEN step 0 is benched mid-wait.
    const r2p = postMessage({ session: "o4-wait" });
    await sleep(200);
    markStepFailed("sonnet", 0, "o4: step 0 benched while the request waited");
    const raced = await within(r2p, 8000);
    if (raced === "timeout") {
      release();
      await r1p;
      throw new Error("O4: the request never answered — the bound was not armed (the probe ran after the mark?)");
    }
    const r2 = raced;
    expect(r2.status).toBe(529);
    // The nominal's own marked answer: a relay passes it through (#1213).
    expect(r2.headers.get("x-claudish-upstream-error")).toBe("1");
    expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
    // Armed: the probe had seen step 0 servable.
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=500ms");
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("[Failover] OVERFLOW sonnet withheld");
    expect(lines[0]).toContain("only the last rung is servable");
    expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    expect(calls.s0 ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    release();
    await r1p;
  }, 30_000);

  // NO OVERFLOW WITHOUT A WALK TO CATCH IT.
  test("O5: on, but the walk is switched off → not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    process.env.CLAUDISH_FAILOVER_OVERLOAD_WALK = "0";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o5-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o5-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false); // a bound no walk catches would cut this short
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
  }, 30_000);

  // A cascade of ONE step has no non-last rung to overflow to.
  test("O6: on, but the cascade's only step IS the last → not armed: the request waits as today", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, "s1-ep@fake-s1");
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o6-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    let done = false;
    const r2p = postMessage({ session: "o6-wait" }).then((r) => {
      done = true;
      return r;
    });
    await sleep(500);
    expect(done).toBe(false);
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    const r2 = await r2p;
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-b0");
    await r1p;
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);

  // THE BOUND IS THE NOMINAL'S ONLY — a cascade step keeps #431's own wait.
  test("O7: a cascade STEP is never bounded by the overflow — it keeps #431's wait (2 s), not the nominal's 150 ms", async () => {
    await spin();
    resetCascade(cascadeEnv("b0-ep@fake-b0>s1-ep@fake-s1")); // armed, two steps
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.nm = () => quotaWall402();
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o7-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const t0 = Date.now();
    const r2 = await postMessage({ session: "o7-wait", content: "waiter" });
    const waited = Date.now() - t0;
    // #431: a busy NON-LAST step skips forward after ITS bound (2 s default).
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(waited).toBeGreaterThanOrEqual(1500); // #431's 2 s, never the overflow's 150 ms
    // The step's own line, never the nominal's.
    expect(markerLog.some((l) => l.includes("[StepBusy]"))).toBe(true);
    expect(queueLines()).toEqual([]);
    expect(overflowLines()).toEqual([]);
    release();
    await r1p;
  }, 30_000);

  // BOTH BOUNDS SET — #1651's promise survives the overflow.
  test("O8: with #1651's bound also set, the TIGHTER of the two is armed", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    process.env.CLAUDISH_NOMINAL_QUEUE_WAIT_MS = "100";
    const release = holdFirst("b0");

    const r1p = postMessage({ session: "o8-hold", content: "hold the slot" });
    await sleep(400);
    expect(calls.b0).toBe(1);

    const r2 = await postMessage({ session: "o8-wait" });
    expect(r2.status).toBe(200);
    expect(await responseText(r2)).toContain("ok-from-s0");
    expect(queueLines().length).toBe(1);
    expect(queueLines()[0]).toContain("bound=100ms");
    const lines = overflowLines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("within 100ms");
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
    release();
    await r1p;
  }, 30_000);

  // REVIEW R1 (CR 7869104022) — THE KNOB BOUNDS OUR QUEUE, NEVER AN UPSTREAM'S
  // OVERLOAD. Pin 1: knob armed, slot FREE, nominal upstream 503 → the
  // ordinary #299-B walk: one `WALK sonnet one-shot` line, zero OVERFLOW
  // lines. Pre-fix this read `OVERFLOW … gave no concurrency slot within
  // 150ms` although no slot was ever waited for, and the WALK population lost
  // the request.
  test("O9 (R1): knob armed, slot free, nominal upstream 503 → the ordinary WALK one-shot, zero OVERFLOW lines", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    // The 503 opens the patient backoff (~305 s at the production spread).
    setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 5 });
    try {
      upstreamAnswer.b0 = () => upstreamOverloaded503();
      const r = await postMessage({ session: "o9" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.b0).toBeGreaterThanOrEqual(1); // called at once on a free slot
      expect(queueLines()).toEqual([]); // no bounded wait ever ran
      expect(overflowLines()).toEqual([]);
      const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
      expect(walk.length).toBe(1);
      expect(walk[0]).toContain("HTTP 529"); // the handler's overload conversion
      expect(walk[0]).toContain("→ s0-ep@fake-s0 (step 0)");
      expect(calls.s0).toBe(1);
      expect(calls.s1 ?? 0).toBe(0); // never the last rung
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // Pin 2: knob armed, the ONLY servable rung at walk time is the last one
  // (step 0 benched inside the nominal's upstream answer — AFTER the arming
  // probe had seen it servable), nominal upstream 503 → the last rung serves
  // (200), exactly as with the knob unset. Pre-fix the withheld branch fired
  // on the armed flag alone: 529, s1 never called.
  test("O10 (R1): knob armed, only the last rung servable at walk time, nominal upstream 503 → the last rung serves, as with the knob unset", async () => {
    await spin({ sonnet: NOMINAL });
    setPatientBackoffTimingsForTests({ maxRetries: 1, baseDelayMs: 5 });
    const benchOnNominal = () => {
      markStepFailed("sonnet", 0, "o10: step 0 benched inside the nominal's upstream answer");
      return upstreamOverloaded503();
    };
    try {
      // Control — the knob unset: the #299-B walk serves the last rung.
      nominalOn(NOMINAL, TWO_STEPS);
      upstreamAnswer.b0 = benchOnNominal;
      const ctl = await postMessage({ session: "o10-control" });
      expect(ctl.status).toBe(200);
      expect(await responseText(ctl)).toContain("ok-from-s1");
      expect(calls.s0 ?? 0).toBe(0);
      expect(calls.s1).toBe(1);
      expect(overflowLines()).toEqual([]);

      // Knob armed: fresh role state (step 0 servable at the arming probe),
      // then the nominal's own upstream answer benches it.
      calls = {};
      markerLog = [];
      nominalOn(NOMINAL, TWO_STEPS);
      process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
      upstreamAnswer.b0 = benchOnNominal;
      const r = await postMessage({ session: "o10-armed" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s1");
      expect(calls.s0 ?? 0).toBe(0);
      expect(calls.s1).toBe(1);
      expect(overflowLines()).toEqual([]);
      const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
      expect(walk.length).toBe(1);
      expect(walk[0]).toContain("→ s1-ep@fake-s1 (step 1)");
    } finally {
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // REVIEW R1 — `reason === "busy"` ALONE IS NOT THE DISCRIMINATOR: a nominal
  // upstream concurrency refusal converts to 529 + `busy; code=1302` — the
  // status and the reason are shared with our queue's answer. Only the token
  // keeps the populations apart; pre-fix this logged OVERFLOW.
  test("O11 (R1): knob armed, nominal upstream 1302 → WALK one-shot, zero OVERFLOW lines (busy is shared)", async () => {
    await spin({ sonnet: NOMINAL });
    nominalOn(NOMINAL, TWO_STEPS);
    process.env.CLAUDISH_FAILOVER_NOMINAL_OVERFLOW_MS = "150";
    upstreamAnswer.b0 = () =>
      zai1302("Your account has reached its rate limit (concurrency/RPM). Please try again later.");
    const r = await postMessage({ session: "o11" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s0");
    expect(queueLines()).toEqual([]); // no bounded wait ever ran
    expect(overflowLines()).toEqual([]);
    const walk = markerLog.filter((l) => l.includes("WALK sonnet one-shot"));
    expect(walk.length).toBe(1);
    expect(walk[0]).toContain("→ s0-ep@fake-s0 (step 0)");
    expect(calls.b0).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
  }, 30_000);
});

describe("#565 — a request no declared window can take is refused at admission", () => {
  test("K20: oversized prompt on a path where EVERY candidate declares → labeled recovery turn, ZERO upstream calls", async () => {
    // The nominal declares 262 144, the step 32 768: nothing on the path is
    // invisible to the census, so the request is doomed on every candidate.
    await spin({ sonnet: "ctx-ep@fake-ctx" });
    resetCascade(cascadeEnv("small-ep@fake-sm"));

    const r = await postMessage({ session: "sess-adm", content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200); // the recoverable turn, never a bare 400 (#79)
    const text = await responseText(r);
    expect(text).toContain("[claudish] Input of ~");
    expect(text).toContain("exceeds every declared context window");
    expect(text).toContain("262144");
    expect(text).toContain("ctx-ep");
    // The whole point: not one round-trip, on any candidate.
    expect(calls.nm ?? 0).toBe(0);
    expect(calls.ctx ?? 0).toBe(0);
    expect(calls.sm ?? 0).toBe(0);
    // Countable marker, forceConsole.
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);
  }, 30_000);

  test("K20b (stream:true): the same refusal is a well-formed SSE turn ending in message_stop", async () => {
    await spin({ sonnet: "ctx-ep@fake-ctx" });
    resetCascade(cascadeEnv("small-ep@fake-sm"));

    const r = await postMessage({ session: "sess-adm-s", stream: true, content: "x".repeat(1_200_000) });
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw).toContain("event: message_start");
    expect(raw).toContain("event: message_stop"); // never-hang invariant
    expect(raw).toContain("exceeds every declared context window");
    expect(calls.ctx ?? 0).toBe(0);
  }, 30_000);

  test("K20c (/v1/chat/completions): the translated ingress refuses at admission too — zero upstream calls, [DONE]-terminated", async () => {
    await spin();
    resetCascade(cascadeEnv("ctx-ep@fake-ctx>s1-ep@fake-s1"));

    // The both-ingresses claim was structurally verified (shared handleWithCascade)
    // but never RUN for the OpenAI wire — review 21/10, non-blocking 3.
    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "connection": "close" },
      body: JSON.stringify({
        model: "ctx-ep@fake-ctx",
        stream: true,
        messages: [{ role: "user", content: "x".repeat(1_200_000) }], // est ≈ 300k
      }),
    });
    expect(r.status).toBe(200);
    const raw = await r.text();
    // A well-formed OpenAI SSE stream that TERMINATES — never a hung stream.
    expect(raw).toContain("data: ");
    expect(raw.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(raw).toContain("exceeds every declared context window");
    // The whole point survives the translation: no round-trip on any candidate.
    expect(calls.ctx ?? 0).toBe(0);
    expect(calls.s1 ?? 0).toBe(0);
    expect(calls.nm ?? 0).toBe(0);
  }, 30_000);

  test("K25 (hub 22/10): an UNDECLARED candidate on the path stands the census down — the nominal serves", async () => {
    // The shape that blocked a CoursIA-2 session at ~270k tokens: the nominal
    // declares nothing, a non-last step declares 262 144, the last step
    // declares nothing. Refusing on the declared subset vetoed two candidates
    // the census could not see — and `/compact` with them.
    await spin();
    resetCascade(cascadeEnv("ctx-ep@fake-ctx>s1-ep@fake-s1"));

    const r = await postMessage({ session: "sess-adm-undecl", content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(calls.nm ?? 0).toBe(1); // the undeclared nominal got its chance
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("K26: a `role:` step is weighed as its target's WHOLE path — fully declared and too small, it is refused", async () => {
    // sonnet: ctx-ep (262 144) > small-ep (32 768) > role:haiku, whose nominal
    // is ctx-ep again and which has no cascade of its own. Every candidate the
    // delegation can reach declares a window, so the request is doomed. A
    // census that counted the role step as one opaque candidate would stand
    // down and pay three round-trips to learn it.
    await spin({ sonnet: "ctx-ep@fake-ctx", haiku: "ctx-ep@fake-ctx" });
    resetCascade(cascadeEnv("small-ep@fake-sm>role:haiku"));

    const r = await postMessage({ session: "sess-adm-role", content: "x".repeat(1_200_000) }); // est ≈ 300k
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("exceeds every declared context window");
    expect(calls.ctx ?? 0).toBe(0);
    expect(calls.sm ?? 0).toBe(0);
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(true);
  }, 30_000);

  test("K26b: a `role:` step whose target path holds an undeclared candidate stands the census down", async () => {
    // Same path, but haiku's nominal declares nothing: the delegation can reach
    // a candidate the census cannot see.
    await spin({ sonnet: "ctx-ep@fake-ctx", haiku: "s1-ep@fake-s1" });
    resetCascade(cascadeEnv("small-ep@fake-sm>role:haiku"));

    const r = await postMessage({ session: "sess-adm-role-open", content: "x".repeat(1_200_000) });
    expect(r.status).toBe(200);
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("K22: the LARGEST declared window decides — a servable prompt is not refused by a small step", async () => {
    // Every candidate declares (nominal 262 144, step 32 768), so the census
    // really weighs — an undeclared one would stand it down before n2 matters.
    await spin({ sonnet: "ctx-ep@fake-ctx" });
    resetCascade(cascadeEnv("small-ep@fake-sm"));
    const r = await postMessage({ session: "sess-adm-ok", content: "q".repeat(400_000) }); // est ≈ 100k
    expect(r.status).toBe(200);
    // Served, not refused: the 100k prompt fits ctx-ep's 262 144, so the
    // census weighs the largest window and lets the request through.
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(calls.ctx ?? 0).toBe(1); // not armed ⇒ the nominal serves, as today
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("K23: kill switch CLAUDISH_CONTEXT_ADMISSION=0 restores today's behaviour", async () => {
    // K20's fully-declared path, which the census would refuse.
    await spin({ sonnet: "ctx-ep@fake-ctx" });
    resetCascade(cascadeEnv("small-ep@fake-sm"));
    process.env.CLAUDISH_CONTEXT_ADMISSION = "0";

    const r = await postMessage({ session: "sess-adm-off", content: "x".repeat(1_200_000) });
    expect(r.status).toBe(200);
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(calls.ctx ?? 0).toBe(1); // the doomed round-trip happens again — today's behaviour
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);

  test("K24: a NATIVE nominal is never overruled by a cascade step's declared bound", async () => {
    // An EMPTY modelMap: `claude-sonnet-5` stays a bare string, so the nominal
    // target is the native lane — whose window (1M on the Claude 5 family)
    // declares nothing and dwarfs the 262 144 on this role's cascade step. The
    // census must therefore stand down: the client named a model that can take
    // the prompt, and a smaller substitute step must not veto it. Both steps
    // declare, so the native nominal is the ONLY undeclared candidate.
    await spin({});
    resetCascade(cascadeEnv("ctx-ep@fake-ctx>small-ep@fake-sm"));
    const r = await postMessage({ model: "claude-sonnet-5", session: "sess-adm-native", content: "x".repeat(1_200_000) });
    expect(await responseText(r)).not.toContain("exceeds every declared context window");
    expect(markerLog.some((l) => l.includes("[ContextAdmission] REFUSE"))).toBe(false);
  }, 30_000);
});

describe("#587 — /health publishes time-localized event-loop lag (gate instrument)", () => {
  test("H1: a fresh server exposes eventLoopMax60sMs/BlockedMs5m/Max as non-negative numbers beside instanceId, with no upstream configured", async () => {
    await spin();
    resetCascade();
    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, { headers: { connection: "close" } });
    expect(r.status).toBe(200); // not stalled — the health surface is otherwise unchanged
    const body: any = await r.json();
    expect(typeof body.instanceId).toBe("string"); // the #156 identity field is still there
    for (const k of ["eventLoopMax60sMs", "eventLoopBlockedMs5m", "eventLoopMaxMs"]) {
      expect(typeof body[k]).toBe("number");
      expect(body[k]).toBeGreaterThanOrEqual(0);
    }
  }, 30_000);

  test("H2: the WINDOWED metrics move on a block — kills the =0 mutants the percentiles survived", async () => {
    await spin();
    resetCascade();
    // ~200 ms of synchronous loop blocking on this process — the exact class
    // the gate must discriminate. The probe records ONE ~180 ms sample; the
    // windowed max must carry it, the floored sum must count it.
    const t0 = Date.now();
    while (Date.now() - t0 < 200) {
      /* spin the loop */
    }
    // Settle: bun can run the incoming socket I/O before the overdue probe
    // tick in the first turn after the block, so the /health that measures
    // must not be the very first post-spin event. Production readers poll
    // at 4 s+ and always see the recorded block; this mirrors that.
    await new Promise((r) => setTimeout(r, 120));
    const after: any = await (await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, { headers: { connection: "close" } })).json();
    expect(after.eventLoopMax60sMs).toBeGreaterThanOrEqual(20); // ≥ one resolution bucket
    expect(after.eventLoopBlockedMs5m).toBeGreaterThanOrEqual(20); // the block, above the 50 ms floor
    // The cumulative high-water mark dominates any windowed read of the
    // same history — pins the max/max60s relationship.
    expect(after.eventLoopMaxMs).toBeGreaterThanOrEqual(after.eventLoopMax60sMs);
  }, 30_000);

  test("H3: a windowed max RETIRES — the sample is seen inside the window and gone after it", async () => {
    await spin();
    resetCascade();
    const saved = { ...lagProbeWindows };
    try {
      // Shorten the windows so the retirement fits inside a test (a 60 s
      // window cannot expire here); /health reads them at call time, so
      // there is no re-boot to do.
      lagProbeWindows.maxMs = 1_500;
      lagProbeWindows.blockedMs = 1_500;
      const t0 = Date.now();
      while (Date.now() - t0 < 120) {
        /* spin the loop — one ~100 ms sample, above the 50 ms block floor */
      }
      await new Promise((r) => setTimeout(r, 120));
      const inside: any = await (await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, { headers: { connection: "close" } })).json();
      expect(inside.eventLoopMax60sMs).toBeGreaterThanOrEqual(50); // the block, not jitter
      expect(inside.eventLoopBlockedMs5m).toBeGreaterThanOrEqual(50);
      // Wait past the shortened window: the sample is older than the edge
      // now, the backwards walk stops before reaching it.
      await new Promise((r) => setTimeout(r, 2_000));
      const retired: any = await (await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, { headers: { connection: "close" } })).json();
      // Sub-floor jitter may keep fresh 1-3 ms samples inside the window —
      // what must be gone is anything BLOCK-SIZED. The blocked sum floors
      // at 50 ms, so an empty window reads exactly 0.
      expect(retired.eventLoopMax60sMs).toBeLessThan(50);
      expect(retired.eventLoopBlockedMs5m).toBe(0);
    } finally {
      Object.assign(lagProbeWindows, saved);
    }
  }, 30_000);

  test("H4 (#615 review point 1): the dated [EventLoop] line — one at ≥250 ms, NONE below the threshold", async () => {
    await spin();
    resetCascade();
    // Below the threshold first: ~100 ms of blocking must stay SILENT. This
    // half is the one that pins the gate itself — a mutant that zeroes the
    // threshold (or the whole branch) still produces the strong half's line,
    // so only "quiet under 250 ms" proves the number is doing work.
    const tQuiet = Date.now();
    while (Date.now() - tQuiet < 100) {
      /* spin the loop */
    }
    // Let the overdue tick actually fire before reading the markers.
    await new Promise((r) => setTimeout(r, 150));
    expect(markerLog.filter((l) => l.includes("[EventLoop]")).length).toBe(0);

    // Above the threshold: ≥300 ms of synchronous blocking. One late tick ⇒
    // one line, on the stderr channel `docker logs -t` timestamps — the only
    // signal joinable with the sidecars' `→ AUTONOMOUS` transitions.
    const tBlock = Date.now();
    while (Date.now() - tBlock < 400) {
      /* spin the loop */
    }
    await new Promise((r) => setTimeout(r, 150));
    const lines = markerLog.filter((l) => l.includes("[EventLoop] lag="));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    // Every emitted line carries a number at or above the 250 ms gate — no
    // sub-threshold line sneaks out, and the number is the BLOCK, not the
    // ~11 ms Windows timer-granularity floor.
    const lags = lines.map((l) => {
      const m = l.match(/\[EventLoop\] lag=(\d+)ms/);
      expect(m).not.toBeNull();
      return Number(m![1]);
    });
    expect(Math.max(...lags)).toBeGreaterThanOrEqual(250);
    expect(Math.min(...lags)).toBeGreaterThanOrEqual(250);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// v27 — the /health ARRIVAL marker (#587 instrument gap).
//
// Measured 2026-11-01 on the hub: a case-insensitive "health" grep over a full
// day's journal (214 640 lines) returned 24 hits, ALL prompt text — nothing
// recorded that a heartbeat had been received. So a sidecar's missed heartbeat
// could not be split into "never arrived" (path/NAT/the observer's host) vs
// "arrived and was answered slowly" (loop pressure), which is exactly the
// question the two ai-01 episodes left open. One line per ARRIVAL, emitted
// before the gauges are read, so even a stalled instance proves it was reached.
describe("v27 — /health arrival marker", () => {
  const hits = () => markerLog.filter((l) => l.includes("[Health] hit"));

  test("A1: one line per arrival, carrying peer + machine + the reply's own verdict", async () => {
    await spin();
    resetCascade();
    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, {
      headers: { "x-claudish-machine": "myia-ai-01", "connection": "close" },
    });
    expect(r.status).toBe(200);
    const lines = hits();
    expect(lines).toHaveLength(1); // one arrival, one line — never per-request volume
    expect(lines[0]).toContain("machine=myia-ai-01");
    expect(lines[0]).toContain("status=ok");
    // The peer address is the LAN's best attribution ([Request] reads
    // src=direct there) — a real socket must yield one, not the fallback.
    expect(lines[0]).toMatch(/peer=(?!-)\S+/);
  }, 30_000);

  test("A2: kill switch CLAUDISH_HEALTH_ARRIVAL_LOG=0 silences the line, never the reply", async () => {
    process.env.CLAUDISH_HEALTH_ARRIVAL_LOG = "0";
    await spin();
    resetCascade();
    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, {
      headers: { "x-claudish-machine": "myia-ai-01", "connection": "close" },
    });
    expect(r.status).toBe(200);
    const body: any = await r.json();
    expect(typeof body.instanceId).toBe("string"); // the surface is untouched
    expect(hits()).toHaveLength(0);
  }, 30_000);

  test("A3: a probe that identifies nothing still logs — attribution degrades, it never throws", async () => {
    await spin();
    resetCascade();
    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/health`, { headers: { connection: "close" } });
    expect(r.status).toBe(200);
    const lines = hits();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("machine=-");
    expect(lines[0]).toMatch(/peer=(?!-)\S+/);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #651 — the declared window comes from the engine, and it acts.
//
// Measured 2026-10-24 (hub): `contextLimit = 262144` agreed with `GET /v1/models
// → max_model_len = 262144` BY COINCIDENCE — `max_model_len` appeared in no
// production source, so the number backing the #441 clamp and the #565 census
// was a literal. And the LEARNED cap lived in memory: the recreate forgot it and
// a `400 "Input too large"` fired 52 min later, teaching nothing back.
//
// This pin runs the whole chain the issue asks for: the proxy probes the
// endpoint's own catalog at startup, registers what it reports, and the handler
// refuses a request our own measurement says cannot fit — with NO chat
// round-trip, while an endpoint that declares nothing is untouched.
// ---------------------------------------------------------------------------

describe("#651 — a window derived from /v1/models acts at admission", () => {
  test("K30 (#651): derived window → local refusal with cap=<derived>; no window → unchanged", async () => {
    await spin();
    resetFailoverForTests({});
    setRoleNominalResolver(() => undefined);
    // The #565 census is a separate organ and would refuse first on ANY declared
    // window; disarmed here so the pin lands on the handler-level pre-seed this
    // issue adds. (The census itself is pinned by K20.)
    process.env.CLAUDISH_CONTEXT_ADMISSION = "0";

    // The derivation ran at startup: exactly one endpoint opted in, so exactly
    // one probe — the inert-by-default half of the contract.
    expect(calls.models).toBe(1);

    // est ≈ 10k tokens against a 2 000-token derived window.
    const big = "x".repeat(40_000);
    const res = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(res.status).toBe(200); // the #79 recoverable turn, never a bare 400
    // #431 marker on the derived path, read off the live route (the composed
    // unit pin cannot assert it: `app.request` in a process that has hosted a
    // node:http server returns a rebuilt Response with the marker gone —
    // measured 24/10, same class as #604).
    const skip = res.headers.get("x-claudish-step-skip") ?? "";
    expect(skip).toContain("context");
    expect(skip).toContain("cap=2000");
    expect(await responseText(res)).toContain("maximum prompt size");
    expect(calls.drv ?? 0).toBe(0); // the doomed round-trip never happens

    // The countable marker names the DERIVED window and its provenance class.
    // (The marker now goes through log(msg, true) → console.log, which the
    // harness hooks; logStderr is the legacy shape and would also be caught.)
    expect(
      markerLog.some(
        (l) => l.includes("[ContextGuard] short-circuit") && l.includes("cap=2000") && l.includes("derived window")
      )
    ).toBe(true);

    // Control: the same body on an endpoint that declares (and derives) nothing
    // reaches upstream — the pre-seed is a threshold on a window, not a policy.
    const res2 = await postMessage({ model: "nodrv-ep@fake-ndr", content: big });
    expect(res2.status).toBe(200);
    expect(calls.ndr ?? 0).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

// ---- #654 — the in-flight token budget per endpoint --------------------------------
//
// The budget rides the #431 skip wire (reason=busy): an over-budget step is
// never CALLED, never marked, never armed — the successor serves. The nominal
// refusal is an overload-class diversion feeding the #299-B one-shot walk.
// Unit pins (numbers, estimator, AC5 registry) live in
// endpoint-token-budget.test.ts; these route pins carry the loop integration:
// zero upstream calls on the budgeted endpoint, no bench after a budget skip,
// real in-flight Σ, the big-cap short-pass, the echo replacement and the
// nominal walk.

describe("#654 — in-flight token budget per endpoint (busy-class skip)", () => {
  /** The budget knobs are not in SANDBOX_ENV_KEYS (their names are per-endpoint):
   * each pin clears the whole CLAUDISH_ENDPOINT_* family and the module-global
   * lease registry before AND after itself — a leaked holder lease would
   * phantom-Σ every later pin. */
  const clearBudget = () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("CLAUDISH_ENDPOINT_")) delete process.env[k];
    }
    clearEndpointTokenBudgets();
  };

  test("B1 (AC2): a step over Σ is NEVER called — the successor serves, no failure mark", async () => {
    clearBudget();
    try {
      await spin();
      resetCascade();
      // 10 tokens: any real body (~50 est) is over Σ on the FIRST attempt —
      // the refusal happens before any s0 socket exists.
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = "10";
      upstreamAnswer.nm = () => quotaWall402(); // arm → step 0 dispatch (K8 shape)

      const r = await postMessage({ session: "b1" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s1");
      expect(calls.s0 ?? 0).toBe(0); // THE PIN: the engine never saw the request
      expect(calls.s1).toBe(1);
      expect(
        markerLog.some(
          (l) =>
            l.includes("[Failover] SKIP sonnet[0] reason=busy") &&
            l.includes("sum=0/10") &&
            l.includes("endpoint token budget")
        )
      ).toBe(true);

      // No failure mark: with the budget removed (read per request), a fresh
      // session resolves step 0 again — a bench would TTL-freeze s0 for 10 min.
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP;
      const r2 = await postMessage({ session: "b1b" });
      expect(await responseText(r2)).toContain("ok-from-s0");
      expect(calls.s0).toBe(1);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B2 (AC1): no budget env ⇒ zero drift — step 0 serves, no budget marker", async () => {
    clearBudget();
    try {
      await spin();
      resetCascade();
      upstreamAnswer.nm = () => quotaWall402();

      const r = await postMessage({ session: "b2" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.s0).toBe(1);
      expect(calls.s1 ?? 0).toBe(0);
      expect(markerLog.filter((l) => l.includes("[EndpointBudget]")).length).toBe(0);
      expect(markerLog.filter((l) => l.includes("endpoint token budget")).length).toBe(0);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B3 (AC2): Σ counts REAL in-flight leases — the holder trips the second request", async () => {
    clearBudget();
    try {
      await spin();
      resetCascade();
      // Budget = one estimate + slack: one request fits, two do not.
      const est = estimateBudgetTokens({
        model: "claude-sonnet-5",
        max_tokens: 64,
        stream: false,
        metadata: { user_id: "b3a" },
        messages: [{ role: "user", content: "hold the budget lease" }],
      });
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = String(est + 10);
      upstreamAnswer.nm = () => quotaWall402();
      let holderResolve: ((r: Response) => void) | undefined;
      upstreamAnswer.s0 = () =>
        new Promise<Response>((resolve) => {
          holderResolve = resolve;
        });

      const r1p = postMessage({ session: "b3a", content: "hold the budget lease" });
      await new Promise((r) => setTimeout(r, 400)); // r1 reaches s0, lease committed
      expect(calls.s0).toBe(1);

      // Different session ⇒ different signature ⇒ its own estimate: est+est >
      // est+10 ⇒ refused at step 0, s1 serves — while r1 still holds its lease.
      const r2 = await postMessage({ session: "b3b", content: "hold the budget lease" });
      expect(await responseText(r2)).toContain("ok-from-s1");
      expect(calls.s1).toBe(1);
      expect(calls.s0).toBe(1); // still only the holder

      holderResolve?.(okSse("ok-from-s0", "fake-s0"));
      const r1 = await r1p;
      expect(r1.status).toBe(200);
      expect(await responseText(r1)).toContain("ok-from-s0");
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B4 (AC4): the big-concurrency cap refuses the SECOND big body, a short one still passes", async () => {
    clearBudget();
    try {
      await spin();
      resetCascade();
      process.env.CLAUDISH_ENDPOINT_BIG_LIMIT_S0_EP = "1";
      upstreamAnswer.nm = () => quotaWall402();
      let holderResolve: ((r: Response) => void) | undefined;
      let s0Call = 0;
      upstreamAnswer.s0 = () =>
        s0Call++ === 0
          ? new Promise<Response>((resolve) => {
              holderResolve = resolve;
            })
          : Promise.resolve(okSse("ok-from-s0", "fake-s0"));

      // Big #1 (est > 100K): admitted (bigInFlight 0 < 1), holds the lease.
      const big1 = "y".repeat(400_000);
      const r1p = postMessage({ session: "b4a", content: `read: ${big1}` });
      await new Promise((r) => setTimeout(r, 500));
      expect(calls.s0).toBe(1);

      // Big #2, different body: bigInFlight 1 ≥ 1 ⇒ refused reason=big ⇒ s1.
      const big2 = "z".repeat(400_100);
      const r2 = await postMessage({ session: "b4b", content: `read: ${big2}` });
      expect(await responseText(r2)).toContain("ok-from-s1");
      expect(
        markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0] reason=busy") && l.includes("reason=big"))
      ).toBe(true);

      // THE AC4 PIN: a short request passes under the saturated big cap.
      const r3 = await postMessage({ session: "b4c", content: "short one please" });
      expect(await responseText(r3)).toContain("ok-from-s0");
      expect(calls.s0).toBe(2); // big#1 (holder) + short — big#2 never reached s0

      holderResolve?.(okSse("ok-from-s0", "fake-s0"));
      await r1p;
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B5 (AC5): an identical resubmission REPLACES its predecessor — s0 takes it again", async () => {
    clearBudget();
    try {
      await spin();
      resetCascade();
      const est = estimateBudgetTokens({
        model: "claude-sonnet-5",
        max_tokens: 64,
        stream: false,
        metadata: { user_id: "b5" },
        messages: [{ role: "user", content: "echo me once" }],
      });
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = String(est + 10);
      upstreamAnswer.nm = () => quotaWall402();
      let holderResolve: ((r: Response) => void) | undefined;
      let s0Call = 0;
      upstreamAnswer.s0 = () =>
        s0Call++ === 0
          ? new Promise<Response>((resolve) => {
              holderResolve = resolve;
            })
          : Promise.resolve(okSse("ok-from-s0", "fake-s0"));

      // Same session, same body: the second copy replaces the first's estimate
      // (Σ stays one est ≤ est+10) instead of refusing it to s1.
      const r1p = postMessage({ session: "b5", content: "echo me once" });
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.s0).toBe(1);
      const r2 = await postMessage({ session: "b5", content: "echo me once" });
      expect(await responseText(r2)).toContain("ok-from-s0");
      expect(calls.s0).toBe(2); // THE PIN: s0 again — add-semantics would say s1
      expect(calls.s1 ?? 0).toBe(0);
      expect(
        markerLog.some((l) => l.includes("[EndpointBudget]") && l.includes("resubmit=2"))
      ).toBe(true);

      holderResolve?.(okSse("ok-from-s0", "fake-s0"));
      const r1 = await r1p;
      expect(r1.status).toBe(200);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B6: the nominal's budget refusal is a walk — s0 serves, the client never sees the 529", async () => {
    clearBudget();
    try {
      await spin();
      // NO auto-arm: attempt 0 is the healthy nominal — until its budget says no.
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_NOM_EP = "10";

      const r = await postMessage({ session: "b6" });
      expect(r.status).toBe(200); // the synthesized 529 never reaches the client
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm ?? 0).toBe(0); // the budgeted nominal is never called
      expect(calls.s0).toBe(1);
      expect(markerLog.some((l) => l.includes("budget-skip nominal"))).toBe(true);
    } finally {
      clearBudget();
    }
  }, 30_000);

  test("B7 (#663 r1): a walk target at full Σ gets ZERO calls — the walk advances one hop, the successor serves", async () => {
    clearBudget();
    try {
      await spin();
      // B6 shape (the NOMINAL's own budget refusal triggers the #299-B walk)
      // with the walk's FIRST step budgeted too: s0-ep at Σ=10 refuses any
      // real body (~50 est) BEFORE its call. Before r1 the walk bypassed the
      // gate entirely — s0 was called with the very load the budget exists
      // to bound. The pin is the zero: admission refused, one hop forward.
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
      setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_NOM_EP = "10";
      process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP = "10";

      const r = await postMessage({ session: "b7" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s1");
      expect(calls.nm ?? 0).toBe(0); // the budgeted nominal never pays a round-trip
      expect(calls.s0 ?? 0).toBe(0); // THE PIN: the walk target was refused before its call
      expect(calls.s1).toBe(1);
      expect(
        markerLog.some(
          (l) =>
            l.includes("[Failover] WALK-SKIP sonnet → s0-ep@fake-s0") &&
            l.includes("sum=0/10") &&
            l.includes("endpoint token budget")
        )
      ).toBe(true);

      // No state written by the refusal: the nominal's budget stays armed (it
      // is what triggers the walk), s0's lifts (read per request) — a fresh
      // session walks again and s0 serves. A bench or wall from the walk-skip
      // would TTL-freeze s0 for 10 min and the walk would land on s1.
      delete process.env.CLAUDISH_ENDPOINT_TOKEN_BUDGET_S0_EP;
      const r2 = await postMessage({ session: "b7b" });
      expect(await responseText(r2)).toContain("ok-from-s0");
      expect(calls.s0).toBe(1);
    } finally {
      clearBudget();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// #679 — the z.ai plan's request-concurrency refusal (429, code 1302) is a
// busy SKIP, not a step failure.
//
// Measured (coordinator, 25/10): the plan accepts 283k-token prompts (real
// window ~1M) but answers its CONCURRENCY limit as a 429 `code 1302` —
// non-quota, so markStepFailed benched the step for [10m..24h] after a few
// episodes and the fleet's free big-context tier served only ~6 % of haiku.
// The skip rides the existing #431 busy wire (same as the limiter's bounded
// 529 and #654's budget refusal): advance a non-last step, no mark, no bench —
// the very next request re-selects the step (the faucet property). The 1308
// sibling is the control: a usage wall keeps walling.
// ---------------------------------------------------------------------------

describe("#679 — plan concurrency refusal skips, the usage wall stays a wall", () => {
  test("K1302a: 1302 on step 0 → successor serves, NO mark — the next request re-selects step 0", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => zai1302();

    // r1: the refusal skips forward to s1 — the successor serves.
    const r1 = await postMessage({ session: "sess-one" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    // The countable pair: the handler's classification + the loop's skip line.
    expect(markerLog.some((l) => l.includes("[ConcurrencyRefusal]") && l.includes("code=1302"))).toBe(true);
    const skipLine = markerLog.find(
      (l) => l.includes("[Failover] SKIP sonnet[0]") && l.includes("reason=busy")
    );
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("code=1302");
    // THE FAUCET: a fresh session's next request resolves step 0 again — a
    // markStepFailed would TTL-freeze it on the 10-minute rung.
    const s0AfterR1 = calls.s0 ?? 0;
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-two" });
    expect(await responseText(r2)).toContain("ok-from-s0-again");
    expect(calls.s0 ?? 0).toBeGreaterThan(s0AfterR1);
  }, 30_000);

  test("K1302b (control): the 1308 usage wall keeps failing the step — no re-selection, no busy skip", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => zai1308();

    const r1 = await postMessage({ session: "sess-one" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    expect(markerLog.some((l) => l.includes("[ConcurrencyRefusal]"))).toBe(false);
    expect(markerLog.some((l) => l.includes("reason=busy") && l.includes("code=1302"))).toBe(false);

    // The marked step is NOT re-selected by the next fresh session.
    const s0AfterR1 = calls.s0 ?? 0;
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-two" });
    expect(await responseText(r2)).toContain("ok-from-s1"); // still the successor
    expect(calls.s0 ?? 0).toBe(s0AfterR1);
  }, 30_000);

  test("K1302c: kill switch CLAUDISH_FAILOVER_STEP_SKIP=0 restores today's behavior — the 1302 marks", async () => {
    await spin();
    resetCascade();
    process.env.CLAUDISH_FAILOVER_STEP_SKIP = "0";
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => zai1302();

    const r1 = await postMessage({ session: "sess-one" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1"); // fail-forward still serves
    expect(markerLog.some((l) => l.includes("[Failover] SKIP sonnet[0]"))).toBe(false);

    // Without the skip, the non-quota failure MARKED step 0: the next fresh
    // session goes straight to the successor.
    const s0AfterR1 = calls.s0 ?? 0;
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-two" });
    expect(await responseText(r2)).toContain("ok-from-s1");
    expect(calls.s0 ?? 0).toBe(s0AfterR1);
    delete process.env.CLAUDISH_FAILOVER_STEP_SKIP;
  }, 30_000);

  test("K1302d (#1111): on the LAST step a sustained plain 1302 surfaces as 529 — never the raw 429 that killed lanes", async () => {
    await spin();
    resetCascade(cascadeEnv("s0-ep@fake-s0"));
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () => zai1302();
    // The real patient spread is 6 retries over ~5 min of sleeps — shrink it so
    // the pin runs in milliseconds while keeping the loop's shape (the hook's
    // doc in composed-handler.ts).
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });

    const r1 = await postMessage({ session: "sess-one" });
    // Pre-#1111 this was the raw 429 ("Rate limit reached for requests") and
    // Claude Code killed the turn on it (two dead Argumentum lanes, 17/11).
    // The 529 is what the client RETRIES; the busy annotation still rides it.
    expect(r1.status).toBe(529);
    expect(await r1.text()).toContain("overloaded");
    expect(r1.headers.get("retry-after")).toBe("5");
    expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("busy");
    expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
    expect(markerLog.some((l) => l.includes("[ConcurrencyRefusal]"))).toBe(true);
    expect(markerLog.some((l) => l.includes("[Failover] SKIP"))).toBe(false);
    setPatientBackoffTimingsForTests(null);
  }, 30_000);

  test("K1302h (#1111): a plain 1302 burst on the NOMINAL with NO cascade no longer kills the turn — patience retries and the turn is served", async () => {
    await spin();
    resetCascade({}); // no cascade steps: the nominal IS the last resort
    let nmCalls = 0;
    upstreamAnswer.nm = () =>
      ++nmCalls === 1 ? zai1302() : okSse("ok-after-burst", "fake-nom");
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });

    const r1 = await postMessage({ session: "sess-one" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-after-burst");
    expect(nmCalls).toBeGreaterThanOrEqual(2); // the burst was retried, not surfaced
    setPatientBackoffTimingsForTests(null);
  }, 30_000);

  test("K1302e: the concurrency-WORDED variant converts to 529 as today — and still skips with no mark", async () => {
    await spin();
    resetCascade();
    upstreamAnswer.nm = () => quotaWall402();
    upstreamAnswer.s0 = () =>
      zai1302("Your account has reached its rate limit (concurrency/RPM). Please try again later.");

    // isTransientOverload matches ("concurrency") — and the #679 gate skips
    // the ~5-min patient backoff for a step (that patience is a NOMINAL
    // strategy): the refusal converts to 529 immediately and the busy
    // annotation rides it into the same skip. Pre-#679 this test could not
    // even exist under a 30s timeout — the patient spread burned 5 minutes
    // first (measured: retries 1-3 logged before the harness gave up).
    const r1 = await postMessage({ session: "sess-one" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s1");
    const skipLine = markerLog.find(
      (l) => l.includes("[Failover] SKIP sonnet[0]") && l.includes("reason=busy")
    );
    expect(skipLine).toBeDefined();
    expect(skipLine).toContain("code=1302");

    // No mark here either — the faucet re-selects step 0.
    const s0AfterR1 = calls.s0 ?? 0;
    upstreamAnswer.s0 = () => okSse("ok-from-s0-again", "fake-s0");
    const r2 = await postMessage({ session: "sess-two" });
    expect(await responseText(r2)).toContain("ok-from-s0-again");
    expect(calls.s0 ?? 0).toBeGreaterThan(s0AfterR1);
  }, 30_000);

  // #781 — the NOMINAL side. Before #781 a plain 1302 on the nominal surfaced
  // as the bare 429 (none of isTransientOverload's words is in "Rate limit
  // reached for requests"), and Claude Code stopped the turn once its own
  // retries ran out (measured 17/11: 15 stopped turns on one machine in 2 h).
  // Mutation proofs: drop `|| isConcurrencyRefusalWalk(response)` from the
  // walk predicate ⇒ K1302f red (429 to the client); drop the kill-switch
  // check in isConcurrencyRefusalWalk ⇒ K1302g red (the walk fires anyway).
  test("K1477a: last rung only, nominal recovers", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      let n = 0;
      upstreamAnswer.nm = () => ++n === 1 ? zai1302() : okSse("recovered", "fake-nom");
      const r = await postMessage({ session: "k1477a" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("recovered");
      expect(n).toBeGreaterThan(1);
      expect(calls.s0 ?? 0).toBe(0);
    } finally { setPatientBackoffTimingsForTests(null); }
  }, 30_000);

  test("K1477b: last rung only, exhausted patience withholds walk", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1477b" });
      expect(r.status).toBe(529);
      expect(calls.nm).toBeGreaterThan(1);
      expect(calls.s0 ?? 0).toBe(0);
      const withheld = markerLog.find(l => l.includes("WALK sonnet withheld") && l.includes("#1477"));
      expect(withheld).toBeDefined();
      // The patience is shrunk to milliseconds here, so it fits inside the
      // walk budget and the withheld branch is reached; 529 = the patience
      // ran, 429 would be the probe-versus-walk race. At the real timings the
      // budget check prints instead (K1477f).
      expect(withheld).toContain("HTTP 529");
      // #1483 item 1: the clause follows the status — a 529 is the shape
      // where the patience ran, so it must say so (the 429 arm, a
      // probe-versus-walk race, says the opposite; pinned by K1477h on the
      // budget line, same rule).
      expect(withheld).toContain("the nominal waited instead");
    } finally { setPatientBackoffTimingsForTests(null); }
  }, 30_000);

  // #1478 review (po-2028, measured at the real timings: 308.7 s, no
  // withheld line): an exhausted patience (>= 305 s) is past the default
  // 300 s walk budget, so the budget check runs first and is the line a
  // deploy actually prints. The budget is shrunk to 1 ms here to put the
  // shrunk patience past it. Mutation: drop the concurrency note from the
  // budget line ⇒ red here.
  test("K1477f: past the walk budget, the skipped line names the 1302 and says the nominal waited", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1477f" });
      expect(r.status).toBe(529);
      expect(calls.nm).toBeGreaterThan(1); // the patience ran
      expect(calls.s0 ?? 0).toBe(0);
      const skipped = markerLog.find(l => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 529");
      expect(skipped).toContain("concurrency refusal (code 1302), the nominal waited (#1477)");
      expect(markerLog.some(l => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // #1478 review §4: the #781 kill switch alone no longer restores the bare
  // 429 when only the last rung is servable — patience (default on) owns that
  // shape, so the client gets the annotated 529 after the wait. Mutation: make
  // hasNonLastWalkTarget answer true ⇒ the bare 429 surfaces at once, red here.
  test("K1477e: _1302_WALK=0 with only the last rung servable waits, then 529 — not the bare 429", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1477e" });
      expect(r.status).toBe(529);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBeGreaterThan(1); // the patience retried the nominal
      expect(calls.s0 ?? 0).toBe(0); // never walked onto the last rung
    } finally { setPatientBackoffTimingsForTests(null); }
  }, 30_000);

  // #1483 item 2 (doc citation): the doc used to pin `K1477e` on the
  // both-switches-at-0 sentence, but K1477e only covers _1302_WALK=0 with
  // patience ON. Both at `0` is the pre-#781 shape: no walk, no patience —
  // the annotated 429 surfaces bare, the nominal called once.
  // Mutation: make concurrencyPatienceDisabled answer false ⇒ the patience
  // runs, the response is a 529 and this pin goes red.
  test("K1477g: both kill switches at 0 restore the bare annotated 429", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1477g" });
      expect(r.status).toBe(429);
      expect(r.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect(calls.nm).toBe(1); // no patience: one call, no retry
      expect(calls.s0 ?? 0).toBe(0); // no walk
      expect(markerLog.some(l => l.includes("WALK sonnet"))).toBe(false);
    } finally { setPatientBackoffTimingsForTests(null); }
  }, 30_000);

  // #1483 item 3: the budget note's 429 arm. With a non-last rung servable the
  // walk owns the refusal, so no patience runs and the response stays the
  // annotated 429; a 1 ms budget puts the walk past it. The line must name the
  // 1302 and must NOT claim a wait that never happened.
  // Mutation: drop the 529/429 branch (always "the nominal waited") ⇒ red here.
  test("K1477h: past the walk budget, an annotated 429 drops the waited clause", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      // A deliberate 10 ms on the nominal, so the elapsed time past the 1 ms
      // budget is a fact of the run and not of Date.now()'s resolution: a
      // 0 ms elapsed walks onto s0 and the pin goes green-on-the-wrong-shape.
      upstreamAnswer.nm = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return zai1302();
      };
      const r = await postMessage({ session: "k1477h" });
      expect(r.status).toBe(429); // the unconverted refusal, not a 529
      expect(calls.nm).toBe(1); // the walk owned it: no patience
      expect(calls.s0 ?? 0).toBe(0);
      expect(markerLog.some(l => l.includes("patient retry"))).toBe(false);
      const skipped = markerLog.find(l => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 429");
      expect(skipped).toContain("concurrency refusal (code 1302)");
      expect(skipped).not.toContain("the nominal waited");
      expect(markerLog.some(l => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1477c: no servable step, nominal waits", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    markStepFailed("sonnet", 0, "test wall");
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1477c" });
      expect(r.status).toBe(529);
      expect(calls.nm).toBeGreaterThan(1);
      expect(calls.s0 ?? 0).toBe(0);
    } finally { setPatientBackoffTimingsForTests(null); }
  }, 30_000);

  test("K1477d: patience kill switch permits the last rung", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver(r => r === "sonnet" ? SONNET_NOMINAL : undefined);
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    upstreamAnswer.nm = () => zai1302();
    const r = await postMessage({ session: "k1477d" });
    expect(r.status).toBe(200);
    expect(await responseText(r)).toContain("ok-from-s0");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
  }, 30_000);

  // ── #1545 — a BOUNDED #1477 patience releases the last rung ───────────────
  // `CLAUDISH_FAILOVER_1302_PATIENCE_MS` (read per request) caps the CUMULATIVE
  // backoff: the ladder stops before any retry that would push the total past
  // the bound. When the bound removed a rung and the contention persisted, the
  // handler marks the request and the walk site no longer withholds the last
  // rung — one paid attempt, the #598 bookkeeping. The route pins here but
  // K1545h run a shrunk ladder of 3 retries. Since #1646 the bound is also a
  // wall-clock deadline, so the pins that count retries (b, c, d, i) run a
  // 50 ms base — nominal cumulative 50 / 150 / 350 ms, a 250 ms bound keeps 2
  // retries and leaves room for jitter and elapsed time. The others
  // keep the 5 ms base (5 / 15 / 35 ms).
  const PATIENCE_BOUND = "CLAUDISH_FAILOVER_1302_PATIENCE_MS";

  // (a) No bound — five forms, one outcome: the whole ladder, then the #1477
  // withhold, the line BYTE-identical to the unset form's. `""` is compose's
  // value for an unset knob (#310), so it must read as unset. Mutation: make
  // read1302PatienceBoundMs turn "" into a Number (0 aside) or treat `0` as a
  // 0 ms bound ⇒ the ladder is cut, red here on the nominal's call count.
  test("K1545a: no bound (unset, empty, invalid, 0, negative) — the whole ladder, then withheld as before #1545", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      const forms: Array<string | undefined> = [undefined, "", "abc", "0", "-5"];
      let reference: string | undefined;
      for (const [i, form] of forms.entries()) {
        if (form === undefined) delete process.env[PATIENCE_BOUND];
        else process.env[PATIENCE_BOUND] = form;
        markerLog.length = 0;
        const nmBefore = calls.nm ?? 0;
        upstreamAnswer.nm = () => zai1302();
        const r = await postMessage({ session: `k1545a-${i}` });
        expect(r.status).toBe(529);
        expect((calls.nm ?? 0) - nmBefore).toBe(4); // 1 + the WHOLE ladder of 3
        expect(calls.s0 ?? 0).toBe(0); // the last rung stays withheld
        const withheld = markerLog.find((l) => l.includes("WALK sonnet withheld"));
        expect(withheld).toBeDefined();
        expect(withheld).toContain("the nominal waited instead");
        expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
        // Same request, so the same line — byte for byte across the forms.
        if (reference === undefined) reference = withheld;
        else expect(withheld).toBe(reference);
      }
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (b) The pin the issue names for its mutant: drop the marker check from
  // the withhold branch at the walk site ⇒ withheld again, 529 to the client,
  // red here on the status and on the paid call. Also red if the cut is off by
  // one (`>=` for `>` cuts the 15 ms rung itself: 2 nominal calls).
  test("K1545b: bound set, contention persists — the ladder stops at the bound, the last rung serves in ONE paid attempt", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1545b" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(3); // 1 + 2 retries: 50 and 150 fit, 350 does not
      expect(calls.s0).toBe(1); // ONE paid attempt
      const line = markerLog.find((l) => l.includes("[Failover] WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 529 on nominal"); // the patience ran: annotated 529, never a 429
      // the line a 155000 deploy counts
      expect(line).toContain("→ s0-ep@fake-s0 (step 0) (#1477 bounded patience 250ms exhausted)");
      expect(markerLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);

      // No failure state written (the walk's contract): the plan has a slot
      // again and a fresh session is served by the nominal, not pinned to s0.
      upstreamAnswer.nm = () => okSse("ok-from-nm-again", "fake-nom");
      const r2 = await postMessage({ session: "k1545b-2" });
      expect(await responseText(r2)).toContain("ok-from-nm-again");
      expect(calls.nm).toBe(4);
      expect(calls.s0).toBe(1);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (c) The bound only ever REMOVES retries: a nominal that recovers on any
  // retry inside the bounded ladder is served by the nominal, no walk.
  test("K1545c: bound set, the nominal recovers INSIDE the bounded ladder — the nominal serves, no walk", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      let n = 0;
      upstreamAnswer.nm = () => (++n <= 2 ? zai1302() : okSse("recovered", "fake-nom"));
      const r = await postMessage({ session: "k1545c" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("recovered");
      expect(n).toBe(3); // recovered on the second retry — the last rung inside the bound
      expect(calls.s0 ?? 0).toBe(0);
      expect(markerLog.some((l) => l.includes("WALK sonnet"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (d) The mark releases the WITHHOLD — not the budget, and not the step
  // selection. Past the walk budget, or with no servable step, the client gets
  // the annotated 529 (never the bare 429, the #1111 dead-turn shape) and the
  // last rung is never paid.
  test("K1545d: bound set, the walk cannot run (past the budget / no servable step) — the annotated 529, never a 429", async () => {
    await spin();
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "250";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      // d1 — past the budget: the ladder was cut, the walk is still skipped.
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
      process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS = "1";
      let nmBefore = calls.nm ?? 0;
      upstreamAnswer.nm = () => zai1302();
      const r1 = await postMessage({ session: "k1545d-1" });
      expect(r1.status).toBe(529);
      expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect((calls.nm ?? 0) - nmBefore).toBe(3); // the bound cut the ladder
      expect(calls.s0 ?? 0).toBe(0);
      const skipped = markerLog.find((l) => l.includes("WALK sonnet skipped — budget"));
      expect(skipped).toBeDefined();
      expect(skipped).toContain("HTTP 529");
      expect(skipped).toContain("concurrency refusal (code 1302), the nominal waited (#1477)");
      expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);

      // d2 — the budget back at its default, no servable step: same answer.
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
      markStepFailed("sonnet", 0, "test wall");
      markerLog.length = 0;
      nmBefore = calls.nm ?? 0;
      const r2 = await postMessage({ session: "k1545d-2" });
      expect(r2.status).toBe(529);
      expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
      expect((calls.nm ?? 0) - nmBefore).toBe(3);
      expect(calls.s0 ?? 0).toBe(0);
      expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (e) The patience kill switch outranks the bound: no ladder, so nothing to
  // bound — the #781 walk fires at once and its line carries no bound.
  test("K1545e: CLAUDISH_FAILOVER_1302_PATIENCE=0 outranks the bound — no patience runs at all", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "15";
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1545e" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(1); // no patience: one call, no retry
      expect(calls.s0).toBe(1);
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 429"); // the walk owned it: the refusal was never converted
      expect(line).not.toContain("bounded patience");
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_1302_PATIENCE;
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (f) The bound is the #1477 patience's alone. A NON-1302 overload (a 503:
  // it reaches the handler without the transport's 429 ladder) pays the WHOLE
  // ladder under a bound that cuts a 1302's — 4 nominal calls, not 3 — and its
  // walk line carries no bound. Mutation: drop the `concurrencyRefusal &&
  // isCascadeWalkEligible` gate on the bound ⇒ red here on the call count.
  test("K1545f: a NON-1302 overload keeps the whole ladder — the bound cuts the 1302 patience alone", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "15";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => new Response(
        JSON.stringify({ error: { type: "server_error", message: "The server is overloaded" } }),
        { status: 503, headers: { "content-type": "application/json" } }
      );
      const r = await postMessage({ session: "k1545f" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0"); // the #299-B walk, never withheld
      expect(calls.nm).toBe(4); // 1 + the WHOLE ladder of 3: the bound removed nothing
      expect(calls.s0).toBe(1);
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).not.toContain("bounded patience");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (g) The arithmetic at the PRODUCTION timings, paid nowhere. 155000 keeps
  // 5 retries and the 5th is issued once 155 s have elapsed — inside the
  // default walk budget, so the walk runs (issue point 7).
  test("K1545g: the bound's arithmetic — 155000 keeps 5 retries, the last issued at 155 s, inside the default walk budget", () => {
    const production = { maxRetries: 6, baseDelayMs: 5000 };
    // what has elapsed, nominally, when retry `rungs + 1` is issued
    const cumulativeBefore = (rungs: number): number => {
      let total = 0;
      for (let i = 0; i < rungs; i++) total += Math.min(production.baseDelayMs * 2 ** i, 150000);
      return total;
    };
    expect([1, 2, 3, 4, 5, 6].map(cumulativeBefore)).toEqual([5000, 15000, 35000, 75000, 155000, 305000]);
    expect(patientRungsWithin(0, production)).toBe(6); // no bound: the whole ladder
    expect(patientRungsWithin(155000, production)).toBe(5);
    expect(cumulativeBefore(patientRungsWithin(155000, production))).toBe(155000);
    expect(cumulativeBefore(patientRungsWithin(155000, production))).toBeLessThan(WALK_BUDGET_DEFAULT_MS);
    // the cut is "exceeds", not "reaches": one millisecond less removes the 5th retry
    expect(patientRungsWithin(154999, production)).toBe(4);
    expect(patientRungsWithin(5000, production)).toBe(1); // exactly one rung fits
    expect(patientRungsWithin(4999, production)).toBe(0); // none fits
    // a bound the ladder never reaches removes nothing
    expect(patientRungsWithin(305000, production)).toBe(6);
    expect(patientRungsWithin(400000, production)).toBe(6);
  });

  // (h) The same shape end to end, time-scaled 1/10: a 6-rung ladder on a
  // 500 ms base under a 21000 ms bound — 5 retries, the last at ~15.5 s — and
  // the walk budget left at its DEFAULT. The walk runs after the bounded
  // patience and the last rung serves. (155 s of real waiting is not payable
  // in a unit test; the ratio to the budget is pinned by (g), the mechanism
  // by (b).)
  test("K1545h: a 6-rung ladder under a bound that removes its last rung — the walk runs at the DEFAULT budget and serves", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS; // the default
    process.env[PATIENCE_BOUND] = "21000";
    setPatientBackoffTimingsForTests({ maxRetries: 6, baseDelayMs: 500 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const t0 = Date.now();
      const r = await postMessage({ session: "k1545h" });
      const waitedMs = Date.now() - t0;
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(6); // 1 + 5 retries: the sixth (cumulative 30.5 s) is past the bound
      expect(calls.s0).toBe(1);
      // nominal 15.5 s, plus at most 100 ms of jitter per rung (the test base's cap)
      expect(waitedMs).toBeGreaterThanOrEqual(15_400);
      expect(waitedMs).toBeLessThan(20_000);
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("(#1477 bounded patience 21000ms exhausted)");
      expect(markerLog.some((l) => l.includes("WALK sonnet skipped"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      delete process.env.CLAUDISH_FAILOVER_WALK_BUDGET_MS;
      setPatientBackoffTimingsForTests(null);
    }
  }, 60_000);

  // (i) A bound the whole ladder fits under removes nothing: not a bounded
  // exhaustion, so the last rung stays withheld and the line is the #1477
  // one. Mutation: mark whenever a bound is merely SET ⇒ red here.
  test("K1545i: a bound the whole ladder fits under is no bound — withheld as before, no release", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "700"; // allow full ladder plus jitter and elapsed time
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1545i" });
      expect(r.status).toBe(529);
      expect(calls.nm).toBe(4); // the WHOLE ladder of 3
      expect(calls.s0 ?? 0).toBe(0);
      const withheld = markerLog.find((l) => l.includes("WALK sonnet withheld"));
      expect(withheld).toBeDefined();
      expect(withheld).toContain("the nominal waited instead");
      expect(markerLog.some((l) => l.includes("WALK sonnet one-shot"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // (j) The limit: a bound under the first rung removes the WHOLE ladder. No
  // retry is issued; the refusal is still converted to the annotated 529 (the
  // kill switch's walk never converts it — K1545e) and the walk pays the last
  // rung at once.
  test("K1545j: a bound under the first rung removes the whole ladder — one nominal call, then the walk", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "1"; // the first retry would wait 5 ms
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1545j" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(1); // no retry issued
      expect(calls.s0).toBe(1);
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 529 on nominal");
      expect(line).toContain("(#1477 bounded patience 1ms exhausted)");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // #1646 — the bound is a WALL-CLOCK deadline from the attempt's start, not a
  // sum of nominal sleeps. Measured 11/12 on the hub: with 155000 the ladder's
  // nominal pauses fit, but FIFO admission and each retry's queue wait held the
  // request ~340 s; the walk was then skipped by its 300 s budget and the rung
  // #1545 freed never served. Here the upstream itself is slow (25 ms per
  // answer, the queue wait's stand-in), so the FIRST answer already lands past
  // a 15 ms deadline. The nominal ladder alone would still issue 2 retries
  // (5 and 15 fit — K1545b). Mutation: drop the deadline check in
  // patientOverloadBackoff ⇒ 3 nominal calls, red here on the count and on
  // the exhaustion line.
  test("K1646a: a slow nominal past the deadline climbs no rung — the walk serves the last rung in ONE paid attempt", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "15";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = async () => {
        await new Promise((r) => setTimeout(r, 25));
        return zai1302();
      };
      const r = await postMessage({ session: "k1646a" });
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(1); // no retry: the deadline was already behind
      expect(calls.s0).toBe(1); // ONE paid attempt
      const exhausted = markerLog.find((l) => l.includes("bounded patience exhausted —"));
      expect(exhausted).toBeDefined();
      expect(exhausted).toContain("deadline 15ms reached after 0/3 retries");
      expect(exhausted).toContain("(#1646)");
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("HTTP 529 on nominal"); // still the annotated 529, never a 429
      expect(line).toContain("(#1477 bounded patience 15ms exhausted)");
      expect(markerLog.some((l) => l.includes("WALK sonnet withheld"))).toBe(false);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  // The second pause would cross the wall-clock deadline, so it is not slept.
  test("K1646b: a pause crossing the deadline stops before the retry", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "300";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 100 });
    try {
      upstreamAnswer.nm = async () => {
        await new Promise((r) => setTimeout(r, 60));
        return zai1302();
      };
      const t0 = Date.now();
      const r = await postMessage({ session: "k1646b" });
      const waitedMs = Date.now() - t0;
      expect(r.status).toBe(200);
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(2); // initial attempt and one retry, never the crossing rung
      expect(calls.s0).toBe(1);
      expect(waitedMs).toBeLessThan(450);
      expect(markerLog.some((l) => l.includes("deadline 300ms reached after 1/3 retries"))).toBe(true);
      const line = markerLog.find((l) => l.includes("WALK sonnet one-shot"));
      expect(line).toBeDefined();
      expect(line).toContain("(#1477 bounded patience 300ms exhausted)");
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1646c: a slow nominal cuts even when the nominal allowance fits the full ladder", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "100";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 5 });
    try {
      upstreamAnswer.nm = async () => { await new Promise((r) => setTimeout(r, 150)); return zai1302(); };
      const r = await postMessage({ session: "k1646c" });
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(1);
      expect(calls.s0).toBe(1);
      expect(markerLog.some((l) => l.includes("deadline 100ms reached after 0/3 retries"))).toBe(true);
    } finally {
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1646d: a delayed timer is checked again before issuing the retry", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0" });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env[PATIENCE_BOUND] = "500";
    setPatientBackoffTimingsForTests({ maxRetries: 3, baseDelayMs: 50 });
    const random = spyOn(Math, "random").mockReturnValue(0);
    const original = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...args: unknown[]) =>
      original(fn, ms === 50 ? 650 : ms, ...args)) as typeof setTimeout);
    try {
      upstreamAnswer.nm = () => zai1302();
      const r = await postMessage({ session: "k1646d" });
      expect(await responseText(r)).toContain("ok-from-s0");
      expect(calls.nm).toBe(1);
      expect(markerLog.some((l) => l.includes("deadline 500ms reached after 0/3 retries"))).toBe(true);
    } finally {
      timer.mockRestore();
      random.mockRestore();
      delete process.env[PATIENCE_BOUND];
      setPatientBackoffTimingsForTests(null);
    }
  }, 30_000);

  test("K1302f (#781): a NOMINAL 1302 walks once — s0 serves, no state, the next request re-probes the nominal", async () => {
    await spin();
    // NO auto-arm (B6 shape): attempt 0 IS the nominal.
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    upstreamAnswer.nm = () => zai1302();

    const r1 = await postMessage({ session: "k1302f-1" });
    expect(r1.status).toBe(200);
    expect(await responseText(r1)).toContain("ok-from-s0");
    expect(calls.nm).toBe(1);
    expect(calls.s0).toBe(1);
    expect(calls.s1 ?? 0).toBe(0);
    const walkLine = markerLog.find((l) => l.includes("[Failover] WALK sonnet one-shot"));
    expect(walkLine).toBeDefined();
    expect(walkLine).toContain("HTTP 429");

    // No failure state written: once the plan has a free slot again, a fresh
    // session is served by the nominal — not pinned to s0, not walled.
    upstreamAnswer.nm = () => okSse("ok-from-nm-again", "fake-nom");
    const r2 = await postMessage({ session: "k1302f-2" });
    expect(await responseText(r2)).toContain("ok-from-nm-again");
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(1);
  }, 30_000);

  test("K1302g (#781): kill switch CLAUDISH_FAILOVER_1302_WALK=0 — the nominal 1302 surfaces bare, as before #781", async () => {
    await spin();
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    process.env.CLAUDISH_FAILOVER_1302_WALK = "0";
    upstreamAnswer.nm = () => zai1302();

    const r1 = await postMessage({ session: "k1302g" });
    expect(r1.status).toBe(429);
    expect(await r1.text()).toContain("Rate limit reached for requests");
    expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("code=1302");
    expect(calls.s0 ?? 0).toBe(0);
    expect(markerLog.some((l) => l.includes("[Failover] WALK"))).toBe(false);
  }, 30_000);

  // #1124, second half — the bench the walk writes must outlive the nominal's
  // recovery. W35 (proxy-server-overload-walk-route.test.ts) sends its two
  // requests back to back with the nominal refusing BOTH times, so it never
  // exercises `onNominalSuccess` between a WALK-MARK and the next walk — the
  // real defect lived exactly there: on the hub GLM serves thousands of
  // successes between two 1302 bursts, each one running
  // `onNominalSuccess → resetAllStepFailures`, and the bench was gone before
  // the next burst (Kimi/Qwen refusals tracking GLM's volume hour by hour).
  // Mutation: drop `walkMark: true` at the WALK-MARK site (proxy-server.ts) ⇒
  // r3 re-pays s0 and the 429 surfaces again — this pin alone goes red.
  test("K1302i (#1124): a WALK-MARK bench survives a nominal success — the next burst skips the dead rung", async () => {
    await spin();
    process.env.CLAUDISH_FAILOVER_1302_PATIENCE = "0"; // preserve the #1124 last-rung walk subject
    resetFailoverForTests({ CLAUDISH_FAILOVER_SONNET: TWO_STEP });
    setRoleNominalResolver((r) => (r === "sonnet" ? SONNET_NOMINAL : undefined));
    upstreamAnswer.nm = () => zai1302();
    upstreamAnswer.s0 = () => quotaWall402(); // the rung's own plan wall

    // Burst 1: the walk pays s0 once, WALK-MARKs it, the original 429 surfaces.
    const r1 = await postMessage({ session: "k1302i-1" });
    expect(r1.status).toBe(429);
    expect(calls.s0).toBe(1);
    expect(markerLog.some((l) => l.includes("[Failover] WALK-MARK sonnet step 0"))).toBe(true);

    // The nominal serves again — the exact call that used to erase the bench.
    upstreamAnswer.nm = () => okSse("ok-from-nm-again", "fake-nom");
    const r2 = await postMessage({ session: "k1302i-2" });
    expect(await responseText(r2)).toContain("ok-from-nm-again");
    expect(calls.nm).toBe(2);
    expect(calls.s0).toBe(1); // a success never re-pays a step

    // Burst 2: the dead rung must be skipped, not re-paid.
    upstreamAnswer.nm = () => zai1302();
    const r3 = await postMessage({ session: "k1302i-3" });
    expect(r3.status).toBe(200);
    expect(await responseText(r3)).toContain("ok-from-s1");
    expect(calls.s0).toBe(1); // RED before the fix: 2 — s0 re-paid, 429 to the client
    expect(calls.s1).toBe(1);
  }, 30_000);
});

// ---- #674 — exact counting at the wall (both ingresses) ---------------------------
//
// Inside the uncertain band (`est >= window / 1.15`) the estimate may only
// NOMINATE: the engine's own tokenizer decides, because `real/est` spans
// 0.57–3.18 over the served corpus. Measured 25/10 on the shipping vLLM from
// inside the hub container: `POST {root}/tokenize` → 200 `{count,
// max_model_len}`, `{model, messages}` accepted (chat template applied
// server-side), `/v1/tokenize` a 404.

describe("#674 — exact counting at the wall (both ingresses)", () => {
  /** est ≈ 9 439 tokens against the 2 000-token derived window of `drv-ep`. */
  const big = "x".repeat(40_000);

  const armEndpoint = async () => {
    await spin();
    resetFailoverForTests({});
    setRoleNominalResolver(() => undefined);
    // The #565 census is a separate organ (pinned by K20); disarmed so these
    // pins land on the handler-level decision they are about.
    process.env.CLAUDISH_CONTEXT_ADMISSION = "0";
    // The "no tokenizer route" memo is process-wide BY DESIGN — an earlier pin
    // in this file has already taught it this URL. Clearing it makes each test
    // about the probe, not about test order.
    resetTokenizerMemoForTests();
  };

  test("K31a (/v1/messages): the engine's count refuses locally — exact in marker, zero upstream calls", async () => {
    await armEndpoint();
    tokenizeAnswer = () =>
      new Response(JSON.stringify({ count: 2_500, max_model_len: 2_000 }), { status: 200 });

    const res = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(res.status).toBe(200); // the #79 recoverable turn, never a bare 400
    const skip = res.headers.get("x-claudish-step-skip") ?? "";
    expect(skip).toContain("context");
    // The window rides the ESTABLISHED `cap=` field (K30 pins that spelling);
    // `exact=` is the new token, added when the engine's tokenizer answered.
    expect(skip).toContain("exact=2500");
    expect(skip).toContain("cap=2000");
    expect(await responseText(res)).toContain("exact count from the provider's tokenizer");
    expect(calls.drv ?? 0).toBe(0); // THE PIN: the doomed round-trip is never paid
    expect(calls.tokenize).toBe(1);
    expect(
      markerLog.some((l) => l.includes("[ExactCount] refuse-locally") && l.includes("exact=2500"))
    ).toBe(true);
  }, 30_000);

  test("K31b (/v1/messages): a prompt that FITS is served even though est >= window", async () => {
    // The ×3.18 over-count direction: pre-#674 this request was refused on the
    // estimate. DoD #2 of the issue — a prompt that fits is never refused.
    await armEndpoint();
    tokenizeAnswer = () =>
      new Response(JSON.stringify({ count: 1_500, max_model_len: 2_000 }), { status: 200 });

    const res = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(res.status).toBe(200);
    expect(calls.drv ?? 0).toBeGreaterThanOrEqual(1); // the upstream answered
    expect(res.headers.get("x-claudish-step-skip")).toBeNull(); // no skip marker on a served turn
    // No log assertion here: `spin({quiet:true})` suppresses non-forced lines,
    // and a pin on a suppressed line is a pin on the harness, not the code.
    expect(calls.tokenize).toBe(1); // the band was entered and the count decided
  }, 30_000);

  test("K31c (/v1/messages): no tokenizer route → pre-#674 behavior, and one 404 for the whole process", async () => {
    await armEndpoint();
    tokenizeAnswer = null; // the default: 404

    const r1 = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-claudish-step-skip") ?? "").toContain("cap=2000");
    expect(calls.drv ?? 0).toBe(0); // the estimate still refuses alone, unchanged
    expect(calls.tokenize).toBe(1);

    const r2 = await postMessage({ model: "drv-ep@fake-drv", content: big });
    expect(r2.headers.get("x-claudish-step-skip") ?? "").toContain("cap=2000");
    expect(calls.tokenize).toBe(1); // process-wide memo: the 404 is never paid twice
  }, 30_000);

  test("K31d (/v1/chat/completions): the translated ingress decides on the SAME count — zero upstream, [DONE]-terminated", async () => {
    await armEndpoint();
    tokenizeAnswer = () =>
      new Response(JSON.stringify({ count: 2_500, max_model_len: 2_000 }), { status: 200 });

    const r = await realFetch(`http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "connection": "close" },
      body: JSON.stringify({
        model: "drv-ep@fake-drv",
        stream: true,
        messages: [{ role: "user", content: big }],
      }),
    });
    expect(r.status).toBe(200);
    const raw = await r.text();
    expect(raw.trimEnd().endsWith("data: [DONE]")).toBe(true); // never a hung stream
    expect(raw).toContain("exact count from the provider's tokenizer");
    expect(calls.drv ?? 0).toBe(0); // the doomed call is skipped on this ingress too
    expect(calls.tokenize).toBe(1);
  }, 30_000);
});
