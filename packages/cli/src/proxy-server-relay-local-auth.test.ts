/**
 * #1963 — a RELAY seat that answers LOCALLY names it, in the answer itself.
 *
 * Measured 23/12 21:30Z on ai-01 (64.8 s AUTONOMOUS episode, `forward-connect`):
 * a caller's bare `gpt-6-luna` — a model only the hub holds a credential for —
 * was routed by the seat's LOCAL pipeline to the last hop of its `gpt-*` chain,
 * OpenRouter, on a stored key the issuer refuses. 58 attempts, every one
 * `HTTP 401 {"error":{"message":"User not found.","code":401}}`: the issuer's
 * own terminal sentence, handed to the caller as if ITS key were at fault, with
 * nothing to say that the hub was never reached. #1405's predicate never fired
 * — the seat HAS a credential for that hop; the credential is dead.
 *
 * Two changes, pinned here through the real routes:
 *  (A) on a relay seat, an upstream 401 about the credential THIS SEAT
 *      presented is the #1405 retryable 503 (the same status, the same
 *      retry-after, the same vocabulary rule), naming the model, WHY the seat
 *      answered locally and WHICH local hop refused;
 *  (B) every error answer a relay seat renders locally carries
 *      `x-claudish-relay-local: <mode>`, so a caller — and the next reader of a
 *      log — can tell a local answer from the hub's.
 *
 * The typed discriminator is `x-claudish-upstream-auth: refused`, written at
 * the ONE site that relays an upstream status into an Anthropic envelope
 * (composed-handler.ts). It is what keeps the seat's OWN 401 — the #412 keyless
 * refusal — and the hub's 401 on a NOMINAL forward out of the conversion.
 *
 * Harness: the real proxy in-process (an ephemeral port), a dead stored
 * OpenRouter key, and a fetch stub answering the issuer's measured sentence.
 * No socket leaves the process (#593/#622): the relay's upstream is
 * 127.0.0.1:9, never bound, also answered by the stub.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isQuotaExhaustion } from "./fork/failover.js";
import { HOPS_HEADER, type RelayState } from "./fork/server/relay.js";
import { __resetUsageLedger, __usageLedgerIdle } from "./fork/usage-ledger.js";
import { setRelayModeSnapshot } from "./handlers/shared/relay-mode-snapshot.js";
import { __resetCaptureDirMemo } from "./handlers/shared/response-capture.js";
import { getInstanceId } from "./instance-id.js";
import { createProxyServer } from "./proxy-server.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

// #1696: the suite names its own config file (#791) — a scratch file under the
// OS temp dir, never a path under the home. This file resolves none.
const SCRATCH_CONFIG_PATH = join(tmpdir(), `claudish-relay-local-auth-config-${process.pid}.json`);
const LEDGER_DIR = join(tmpdir(), `claudish-relay-local-auth-ledger-${process.pid}`);

/** The stored key of the incident: present (so the hop is credentialed), refused by its issuer. */
const DEAD_KEY = "sk-or-dead-1963";
const OR_CHAT = "https://openrouter.ai/api/v1/chat/completions";
/** Never bound: the stub answers it, so no socket is involved. */
const RELAY_UPSTREAM = "http://127.0.0.1:9";
const MODEL = "gpt-6-luna";
const ISSUER_SENTENCE = "User not found.";

const SANDBOX_ENV_KEYS = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ZAI_API_KEY",
  "GLM_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "MINIMAX_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "LITELLM_API_KEY",
  "POE_API_KEY",
  "CLAUDE_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_DEFAULT_PROVIDER",
  // #1405's switch gates (A) too: unset = the 503s are ON.
  "CLAUDISH_RELAY_LOCAL_REFUSAL_503",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_USAGE_LEDGER",
  "CLAUDISH_USAGE_LEDGER_DIR",
  "CLAUDISH_CONFIG_PATH",
];
const savedEnv: Record<string, string | undefined> = {};

let activeProxy: ProxyServer | null = null;
/** The relay the server was handed — kept by reference so a test can flip its liveness mid-request. */
let activeRelay: RelayState | null = null;
const nativeFetch = globalThis.fetch;
let restoreFetch: (() => void) | null = null;
/** What the OpenRouter hop answers the seat's credential (default: the measured refusal). */
let hopAnswer: () => Response;
/** What the hub answers a NOMINAL forward; null = the upstream is unreachable (#622's dead port). A handler may return the stub's own native fetch (a refused connect), hence the Promise arm. */
let hubAnswer: (() => Response | Promise<Response>) | null;
/**
 * A function that mutates the relay's liveness DURING a forward attempt — the
 * reviewer's case: the failure that flips the seat happens inside this attempt,
 * i.e. before the local serve builds its answer. Null = no mutation.
 */
let onForward: (() => void) | null = null;
/** A gate a hop can wait on, so the relay state can change MID-SERVE. */
let hopGate: Promise<void> | null = null;
/** Authorization values the seat presented to the hop — names the credential that was refused. */
let hopAuth: string[] = [];
/** Forwards that reached the hub's messages route (the prober's /health is not one). */
let forwards: string[] = [];
/** Every URL the stub answered that is neither the proxy, the hub nor the hop: must stay a catalog warm. */
let otherEgress: string[] = [];

