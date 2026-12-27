/**
 * #1209 part 2/2 — a `stream:false` client that hangs up must not keep being
 * paid for.
 *
 * MEASURED (issue #1209, sidecar po-2028, 26/11 04:20→05:05Z): ten `nb_coder`
 * calls each paid a 360 s forward header-timeout and were then served locally;
 * six of them finished their generation 12–359 s AFTER the client's own budget
 * had expired (`[resp] … closed=true`, 50–70 K chars each) — ≈90 K completion
 * tokens plus six 100–150 K prompts paid for and discarded.
 *
 * THE RULE THIS FILE PINS: for a non-streaming request the upstream fetch
 * carries the request's own abort signal, so the upstream is cancelled at the
 * moment the server sees the socket close — and nothing downstream re-issues
 * for a client that is gone (no retry, no 5xx a cascade would walk, no failure
 * blamed on the provider). `@hono/node-server` is what fires that signal: its
 * `outgoing` "close" handler aborts the request's AbortController with
 * "Client connection prematurely closed." whenever the response was not fully
 * written (node-server 1.19.x, dist/listener.js — read, not assumed).
 *
 * ⚠ ITS PRECONDITION IS A RUNTIME PROPERTY, measured 2026-11-26 on the official
 * images with identical deps (`hono@4`, `@hono/node-server@1.19.19` — the
 * version the deployed image carries):
 *   - bun 1.3.14 (`oven/bun:1.3-alpine`, the image the fleet runs today): the
 *     departure is INVISIBLE pre-write — no incoming / socket / outgoing event
 *     fires, the socket stays `open` 1200 ms after the client's close (FIN and
 *     RST alike), and forcing the socket to flow (`resume()`, a `data`
 *     listener, `readable`) reveals nothing. The fix is INERT there;
 *   - bun 1.4.5 (`oven/bun:1.4-alpine`) and 1.4.3 (win32): `sock.end →
 *     signal.abort → outgoing.close → sock.close` ~190-200 ms after the close.
 * Hence `fork/client-gone-detect.ts`: the process measures the capability at
 * boot and publishes it (`/health` `clientGoneDetect`), so no deploy can look
 * done on a runtime where the cancellation does nothing.
 *
 * The scoping is a decision, so it has its own pin: streaming requests are NOT
 * bound to the client signal (the relay passthrough and the never-hang contract
 * own that path; #1209 scopes this fix to the sync path).
 *
 * The marked answer is a NON-STATE — `x-claudish-client-gone` is read by the
 * cascade, the notice builder and FallbackHandler so a cancelled attempt can
 * never be booked as a verified recovery. Pinned at the end of this file.
 *
 * Harness shape copied from the sibling route suites: the real proxy in-process
 * via `createProxyServer()` (port 0 → ephemeral, returned as `proxy.port`, so
 * no port claims to coordinate), a raw `net.Socket` as the client, and
 * `installStubFetch` for the upstream — never `Bun.serve` (#593: a Bun.serve
 * created after any node:http server in the same `bun test` process is
 * unreachable).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { resetCapabilityVocabForTests } from "./fork/capability-vocabulary.js";
import {
  gateActive,
  getClientGoneDetection,
  probeClientGoneDetection,
  setClientGoneDetectionForTests,
  startClientGoneDetectionProbe,
  verdictOf,
} from "./fork/client-gone-detect.js";
import {
  armFailover,
  resetFailoverForTests,
  setRoleNominalResolver,
} from "./fork/failover.js";
import {
  ComposedHandler,
  combineAbortSignals,
  setPatientBackoffTimingsForTests,
  syncAdmissionSignal,
  syncClientAbortSignal,
} from "./handlers/composed-handler.js";
import { FallbackHandler } from "./handlers/fallback-handler.js";
import { CLIENT_GONE_HEADER, isClientGoneResponse } from "./handlers/shared/client-gone.js";
import { applyFailoverNotices } from "./handlers/shared/failover-stream-notice.js";
import {
  preStreamPolicyRetry,
  setPolicyRetryBackoffForTests,
} from "./handlers/shared/stream-parsers/policy-refusal.js";
import type { ModelHandler } from "./handlers/types.js";
import { setDiagOutput } from "./logger.js";
import { resetOpenRouterCatalogForTests } from "./providers/catalog-resolvers/openrouter.js";
import type { ProviderTransport } from "./providers/transport/types.js";
import { createProxyServer } from "./proxy-server.js";
import { clientGoneRequestLines } from "./test-support/client-gone-lines.js";
import { envDescribe } from "./test-support/env-gate.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { hangUntilAborted, installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Every env name that could route this request somewhere other than the stub:
// provider credentials, the proxy's own auth keys, the relay branch and the
// fail-closed native guard. Restored in afterEach.
const SANDBOXED_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "MINIMAX_API_KEY",
  "LITELLM_API_KEY",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_CAPTURE_DIR",
  // #83 knobs: a host that has the vocabulary ON must not leak it into a
  // test's condensation rail (the pin below sets its own values).
  "CLAUDISH_CAPABILITY_VOCAB",
  "CLAUDISH_CAPABILITY_QUERY_MAX_ASKS",
  // #1635 — the queue pins at the end of this file: a host that disables
  // remote caps, releases the slot at the headers, or bounds a cascade step's
  // wait would turn the queued-waiter episode into a different episode.
  "CLAUDISH_LOCAL_QUEUE_ENABLED",
  "CLAUDISH_CONCURRENCY_HOLD",
  "CLAUDISH_FAILOVER_STEP_BUSY_WAIT_MS",
  "CLAUDISH_FAILOVER_STEP_SKIP",
];
const savedEnv: Record<string, string | undefined> = {};

let proxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
let restoreConsoleLog: (() => void) | null = null;
let capDir = "";

const nativeFetch = globalThis.fetch;
const isLoopback = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url);

function sandbox(): void {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(REAL_CONFIG_PATH, JSON.stringify({}), "utf-8");
  for (const k of SANDBOXED_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  process.env.OPENAI_API_KEY = "sk-test-client-gone";
  capDir = join(tmpdir(), `claudish-client-gone-${process.pid}-${Date.now()}`);
  process.env.CLAUDISH_CAPTURE_DIR = capDir;
}

function restore(): void {
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
  for (const k of SANDBOXED_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  try {
    rmSync(capDir, { recursive: true, force: true });
  } catch {}
}

beforeEach(() => {
  sandbox();
  resetOpenRouterCatalogForTests();
});

afterEach(async () => {
  // #1216 review, non-blocking item 1: the restore must not depend on the
  // shutdown succeeding. On bun < 1.4 `proxy.shutdown()` can hit the 5 s hook
  // timeout, and a `finally` keeps the fetch stub from leaking into the three
  // later `catalog-network-guard` tests ("Received: null"). CI runs 1.4.0 and
  // cannot see it; a seat on 1.3.x can.
  //
  // #1676: on such a seat the hang POISONED the tests that followed — the
  // `finally` below runs only once the awaited shutdown settles, so `proxy`
  // stayed set and every LATER test paid the same 5 s hook timeout (the two
  // #1635 twins' timeout was measured spreading four entries down the file).
  // The proxy is detached BEFORE the await: the next test never inherits a
  // dying proxy, and the hook timeout stays where it belongs — the test that
  // owns the proxy.
  const dying = proxy;
  proxy = null;
  try {
    if (dying) {
      await dying.shutdown();
    }
  } finally {
    if (restoreFetch) {
      restoreFetch();
      restoreFetch = null;
    }
  }
  if (restoreConsoleLog) {
    restoreConsoleLog();
    restoreConsoleLog = null;
  }
  // Module-global test hooks: never let one test's timings leak into the next.
  setPatientBackoffTimingsForTests(null);
  setPolicyRetryBackoffForTests(null);
  resetCapabilityVocabForTests();
  setClientGoneDetectionForTests("pending");
  // #1635 queue pins: an armed cascade and a role nominal never outlive a test.
  resetFailoverForTests({});
  setRoleNominalResolver(() => undefined);
  // The diag writer too — a pinned test that leaves it wired swallows the
  // `[Fallback]` lines the no-state pin below reads from process.stderr.
  setDiagOutput(null);
  restore();
});

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms — ${what}`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Captures what `log(…, true)` prints (console.log) until `restore` runs. */
function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: () => {
      console.log = real;
    },
  };
}

