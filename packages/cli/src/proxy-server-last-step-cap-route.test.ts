/**
 * #1505 — the LAST-step throughput cap, through the real cascade loop.
 *
 * Constat (hub po-2025, 06/12): when the sonnet nominal (z.ai `glm-5.4`) walled,
 * arrivals on the cascade's LAST step (`ds@deepseek-flash`, PAYG) multiplied
 * ×4.5–×6 at once (213 → 1 244 requests per 10 min) because PAYG released the
 * GLM latency the agent loops had been bound by. The cap paces that step to a
 * configured rate; it WAITS (never skips), bounded, abort-aware.
 *
 * What this file pins, one test per AC:
 *  - C1 (AC a) a concurrent burst is HELD to the configured rate: the stub's
 *    own hit timestamps are spaced by the interval (each arrival no earlier than
 *    its slot counted from the burst's start, #2026), every request served;
 *  - C2 (AC b) a request whose slot lies beyond the bound is answered at once
 *    with the labelled 529 — asserted with the REAL `isQuotaExhaustion` on the
 *    body (a 529 must never arm a wall), no upstream call, `x-claudish-last-cap`
 *    set;
 *  - C3 (AC c-d) the DIFFERENTIAL: with `CLAUDISH_FAILOVER_LAST_CAP` unset the
 *    same burst is byte-identical (same status, same served-model header, same
 *    body) and touches the gate nowhere (no header, no reservation, no log
 *    line); armed, the same burst runs at the rate (each arrival no earlier
 *    than its slot counted from the armed half's start, #2026). The
 *    instrument's own positivity is inside the same test;
 *  - C4 load-time refusal: a cap naming a NON-last step is refused with a
 *    stderr warning (console.log — `log(w, true)`), the proxy still serves, and
 *    no reservation was ever made for that step;
 *  - C5 (never-hang) a `stream:false` client that leaves during the wait gets no
 *    upstream call, and its reservation is RELEASED (the next arrival does not
 *    inherit the dead slot). **Departure detection needs bun ≥ 1.4** (#1535):
 *    the test is GATED on the process's own measurement of that capability
 *    (`probeClientGoneDetection`, the #1635 gate's probe — see "capability"
 *    below), so a seat whose runtime does not surface the departure before the
 *    first write (measured: bun 1.3.14 on `@hono/node-server`) reads ONE named
 *    skip with its `[ENV-GATE]` manifest instead of a red at the "client left"
 *    wait — a runtime gap, not a regression of the cap, and no longer a 5 s
 *    wait plus a hook timeout on every such seat;
 *  - C6 (AC f) the kill switch is read PER REQUEST: flip `…LAST_CAP=0` on a live
 *    process and the next burst is served at once, with no reservation at all;
 *  - C7 (#1239) a liveness probe (`x-claudish-probe: 1`) is served UNCAPPED —
 *    a probe forgoes every wait, and a 529 with no upstream answer would read
 *    as a hang at the watchdog. The control in the same minute proves the gate
 *    is still armed for non-probe requests;
 *  - C8 (never-hang) the first-event watchdog is armed with the upstream
 *    RESPONSE, never with the request: after a cap wait, a pings-only upstream
 *    still gets its full window and ends in the labelled turn — the wait is
 *    outside that window (measured ~1000 ms of wait + ~400 ms of window);
 *  - C9 (#1535) a BOUND refusal releases the slot it had reserved: the step's
 *    next free slot falls back to the refused arrival's own slot, so the next
 *    request is not charged for a request nobody served.
 *
 * Mutation proof (measured, counters in the PR): delete the single
 * `await waitForSlot(requiredWaitMs, signal)` inside `acquireLastStepCapSlot`
 * (return `{outcome:"admitted", waitedMs:0}` instead) ⇒ C1, C3(armed), C5,
 * C7's control and C8 go red at their spacing/no-call assertions while C2, C4
 * and C6 stay green (C5 counted where its class is active). Disable the
 * non-last placement check in `parseLastStepCaps` ⇒ C4 goes red at its warning
 * assertion.
 *
 * Harness: the real proxy in-process on an EPHEMERAL port (`createProxyServer(0)`
 * → `proxy.port`, so no port has to be claimed), `installStubFetch` for every
 * upstream (never `Bun.serve` — #593), a raw `net.Socket` where a client must
 * actually hang up (#1209's measured technique), and the sandboxed
 * `~/.claudish/config.json` the sibling route suites use. C5's gate reads a
 * capability MEASURED at load (see "capability" below).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { gateActive, probeClientGoneDetection } from "./fork/client-gone-detect.js";
import { isQuotaExhaustion, resetFailoverForTests } from "./fork/failover.js";
import {
  type CapLookup,
  initLastStepRateCap,
  lastCapStateForTests,
  parseLastStepCaps,
  readLastStepCap,
  resetLastStepRateCapForTests,
} from "./handlers/shared/last-step-rate-cap.js";
import { createProxyServer } from "./proxy-server.js";
import { envDescribe } from "./test-support/env-gate.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

const UPSTREAM_BASE = "http://upstream.test";

const CONFIG_DIR = join(homedir(), ".claudish");
const REAL_CONFIG_PATH = sandboxedHomePath(join(CONFIG_DIR, "config.json"));
let configBackup: string | null = null;
let configExisted = false;

// Every name that could route this request elsewhere, plus every failover knob
// this file exercises. A host shell carrying one of them must not decide a pin.
const SANDBOXED_KEYS = [
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "GLM_API_KEY",
  "ZHIPU_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "LITELLM_API_KEY",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "CLAUDISH_NO_ANTHROPIC",
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_FAILOVER_ACTIVE",
  "CLAUDISH_FAILOVER_AUTO",
  "CLAUDISH_FAILOVER_ARM_AFTER",
  "CLAUDISH_FAILOVER_SONNET",
  "CLAUDISH_FAILOVER_SONNET_LABEL",
  "CLAUDISH_FAILOVER_SONNET_DIRECTION",
  "CLAUDISH_FAILOVER_SONNET_NOTE",
  "CLAUDISH_FAILOVER_SONNET_RESET",
  "CLAUDISH_FAILOVER_HAIKU",
  "CLAUDISH_FAILOVER_OPUS",
  "CLAUDISH_FAILOVER_FABLE",
  "CLAUDISH_FAILOVER_OVERLOAD_WALK",
  "CLAUDISH_FAILOVER_STEP_EXCLUDE",
  // The subject of this file.
  "CLAUDISH_FAILOVER_LAST_CAP",
  // Set by C8 only: the first-event watchdog's window must be this test's own.
  "CLAUDISH_FIRST_EVENT_TIMEOUT_MS",
];
const savedEnv: Record<string, string | undefined> = {};

let proxy: ProxyServer | null = null;
let restoreFetch: (() => void) | null = null;
const nativeFetch = globalThis.fetch;
const isLoopback = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url);

let calls: Record<string, number> = {};
/** `performance.now()` of every hit per endpoint — the spacing measurement. */
let hits: Record<string, number[]> = {};
/** C8: while set, the `s1` stub answers 200 + pings only (no useful event). */
let stallS1 = false;