function issuer401(): Response {
  return new Response(JSON.stringify({ error: { message: ISSUER_SENTENCE, code: 401 } }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

/** A healthy OpenAI-SSE answer (the hop is always asked for a stream). */
function healthySSE(): Response {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-1963",
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  const sse = [
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "Hello from the local hop." }),
    chunk({}, "stop"),
    "data: [DONE]\n\n",
  ].join("");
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

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify(config), "utf-8");
}

/** A relay seat. `alive: false` is the AUTONOMOUS shape of the incident: the forward branch is skipped. */
async function spinRelay(
  alive: boolean,
  modelMap?: Record<string, string>,
  consecutiveFail = alive ? 0 : 2
): Promise<number> {
  const relay: RelayState = {
    upstream: RELAY_UPSTREAM,
    compress: false,
    alive,
    consecutiveFail,
    consecutiveOk: alive ? 1 : 0,
    lastFlipAt: Date.now(),
    headerWaiters: new Set(),
    selfLoop: false,
  };
  activeRelay = relay;
  activeProxy = await createProxyServer(0, DEAD_KEY, undefined, false, undefined, modelMap, {
    quiet: true,
    relay,
  });
  return activeProxy!.port;
}

/** A PLAIN seat (no relay): the hub's own shape, and the control for every pin below. */
async function spinPlain(modelMap?: Record<string, string>): Promise<number> {
  activeProxy = await createProxyServer(0, DEAD_KEY, undefined, false, undefined, modelMap, {
    quiet: true,
  });
  return activeProxy!.port;
}

/** The shapes this suite reads out of a JSON answer (Anthropic wire and OpenAI wire). */
type AnswerBody = {
  type?: string;
  stop_reason?: string;
  error?: { type?: string; message: string; code?: string | number | null };
  content?: { text: string }[];
};

type Answer = { status: number; headers: Headers; text: string; raw: AnswerBody | null };

async function ask(
  port: number,
  opts: {
    route?: string;
    model?: string;
    stream?: boolean;
    headers?: Record<string, string>;
  } = {}
): Promise<Answer> {
  const route = opts.route ?? "/v1/messages";
  const res = await nativeFetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      // #921: a pooled keep-alive socket must not outlive the server generation that opened it.
      connection: "close",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      model: opts.model ?? MODEL,
      max_tokens: 16,
      stream: opts.stream === true,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const text = await res.text();
  let raw: AnswerBody | null = null;
  try {
    raw = JSON.parse(text) as AnswerBody;
  } catch {
    /* asserted through `text` */
  }
  return { status: res.status, headers: res.headers, text, raw };
}

/** The journal of one request: logStderr (process.stderr.write) and log(…, true) (console.log). */
async function withJournal<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const realWrite = process.stderr.write;
  const realLog = console.log;
  const realError = console.error;
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), lines };
  } finally {
    process.stderr.write = realWrite;
    console.log = realLog;
    console.error = realError;
  }
}

const authRefusalLine = (lines: string[]) =>
  lines.find((l) => l.includes("[Route] relay local auth refusal -> 503"));

function ledgerFiles(): string[] {
  try {
    return readdirSync(LEDGER_DIR).filter((f) => f.startsWith("usage-"));
  } catch {
    return [];
  }
}

function readLedger(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of ledgerFiles()) {
    for (const raw of readFileSync(join(LEDGER_DIR, f), "utf8").split("\n")) {
      if (raw.length > 0) out.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }
  return out;
}

async function ledgerLines(n: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 5000;
  while (readLedger().length < n && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const until = Date.now() + 5000;
  while (!__usageLedgerIdle() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  return readLedger();
}

/** The vocabulary a relayed 5xx must never speak: it would read as a wall somewhere up the chain. */
const QUOTA_WORDS = ["quota", "rate limit", "exhausted", "credit", "billing", "plan"];

beforeEach(async () => {
  __resetUsageLedger();
  // #1971 family (review 25/12): a previous test's ledger append may still be
  // in flight when the reset bumps its epoch — abandoned by the drain, but the
  // append that already started still settles on the disk. Wiping the directory
  // before it lands lets that line reappear in THIS test's fresh directory
  // (measured: `req_n: 5, relay: "hub"` beside the request under test's
  // `req_n: 6`). Wait — bounded — for the drain to settle, then wipe.
  const until = Date.now() + 2000;
  while (!__usageLedgerIdle() && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 5));
  }
  __resetCaptureDirMemo();
  // The relay mailbox is process-wide. No relay state machine runs in this
  // harness (the seat is handed to createProxyServer pre-built), so the plane
  // word is the test's to state — as on the measured seat: an AUTONOMOUS flip.
  setRelayModeSnapshot(null);
  hopAnswer = issuer401;
  hubAnswer = null;
  onForward = null;
  hopGate = null;
  hopAuth = [];
  forwards = [];
  otherEgress = [];
  rmSync(LEDGER_DIR, { recursive: true, force: true });
  mkdirSync(LEDGER_DIR, { recursive: true });
  writeConfig({});
  for (const k of SANDBOX_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
  // The stored key of the incident, as loadStoredApiKeys (#1525) puts it in the
  // environment at startup: present, so the hop is credentialed — and dead.
  process.env.OPENROUTER_API_KEY = DEAD_KEY;
  // The explicit opt-out of the measured seat: nothing is appended to a bare chain.
  process.env.CLAUDISH_DEFAULT_PROVIDER = "";
  process.env.CLAUDISH_USAGE_LEDGER_DIR = LEDGER_DIR;

  restoreFetch = installStubFetch((req) => {
    const url = req.url;
    // The proxy under test IS a socket; the relay's dead upstream is not (below).
    if (
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url) &&
      !url.startsWith(`${RELAY_UPSTREAM}/v1/`)
    ) {
      return nativeFetch(req);
    }
    if (url.startsWith(`${RELAY_UPSTREAM}/v1/`)) {
      forwards.push(url);
      onForward?.();
      if (hubAnswer) return hubAnswer();
      return nativeFetch(req); // ECONNREFUSED: the forward falls through to the local pipeline
    }
    if (url === OR_CHAT) {
      hopAuth.push(req.headers.get("authorization") ?? "");
      if (hopGate) return hopGate.then(hopAnswer);
      return hopAnswer();
    }
    otherEgress.push(url);
    return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  });
});