/** A promise the test resolves by hand, at a chosen moment of the handler's run. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One raw HTTP/1.1 POST over a real socket — the only way to close a client. */
async function openPost(port: number, body: Record<string, unknown>): Promise<net.Socket> {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const payload = JSON.stringify(body);
  const head = [
    "POST /v1/messages HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(payload)}`,
    "Connection: keep-alive",
    "",
    "",
  ].join("\r\n");
  sock.write(`${head}${payload}`);
  return sock;
}

/** Wait for a CONDITION, never a fixed sleep, before starting the next phase. */
async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleep(10);
  }
}

// ---- the seams (scoping is a decision, so it is pinned by name) --------------

describe("#1209 (2/2) — the client-gone seam", () => {
  test("syncClientAbortSignal: bound for stream:false, undefined for stream:true", () => {
    const ac = new AbortController();
    const c = { req: { raw: { signal: ac.signal } } } as unknown as Context;
    expect(syncClientAbortSignal(c, { stream: false })).toBe(ac.signal);
    expect(syncClientAbortSignal(c, {})).toBe(ac.signal);
    expect(syncClientAbortSignal(c, undefined)).toBe(ac.signal);
    expect(syncClientAbortSignal(c, { stream: true })).toBeUndefined();
    // No request to read a signal from (non-HTTP callers): nothing to bind.
    expect(syncClientAbortSignal({} as unknown as Context, { stream: false })).toBeUndefined();
  });

  test("syncAdmissionSignal (#1635): the request's raw signal for EVERY request, streaming included", () => {
    const ac = new AbortController();
    const c = { req: { raw: { signal: ac.signal } } } as unknown as Context;
    // The SAME request: #1209's seam binds nothing for a stream, the admission's
    // binds it — that difference is the whole fix (the hub's dead queue was
    // 45 `stream:true` for 0 `stream:false`, 10/12 04:10Z-04:50Z).
    expect(syncAdmissionSignal(c)).toBe(ac.signal);
    expect(syncClientAbortSignal(c, { stream: true })).toBeUndefined();
    // No request to read a signal from (non-HTTP callers): nothing to bind.
    expect(syncAdmissionSignal({} as unknown as Context)).toBeUndefined();
    expect(syncAdmissionSignal({ req: {} } as unknown as Context)).toBeUndefined();
  });

  test("combineAbortSignals: a lone signal is returned as is; either input aborts the pair", () => {
    const a = new AbortController();
    const b = new AbortController();
    expect(combineAbortSignals(undefined, undefined)).toBeUndefined();
    expect(combineAbortSignals(a.signal, undefined)).toBe(a.signal);
    expect(combineAbortSignals(undefined, b.signal)).toBe(b.signal);
    const both = combineAbortSignals(a.signal, b.signal)!;
    expect(both.aborted).toBe(false);
    b.abort("client gone");
    expect(both.aborted).toBe(true);
    expect(both.reason).toBe("client gone");
  });

  test("combineAbortSignals: an input aborted BEFORE the call is not silently dropped", () => {
    const a = new AbortController();
    const b = new AbortController();
    a.abort("already gone");
    // An already-aborted input would never fire its "abort" listener again —
    // the pair must resolve to it directly, not to a signal that never aborts.
    const combined = combineAbortSignals(a.signal, b.signal)!;
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe("already gone");
  });

  test("preStreamPolicyRetry: shouldStop is consulted BEFORE the attempt is counted", async () => {
    setPolicyRetryBackoffForTests([1, 1]);
    // Witness first (a zero is only a verdict next to a positive): with no stop
    // condition the same call DOES issue its retry.
    let witnessCalls = 0;
    const witness = await preStreamPolicyRetry(
      () => {
        witnessCalls += 1;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
      { lane: "openai", model: "test-model" }
    );
    expect(witnessCalls).toBe(1);
    expect(witness.response?.status).toBe(200);

    // A departure must issue nothing AND leave the `action=retry` ledger (#41/
    // #60) untouched — counting the attempt before the check would make six
    // departed clients look like a policy-refusal storm.
    let calls = 0;
    const stopped = await preStreamPolicyRetry(
      () => {
        calls += 1;
        return Promise.resolve(new Response("{}", { status: 400 }));
      },
      { lane: "openai", model: "test-model", shouldStop: () => true }
    );
    expect(calls).toBe(0);
    expect(stopped.attempts).toBe(0);
    expect(stopped.response).toBeNull();
  });
});

// ---- the handler's terminal answer -------------------------------------------
//
// Each test below is one place the client can leave. The upstream fetch must be
// cancelled at that moment, and nothing downstream may re-issue for a client
// that is gone — the re-issue sites (overload backoff, in-stream rate-limit
// backoff, policy-refusal retry) would otherwise each pay the body again, or
// end in a 5xx a cascade would walk onto a paid step.

/** One OpenAI chat-completion SSE frame. */
function oaiChunk(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "x",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/** The measured "closed" shape: the peer dropped the connection before any byte. */
function econnreset(): Promise<Response> {
  return Promise.reject(Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }));
}