const realConsoleLog = console.log.bind(console);
/** `log(msg, true)` (the #1505 markers and load-time refusals) prints here. */
let printed: string[] = [];

function healthySSE(): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake-c",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const sse = `${chunk({ role: "assistant", content: "" })}${chunk({ content: "Hello from the cascade." })}${chunk({}, "stop")}data: [DONE]\n\n`;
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

/**
 * An upstream admitted with 200 that never produces a useful event — only
 * `event: ping` frames, the exact shape the first-event watchdog confines
 * (#1098). Open until the watchdog cancels it; the timer is unref'd and
 * cleared on cancel so nothing holds the process open.
 */
function stalledPingStream(): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
        } catch {
          if (timer) clearInterval(timer); // consumer gone
        }
      }, 50);
      timer.unref?.();
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function writeTestConfig(): void {
  configExisted = existsSync(REAL_CONFIG_PATH);
  configBackup = configExisted ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const ep = (name: string) => ({
    kind: "simple",
    url: `${UPSTREAM_BASE}/${name}/v1`,
    format: "openai",
    apiKey: "test-key",
  });
  writeFileSync(
    REAL_CONFIG_PATH,
    JSON.stringify({
      customEndpoints: { "nm-ep": ep("nm"), "s0-ep": ep("s0"), "s1-ep": ep("s1") },
    }),
    "utf-8"
  );
}

function restoreTestConfig(): void {
  if (configBackup !== null) {
    writeFileSync(REAL_CONFIG_PATH, configBackup, "utf-8");
  } else if (!configExisted && existsSync(REAL_CONFIG_PATH)) {
    try {
      rmSync(REAL_CONFIG_PATH);
    } catch {}
  }
  configBackup = null;
  configExisted = false;
}

/** haiku role: one step, so step 0 IS the last step — no benching needed. */
function capEnv(
  cap: string | undefined,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    CLAUDISH_FAILOVER_SONNET: "s1-ep@fake-s1",
    CLAUDISH_FAILOVER_SONNET_LABEL: "PAYG tail",
    CLAUDISH_FAILOVER_SONNET_DIRECTION: "degraded",
    CLAUDISH_FAILOVER_ACTIVE: "sonnet",
    ...(cap === undefined ? {} : { CLAUDISH_FAILOVER_LAST_CAP: cap }),
    ...extra,
  };
}

async function start(env: Record<string, string>): Promise<void> {
  proxy = await createProxyServer(
    0, // ephemeral: the harness never has to reserve a port number
    undefined,
    undefined,
    false,
    undefined,
    { sonnet: "nm-ep@fake-nom" },
    { quiet: true }
  );
  resetFailoverForTests(env);
}

async function stop(): Promise<void> {
  if (!proxy) return;
  const p = proxy;
  proxy = null;
  await p.shutdown();
}

function post(opts: { signal?: AbortSignal; probe?: boolean } = {}): Promise<Response> {
  if (!proxy) throw new Error("proxy not started");
  return nativeFetch(`http://127.0.0.1:${proxy.port}/v1/messages`, {
    method: "POST",
    headers: {
      connection: "close",
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(opts.probe ? { "x-claudish-probe": "1" } : {}),
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-5",
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "say hi" }],
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleep(10);
  }
}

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