afterEach(async () => {
  if (activeProxy) {
    await activeProxy.shutdown();
    activeProxy = null;
  }
  activeRelay = null;
  if (restoreFetch) {
    restoreFetch();
    restoreFetch = null;
  }
  rmSync(LEDGER_DIR, { recursive: true, force: true });
  try {
    rmSync(SCRATCH_CONFIG_PATH);
  } catch {
    /* never written by this test */
  }
  for (const k of SANDBOX_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  // Named, not silent: the hop is the only provider socket this file may touch.
  const stray = otherEgress.filter(
    (u) => !/claudish-6da10\.cloudfunctions\.net|openrouter\.ai\/api\/v1\/models/.test(u)
  );
  otherEgress = [];
  if (stray.length > 0) {
    throw new Error(`#622 — a test in this file left the process: ${stray.join(", ")}`);
  }
});

// ---- (A) the conversion -------------------------------------------------------

describe("#1963 (A): a relay seat answers an upstream 401 about its own credential with the #1405 retryable 503", () => {
  test("RED PIN: AUTONOMOUS seat, bare gpt-6-luna, dead stored OpenRouter key → 503 + retry-after, naming the model, the mode and the hop", async () => {
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port));
    const { status, raw, headers, text } = result;

    // The mechanism is reproduced, not assumed: the hop WAS asked, on the seat's
    // own credential, and refused it in the issuer's measured words.
    expect(hopAuth).toEqual([`Bearer ${DEAD_KEY}`]);
    expect(lines.some((l) => l.includes("Error [OpenRouter]: HTTP 401"))).toBe(true);

    expect(status).toBe(503);
    expect(raw?.type).toBe("error");
    expect(raw?.error?.type).toBe("overloaded_error");
    // The VALUE, not its presence (#1421 review 04/12).
    expect(headers.get("retry-after")).toBe("30");
    expect(raw?.error?.message).toContain(`answered "${MODEL}" locally`);
    expect(raw?.error?.message).toContain(
      "the relay is AUTONOMOUS and its upstream looks unreachable"
    );
    // Names WHICH local hop refused — the seat's routing name, the ledger's own
    // `provider` spelling, so an operator joins the two.
    expect(raw?.error?.message).toContain(
      "its local hop openrouter refused this seat's own credential (HTTP 401)"
    );
    expect(raw?.error?.message).toContain("Retry shortly and the hub will serve it.");
    // The issuer's sentence is NOT relayed to the caller: it was the whole
    // confusion ("User not found." reads as the caller's own key). Its durable
    // record stays where it was — upstream-errors.log and the journal line above.
    expect(text).not.toContain(ISSUER_SENTENCE);
    // The same vocabulary rule as #1405, and the classifier it protects.
    for (const word of QUOTA_WORDS) {
      expect((raw?.error?.message ?? "").toLowerCase()).not.toContain(word);
    }
    expect(isQuotaExhaustion(status, text)).toBe(false);
    // The journal line an operator greps: same prefix family as #1405's, plus the hop.
    expect(authRefusalLine(lines)).toContain(
      `[Route] relay local auth refusal -> 503 for "${MODEL}" (autonomous): local hop openrouter answered HTTP 401 to this seat's credential`
    );
    // (B) rides the same answer.
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });

  test("the OpenAI ingress — the caller's own wire — answers the same 503 in its error shape, retry-after carried", async () => {
    const port = await spinRelay(false);
    const { status, raw, headers, text } = await ask(port, { route: "/v1/chat/completions" });

    // The measured caller's shape: `{"error":{"message":"User not found.","code":401}}`, an OpenAI SDK body.
    expect(status).toBe(503);
    expect(raw?.error?.type).toBe("overloaded_error");
    expect(raw?.error?.code).toBeNull();
    expect(raw?.error?.message).toContain(`answered "${MODEL}" locally`);
    expect(raw?.error?.message).toContain(
      "its local hop openrouter refused this seat's own credential (HTTP 401)"
    );
    expect(text).not.toContain(ISSUER_SENTENCE);
    expect(isQuotaExhaustion(status, text)).toBe(false);
    // The OpenAI error translation rebuilds from scratch (#1213): the
    // retry-after must be built here, not hoped for from the Anthropic envelope.
    expect(headers.get("retry-after")).toBe("30");
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });

  test("a streaming request gets the 503 as a JSON error body — never an SSE stream, never a 200", async () => {
    const port = await spinRelay(false);
    const { status, headers, raw, text } = await ask(port, { stream: true });

    expect(status).toBe(503);
    expect(headers.get("retry-after")).toBe("30");
    expect((headers.get("content-type") ?? "").toLowerCase()).toContain("application/json");
    expect(text).not.toContain("event:");
    expect(raw?.error?.type).toBe("overloaded_error");
  });

  test("a live relay whose forward falls through → 503 labelled (forward-fell-through): the forward WAS attempted", async () => {
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port));

    // The forward and its ONE absorbed retry (#80 part 2), then the fall-through.
    expect(forwards).toHaveLength(2);
    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("30");
    expect(result.raw?.error?.message).toContain("the forward to the hub fell through");
    expect(result.raw?.error?.message).not.toContain("AUTONOMOUS");
    expect(result.headers.get("x-claudish-relay-local")).toBe("forward-fell-through");
    expect(authRefusalLine(lines)).toContain(`"${MODEL}" (forward-fell-through)`);
  });

  test("a request that loops back through this seat's own relay → 503 labelled (loop-back), no forward attempted", async () => {
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() =>
      ask(port, { headers: { [HOPS_HEADER]: getInstanceId() } })
    );

    expect(forwards).toHaveLength(0);
    expect(result.status).toBe(503);
    expect(result.raw?.error?.message).toContain(
      "the request looped back through this seat's own relay"
    );
    expect(result.headers.get("x-claudish-relay-local")).toBe("loop-back");
    expect(authRefusalLine(lines)).toContain(`"${MODEL}" (loop-back)`);
  });

  test("the usage ledger keeps the hop's 401 as a non-final attempt and records the seat's 503 as the answer", async () => {
    // Before (A) the 401 attempt WAS the final line — a reader of the ledger
    // concluded the caller got 401. Now the ledger says what the caller got.
    setRelayModeSnapshot({ mode: "autonomous", downTrigger: "forward-connect" });
    const port = await spinRelay(false);
    expect((await ask(port)).status).toBe(503);

    const lines = await ledgerLines(2);
    const upstream = lines.find((l) => l.status === "upstream_error");
    const answer = lines.find((l) => l.status === "refused_local");
    expect(upstream).toMatchObject({
      provider: "openrouter",
      http: 401,
      final: false,
      relay: "autonomous",
      model_req: MODEL,
    });
    expect(answer).toMatchObject({ http: 503, final: true, relay: "autonomous", model_req: MODEL });
    expect(lines.filter((l) => l.final === true)).toHaveLength(1);
    expect(lines).toHaveLength(2);
  });
});