/** A complete, ordinary answer — what a live client is owed at the end of a ladder. */
function okSse(): Response {
  const body = `${oaiChunk({ role: "assistant" })}${oaiChunk({ content: "ok" }, "stop")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Z.AI's burst limit as it really arrives: HTTP 200, then an SSE error. */
const RATE_LIMIT_SSE = `event: error\ndata: ${JSON.stringify({
  type: "error",
  error: { type: "rate_limit_error", code: "1302", message: "Rate limit reached for requests" },
})}\n\n`;
const rateLimitSse = () =>
  new Response(RATE_LIMIT_SSE, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

/** The refusal class of #155: a plain 4xx carrying `invalid_prompt`. */
const POLICY_REFUSAL_BODY = JSON.stringify({
  error: {
    code: "invalid_prompt",
    message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
  },
});

function abortError(): Error {
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/** The three facts every client-gone answer shares. */
function expectClientGone(res: Response): void {
  expect(res.status).toBe(200);
  expect(res.headers.get("x-claudish-client-gone")).toBe("1");
  // Omitted on purpose (#1128): an answer nobody received served no one.
  expect(res.headers.get("x-claudish-served-model")).toBeNull();
}

describe("#1209 (2/2) — the terminal answer to a client that left", () => {
  const encoder = new TextEncoder();
  const UPSTREAM = "http://upstream.test/v1/chat/completions";
  type MessageBody = { type: string; content: unknown[]; stop_reason: string };

  /** Runs one handled request over a Hono app; the fetch is the caller's. */
  async function drive(
    fetchImpl: (req: Request) => Response | Promise<Response>,
    opts: {
      signal?: AbortSignal;
      requestInit?: Record<string, unknown>;
      streamFormat?: "openai-sse" | "anthropic-sse";
      stream?: boolean;
      forceRefreshAuth?: () => void | Promise<void>;
    } = {}
  ): Promise<Response> {
    const restore = installStubFetch((req) => {
      // A pin counts its OWN upstream only (#1076): CI runs the whole suite in
      // one process, and work left behind by an earlier file may still fetch.
      if (!req.url.startsWith(UPSTREAM)) {
        return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
      }
      return fetchImpl(req);
    });
    try {
      // Transport shape copied from policy-refusal-prestream.test.ts: a bare
      // `streamFormat` field does not select the anthropic lane (#102) — the
      // override does.
      const transport = {
        name: "test-provider",
        displayName: "Test",
        streamFormat: "openai-sse",
        ...(opts.streamFormat ? { overrideStreamFormat: () => opts.streamFormat } : {}),
        ...(opts.forceRefreshAuth ? { forceRefreshAuth: opts.forceRefreshAuth } : {}),
        getEndpoint: () => UPSTREAM,
        getHeaders: () => ({}),
        ...(opts.requestInit ? { getRequestInit: () => opts.requestInit } : {}),
      } as unknown as ProviderTransport;
      const payload = {
        model: "test-model",
        max_tokens: 64,
        stream: opts.stream ?? false,
        messages: [{ role: "user", content: "hello" }],
      };
      const handler = new ComposedHandler(transport, "test-model", "test-model", 8462, {});
      const app = new Hono();
      app.post("/v1/messages", (c: Context) => handler.handle(c, payload));
      return await app.request("/v1/messages", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } finally {
      restore();
    }
  }

  test("a client that aborts before headers gets a well-formed 200, marked, never a 500", async () => {
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const reached = deferred();
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        reached.resolve();
        // "thinking, no headers yet" — the measured shape of the incident.
        return hangUntilAborted(req);
      },
      { signal: ac.signal }
    );
    await withTimeout(reached.promise, 5000, "the handler never reached the upstream");
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal!.aborted).toBe(false);
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expect(upstreamSignal!.aborted).toBe(true); // the upstream fetch WAS cancelled
    expectClientGone(res);
    const body = (await res.json()) as MessageBody;
    expect(body.type).toBe("message");
    expect(body.content).toEqual([]);
    expect(body.stop_reason).toBe("end_turn");
  }, 20000);

  test("a client that leaves during the CONNECT-RETRY ladder gets no retry and is not charged", async () => {
    // The "closed" class (ECONNRESET before any byte) is retried after a rung —
    // 400 ms, then 1200 ms (connectRetryDelaysMs). A client that hangs up inside
    // the first rung must not be answered with the original 400
    // connection_error: that reply charges the failure to the PROVIDER (durable
    // connection-error line, telemetry, a failed stat) for a client that will
    // never read it, and a cascade would walk onto it.
    const ac = new AbortController();
    let calls = 0;
    // The ladder's own marker is part of the contract: a "retry 1/2" line for
    // an attempt issued to nobody reads, in an operator's log, as the provider
    // dropping the connection twice.
    const stderrLines: string[] = [];
    setDiagOutput({
      write: (line: string) => void stderrLines.push(line),
    } as unknown as Parameters<typeof setDiagOutput>[0]);
    try {
      const pending = drive(
        () => {
          calls += 1;
          return econnreset();
        },
        { signal: ac.signal }
      );
      await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
      await sleep(100); // inside the first rung (400 ms)
      ac.abort("client gone");

      const res = await withTimeout(
        pending,
        2000,
        "the handler kept retrying for a client that is gone"
      );
      expect(calls).toBe(1); // the next rung's refetch was never issued
      expectClientGone(res);
      expect(stderrLines.filter((line) => line.includes("[ConnectRetry]"))).toEqual([]);
    } finally {
      setDiagOutput(null);
    }
  }, 20000);

  test("WITNESS: a client that stays gets the ladder's retry and its marker (the capture above sees them)", async () => {
    // The zero asserted above is only a verdict next to a positive: same stub,
    // same capture, the client simply does not leave — the ladder issues its
    // retry and says so. Also the regression guard of the ladder itself: the
    // client-gone parameter changed nothing for a live client.
    let calls = 0;
    const stderrLines: string[] = [];
    setDiagOutput({
      write: (line: string) => void stderrLines.push(line),
    } as unknown as Parameters<typeof setDiagOutput>[0]);
    try {
      const res = await withTimeout(
        drive(() => {
          calls += 1;
          return calls === 1 ? econnreset() : Promise.resolve(okSse());
        }),
        5000,
        "the ladder never answered a live client"
      );
      expect(calls).toBe(2); // the initial attempt + the ladder's retry
      expect(res.headers.get("x-claudish-client-gone")).toBeNull(); // a normal answer
      const body = (await res.json()) as MessageBody;
      expect(JSON.stringify(body.content)).toContain("ok");
      const markers = stderrLines.filter((line) => line.includes("[ConnectRetry]"));
      expect(markers.length).toBe(1);
      expect(markers[0]).toContain("retry 1/2");
    } finally {
      setDiagOutput(null);
    }
  }, 20000);

  test("a client that leaves is answered whatever NAME the abort arrives under", async () => {
    // OpenAIProviderTransport turns every AbortError into OpenAITimeoutError
    // (openai.ts L281-284); an error-name gate would miss exactly the incident
    // this fixes. That NAME cannot reach the handler from this harness:
    // installStubFetch races the request's signal with an AbortError of its
    // own, and no transport here re-labels it — so the gate itself is observed
    // by name in the route test at the end of this file, through the real
    // transport. What this pin holds on its own is the outcome, and that it
    // holds with the stub's rejection on the upstream side:
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      (req) =>
        new Promise<Response>((_resolve, reject) => {
          calls += 1;
          req.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      { signal: ac.signal }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expectClientGone(res);
  }, 20000);

  test("a transport's own signal is preserved, not replaced", async () => {
    // LocalProviderTransport hands a 10-minute AbortSignal.timeout(): dropping
    // it would trade a client-abort fix for an unbounded upstream.
    const providerAbort = new AbortController();
    let observed: AbortSignal | undefined;
    const reached = deferred();
    const pending = drive(
      (req) => {
        observed = req.signal;
        reached.resolve();
        // A plain 4xx: no patience, no retry — the handler answers at once.
        return new Response("{}", { status: 404 });
      },
      { requestInit: { signal: providerAbort.signal } }
    );
    await withTimeout(reached.promise, 5000, "the handler never reached the upstream");
    expect(observed).toBeDefined();
    expect(observed).not.toBe(providerAbort.signal); // combined…
    expect(observed!.aborted).toBe(false);
    providerAbort.abort("transport timeout");
    expect(observed!.aborted).toBe(true); // …and still carrying the transport's
    await withTimeout(pending, 5000, "the handler never answered");
  }, 20000);

  test("a client that leaves MID-GENERATION cancels the upstream and gets no partial turn", async () => {
    // Headers arrived long ago and the meter is running: this is where the
    // incident's ≈90 K completion tokens were spent (generations finishing
    // 12–359 s after the client's budget had expired).
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(oaiChunk({ role: "assistant" }) + oaiChunk({ content: "partial" }))
            );
            // What a real fetch does to a body when its signal fires.
            req.signal.addEventListener("abort", () => controller.error(abortError()), {
              once: true,
            });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      { signal: ac.signal }
    );
    await waitFor(() => upstreamSignal !== undefined, 5000, "the upstream never started answering");
    await sleep(50); // the parser has consumed the first tokens
    expect(upstreamSignal!.aborted).toBe(false);
    ac.abort("client gone");

    const res = await withTimeout(pending, 5000, "the handler never answered the aborted call");
    expect(upstreamSignal!.aborted).toBe(true); // the generation was cut, not left to finish
    expectClientGone(res);
    const body = (await res.json()) as MessageBody;
    expect(body.content).toEqual([]); // not the parser's "[Upstream stream error …]" turn
  }, 20000);

  test("a client that leaves during the OVERLOAD BACKOFF gets no retry and no 529", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 6, baseDelayMs: 300 });
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      () => {
        calls += 1;
        // A real transient overload — the patience it buys is legitimate.
        return new Response("overloaded", { status: 503 });
      },
      { signal: ac.signal }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    await sleep(100); // inside the first backoff wait (300–360 ms)
    ac.abort("client gone");

    const res = await withTimeout(
      pending,
      2000,
      "the handler kept backing off for a client that is gone"
    );
    expect(calls).toBe(1); // the announced "patient retry 1/6" was never issued
    expectClientGone(res);
  }, 20000);

  test("a client that leaves during the IN-STREAM RATE-LIMIT backoff gets no retry and no 529", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 6, baseDelayMs: 300 });
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      () => {
        calls += 1;
        return rateLimitSse();
      },
      { signal: ac.signal, streamFormat: "anthropic-sse" }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    await sleep(100); // inside the first temporizing wait (300–1300 ms)
    ac.abort("client gone");

    const res = await withTimeout(
      pending,
      3000,
      "the handler kept temporizing for a client that is gone"
    );
    expect(calls).toBe(1);
    expectClientGone(res);
  }, 20000);

  test("a client that leaves during the in-stream rate-limit RETRY FETCH is not a sustained overload", async () => {
    setPatientBackoffTimingsForTests({ maxRetries: 6, baseDelayMs: 50 });
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      (req) => {
        calls += 1;
        return calls === 1 ? rateLimitSse() : hangUntilAborted(req);
      },
      { signal: ac.signal, streamFormat: "anthropic-sse" }
    );
    await waitFor(() => calls >= 2, 5000, "the retry fetch never started");
    ac.abort("client gone");

    const res = await withTimeout(pending, 3000, "the handler never answered the aborted call");
    expect(calls).toBe(2);
    expectClientGone(res); // not the 529 "overload persisted", which a cascade would walk
  }, 20000);

  test("a client that leaves during the POLICY-REFUSAL RETRY gets no retry and no labeled refusal", async () => {
    setPolicyRetryBackoffForTests([400, 400]);
    const ac = new AbortController();
    let calls = 0;
    const pending = drive(
      () => {
        calls += 1;
        return new Response(POLICY_REFUSAL_BODY, {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
      { signal: ac.signal }
    );
    await waitFor(() => calls >= 1, 5000, "the handler never reached the upstream");
    await sleep(100); // inside the first retry backoff (400 ms)
    ac.abort("client gone");

    const res = await withTimeout(
      pending,
      3000,
      "the handler kept retrying for a client that is gone"
    );
    expect(calls).toBe(1); // no identical-body re-issue
    expectClientGone(res);
    expect(await res.text()).not.toContain("policy refusal");
  }, 20000);

  test("a client that leaves during the 401 re-auth retry is not an authentication failure", async () => {
    const ac = new AbortController();
    let calls = 0;
    const refreshStarted = deferred();
    const releaseRefresh = deferred();
    const pending = drive(
      () => {
        calls += 1;
        return new Response("unauthorized", { status: 401 });
      },
      {
        signal: ac.signal,
        // A token refresh takes seconds in production: hold it open.
        forceRefreshAuth: () => {
          refreshStarted.resolve();
          return releaseRefresh.promise;
        },
      }
    );
    await withTimeout(refreshStarted.promise, 5000, "the auth refresh never started");
    ac.abort("client gone"); // the client's budget expires while the token refreshes
    releaseRefresh.resolve();

    const res = await withTimeout(pending, 3000, "the handler never answered the aborted call");
    expectClientGone(res); // neither the 401 envelope nor a reported auth failure
  }, 20000);

  test("NEGATIVE: a streaming client's signal is NOT the upstream's — relay and never-hang own that path", async () => {
    const ac = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    let finishBody!: () => void;
    const pending = drive(
      (req) => {
        upstreamSignal = req.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(oaiChunk({ role: "assistant" })));
            finishBody = () => {
              try {
                controller.enqueue(encoder.encode(`${oaiChunk({}, "stop")}data: [DONE]\n\n`));
                controller.close();
              } catch {
                // already closed
              }
            };
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      { signal: ac.signal, stream: true }
    );
    const res = await withTimeout(pending, 5000, "the streaming response never opened");
    expect(res.headers.get("x-claudish-client-gone")).toBeNull();
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal).not.toBe(ac.signal); // never the client's own

    ac.abort("client gone");
    await sleep(100);
    expect(upstreamSignal!.aborted).toBe(false); // this fix leaves that path alone

    finishBody();
    await res.text().catch(() => {}); // drain: the pump finalizes and clears its ping
  }, 20000);
});

// ---- the route: a real socket closes while the upstream is thinking ----------

describe("#1209 (2/2) — a stream:false client that hangs up", () => {
  test("cancels the upstream fetch, issues no retry, and leaves the proxy healthy", async () => {
    const arrivals: Request[] = [];
    let aborts = 0;
    const reached = deferred();
    // Every terminator of the handler prints through console.log (forceConsole),
    // so the answer's own line tells WHERE it came from — the afterEach restores
    // it if an assertion throws first.
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;

    restoreFetch = installStubFetch((req) => {
      if (isLoopback(req.url)) return nativeFetch(req);
      // Catalog / pricing / recommendation warm-ups run at boot: they are
      // egress but they are not this request. Answer them, never count them —
      // this pin counts its OWN upstream only (#1076).
      if (!/\/v1\/chat\/completions$/.test(req.url)) {
        return new Response("{}", {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      arrivals.push(req);
      req.signal.addEventListener(
        "abort",
        () => {
          aborts += 1;
        },
        { once: true }
      );
      reached.resolve();
      // "thinking, no headers yet" — the measured shape of the incident.
      return hangUntilAborted(req);
    });

    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    const port = proxy.port;

    const sock = await openPost(port, {
      model: "openai@gpt-4o",
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    });

    await withTimeout(reached.promise, 5000, "the proxy never reached the upstream");
    expect(arrivals.length).toBe(1);
    expect(arrivals[0].signal.aborted).toBe(false);

    // The client's own budget expires: it closes its socket. The server sees
    // `outgoing` close with the response unwritten and aborts the request.
    sock.destroy();

    await waitFor(
      () => aborts >= 1,
      5000,
      "the upstream fetch was never cancelled after the client closed its socket"
    );

    // Settle window: the connect-retry ladder (and every other re-issue) must
    // NOT run for a client that is gone — re-paying the body is the waste.
    await sleep(400);
    expect(arrivals.length).toBe(1);
    expect(aborts).toBe(1);

    // The gate is the SIGNAL, not the error class — and only the real transport
    // can show it: OpenAIProviderTransport re-labels our cancel as
    // OpenAITimeoutError (openai.ts L281-284), and the FIRST-FETCH guard is
    // what answers, naming that class and mentioning no ladder (an error-name
    // gate would fall through and report a ladder run that never happened).
    const gone = clientGoneRequestLines(printed.lines);
    expect(gone.length).toBe(1);
    expect(gone[0]).toContain("before headers (OpenAITimeoutError)");
    expect(gone[0]).not.toContain("connect-retry ladder");

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    // #1209 2/2 — the runtime capability is published, not assumed. This suite
    // runs on bun >= 1.4 (local 1.4.3, CI pinned to 1.4.0 by test.yml): the boot
    // probe must reach "detected" within its own bound. On bun 1.3 the value
    // stays "undetected" and this assertion fails BY DESIGN — the fix cannot
    // cancel anything there, and a silently inert capability is the failure this
    // field exists to expose (fork/client-gone-detect.ts carries the measured
    // matrix).
    const settleUntil = Date.now() + 4000;
    let verdict = ((await health.json()) as { clientGoneDetect?: string }).clientGoneDetect;
    while (verdict !== "detected" && Date.now() < settleUntil) {
      await sleep(100);
      const again = await fetch(`http://127.0.0.1:${port}/health`);
      verdict = ((await again.json()) as { clientGoneDetect?: string }).clientGoneDetect;
    }
    expect(verdict).toBe("detected");
  }, 20000);

  // The condensation rail (#83) is the LAST `response.ok` consumer on the
  // answer's path, and it writes state BEFORE it appends anything
  // (`state.asks++`, then the query). With the vocabulary ON, a marked answer
  // used to spend one of the session's few questions on a client that had
  // left — and the live request on that session found the cap reached.
  // Route level, because the rail is a closure inside the route.
  test("the marked answer spends none of the session's capability-question budget — the live request still gets it", async () => {
    process.env.CLAUDISH_CAPABILITY_VOCAB = "1";
    process.env.CLAUDISH_CAPABILITY_QUERY_MAX_ASKS = "1"; // ONE ask per session
    resetCapabilityVocabForTests();
    const session = { metadata: { user_id: "cg-capability-pin" } };
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;
    const reached = deferred();
    let upstreamCalls = 0;
    restoreFetch = installStubFetch((req) => {
      if (isLoopback(req.url)) return nativeFetch(req);
      if (!/\/v1\/chat\/completions$/.test(req.url)) {
        return new Response("{}", {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        reached.resolve();
        return hangUntilAborted(req); // "thinking" until the client leaves
      }
      return okSse(); // the live request is owed an ordinary answer
    });
    const liveBody = {
      model: "openai@gpt-4o",
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
      ...session,
    };
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
    });
    const port = proxy.port;

    // (1) the DEPARTED request: its marked answer walks the whole route.
    const sock = await openPost(port, liveBody);
    await withTimeout(reached.promise, 5000, "the proxy never reached the upstream");
    sock.destroy();
    await waitFor(
      () => clientGoneRequestLines(printed.lines).length > 0,
      5000,
      "no marked answer was produced"
    );
    await sleep(100); // the route's own tail is microtask work — let it land

    // (2) the LIVE request on the same session: the ask is still unspent.
    const live = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(liveBody),
    });
    expect(live.status).toBe(200);
    const text = await live.text();
    expect(text).toContain('"text":"ok'); // the upstream really served
    expect(text).toContain("[claudish] Capability query"); // ← the contract

    // (3) and the cap is REAL: a second live request on the same session gets
    // nothing, so exactly ONE ask was spent — by the live answer above. Without
    // this side, (2) would also pass if the cap were simply not wired.
    const again = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(liveBody),
    });
    expect(again.status).toBe(200);
    expect(await again.text()).not.toContain("[claudish] Capability query");
  }, 20000);
});