/** One raw HTTP/1.1 POST over a real socket — the only way to hang up. */
async function openPost(port: number): Promise<net.Socket> {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const payload = JSON.stringify({
    model: "claude-sonnet-4-5",
    max_tokens: 64,
    stream: false,
    messages: [{ role: "user", content: "say hi" }],
  });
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

const gapsOf = (times: number[]): number[] =>
  times.slice(1).map((t, i) => Math.round(t - times[i]));

const messageText = (msg: unknown): string =>
  ((msg as { content?: Array<{ type?: string; text?: string }> })?.content ?? [])
    .map((b) => (b?.type === "text" ? b.text : ""))
    .join("\n");

beforeEach(() => {
  calls = { nm: 0, s0: 0, s1: 0 };
  hits = { nm: [], s0: [], s1: [] };
  printed = [];
  stallS1 = false;
  console.log = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  };
  for (const k of SANDBOXED_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  writeTestConfig();
  restoreFetch = installStubFetch((req) => {
    if (isLoopback(req.url)) return nativeFetch(req);
    // Catalog / pricing warm-ups at boot are egress but not this request:
    // answer them, never count them (#1076).
    if (!req.url.startsWith(`${UPSTREAM_BASE}/`)) {
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    }
    const name = req.url.slice(UPSTREAM_BASE.length + 1).split("/")[0];
    calls[name] = (calls[name] ?? 0) + 1;
    if (!hits[name]) hits[name] = [];
    hits[name].push(performance.now());
    if (stallS1 && name === "s1") return stalledPingStream();
    return healthySSE();
  });
});

afterEach(async () => {
  try {
    await stop();
  } finally {
    if (restoreFetch) {
      restoreFetch();
      restoreFetch = null;
    }
  }
  console.log = realConsoleLog;
  resetFailoverForTests();
  resetLastStepRateCapForTests();
  restoreTestConfig();
  for (const k of SANDBOXED_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// ---- capability -------------------------------------------------------------

/**
 * C5 hangs up a real client and expects the cap's wait to OBSERVE the
 * departure. Whether a runtime surfaces a `stream:false` client's departure
 * before the first write is a property of runtime × ADAPTER, never of the cap
 * (#1209 2/2): measured 2026-12-27 on win32/x64, bun 1.3.14 answers
 * "undetected" through `@hono/node-server` (the request signal never aborts)
 * and "detected" through `Bun.serve`; bun 1.4.0 answers "detected" on both.
 * This proxy listens through `@hono/node-server`, so the file measures THAT
 * adapter with the repo's own probe — a version test would be wrong on one of
 * the two lines. Declared after the harness constants (they are captured
 * before the probe's listener exists, as in every other run) and before any
 * `describe`: a top-level await must not lose a registration (#1676), which
 * the pin below reads back off the registry. An instrument error (`error:*`)
 * is NOT a licence to skip — the class stays active and C5 runs, red if it
 * must be.
 */
const CLIENT_GONE_CAPABILITY = await probeClientGoneDetection();
const CLIENT_GONE_RUNTIME = `bun ${process.versions.bun ?? "n/a"} ${process.platform}/${process.arch}`;

/** The one gated test of this file: C5's title is unchanged, so a by-name diff
 * against the v15 port still lines up. */
const C5_TITLE =
  "C5 (never-hang): a client that leaves during the wait pays nothing and its slot is released";
const C5_GATE_ID = "client-gone-pre-write-last-step-cap";

// ---- the cap, through the loop ----------------------------------------------

describe("#1505 — LAST-step throughput cap, through the real cascade loop", () => {
  test("C1 (AC a): a concurrent burst is held to the configured rate on the last step", async () => {
    // 300 rpm = one slot every 200 ms; four concurrent arrivals take slots 0..3.
    await start(capEnv("sonnet:s1-ep@fake-s1:300:5000"));
    // Measured per arrival FROM THE BURST'S OWN START, never arrival-to-arrival
    // (#2026): a CI runner that stalls between two recorded hits only lengthens
    // the later arrival's offset, whereas under the old pairwise gap one late
    // arrival squeezed the NEXT gap below the floor and failed the test although
    // the cap had held (CI saw a 1 ms gap). `burstStart` is taken before any
    // client is sent, so slot k (= first acquire + k·200) cannot precede it.
    const burstStart = performance.now();
    const responses = await withTimeout(
      Promise.all([post(), post(), post(), post()]),
      10_000,
      "the burst never settled"
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(calls.s1).toBe(4); // every request was SERVED — the cap never skips
    expect(calls.nm).toBe(0); // the armed role bypasses the nominal

    // The reservation imposes the interval on the k-th arrival: arrival k ≥
    // burstStart + k·200, less the SAME 150 ms slack as before (far from the
    // 0-wait burst the mutant makes: every arrival at ~burstStart, red already at
    // k=1, which needs ≥ 50 ms).
    const arrivals = [...hits.s1].sort((a, b) => a - b);
    expect(arrivals.length).toBe(4);
    for (let k = 0; k < arrivals.length; k++) {
      expect(arrivals[k] - burstStart).toBeGreaterThanOrEqual(k * 200 - 150);
    }
    // C3's negative control lives in the same file; this is the positivity: the
    // waits are announced, one countable line per held request.
    const waited = printed.filter((l) => l.includes("[Failover] LAST-CAP") && l.includes("waited"));
    expect(waited.length).toBe(3);
  }, 20_000);

  test("C2 (AC b): a slot past the bound is answered at once with the labelled 529 — never a quota", async () => {
    // 120 rpm = 500 ms per slot, bound 700 ms: three near-simultaneous arrivals
    // take slots at +0, +500 (admitted) and +1000 (bound, since 1000 > 700).
    await start(capEnv("sonnet:s1-ep@fake-s1:120:700"));
    const responses = await withTimeout(
      Promise.all([post(), post(), post()]),
      10_000,
      "the burst never settled"
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 529]);
    expect(calls.s1).toBe(2); // the refused request never reaches the upstream

    const refused = responses.find((r) => r.status === 529)!;
    expect(refused.headers.get("x-claudish-last-cap")).toContain("rpm=120");
    expect(refused.headers.get("x-claudish-last-cap")).toContain("bound=700ms");
    expect(refused.headers.get("Retry-After")).toBe("5");
    const text = await refused.text();
    const parsed = JSON.parse(text);
    expect(parsed.error.type).toBe("overloaded_error");
    expect(parsed.error.message).toContain("throughput-capped at 120 req/min");
    expect(parsed.error.message).toContain("#1505");
    // THE load-bearing assertion: a 529 must never read as a provider wall — no
    // wall armed, no step benched, no bucket keyed on our own throttle.
    expect(isQuotaExhaustion(529, text)).toBe(false);
    expect(isQuotaExhaustion(529, parsed.error.message)).toBe(false);

    // The refusal is announced with its numbers, and writes no failure state.
    expect(
      printed.some((l) => l.includes("[Failover] LAST-CAP") && l.includes("answering 529"))
    ).toBe(true);
  }, 20_000);

  test("C3 (AC c-d): differential — unset is inert, armed spaces; routing is byte-identical", async () => {
    // ONE live process for both halves (the cap is a per-request read): the
    // only thing that changes between them is the knob itself, so the
    // differential cannot hide behind a restart.
    //
    // (1) UNSET: three sequential requests, no knob anywhere.
    await start(capEnv(undefined));
    const texts: string[] = [];
    const headers: Record<string, string | null> = {};
    for (let i = 0; i < 3; i++) {
      const r = await post();
      expect(r.status).toBe(200);
      headers[`served${i}`] = r.headers.get("x-claudish-served-model");
      headers[`cap${i}`] = r.headers.get("x-claudish-last-cap");
      texts.push(messageText(await r.json()));
    }
    expect(calls.s1).toBe(3);
    // "Unset is inert" is pinned by what the gate DID, never by a clock (#2026):
    // the old wall-clock bounds (gaps < 150 ms, elapsed < 1500 ms) went red on a
    // CI runner that stalled between two arrivals (265 ms measured), while
    // staying green tells nothing a stall cannot fake. Nothing about the cap
    // reached the wire or the log, and no reservation exists for the step — the
    // gate took no branch at all. The armed half below is the positive control.
    expect([headers.cap0, headers.cap1, headers.cap2]).toEqual([null, null, null]);
    expect(lastCapStateForTests("sonnet", "s1-ep@fake-s1")).toBeUndefined();
    expect(printed.filter((l) => l.includes("LAST-CAP"))).toEqual([]);
    // The served-model header is present and identical in both halves (compared
    // below) — the differential is about pacing, never about routing.
    expect(headers.served0).toBeTruthy();

    // (2) ARMED with the same cascade: the same burst now runs at 150 rpm.
    resetFailoverForTests(capEnv("sonnet:s1-ep@fake-s1:150:5000"));
    hits.s1 = [];
    // Per arrival from the armed half's own start (#2026), same reasoning as C1:
    // 150 rpm = 400 ms per slot, so arrival k ≥ armedStart + k·400 − 150.
    const armedStart = performance.now();
    const armedTexts: string[] = [];
    const armedHeaders: Record<string, string | null> = {};
    for (let i = 0; i < 3; i++) {
      const r = await post();
      expect(r.status).toBe(200);
      armedHeaders[`served${i}`] = r.headers.get("x-claudish-served-model");
      armedHeaders[`cap${i}`] = r.headers.get("x-claudish-last-cap");
      armedTexts.push(messageText(await r.json()));
    }
    expect(armedHeaders.served0).toBe(headers.served0);
    expect([armedHeaders.cap0, armedHeaders.cap1, armedHeaders.cap2]).toEqual([null, null, null]);
    // The positive half of the instrument: same burst, now spaced. Without this
    // the zero in (1) would be blind. A stall between two arrivals only pushes
    // that arrival's own offset later — it can never drop below its slot.
    expect(hits.s1.length).toBe(3);
    const armedArrivals = [...hits.s1].sort((a, b) => a - b);
    for (let k = 0; k < armedArrivals.length; k++) {
      expect(armedArrivals[k] - armedStart).toBeGreaterThanOrEqual(k * 400 - 150);
    }
    expect(
      printed.filter((l) => l.includes("[Failover] LAST-CAP") && l.includes("waited")).length
    ).toBe(2);
    // The answer itself is unchanged: the cap moves the clock, never the text.
    expect(armedTexts).toEqual(texts);
  }, 25_000);

  test("C4: a cap naming a NON-last step is refused at load, loudly, and injects nothing", async () => {
    // Two steps; the cap names step 0 (there is a successor, so the cap has
    // nothing to hold — the wait semantics only make sense on the last step).
    await start({
      CLAUDISH_FAILOVER_SONNET: "s0-ep@fake-s0>s1-ep@fake-s1",
      CLAUDISH_FAILOVER_SONNET_LABEL: "Local engine>Role tail",
      CLAUDISH_FAILOVER_SONNET_DIRECTION: "degraded>improved",
      CLAUDISH_FAILOVER_ACTIVE: "sonnet",
      CLAUDISH_FAILOVER_LAST_CAP: "sonnet:s0-ep@fake-s0:600:1000",
    });
    const warnings = printed.filter(
      (l) => l.includes("[Failover] LAST-CAP") && l.includes("ignored")
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("only the LAST step can be capped");
    expect(warnings[0]).toContain("'s0-ep@fake-s0' is step 0 of 2");

    // The proxy still serves — a refused placement is an operator event, never
    // a boot failure — and step 0 serves exactly as it would uncapped.
    const r = await post();
    expect(r.status).toBe(200);
    expect(calls.s0).toBe(1);
    expect(calls.s1).toBe(0);
    expect(r.headers.get("x-claudish-last-cap")).toBeNull();
    // No reservation was ever taken for the refused step, and no runtime marker
    // was printed: the entry is inert, not merely ineffective.
    expect(lastCapStateForTests("sonnet", "s0-ep@fake-s0")).toBeUndefined();
    expect(printed.filter((l) => l.includes("answered") || l.includes("waited"))).toEqual([]);
    const health = await nativeFetch(`http://127.0.0.1:${proxy!.port}/health`);
    expect(health.status).toBe(200);
  }, 20_000);

  // GATED, never deleted: on a runtime that does not surface the departure the
  // wait cannot observe it, so the test could only time out — one NAMED skip
  // with its [ENV-GATE] manifest (reason + activation), not a red.
  envDescribe(
    {
      id: C5_GATE_ID,
      // gateActive: only a MEASURED absence ("undetected") skips the class; an
      // instrument error ("error:*") runs it, so a broken probe can never hide a red.
      active: gateActive(CLIENT_GONE_CAPABILITY),
      reason: `this runtime does not surface a stream:false client's departure before the first write — the probe answers "${CLIENT_GONE_CAPABILITY}" on ${CLIENT_GONE_RUNTIME} (@hono/node-server, the proxy's adapter): the request signal never aborts, so the cap's wait never learns that the client left`,
      activation:
        "a runtime whose departure IS visible before the first write on this adapter (measured: bun >= 1.4 — 1.4.0 win32; CI pins 1.4.0) — or an adapter fix that surfaces the departure without that signal",
    },
    `C5 — a client that leaves during the cap's wait [${CLIENT_GONE_RUNTIME}: the pre-write departure is ${CLIENT_GONE_CAPABILITY}]`
  )((gated) => {
    gated(
      C5_TITLE,
      async () => {
        // 150 rpm = one slot every 400 ms; the bound is generous so the second
        // arrival necessarily WAITS instead of being refused.
        await start(capEnv("sonnet:s1-ep@fake-s1:150:5000"));
        // First arrival takes slot 0 and is served at once.
        const first = await post();
        expect(first.status).toBe(200);
        expect(calls.s1).toBe(1);
        const afterFirst = lastCapStateForTests("sonnet", "s1-ep@fake-s1");
        expect(afterFirst).toBeDefined();

        // Second arrival over a real socket: it is inside the wait, no upstream
        // call yet. Then the client hangs up (the measured #1209 technique).
        const sock = await openPost(proxy!.port);
        await sleep(120);
        expect(calls.s1).toBe(1); // still waiting — nothing was paid to the step
        sock.destroy();

        // The departure ends the wait and RELEASES the reservation: the step's next
        // free slot falls back to the slot this request had taken (not to its end).
        await waitFor(
          () => printed.some((l) => l.includes("client left") && l.includes("#1505")),
          5000,
          "the wait never observed the departure"
        );
        const afterAbort = lastCapStateForTests("sonnet", "s1-ep@fake-s1")!;
        expect(afterAbort.nextFreeAt).toBeLessThanOrEqual(afterFirst!.nextFreeAt + 50);
        expect(calls.s1).toBe(1); // the departed client issued NO upstream call

        // A later arrival is served normally: the released slot is not a hole.
        const next = await post();
        expect(next.status).toBe(200);
        expect(calls.s1).toBe(2);
      },
      20_000
    );
  });

  test("C6 (AC f): the kill switch is read per request — flip it live, the next burst pays no wait", async () => {
    await start(capEnv("sonnet:s1-ep@fake-s1:150:5000"));
    const first = await post();
    expect(first.status).toBe(200);
    expect(calls.s1).toBe(1);
    const beforeFlip = lastCapStateForTests("sonnet", "s1-ep@fake-s1")!.nextFreeAt;

    // Arm → disarm on the LIVE process (`readLastStepCap` re-reads the value).
    process.env.CLAUDISH_FAILOVER_LAST_CAP = "0";
    const t0 = performance.now();
    const burst = await Promise.all([post(), post(), post()]);
    const elapsed = performance.now() - t0;
    expect(burst.map((r) => r.status)).toEqual([200, 200, 200]);
    // Unpaced: three requests that would have taken slots at +0/+400/+800 ms all
    // land at once (500 ms is far below the 1200 ms the cap would cost).
    expect(elapsed).toBeLessThan(1500);
    expect(calls.s1).toBe(4);
    // Stronger than timing: the gate was never entered, so no reservation was
    // taken — the step's next free slot is exactly where the first request left it.
    expect(lastCapStateForTests("sonnet", "s1-ep@fake-s1")!.nextFreeAt).toBe(beforeFlip);
    expect(
      printed.filter((l) => l.includes("[Failover] LAST-CAP") && l.includes("waited"))
    ).toEqual([]);
  }, 20_000);

  test("C7 (#1239): a liveness probe is served UNCAPPED — no slot, no bound 529", async () => {
    // 60 rpm = one slot per second: three capped arrivals would take slots at
    // +0 / +1000 / +2000 ms. The probes must land at once.
    await start(capEnv("sonnet:s1-ep@fake-s1:60:5000"));
    const t0 = performance.now();
    const burst = await Promise.all([
      post({ probe: true }),
      post({ probe: true }),
      post({ probe: true }),
    ]);
    const elapsed = performance.now() - t0;
    expect(burst.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls.s1).toBe(3);
    expect(elapsed).toBeLessThan(1500); // the cap would have cost >= 2000 ms
    expect(gapsOf(hits.s1).every((g) => g < 500)).toBe(true);
    // Stronger than timing: the probes never entered the pacer, so no state
    // exists for the step at all.
    expect(lastCapStateForTests("sonnet", "s1-ep@fake-s1")).toBeUndefined();
    expect(printed.filter((l) => l.includes("skipped — liveness probe")).length).toBe(3);
    expect(
      printed.filter((l) => l.includes("[Failover] LAST-CAP") && l.includes("waited"))
    ).toEqual([]);

    // The control: a NON-probe arrival in the same minute does take a slot,
    // and the arrival after it pays the interval.
    const armed = await post();
    expect(armed.status).toBe(200);
    expect(calls.s1).toBe(4);
    expect(lastCapStateForTests("sonnet", "s1-ep@fake-s1")).toBeDefined();
    const t1 = performance.now();
    await post();
    expect(performance.now() - t1).toBeGreaterThanOrEqual(800);
    expect(calls.s1).toBe(5);
  }, 20_000);

  test("C8 (never-hang): the first-event watchdog confines a stalled upstream AFTER a cap wait — the wait is outside its window", async () => {
    process.env.CLAUDISH_FIRST_EVENT_TIMEOUT_MS = "400";
    // 60 rpm = one slot per second.
    await start(capEnv("sonnet:s1-ep@fake-s1:60:5000"));
    const first = await post(); // slot 0, on the healthy stub
    expect(first.status).toBe(200);
    // The next arrival waits ~1000 ms for its slot; once served, its upstream
    // is pings-only: admitted with 200, no useful event.
    stallS1 = true;
    const t0 = performance.now();
    const second = await post();
    const elapsed = performance.now() - t0;
    const text = messageText(await second.json());

    // The wait was paid BEFORE the upstream call (the stub's own hit times).
    expect(calls.s1).toBe(2);
    expect(hits.s1[1] - hits.s1[0]).toBeGreaterThanOrEqual(800);
    // The watchdog is armed with the upstream RESPONSE, never with the
    // request: its 400 ms window ran in full after the wait — ~1400 ms in
    // all. Had the window started at arrival, the stream would have been
    // confined at ~400 ms, before the upstream was ever called.
    expect(elapsed).toBeGreaterThanOrEqual(1200);
    expect(elapsed).toBeLessThan(3500); // bounded: no hang on either side
    // And the confined stream ends in the labelled turn, not in a cut stream.
    expect(second.status).toBe(200);
    expect(text).toContain("The model returned an empty response");
    expect(isQuotaExhaustion(200, text)).toBe(false);
    expect(second.headers.get("x-claudish-last-cap")).toBeNull();
    expect(
      printed.filter((l) => l.includes("[Failover] LAST-CAP") && l.includes("waited")).length
    ).toBe(1);
  }, 20_000);

  test("C9 (#1535): a BOUND refusal releases its slot — the next arrival is not charged for it", async () => {
    // 120 rpm = one slot every 500 ms, and a bound of 0 makes every request that
    // would have to wait a refusal at once — the measurement needs no waiting.
    await start(capEnv("sonnet:s1-ep@fake-s1:120:0"));
    const first = await post();
    expect(first.status).toBe(200);
    expect(calls.s1).toBe(1);
    const afterFirst = lastCapStateForTests("sonnet", "s1-ep@fake-s1")!;

    // Second arrival: its slot lies 500 ms out, past the 0 ms bound ⇒ refused
    // with the labelled 529, and its reservation given back.
    const refused = await post();
    expect(refused.status).toBe(529);
    expect(calls.s1).toBe(1); // a refusal pays nothing upstream
    const afterRefusal = lastCapStateForTests("sonnet", "s1-ep@fake-s1")!;
    // RELEASED, not leaked: the step's next free slot is the one the refused
    // arrival had taken (≈ afterFirst), never its END (≈ afterFirst + 500).
    expect(afterRefusal.nextFreeAt).toBeLessThanOrEqual(afterFirst.nextFreeAt + 50);

    // The proof that matters to the next client: once the step's real interval
    // has elapsed, a new arrival is SERVED. A leaked reservation would still
    // answer 529 here — its slot would sit ~400 ms further out.
    await sleep(600);
    const next = await post();
    expect(next.status).toBe(200);
    expect(calls.s1).toBe(2);
  }, 20_000);
});

// The gate is LOUD by construction: a skipped C5 is named, with its reason and
// its activation condition, in the file's [ENV-GATE] manifest. What a manifest
// cannot vouch for is pinned here, on every runtime: the gated class IS
// registered under its one title (a top-level await must not lose it — #1676),
// and its `active` is the measured probe, never a constant.
test("the gated C5 class registers its one test on the measurement — a top-level await must not lose it (#1676)", () => {
  const registry = (
    globalThis as typeof globalThis & {
      __claudishEnvGate?: Array<{ cls: { id: string; active: boolean }; testNames: string[] }>;
    }
  ).__claudishEnvGate;
  const entry = registry?.find((e) => e.cls.id === C5_GATE_ID);
  expect(entry?.testNames).toEqual([C5_TITLE]);
  expect(entry?.cls.active).toBe(gateActive(CLIENT_GONE_CAPABILITY));
});

// The rule itself, pinned on its three cases: only a MEASURED absence skips a
// gated class. A probe error is not a licence to skip — the class must run, so
// a broken instrument can never turn a red into a silent skip (review 27/12).
test("gateActive: only a measured 'undetected' skips a gated class — an error runs it", () => {
  expect(gateActive("detected")).toBe(true);
  expect(gateActive("undetected")).toBe(false);
  expect(gateActive("error:x")).toBe(true);
});

// ---- the module: shape, placement, per-request read --------------------------

describe("#1505 — parseLastStepCaps / readLastStepCap", () => {
  const lookup: CapLookup = {
    roles: ["opus", "sonnet", "haiku", "fable"],
    stepsOf: (role) =>
      role === "sonnet"
        ? [{ target: "s0-ep@fake-s0" }, { target: "s1-ep@fake-s1" }]
        : role === "haiku"
          ? [{ target: "s0-ep@fake-s0" }, { target: "ollama@llama3.2:3" }]
          : role === "opus"
            ? [{ target: "fable", roleRef: "fable" }] // production shape: a role step
            : undefined,
  };

  test("empty and the kill-switch literals", () => {
    expect(parseLastStepCaps(undefined, lookup)).toEqual({
      caps: new Map(),
      warnings: [],
      disarmed: false,
    });
    expect(parseLastStepCaps("   ", lookup).caps.size).toBe(0);
    for (const raw of ["0", "none", "OFF", " off "]) {
      const parsed = parseLastStepCaps(raw, lookup);
      expect(parsed.disarmed).toBe(true);
      expect(parsed.caps.size).toBe(0);
    }
  });

  test("a well-formed entry: rate → interval, bound kept", () => {
    const parsed = parseLastStepCaps("sonnet:s1-ep@fake-s1:120:30000", lookup);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.caps.get("sonnet")).toEqual({
      role: "sonnet",
      target: "s1-ep@fake-s1",
      rpm: 120,
      intervalMs: 500,
      maxWaitMs: 30000,
    });
  });

  test("a colon-bearing step target survives (positional split from the END)", () => {
    const parsed = parseLastStepCaps("haiku:ollama@llama3.2:3:12:30000", lookup);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.caps.get("haiku")?.target).toBe("ollama@llama3.2:3");
    expect(parsed.caps.get("haiku")?.rpm).toBe(12);
  });

  test("role and target match case-insensitively", () => {
    const parsed = parseLastStepCaps("SONNET:S1-EP@FAKE-S1:60:1000", lookup);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.caps.get("sonnet")?.target).toBe("S1-EP@FAKE-S1");
  });

  test("a non-last placement is refused with the position in the message", () => {
    const parsed = parseLastStepCaps("sonnet:s0-ep@fake-s0:60:1000", lookup);
    expect(parsed.caps.size).toBe(0);
    expect(parsed.warnings.length).toBe(1);
    expect(parsed.warnings[0]).toContain("'s0-ep@fake-s0' is step 0 of 2");
    expect(parsed.warnings[0]).toContain("only the LAST step can be capped");
  });

  test("an unmatched target, an unknown role, a role without a cascade — refused, never fatal", () => {
    const unmatched = parseLastStepCaps("sonnet:nope@x:60:1000", lookup);
    expect(unmatched.warnings[0]).toContain("no cascade step matches 'nope@x'");
    expect(unmatched.warnings[0]).toContain("declared steps: s0-ep@fake-s0 > s1-ep@fake-s1");

    const role = parseLastStepCaps("gpt:s1:60:1000", lookup);
    expect(role.warnings[0]).toContain("unknown role 'gpt'");
    expect(role.warnings[0]).toContain("known: opus/sonnet/haiku/fable");

    const noCascade = parseLastStepCaps("fable:f@x:60:1000", lookup);
    expect(noCascade.warnings[0]).toContain("no cascade configured");
  });

  test("a delegation last step is refused — its concrete is resolved per request", () => {
    const parsed = parseLastStepCaps("opus:fable:60:1000", lookup);
    expect(parsed.caps.size).toBe(0);
    expect(parsed.warnings[0]).toContain("the last step is a delegation (role:fable)");
    // Same refusal for a structural caller that hands over only the raw
    // `role:` target (no `roleRef` field) — the module decides on either signal.
    const structural: CapLookup = {
      roles: ["opus"],
      stepsOf: () => [{ target: "role:fable" }],
    };
    const prefixed = parseLastStepCaps("opus:role:fable:60:1000", structural);
    expect(prefixed.caps.size).toBe(0);
    expect(prefixed.warnings[0]).toContain("delegation (role:fable)");
  });

  test("numbers are validated, the bound is clamped, malformed entries are identified", () => {
    expect(parseLastStepCaps("sonnet:s1-ep@fake-s1:0:1000", lookup).warnings[0]).toContain(
      "requests-per-minute count"
    );
    expect(parseLastStepCaps("sonnet:s1-ep@fake-s1:abc:1000", lookup).warnings[0]).toContain(
      "requests-per-minute count"
    );
    expect(parseLastStepCaps("sonnet:s1-ep@fake-s1:60:x", lookup).warnings[0]).toContain(
      "wait bound in ms"
    );
    expect(parseLastStepCaps("sonnet:s1-ep@fake-s1:60", lookup).warnings[0]).toContain(
      "want '<role>:<stepTarget>:<rpm>:<maxWaitMs>'"
    );
    const clamped = parseLastStepCaps("sonnet:s1-ep@fake-s1:60:900000", lookup);
    expect(clamped.caps.get("sonnet")?.maxWaitMs).toBe(600_000);
    expect(clamped.warnings[0]).toContain("clamped to 600000ms");
  });

  // #1535: the clamp is not the only fact a bound can contradict. The relay
  // abandons a forward after FORWARD_HEADERS_TIMEOUT_MS = 360 000 ms and replays
  // it locally, so a hold above 300 000 ms leaves too little room under that
  // deadline once cascade time is spent — warned at LOAD, never clamped.
  test("a bound above the relay's forward budget is warned, never clamped (#1535)", () => {
    const warned = parseLastStepCaps("sonnet:s1-ep@fake-s1:60:400000", lookup);
    expect(warned.caps.get("sonnet")?.maxWaitMs).toBe(400_000); // NOT clamped
    const relayLine = warned.warnings.filter((w) => w.includes("360000ms"));
    expect(relayLine.length).toBe(1);
    expect(relayLine[0]).toContain("#1535");
    expect(warned.warnings.some((w) => w.includes("clamped"))).toBe(false); // a distinct fact

    // At the threshold itself: silent.
    expect(parseLastStepCaps("sonnet:s1-ep@fake-s1:60:300000", lookup).warnings).toEqual([]);
    // Past the ceiling BOTH facts are said — the clamp does not absorb the warning.
    const both = parseLastStepCaps("sonnet:s1-ep@fake-s1:60:700000", lookup);
    expect(both.warnings.some((w) => w.includes("clamped to 600000ms"))).toBe(true);
    expect(both.warnings.some((w) => w.includes("360000ms"))).toBe(true);
  });

  test("a duplicate role keeps the LAST entry and says so", () => {
    const parsed = parseLastStepCaps(
      "sonnet:s1-ep@fake-s1:60:1000,sonnet:s1-ep@fake-s1:30:2000",
      lookup
    );
    expect(parsed.caps.get("sonnet")?.rpm).toBe(30);
    expect(parsed.caps.get("sonnet")?.maxWaitMs).toBe(2000);
    expect(parsed.warnings[0]).toContain("duplicate entry");
  });

  test("readLastStepCap: only the last step, only the named target, kill switch read per call", () => {
    initLastStepRateCap(
      { CLAUDISH_FAILOVER_LAST_CAP: "sonnet:s1-ep@fake-s1:60:1000" } as NodeJS.ProcessEnv,
      lookup
    );
    const disarmedEnv = { CLAUDISH_FAILOVER_LAST_CAP: "0" } as NodeJS.ProcessEnv;
    expect(readLastStepCap("sonnet", "s1-ep@fake-s1", 1, 2)).not.toBeNull();
    expect(readLastStepCap("sonnet", "S1-EP@FAKE-S1", 1, 2)).not.toBeNull(); // case-blind
    expect(readLastStepCap("sonnet", "s1-ep@fake-s1", 0, 2)).toBeNull(); // not the last step
    expect(readLastStepCap("sonnet", "s0-ep@fake-s0", 1, 2)).toBeNull(); // another step
    expect(readLastStepCap("haiku", "s1-ep@fake-s1", 1, 2)).toBeNull(); // another role
    expect(readLastStepCap("sonnet", undefined, 1, 2)).toBeNull(); // unknown concrete
    // The switch is a per-call read of the raw value: same live state, one
    // call disarmed and the next armed.
    expect(readLastStepCap("sonnet", "s1-ep@fake-s1", 1, 2, disarmedEnv)).toBeNull();
    expect(
      readLastStepCap("sonnet", "s1-ep@fake-s1", 1, 2, {} as NodeJS.ProcessEnv)
    ).not.toBeNull();
  });
});