// ---- the boundaries: what (A) must leave exactly as it was -------------------

describe("#1963 (A) — the conversion is the relay seat's alone", () => {
  test("CONTROL — a PLAIN seat (no relay: the hub's shape) hands back the hop's 401 unchanged, typed by the marker", async () => {
    const port = await spinPlain();
    const { status, raw, headers } = await ask(port);

    // Same dead key, same issuer sentence — the relay is the variable.
    expect(hopAuth).toEqual([`Bearer ${DEAD_KEY}`]);
    expect(status).toBe(401);
    expect(raw?.error?.message).toContain(ISSUER_SENTENCE);
    expect(headers.get("retry-after")).toBeNull();
    expect(headers.get("x-claudish-relay-local")).toBeNull();
    // What the plain seat DOES gain: the typed fact, on the wire. A caller who
    // sees a 401 and this header knows the refused credential was the proxy's.
    expect(headers.get("x-claudish-upstream-auth")).toBe("refused");
  });

  test("CONTROL — the OpenAI error translation carries the marker too", async () => {
    const port = await spinPlain();
    const { status, headers } = await ask(port, { route: "/v1/chat/completions" });

    expect(status).toBe(401);
    expect(headers.get("x-claudish-upstream-auth")).toBe("refused");
    expect(headers.get("retry-after")).toBeNull();
  });

  test("the hub's own 401 on a NOMINAL forward is passed through, never converted — the hub answered", async () => {
    // A hub with the same dead key answers 401 to the forward. That 401 is a
    // fact about the HUB's credential: the hub is its owner, and a retry-after
    // would send the client back to the same hub. Only the local pipeline is (A)'s.
    hubAnswer = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: ISSUER_SENTENCE },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-claudish-upstream-auth": "refused",
          },
        }
      );
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port));

    expect(forwards).toHaveLength(1);
    expect(hopAuth).toHaveLength(0); // the local pipeline never ran
    expect(result.status).toBe(401);
    expect(result.headers.get("retry-after")).toBeNull();
    expect(result.headers.get("x-claudish-relay-local")).toBeNull();
    expect(authRefusalLine(lines)).toBeUndefined();
  });

  test("a FALL-THROUGH forward whose retry the hub answers 401 stays the HUB's answer — (A) converts the local pipeline's answer alone", async () => {
    // THE STRUCTURAL INVARIANT this pins (and why it is written as an invariant,
    // not as a mutation): on a relay seat an upstream 401 can reach the caller
    // from exactly two places — a forward's answer, which RETURNS at the relay
    // branch above the local-answer mark, or the local pipeline's. Only the
    // second is (A)'s. The conversion gate therefore carries TWO conjuncts
    // (typed marker AND local-answer mark). Removing the second is an
    // EQUIVALENT mutant — measured 24/12 on this seat: 0 fail, on the nominal
    // forward and on this one — because a forward that answered never bore the
    // mark in the first place. What this test guarantees, independent of the
    // gate's wording: a marked 401 coming back on a retried forward is NEVER
    // relabelled into a local 503 + retry-after (the client would be sent back
    // to the hub that just refused the credential).
    let calls = 0;
    hubAnswer = () => {
      calls += 1;
      if (calls === 1) return nativeFetch(new Request(`${RELAY_UPSTREAM}/v1/messages`)); // connect fails
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: ISSUER_SENTENCE },
        }),
        {
          status: 401,
          headers: { "content-type": "application/json", "x-claudish-upstream-auth": "refused" },
        }
      );
    };
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port));

    expect(calls).toBe(2); // the #80 retry: first forward refused, second answered
    expect(hopAuth).toHaveLength(0); // the local pipeline never ran
    expect(result.status).toBe(401);
    expect(result.headers.get("retry-after")).toBeNull();
    expect(result.headers.get("x-claudish-relay-local")).toBeNull();
    expect(authRefusalLine(lines)).toBeUndefined();
  });

  test("the kill switch CLAUDISH_RELAY_LOCAL_REFUSAL_503=0 restores the hop's 401 on the relay seat; (B) stays", async () => {
    // One switch, one doctrine (#1405's): "0" = the pre-relay-local answer.
    process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 = "0";
    const port = await spinRelay(false);
    const { result, lines } = await withJournal(() => ask(port));
    const { status, raw, headers } = result;

    expect(status).toBe(401);
    expect(raw?.error?.message).toContain(ISSUER_SENTENCE);
    expect(headers.get("retry-after")).toBeNull();
    expect(headers.get("x-claudish-upstream-auth")).toBe("refused");
    // The label is an observation, not a status: it outlives the switch.
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
    expect(authRefusalLine(lines)).toBeUndefined();
  });

  test("the seat's OWN 401 — the #412 keyless refusal — is never converted: no hop answered", async () => {
    // A keyless native request whose modelMap draws on the fleet's credential
    // is refused BEFORE any upstream fetch (#412). It is a 401, and it is
    // local — but it is a fact about the CALLER's request, worded on purpose.
    // Only a typed marker separates it from the hop's 401: never the status.
    // A cluster key IS configured (as on every deployed seat), and this request
    // carries none: that is what makes it keyless (#412's exemption), not an
    // open proxy that lets everything through.
    process.env.CLAUDISH_PROXY_KEY = "cluster-key-1963";
    const TARGET = "openrouter@openai/gpt-4o-mini";
    const port = await spinRelay(false, { sonnet: TARGET });
    const { status, raw, headers, text } = await ask(port, { model: "claude-sonnet-5" });

    expect(hopAuth).toHaveLength(0);
    expect(status).toBe(401);
    expect(raw?.error?.type).toBe("authentication_error");
    expect(text).toContain(TARGET); // the #412 lane is still named
    expect(headers.get("retry-after")).toBeNull();
    expect(headers.get("x-claudish-upstream-auth")).toBeNull();
    // It is still a local answer: (B) labels it.
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });

  test("an upstream 403 is NOT converted — labelled only", async () => {
    // Deliberate: 401 is the measured class and is always a credential verdict.
    // A 403 also carries moderation and region refusals, which are facts about
    // the REQUEST — a retry-after would promise a hub answer that cannot exist.
    hopAnswer = () =>
      new Response(JSON.stringify({ error: { message: "Request refused by the hop." } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    const port = await spinRelay(false);
    const { status, raw, headers } = await ask(port);

    expect(status).toBe(403);
    expect(raw?.error?.message).toContain("Request refused by the hop.");
    expect(headers.get("retry-after")).toBeNull();
    expect(headers.get("x-claudish-upstream-auth")).toBeNull();
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });
});

// ---- (B) the label ------------------------------------------------------------

describe("#1963 (B): an error answer a relay seat rendered locally names why", () => {
  // The #1405 shape: a hub-only model the seat holds NO credential for.
  const BARE = "totally-unknown-model-xyz-1963";
  const relayOnlyRouting = { routing: { [BARE]: ["google@gemini-2.0-flash"] } };

  test("#1405's own refusal carries the label — the header and the message name the same mode", async () => {
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(false);
    const { status, raw, headers } = await ask(port, { model: BARE });

    expect(status).toBe(503);
    expect(headers.get("retry-after")).toBe("30");
    expect(raw?.error?.message).toContain(
      "the relay is AUTONOMOUS and its upstream looks unreachable"
    );
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });

  test("the label rides the terminal 400 too, when #1405's switch is off", async () => {
    process.env.CLAUDISH_RELAY_LOCAL_REFUSAL_503 = "0";
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(false);
    const { status, headers } = await ask(port, { model: BARE });

    expect(status).toBe(400);
    expect(headers.get("x-claudish-relay-local")).toBe("autonomous");
  });

  test("#1405's own sentence reads the ROUTING-TIME mode, not the relay state at the throw (review 24/12)", async () => {
    // The reviewer's FIRST case, on the missing-credential refusal (A): the
    // forward was ATTEMPTED on a live relay, and this very attempt's failure
    // is the one that flips the seat (consecutiveFail=2 → the next failure
    // marks it AUTONOMOUS). The seat's liveness when the answer is built is
    // therefore false, but the route was a fall-through: a late read would
    // name `autonomous` and send an operator after an outage that did not
    // happen. The sentence must read the routing-time mode.
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(true, undefined, 2);
    const { status, raw, headers } = await ask(port, { model: BARE });

    expect(status).toBe(503);
    expect(forwards.length).toBeGreaterThan(0); // a forward WAS attempted
    expect(activeRelay?.alive).toBe(false); // …and its failure flipped the seat
    expect(raw?.error?.message).toContain("the forward to the hub fell through");
    expect(raw?.error?.message).not.toContain("AUTONOMOUS");
    expect(headers.get("x-claudish-relay-local")).toBe("forward-fell-through");
  });

  test("a healthy local 200 carries NO label and is the handler's own answer", async () => {
    // The rule is `< 400`: a label on a serving answer would cost a rebuild of
    // a live stream on exactly the path that runs when the hub is down.
    hopAnswer = healthySSE;
    const port = await spinRelay(false);
    const { status, headers, raw } = await ask(port);

    expect(hopAuth).toHaveLength(1);
    expect(status).toBe(200);
    expect(raw?.content?.[0]?.text).toContain("Hello from the local hop.");
    expect(raw?.stop_reason).toBe("end_turn");
    expect(headers.get("x-claudish-relay-local")).toBeNull();
    expect(headers.get("x-claudish-upstream-auth")).toBeNull();
  });

  test("the local 400 'missing model' — answered BEFORE the relay branch — is labelled autonomous on a dead relay (review 24/12)", async () => {
    // The guard must stay before any forward (#1422): the request is malformed,
    // so it is refused locally. That early return carries no routing mark; the
    // guard labels it itself — here on an AUTONOMOUS seat, where the forward
    // really was skipped.
    const port = await spinRelay(false);
    const res = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", connection: "close" },
      body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("missing required field: model");
    expect(res.headers.get("x-claudish-relay-local")).toBe("autonomous");
    // No upstream was paid, and nothing was forwarded.
    expect(hopAuth).toHaveLength(0);
    expect(forwards).toHaveLength(0);
  });

  test("the same 400 on a NOMINAL seat carries NO label — no forward was tried, so there is no route to name (review 25/12)", async () => {
    // The guard sits BEFORE the relay branch: on a live hub nothing was
    // forwarded and nothing fell through. Labelling `forward-fell-through`
    // would name a route the request never took (review 25/12).
    const port = await spinRelay(true);
    const res = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", connection: "close" },
      body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("missing required field: model");
    expect(res.headers.get("x-claudish-relay-local")).toBeNull();
    expect(hopAuth).toHaveLength(0);
    expect(forwards).toHaveLength(0);
  });

  test("the same 400 on a LOOP-BACK request is labelled loop-back — the other arm of the guard's condition", async () => {
    // A forward coming back to this seat with its own id in the hop list is not
    // sent to the hub: this local answer did skip a forward, and its label names
    // which route was skipped.
    const port = await spinRelay(true);
    const res = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        connection: "close",
        [HOPS_HEADER]: getInstanceId(),
      },
      body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("missing required field: model");
    expect(res.headers.get("x-claudish-relay-local")).toBe("loop-back");
    expect(forwards).toHaveLength(0);
  });

  test("the OpenAI ingress answers the same 400 with the same label — its guard sits AFTER the mark", async () => {
    // No second in-guard label to maintain: /v1/chat/completions reads its body
    // guard after the relay branch and the mark, so the (B) middleware finds the
    // routing mode. Pinned so the two ingresses cannot drift apart.
    const port = await spinRelay(false);
    const res = await nativeFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", connection: "close" },
      body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      "missing required field: model"
    );
    expect(res.headers.get("x-claudish-relay-local")).toBe("autonomous");
    expect(hopAuth).toHaveLength(0);
    expect(forwards).toHaveLength(0);
  });
});