// ---- #1635: the WAIT signal, on the real route -------------------------------
//
// The class below is GATED on the runtime capability #1209's header describes,
// and the gate's condition is the process's OWN MEASUREMENT
// (`probeClientGoneDetection()`), never a version test: a runtime whose
// departure is invisible before the first write cannot raise the signal this
// route reads, so the two pins below fail there BY DESIGN (#1676).
//
// MEASURED (review of PR #1638, hub po-2025, 10/12 04:10Z–04:50Z, glm-5.4): 45
// dead requests — `stop=client-cancel` under 1 s, each after a queue wait —
// and every one `stream:true`; `stream:false`: 0. #1209's signal is bound for
// the sync path only, so a splice keyed on it never fired for the population
// that died: a streaming client that gave up kept its place in the capped
// endpoint's FIFO, and its turn was an upstream call nobody read.
//
// One episode, driven twice — for a `stream:true` client and for its
// `stream:false` twin — through the real route: a custom endpoint capped at 1
// is step 0 of an armed sonnet cascade; its only slot is held by a request
// whose body stays open; a second client queues behind it and closes its
// socket. What must NOT happen: a fetch for the departed waiter (the step's or
// the successor's), a failure booked on the step (the next request is served by
// the step again — a mark would bench it), a busy skip. What MUST: the marked
// answer's one line, and the slot reaching the next waiter.
//
// The runtime precondition is #1209's (file header): on bun < 1.4 the
// departure is invisible pre-write and these two pins fail BY DESIGN.
//
// Mutation proofs — the W1–W3 mutants of
// `composed-handler-client-gone-queue-1635.test.ts`, seen from the route:
//  - restore `signal: clientGone ?? undefined` (the pre-revision wiring, i.e.
//    the survivor the review measured): the streamed waiter is never spliced —
//    no `[ClientGone]` line, and it is issued the moment the slot frees
//    (`capped` fetches 2 before the next request is posted);
//  - drop the marker branch: the splice is not answered as client-gone — no
//    line, and the error falls to the connection-error ladder;
//  - bind the streaming FETCH to the client signal: the NEGATIVE pin above
//    goes red (it asserts `upstreamSignal !== ac.signal` and never aborted).

// #1676 — MEASURED, on this runtime, before the class below registers its
// tests: does a client's departure surface before the first write? The
// measured verdict (not a version test) is the gate's condition, and the
// runtime's name is what the skip line carries.
//
// Measured 2026-12-12 on myia-ai-01 (bun 1.3.13, win32/x64): "undetected" —
// the socket raises no "close", so the request signal never aborts and the
// queued waiter is never spliced. On bun >= 1.4 the same probe answers
// "detected" (the repo's own measurement, 26/11: 1.4.5 alpine, 1.4.3 win32).
const CLIENT_GONE_CAPABILITY = await probeClientGoneDetection();
const CLIENT_GONE_RUNTIME = `bun ${process.versions.bun ?? "n/a"} ${process.platform}/${process.arch}`;

/** The scoped `test` `envDescribe` hands to its callback. */
type ScopedTest = Parameters<Parameters<ReturnType<typeof envDescribe>>[0]>[0];

// The twins' body, OUT of the inline arrow: the gate above is then the only
// diff, and the body keeps the bytes it had since #1638.
function registerClientGoneTwinTests(test: ScopedTest) {
  const encoder = new TextEncoder();
  const EP_BASE = "http://upstream-1635.test";
  const CAPPED = `${EP_BASE}/q/v1/chat/completions`;
  const PAYG = `${EP_BASE}/payg/v1/chat/completions`;
  const NOMINAL = `${EP_BASE}/nom/v1/chat/completions`;

  /** A complete OpenAI chat-completion SSE answer carrying `text`. */
  const sseText = (text: string): Response =>
    new Response(
      `${oaiChunk({ role: "assistant", content: text })}${oaiChunk({}, "stop")}data: [DONE]\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );

  const body = (session: string, stream: boolean) => ({
    model: "claude-sonnet-5",
    max_tokens: 32,
    stream,
    metadata: { user_id: session },
    messages: [{ role: "user", content: "hi" }],
  });

  /** The requests the route has LOGGED (a capture each) — a positive arrival witness. */
  const logged = () => {
    try {
      return readdirSync(capDir).filter((name) => name.startsWith("req-")).length;
    } catch {
      return 0;
    }
  };

  /** The wall that diverts the role into the cascade (Mistral-style 402). */
  const quotaWall = (): Response =>
    new Response(
      JSON.stringify({ detail: "Check your subscription on https://example.invalid/subscription" }),
      { status: 402, headers: { "content-type": "application/json" } }
    );

  /**
   * The episode's upstreams: loopback straight through, the nominal walled, the
   * capped step held on the first arrival and served afterwards. Split out of
   * `openEpisode` so each reader stays under the lint complexity ceiling.
   */
  const episodeUpstream =
    (arrivals: { capped: number; payg: number }, heldBody: () => Response) => (req: Request) => {
      if (isLoopback(req.url)) return nativeFetch(req);
      // This pin counts its OWN upstreams only (#1076).
      if (req.url.startsWith(NOMINAL)) return quotaWall();
      if (req.url.startsWith(CAPPED)) return cappedArrival(arrivals, heldBody);
      if (req.url.startsWith(PAYG)) {
        arrivals.payg += 1;
        return sseText("ok-from-payg");
      }
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    };

  /** The capped step: the FIRST arrival holds its slot, later ones are served. */
  function cappedArrival(
    arrivals: { capped: number; payg: number },
    heldBody: () => Response
  ): Response {
    arrivals.capped += 1;
    return arrivals.capped === 1 ? heldBody() : sseText("ok-after");
  }

  /**
   * The holder's wire answer: headers at once, a body kept open until the
   * caller invokes the `release` it hands back — the slot is held to the end of
   * the body (#1487).
   */
  function heldStreamBody(onOpen: (release: () => void) => void): Response {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(oaiChunk({ role: "assistant" })));
          onOpen(() => {
            try {
              controller.enqueue(
                encoder.encode(`${oaiChunk({ content: "holder" }, "stop")}data: [DONE]\n\n`)
              );
              controller.close();
            } catch {
              // already closed
            }
          });
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }

  /** The three custom endpoints the episode routes through (one capped at 1). */
  function writeEpisodeConfig(): void {
    const ep = (path: string, extra: Record<string, unknown> = {}) => ({
      kind: "simple",
      url: `${EP_BASE}/${path}/v1`,
      format: "openai",
      apiKey: "test-key",
      ...extra,
    });
    writeFileSync(
      REAL_CONFIG_PATH,
      JSON.stringify({
        customEndpoints: {
          "cgq-ep": ep("q", { maxConcurrency: 1 }),
          "cgq-payg-ep": ep("payg"),
          "cgq-nom-ep": ep("nom"),
        },
      }),
      "utf-8"
    );
  }

  /** One episode's plumbing: the config, the upstream stub, the armed proxy. */
  async function openEpisode(): Promise<{
    arrivals: { capped: number; payg: number };
    port: number;
    printed: string[];
    diag: string[];
    finishHolder: () => void;
  }> {
    writeEpisodeConfig();
    const arrivals = { capped: 0, payg: 0 };
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;
    const diag: string[] = [];
    setDiagOutput({
      write: (line: string) => void diag.push(line),
    } as unknown as Parameters<typeof setDiagOutput>[0]);

    let finishHolder!: () => void;
    // The holder: headers at once, a body that stays open until released — the
    // slot is held to the end of the body (#1487).
    const heldBody = (): Response =>
      heldStreamBody((release) => {
        finishHolder = release;
      });
    restoreFetch = installStubFetch(episodeUpstream(arrivals, heldBody));

    // The 6th argument is the proxy's role→model map — the same shape the #431
    // route suite spins with (`{ sonnet: "nom-ep@fake-nom" }`): without it a
    // `claude-*` request stays on the native lane and no endpoint is reached.
    proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      { sonnet: "cgq-nom-ep@fake-nom" },
      { quiet: true }
    );
    // An armed 2-step sonnet cascade: attempt 0 IS step 0 (no nominal detour).
    // Order matters: `createProxyServer` re-registers the role→nominal resolver
    // from the profile's `modelMap` (proxy-server.ts:734), so the cascade's own
    // state is installed AFTER the server exists — same order as the #431
    // route suite's `spin()` then `resetCascade()`.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_SONNET: "cgq-ep@fake-q>cgq-payg-ep@fake-payg",
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_ARM_AFTER: "1",
    });
    setRoleNominalResolver(() => "cgq-nom-ep@fake-nom");
    return {
      arrivals,
      port: proxy.port,
      printed: printed.lines,
      diag,
      finishHolder: () => finishHolder(),
    };
  }

  async function departedWaiter(stream: boolean): Promise<{
    arrivals: { capped: number; payg: number };
    lines: string[];
    holderText: string;
    next: Response;
  }> {
    const { arrivals, port, printed, diag, finishHolder } = await openEpisode();

    // (1) The holder takes the step's only slot.
    const holder = nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body("cgq-hold", false)),
    });
    await waitFor(() => arrivals.capped >= 1, 8000, "the holder never took the capped step's slot");

    // (2) The waiter queues behind it — witnessed by its capture, never by a
    // sleep alone — and is NOT served while the slot is held.
    const sock = await openPost(port, body("cgq-gone", stream));
    await waitFor(() => logged() >= 2, 8000, "the waiter never reached the route");
    await sleep(250);
    expect(arrivals.capped).toBe(1);

    // (3) The client's own budget expires: it closes its socket WHILE QUEUED.
    sock.destroy();
    await waitFor(
      () =>
        printed.some(
          (line) => line.includes("[ClientGone]") && line.includes("spliced from the concurrency queue")
        ),
      8000,
      "the queued waiter was never spliced — no marked client-gone answer"
    );
    await sleep(300); // settle window for any re-issue
    expect(arrivals.capped).toBe(1); // ZERO fetches for the departed waiter
    expect(arrivals.payg).toBe(0); // the successor step was never paid

    // (4) The slot frees: the departed waiter must not be issued NOW either.
    finishHolder();
    const holderRes = await withTimeout(holder, 8000, "the holder's answer never completed");
    const holderText = await holderRes.text();
    await sleep(300);
    expect(arrivals.capped).toBe(1);

    // (5) The next waiter gets the slot.
    const next = await nativeFetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body("cgq-next", false)),
    });
    return { arrivals, lines: [...printed, ...diag], holderText, next };
  }

  for (const stream of [true, false]) {
    test(
      `${stream ? "stream:true" : "stream:false"} twin — queued behind a held slot, the client aborts: no fetch, nothing booked, the slot transmitted`,
      async () => {
        const e = await departedWaiter(stream);

        // The answer: ONE marked line, naming the splice and its own stream.
        const gone = clientGoneRequestLines(e.lines);
        expect(gone.length).toBe(1);
        expect(gone[0]).toContain("spliced from the concurrency queue");
        expect(gone[0]).toContain(`(stream:${stream})`);

        // Nothing was booked on the step: no busy skip, no walk, no advance, and
        // no "recovery" credited to an answer nobody received.
        const booked = e.lines.filter((line) =>
          /\[StepBusy\]|\[Fallback\]|\[Failover\] (SKIP|WALK|STEP-ADVANCE|STEP-UNROUTABLE|RECOVERED|DELEGATION-WALK)/.test(
            line
          )
        );
        expect(booked).toEqual([]);

        // The holder was served to the end of its body.
        expect(e.holderText).toContain("holder");

        // The next waiter is served by the STEP itself: a failure mark on it
        // would have benched it and paid the successor instead.
        expect(e.arrivals.capped).toBe(2);
        expect(e.arrivals.payg).toBe(0);
        expect(e.next.status).toBe(200);
        expect(e.next.headers.get("x-claudish-client-gone")).toBeNull();
        expect(await e.next.text()).toContain("ok-after");

        const health = await fetch(`http://127.0.0.1:${proxy!.port}/health`);
        expect(health.status).toBe(200);
      },
      60000
    );
  }
}