// ---- the label reads the mode AT ROUTING, not when the answer is built --------

describe("#1963 (review 24/12): the label names the route the request actually took", () => {
  test("the seat flips AUTONOMOUS *inside* the forward attempt → the label stays forward-fell-through", async () => {
    // A forward WAS attempted on a live relay, and this very attempt's failure
    // is the one that flips the seat: `alive` is false by the time the local
    // answer is built. The route is still "a forward was tried and fell through".
    onForward = () => {
      if (activeRelay) activeRelay.alive = false;
    };
    const port = await spinRelay(true);
    const { result, lines } = await withJournal(() => ask(port));

    expect(forwards).toHaveLength(2); // the attempt + its absorbed retry (#80)
    expect(activeRelay?.alive).toBe(false);
    expect(result.status).toBe(503);
    expect(result.headers.get("x-claudish-relay-local")).toBe("forward-fell-through");
    // The prose and the header read the SAME decision — the point of the fix.
    expect(result.raw?.error?.message).toContain("the forward to the hub fell through");
    expect(result.raw?.error?.message).not.toContain("AUTONOMOUS");
    expect(authRefusalLine(lines)).toContain(`"${MODEL}" (forward-fell-through)`);
  });

  test("routed AUTONOMOUS, the hub recovers MID-SERVE → the label stays autonomous, no forward was tried", async () => {
    // The reviewer's second case, the one that sends an operator hunting for a
    // forward that does not exist: the local serve outlasts the outage.
    let release!: () => void;
    hopGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const port = await spinRelay(false);
    const pending = withJournal(() => ask(port));

    // The hop has been asked (the local serve is in flight), and still no forward.
    const deadline = Date.now() + 5000;
    while (hopAuth.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(hopAuth).toHaveLength(1);
    if (activeRelay) activeRelay.alive = true; // the hub is back — mid-serve
    release();
    const { result, lines } = await pending;

    expect(forwards).toHaveLength(0); // no forward was EVER attempted
    expect(result.status).toBe(503);
    expect(result.headers.get("x-claudish-relay-local")).toBe("autonomous");
    expect(result.raw?.error?.message).toContain(
      "the relay is AUTONOMOUS and its upstream looks unreachable"
    );
    expect(result.raw?.error?.message).not.toContain("fell through");
    expect(authRefusalLine(lines)).toContain(`"${MODEL}" (autonomous)`);
  });
});

// ---- the OpenAI ingress reads the SAME routing-time mode (review 25/12) -------

describe("#1963 (review 25/12): the OpenAI ingress reads the same routing-time mode", () => {
  // The two mutants that survived the 24/12 bench, both on /v1/chat/completions:
  // a late read at the #1405 site (a re-read of `relay.alive` at the throw) and
  // a mark that stores a fixed mode. Each pin below is red on its mutant.
  const BARE = "totally-unknown-model-xyz-1963";
  const relayOnlyRouting = { routing: { [BARE]: ["google@gemini-2.0-flash"] } };

  test("the #1405 refusal on /v1/chat/completions reads the stored mode, not the state at the throw — the seat flips mid-forward", async () => {
    // No credential for BARE on this seat → #1405's missing-credential refusal.
    // The forward was ATTEMPTED on a live relay and THIS attempt's failure flips
    // the seat (consecutiveFail=2): `alive` is false when the refusal is built.
    // A late read would label `autonomous`; the routing-time mode is a
    // fall-through — a forward that was tried.
    writeConfig(relayOnlyRouting);
    const port = await spinRelay(true, undefined, 2);
    const { status, raw, headers } = await ask(port, {
      route: "/v1/chat/completions",
      model: BARE,
    });

    expect(status).toBe(503);
    expect(forwards.length).toBeGreaterThan(0); // a forward WAS attempted
    expect(activeRelay?.alive).toBe(false); // …and its failure flipped the seat
    expect(headers.get("retry-after")).toBe("30");
    expect(raw?.error?.message).toContain("the forward to the hub fell through");
    expect(raw?.error?.message).not.toContain("AUTONOMOUS");
    expect(headers.get("x-claudish-relay-local")).toBe("forward-fell-through");
  });

  test("the /v1/chat/completions mark stores the routing mode — a live relay whose forward falls through names forward-fell-through, never a fixed mode", async () => {
    // Same dead stored OpenRouter key as the (A) pins, on a NOMINAL seat whose
    // forward falls through: the OpenRouter hop answers 401 → the seat's 503.
    // The mode was decided at routing (forward-fell-through); a mark that stores
    // a fixed mode would name `autonomous` in both the header and the sentence.
    const port = await spinRelay(true);
    const { status, raw, headers } = await ask(port, { route: "/v1/chat/completions" });

    expect(forwards).toHaveLength(2); // the attempt + its absorbed retry (#80)
    expect(status).toBe(503);
    expect(raw?.error?.message).toContain("the forward to the hub fell through");
    expect(raw?.error?.message).not.toContain("AUTONOMOUS");
    expect(headers.get("retry-after")).toBe("30");
    expect(headers.get("x-claudish-relay-local")).toBe("forward-fell-through");
  });
});

// ---- the OpenAI ingress: the hub's answer is the hub's, the ledger is ours ---

describe("#1963 (review 25/12): the OpenAI ingress — a hub answer stays the hub's, and the ledger still writes", () => {
  // Two gaps the review of 25/12 named, both on /v1/chat/completions, both
  // invisible to the suite until they were pinned:
  //  - the mark sits AFTER the forward branch, so a forward that ANSWERED
  //    returns above it: a hub error must carry no label. Moving the mark above
  //    the forward would label the hub's own error as a local answer — the
  //    label would name a route the request never took;
  //  - the OpenAI translation REBUILDS the response (#1213), so the ledger must
  //    learn which response answered BEFORE the rebuild: it joins by response
  //    identity, and a rebuilt response is an object the ledger never saw.
  test("a hub error answer on a NOMINAL forward carries NO label — the hub answered, this seat did not", async () => {
    hubAnswer = () =>
      new Response(
        JSON.stringify({ error: { message: "hub refused the request", type: "invalid_request_error" } }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    const port = await spinRelay(true);
    const { status, headers, text } = await ask(port, { route: "/v1/chat/completions" });

    expect(forwards).toHaveLength(1); // the forward was attempted and ANSWERED
    expect(status).toBe(400);
    expect(text).toContain("hub refused the request"); // the hub's own body, untouched
    // No label: this seat skipped no route — the forward carried the request.
    expect(headers.get("x-claudish-relay-local")).toBeNull();
  });

  test("the usage ledger writes the OpenAI ingress's own answer — one line, final (review 25/12)", async () => {
    // The seat answers locally (AUTONOMOUS): the local hop serves. The OpenAI
    // translation then rebuilds the response from scratch, so the ledger only
    // gets the line if the answer was recorded BEFORE the rebuild — otherwise
    // the request is invisible in the usage ledger.
    setRelayModeSnapshot({ mode: "autonomous", downTrigger: "forward-connect" });
    hopAnswer = healthySSE;
    const port = await spinRelay(false);
    const { status } = await ask(port, { route: "/v1/chat/completions" });

    expect(status).toBe(200);
    const lines = await ledgerLines(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      final: true,
      status: "ok",
      http: 200,
      model_req: MODEL,
      relay: "autonomous",
    });
  });
});

// ---- #2052: the ledger plane is the one the request was ADMITTED on ----------

describe("#2052 — a request in flight across a relay mode change still writes its line", () => {
  test("routed AUTONOMOUS, the hub recovers MID-STREAM (snapshot → nominal): one line, relay autonomous", async () => {
    // The measured loss (ai-01, 27/12 16:31Z): a request admitted on the
    // AUTONOMOUS seat and still streaming when the deep probe brings the hub
    // back. The line was decided at the write time from the then-current mode,
    // so the recovery swallowed it — the relay under-counted exactly the
    // traffic it had served alone.
    hopAnswer = healthySSE;
    let release!: () => void;
    hopGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const port = await spinRelay(false);
    setRelayModeSnapshot({ mode: "autonomous", downTrigger: "forward-connect" });
    const pending = ask(port, { stream: true });

    // The hop has been asked (the local serve is in flight).
    const deadline = Date.now() + 5000;
    while (hopAuth.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(hopAuth).toHaveLength(1);
    // The seat recovers while THIS request is in flight: the real flip — the
    // liveness the route reads and the plane snapshot both say nominal again.
    if (activeRelay) activeRelay.alive = true;
    setRelayModeSnapshot({ mode: "nominal", downTrigger: "" });
    release();
    const answer = await pending;

    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Hello from the local hop.");
    const lines = await ledgerLines(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      relay: "autonomous",
      status: "ok",
      final: true,
      model_req: MODEL,
    });
  });

  test("a NOMINAL seat whose forward fell through writes its locally served line, relay local", async () => {
    // Routed while alive: the forward IS attempted, dies on the dead port, and
    // the request falls through to the local pipeline — served by THIS seat.
    // Its plane is `local` (nominal seat, local answer), not the hub's.
    hopAnswer = healthySSE;
    const port = await spinRelay(true);
    const answer = await ask(port);

    expect(forwards.length).toBeGreaterThan(0);
    expect(answer.status).toBe(200);
    const lines = await ledgerLines(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ relay: "local", status: "ok", final: true, model_req: MODEL });
  });

  test("#2102 — the same fall-through on /v1/chat/completions writes its locally served line, relay local", async () => {
    // The admission stamp is a SECOND call site, on the translated ingress.
    // Without this pin, removing that one call left the whole file green: the
    // line was still written (the OpenAI ingress's own ledger pin above stays
    // true) — only its PLANE was wrong, read at the write instead of stamped
    // at the admission.
    hopAnswer = healthySSE;
    const port = await spinRelay(true);
    const answer = await ask(port, { route: "/v1/chat/completions" });

    expect(forwards.length).toBeGreaterThan(0);
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Hello from the local hop.");
    const lines = await ledgerLines(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      relay: "local",
      status: "ok",
      final: true,
      model_req: MODEL,
    });
  });

  test("a NOMINAL forward the hub answers writes NO line on the seat — the hub captures, never a duplicate", async () => {
    hubAnswer = () =>
      new Response(
        JSON.stringify({
          type: "message",
          id: "msg_hub",
          role: "assistant",
          model: MODEL,
          content: [{ type: "text", text: "Hello from the hub." }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const port = await spinRelay(true);
    const answer = await ask(port);

    expect(forwards).toHaveLength(1);
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Hello from the hub.");
    // Let any late write settle: the ledger stays empty on this seat.
    await new Promise((r) => setTimeout(r, 200));
    const until = Date.now() + 2000;
    while (!__usageLedgerIdle() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    expect(readLedger()).toHaveLength(0);
  });
});