// The gate is LOUD by construction: the skipped tests are named, with the
// reason and the activation condition, in the file's [ENV-GATE] manifest.
envDescribe(
  {
    id: "client-gone-pre-write",
    // gateActive: only a MEASURED absence ("undetected") skips the class; an
    // instrument error ("error:*") runs it, so a broken probe can never hide a red.
    active: gateActive(CLIENT_GONE_CAPABILITY),
    reason: `this runtime does not surface a client's departure before the first write — the probe answers "${CLIENT_GONE_CAPABILITY}" on ${CLIENT_GONE_RUNTIME} (@hono/node-server, the proxy's adapter): the request signal never aborts, so a waiter whose client left is never spliced out of the queue (#1676)`,
    activation:
      "a runtime whose departure IS visible before the first write (measured: bun >= 1.4 — 1.4.5 alpine, 1.4.3 win32) — or a product fix that splices a departed waiter without that signal",
  },
  `#1635 — a client that hangs up while QUEUED behind a cap [${CLIENT_GONE_RUNTIME}: the pre-write departure is ${CLIENT_GONE_CAPABILITY}]`
)((test) => registerClientGoneTwinTests(test));

// The gate itself: the two pins above are REGISTERED even when the class is
// inactive — a top-level await must not lose them (a registration that never
// happened would look like a green run that silently tested nothing).
test("the gated #1635 class registers its two twins — a top-level await must not lose them (#1676)", () => {
  const registry = (
    globalThis as typeof globalThis & {
      __claudishEnvGate?: Array<{ cls: { id: string }; testNames: string[] }>;
    }
  ).__claudishEnvGate;
  const entry = registry?.find((e) => e.cls.id === "client-gone-pre-write");
  expect(entry?.testNames.length).toBe(2);
});

// ---- the marked answer is a NON-STATE ---------------------------------------
//
// A cancelled attempt produced nothing, so it must change nothing: every
// `response.ok` consumer on the answer's path says so explicitly. Before these
// guards, a departed request could (a) book a verified recovery in the cascade
// — the first nominal success after an expired wall IS the recovery probe, so
// the wall lifted and every dwell pin on the role was released for an answer no
// provider served (pinned at route level: W22 in
// proxy-server-overload-walk-route.test.ts; W23 is the same rule on a walk
// step's answer), (b) spend a session's one-shot recovery notice on a
// substitution nobody saw, (c) credit a FallbackHandler candidate that
// "served", (d) spend one of a session's capability questions on the
// condensation rail (pinned at route level above).

describe("#1209 no-state rule", () => {
  const marked = () =>
    new Response(JSON.stringify({ type: "message", content: [] }), {
      status: 200,
      headers: { "content-type": "application/json", [CLIENT_GONE_HEADER]: "1" },
    });

  test("isClientGoneResponse reads the mark, nothing else, and survives a header-copying rebuild", () => {
    expect(isClientGoneResponse(marked())).toBe(true);
    expect(isClientGoneResponse(new Response("{}", { status: 200 }))).toBe(false);
    expect(
      isClientGoneResponse(
        new Response("{}", { status: 200, headers: { [CLIENT_GONE_HEADER]: "0" } })
      )
    ).toBe(false);
    // The #229 rebuild shape (withBudgetRelease, the notice wrap, the
    // condensation) copies existing headers — a header test is why the rule
    // holds across those identities; an identity/WeakMap test would not.
    const inner = marked();
    const rebuilt = new Response(inner.body, { status: inner.status, headers: inner.headers });
    expect(isClientGoneResponse(rebuilt)).toBe(true);
  });

  test("applyFailoverNotices returns the marked answer untouched — the recovery budget stays unspent", async () => {
    // A rule is required for an arm to mean anything (armFailover: "no rule →
    // false") — one step, lexical only: nothing here reaches a provider.
    resetFailoverForTests({
      CLAUDISH_FAILOVER_AUTO: "1",
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0",
    });
    try {
      expect(armFailover("sonnet", "no-state pin: a wall", "b-x")).toBe(true);
      const served = {
        role: "sonnet",
        step: { target: "s0-ep@fake-s0", label: "s0-ep@fake-s0", direction: "degraded" },
        stepIndex: 0,
      } as const;
      // The diverged serve under the wall DOES carry a notice (the witness:
      // the notice machinery is reachable in this exact state).
      const live = await applyFailoverNotices(
        new Response(JSON.stringify({ type: "message", content: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(live.headers.get("x-claudish-failover-notice")).toBeTruthy();

      // The marked answer must consume NOTHING — same object back, no header.
      const inner = marked();
      const out = await applyFailoverNotices(
        inner,
        "sonnet",
        "sess-no-state",
        false,
        { inContent: false },
        "b-x",
        served
      );
      expect(out).toBe(inner); // identity: no rebuild, no side effect
      expect(out.headers.get("x-claudish-failover-notice")).toBeNull();
    } finally {
      resetFailoverForTests({});
    }
  });

  test("FallbackHandler neither credits a candidate nor logs a success for the marked answer", async () => {
    const counts = [0, 0];
    const stderrLines: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    // The spy is typed as what it replaces — and its own liveness is asserted
    // below (it must see c0's retry line), so "no false success line" is a
    // measured zero, not a blind one.
    const spy = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      for (const line of text.split("\n")) if (line.includes("[Fallback]")) stderrLines.push(line);
      return (realWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    process.stderr.write = spy;
    try {
      // c0 answers a retryable 401 (auth), c1 the marked answer — the shape a
      // departed client produces after the first candidate's ladder bailed.
      const c0: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ error: "auth" }), { status: 401 });
        },
        shutdown: async () => {},
      };
      const c1: ModelHandler = {
        handle: async () => {
          counts[1] += 1;
          return marked();
        },
        shutdown: async () => {},
      };
      const fh = new FallbackHandler([
        { name: "c0", handler: c0 },
        { name: "c1", handler: c1 },
      ]);
      const app = new Hono();
      app.post("/x", (c) => fh.handle(c, { model: "m" }));
      const r1 = await app.request("/x", { method: "POST" });
      expect(r1.status).toBe(200);
      expect(isClientGoneResponse(r1)).toBe(true);
      expect(counts).toEqual([1, 1]);
      // Without the guard c1 would be credited (lastSuccessIndex = 1) and the
      // false line "[Fallback] c1 succeeded after 1 failed attempt(s)" printed.
      expect(stderrLines.some((l) => l.includes("c0 failed (HTTP 401)"))).toBe(true); // the spy sees stderr
      expect(stderrLines.some((l) => l.includes("succeeded after"))).toBe(false); // ← the contract

      // Witness: the rotation still starts at c0 — with c1 credited, c1 would
      // serve first and c0 would never run a second time.
      const c0ok: ModelHandler = {
        handle: async () => {
          counts[0] += 1;
          return new Response(JSON.stringify({ type: "message", content: [] }), { status: 200 });
        },
        shutdown: async () => {},
      };
      const fh2 = new FallbackHandler([
        { name: "c0", handler: c0ok },
        { name: "c1", handler: c1 },
      ]);
      const app2 = new Hono();
      app2.post("/x", (c) => fh2.handle(c, { model: "m" }));
      const r2 = await app2.request("/x", { method: "POST" });
      expect(r2.status).toBe(200);
      expect(isClientGoneResponse(r2)).toBe(false);
      expect(counts).toEqual([2, 1]);
    } finally {
      process.stderr.write = realWrite;
    }
  });

  test("the boot capability probe measures THIS runtime (bun >= 1.4 ⇒ detected)", async () => {
    // Not a test of our code: a runtime pin. The cancellation above exists only
    // where the request signal arms pre-write; a suite running on a runtime
    // that lost the property must fail here rather than pass while inert.
    const verdict = await probeClientGoneDetection(2000);
    expect(verdict).toBe("detected");
  }, 20000);

  test("the probe's classification: a round trip that REACHED the handler is read by its own flag, never by absence", () => {
    // Both live branches cannot be produced on one runtime (this one detects),
    // so the mapping is pinned directly. "undetected" is only ever a MEASURED
    // no — a round trip that never reached the handler is an instrument error
    // and must not be published as "this runtime cannot see departures".
    expect(verdictOf({ detected: true, arrived: true })).toBe("detected");
    expect(verdictOf({ detected: false, arrived: true })).toBe("undetected");
    expect(verdictOf({ detected: false, arrived: false })).toBe("error:no-arrival");
    expect(verdictOf({ detected: true, arrived: false })).toBe("error:no-arrival");
  });

  test("the kill switch publishes `disabled` and launches no probe", () => {
    startClientGoneDetectionProbe({ ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "0" });
    // Synchronous by construction: the disabled branch returns before any
    // socket exists (a launched probe would leave "pending" here).
    expect(getClientGoneDetection()).toBe("disabled");
    setClientGoneDetectionForTests("pending");
  });

  test("a round trip given NO time to observe the departure is published `undetected` — the probe end to end, a measured no", async () => {
    // timeoutMs 0: the handler's own timer reports "not seen" before the client
    // ever leaves (50 ms later). This is the ONLY way to produce the verdict on
    // a runtime that does detect — so the branch is pinned here rather than
    // trusted.
    expect(await probeClientGoneDetection(0)).toBe("undetected");
  }, 20000);

  test("a runtime that detects says nothing at boot — the boot line is reserved for a missing capability", async () => {
    // The fleet's verification is one grep per container: a line on every boot
    // of a healthy runtime would bury the one that matters.
    const printed = captureConsoleLog();
    restoreConsoleLog = printed.restore;
    setClientGoneDetectionForTests("pending");
    startClientGoneDetectionProbe({ ...process.env, CLAUDISH_CLIENT_GONE_PROBE: "" });
    await waitFor(
      () => getClientGoneDetection() !== "pending",
      8000,
      "the boot probe never settled"
    );
    expect(getClientGoneDetection()).toBe("detected");
    expect(printed.lines.some((line) => line.includes("[ClientGone] runtime capability"))).toBe(
      false
    );
  }, 20000);
});
