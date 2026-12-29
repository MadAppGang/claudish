/**
 * #2076 — the relay and the hub's shutdown refusal.
 *
 * The hub's admission gate (fork/server/shutdown-refusal.ts) answers a request
 * received after its stop signal with a plain 503: no `x-claudish-upstream-error`
 * marker (#1213), no `x-claudish-drain-freeze` header (#318), a short labelled
 * body. What a relay does with it is decided entirely by relay.ts — this file
 * PINS that decision rather than adding any relay code:
 *
 *   - the 503 is unmarked, so the relay reads it as a hub failure: `markFail` +
 *     `logFallthrough` + one local replay of that request (the same path any
 *     unmarked 5xx takes — and what the issue's acceptance asks: "the hub's 503
 *     falls through and is served locally");
 *   - THREE of them flip the relay AUTONOMOUS — the ordinary #1526 counter, no
 *     new rule;
 *   - the flip is not a latch: the ordinary recovery (3 OK heartbeats + the
 *     60 s cooldown + a deep probe that ends on message_stop) brings the relay
 *     back to NOMINAL — so one hub restart does not leave a seat stuck off-hub.
 *
 * The issue's stop condition reads exactly this: "If a relay counts this 503
 * against the hub in a way that keeps it AUTONOMOUS after one restart (3
 * failures, #1526), stop and comment with the count." The count is pinned in U2
 * (the third refusal flips) and the release in U3 (a healthy hub gets it back).
 *
 * Parts:
 *   U1  one refusal: null (local replay), counter 1/3, still NOMINAL, one line
 *       naming the count; a 5xx is never retried by the relay (one forward);
 *   U2  three refusals: the third flips AUTONOMOUS, the mode snapshot says why
 *       (`forward-http-503`);
 *   U3  after the flip, a healthy hub: OK heartbeats inside the cooldown do
 *       NOT flip back (no probe sent), past it one tick does — NOMINAL again;
 *   U4  CONTROL: the same 503 carrying the #1213 marker is passed through with
 *       the counter untouched — the header is the deciding bit, and the #2076
 *       refusal deliberately does not set it;
 *   R1  a real sidecar in front of a real hub (node:http) that answers the
 *       refusal: the client gets the LOCAL answer, the hub was asked once;
 *   R2  CONTROL: the same hub answering a normal SSE is relayed — R1 is not a
 *       sidecar that always serves locally.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "../../proxy-server.js";
import {
  getRelayModeSnapshot,
  setRelayModeSnapshot,
} from "../../handlers/shared/relay-mode-snapshot.js";
import { createRelayState, forwardToUpstream, proberTick, type RelayState } from "./relay.js";
import { buildShutdownRefusal, SHUTDOWN_REFUSAL_LABEL } from "./shutdown-refusal.js";
import { sandboxedHomePath } from "../../test-support/sandboxed-home-path.js";
import { installStubFetch } from "../../test-support/stub-fetch.js";
import type { ProxyServer } from "../../types.js";

const realFetch = globalThis.fetch;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Unset one env name: the computed delete is the form biome's noDelete allows. */
function unsetEnv(key: string): void {
  delete process.env[key];
}

// ── unit: forwardToUpstream, proberTick — the relay's own decision ─────────────

/** Minimal Hono Context stub for forwardToUpstream (needs req.raw.headers). */
function mockForwardContext(inboundHeaders: Record<string, string> = {}): any {
  return {
    req: { raw: { headers: new Headers(inboundHeaders) } },
    body: (stream: any, init?: any) =>
      new Response(stream, {
        status: 200,
        headers: init?.headers ?? { "content-type": "text/event-stream" },
      }),
  };
}

/** What the deep probe accepts as NOMINAL: an Anthropic SSE ending on message_stop. */
function probeOkStream(): Response {
  return new Response(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_probe","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

/** A hub /health that is NOT this process (any other instanceId ⇒ not a self-loop). */
function healthOk(): Response {
  return new Response(
    JSON.stringify({ status: "ok", instanceId: "22222222-2222-4222-8222-222222222222" }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    }
  );
}

let urls: string[] = [];
let hubAnswer: (url: string) => Response | Promise<Response> = () => buildShutdownRefusal();

function relayState(): RelayState {
  return createRelayState({ upstream: "http://hub:3000" });
}

const ASK = {
  model: "m",
  max_tokens: 16,
  stream: true,
  messages: [{ role: "user", content: "hi" }],
};

describe("#2076 — the relay counts the hub's unmarked 503 and falls through", () => {
  beforeEach(() => {
    urls = [];
    hubAnswer = () => buildShutdownRefusal();
    globalThis.fetch = (async (url: any) => {
      urls.push(String(url));
      return hubAnswer(String(url));
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    // #1697 — `createRelayState` publishes {mode:"nominal"} into the process-wide
    // mailbox; the bun process is shared across files.
    setRelayModeSnapshot(null);
  });

  test("U1: one refusal — null (local replay), 1/3, still NOMINAL, one forward, one line naming the count", async () => {
    const lines: string[] = [];
    const realConsoleLog = console.log;
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const state = relayState();
    let r: Response | null = null;
    try {
      r = await forwardToUpstream(mockForwardContext({}), ASK, state);
    } finally {
      console.log = realConsoleLog;
    }
    expect(r).toBeNull(); // the caller serves this request locally
    expect(urls).toEqual(["http://hub:3000/v1/messages"]); // an HTTP 5xx is never retried by the relay
    expect(state.consecutiveFail).toBe(1);
    expect(state.alive).toBe(true); // 1 of 3 (#1526): the relay stays NOMINAL
    expect(getRelayModeSnapshot()?.mode).toBe("nominal");
    const counted = lines.filter((l) => l.includes("before AUTONOMOUS]"));
    expect(counted).toHaveLength(1);
    expect(counted[0]).toContain(
      "[Relay] forward failed (hub HTTP 503) → this request served LOCALLY [1/3 before AUTONOMOUS]"
    );
  });

  test("U2: three refusals — the third flips the relay AUTONOMOUS; the mode snapshot says why (forward-http-503)", async () => {
    const lines: string[] = [];
    const realConsoleLog = console.log;
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const state = relayState();
    try {
      await forwardToUpstream(mockForwardContext({}), ASK, state);
      await forwardToUpstream(mockForwardContext({}), ASK, state);
      expect(state.alive).toBe(true); // two are not three (#1526)
      await forwardToUpstream(mockForwardContext({}), ASK, state);
    } finally {
      console.log = realConsoleLog;
    }
    expect(state.consecutiveFail).toBe(3);
    expect(state.alive).toBe(false);
    expect(getRelayModeSnapshot()).toEqual({ mode: "autonomous", downTrigger: "forward-http-503" });
    const counted = lines.filter((l) => l.includes("before AUTONOMOUS]"));
    expect(counted.map((l) => /\[(\d\/3) before AUTONOMOUS\]/.exec(l)?.[1])).toEqual([
      "1/3",
      "2/3",
      "3/3",
    ]);
    const flip = lines.filter((l) =>
      l.includes("DOWN after 3 failure(s) (forward-http-503) → AUTONOMOUS")
    );
    expect(flip).toHaveLength(1);
  });

  test("U3: the flip is not a latch — a healthy hub gets the relay back to NOMINAL on the ordinary recovery", async () => {
    const lines: string[] = [];
    const realConsoleLog = console.log;
    console.log = ((m: unknown) => {
      lines.push(String(m));
    }) as typeof console.log;
    const state = relayState();
    try {
      // Flip it the way the refusal does — three forwards.
      await forwardToUpstream(mockForwardContext({}), ASK, state);
      await forwardToUpstream(mockForwardContext({}), ASK, state);
      await forwardToUpstream(mockForwardContext({}), ASK, state);
      expect(state.alive).toBe(false);

      // The hub is healthy again: /health answers, the deep probe would answer.
      hubAnswer = (url) => (url.endsWith("/health") ? healthOk() : probeOkStream());
      urls = [];
      await proberTick(state); // OK 1/3
      await proberTick(state); // OK 2/3
      await proberTick(state); // OK 3/3 — but the 60 s cooldown since the flip is not over
      expect(state.alive).toBe(false);
      expect(urls.every((u) => u === "http://hub:3000/health")).toBe(true); // no probe sent inside the cooldown

      state.lastFlipAt -= 61_000; // the cooldown is long past (no wall-clock wait)
      await proberTick(state); // the next OK tick reaches the deep probe → NOMINAL
    } finally {
      console.log = realConsoleLog;
    }
    expect(state.alive).toBe(true);
    expect(state.consecutiveFail).toBe(0);
    expect(getRelayModeSnapshot()).toEqual({ mode: "nominal", downTrigger: "" });
    // The ordinary recovery path spoke — 3 heartbeats then one probe, all on the hub.
    expect(urls.filter((u) => u === "http://hub:3000/health")).toHaveLength(4);
    expect(urls.filter((u) => u === "http://hub:3000/v1/messages")).toHaveLength(1);
    expect(lines.some((l) => l.includes("healthy again → NOMINAL (relay resumed)"))).toBe(true);
  });

  test("U4: CONTROL — the same 503 carrying the #1213 marker is passed through, counter untouched", async () => {
    hubAnswer = () => {
      const r = buildShutdownRefusal();
      r.headers.set("x-claudish-upstream-error", "1");
      return r;
    };
    const state = relayState();
    const r = await forwardToUpstream(mockForwardContext({}), { ...ASK, stream: false }, state);
    expect(r).not.toBeNull(); // passed to the client, never replayed locally
    expect(r!.status).toBe(503);
    expect(await r!.text()).toContain(SHUTDOWN_REFUSAL_LABEL);
    expect(state.consecutiveFail).toBe(0);
    expect(state.alive).toBe(true);
    expect(urls).toHaveLength(1);
  });

  test("U5: the refusal builder really sets neither marker the relay discriminates on", () => {
    // The unit pin behind U1/U4: the wire shape #2076 ships is the one U1 relies on.
    const r = buildShutdownRefusal();
    expect(r.status).toBe(503);
    expect(r.headers.get("x-claudish-upstream-error")).toBeNull();
    expect(r.headers.get("x-claudish-drain-freeze")).toBeNull();
  });
});

// ── route: a real sidecar in front of a real hub ───────────────────────────────

const PROXY_KEY = "fake-cluster-key-2076-relay";
const OPUS = "claude-opus-5-5";
const HUB_INSTANCE = "22222222-2222-4222-8222-222222222222";

const SANDBOX_ENV_KEYS = [
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_CAPTURE_HOST_DIR",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_NO_ANTHROPIC",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
];
const savedEnv: Record<string, string | undefined> = {};

const REAL_CONFIG_PATH = sandboxedHomePath(join(homedir(), ".claudish", "config.json"));
const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "claudish-2076-relay-"));
const SCRATCH_CONFIG_PATH = join(SCRATCH_DIR, "config.json");
const realConfigBefore = existsSync(REAL_CONFIG_PATH)
  ? readFileSync(REAL_CONFIG_PATH, "utf-8")
  : null;
const previousConfigPath = process.env.CLAUDISH_CONFIG_PATH;

let sidecar: ProxyServer | null = null;
let hub: Server | null = null;
let restoreFetch: (() => void) | null = null;
let hit = 0;
/** "refuse" = the hub is inside its #2076 stop grace; "serve" = a healthy hub. */
let hubScript: "refuse" | "serve" = "refuse";

async function hubRespond(res: ServerResponse): Promise<void> {
  if (hubScript === "refuse") {
    const r = buildShutdownRefusal();
    const body = await r.text();
    const headers: Record<string, string> = { "content-length": String(Buffer.byteLength(body)) };
    r.headers.forEach((value, name) => {
      if (name !== "content-length") headers[name] = value;
    });
    res.writeHead(r.status, headers);
    res.end(body);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_hub_2076","type":"message","role":"assistant","model":"claude-opus-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  );
}

async function startHub(): Promise<string> {
  hub = createServer((req, res) => {
    const path = req.url ?? "";
    req.resume();
    if (path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", instanceId: HUB_INSTANCE }));
      return;
    }
    if (path.startsWith("/v1/messages")) {
      hit++;
      req.on("end", () => void hubRespond(res));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => hub!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
}

async function postSidecar(port: number): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: OPUS,
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "say hi" }],
    }),
  });
}

describe("#2076 — a real sidecar, a hub answering the refusal", () => {
  beforeEach(() => {
    hit = 0;
    hubScript = "refuse";
    for (const k of SANDBOX_ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.CLAUDISH_PROXY_KEY = PROXY_KEY;
    // #791 — a scratch config, never the real one: empty = no local fuel, the
    // worst case (the answer must still be a complete local one).
    process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
    writeFileSync(SCRATCH_CONFIG_PATH, JSON.stringify({}), "utf-8");
    // The sidecar's boot warms (catalog, pricing) are egress but not a subject
    // of this file: answered here so they never reach the real catalog host —
    // a route-test file is hermetic (test-support/catalog-network-guard.ts).
    // Loopback (the hub, the sidecar's own /health) still reaches the wire.
    restoreFetch = installStubFetch((req) => {
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(req.url)) return realFetch(req);
      return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
    });
  });

  afterEach(async () => {
    restoreFetch?.();
    restoreFetch = null;
    if (sidecar) {
      await sidecar.shutdown();
      sidecar = null;
    }
    if (hub) {
      await new Promise<void>((r) => hub!.close(() => r()));
      hub = null;
    }
    for (const k of SANDBOX_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    if (previousConfigPath === undefined) unsetEnv("CLAUDISH_CONFIG_PATH");
    else process.env.CLAUDISH_CONFIG_PATH = previousConfigPath;
  });

  afterAll(() => {
    const after = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
    expect(after).toBe(realConfigBefore);
    rmSync(SCRATCH_DIR, { recursive: true, force: true });
  });

  test("R1: the hub refuses (its shutdown 503) — the request is served LOCALLY, the hub was asked once", async () => {
    const upstream = await startHub();
    const state = createRelayState({ upstream, proxyKey: PROXY_KEY });
    sidecar = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      relay: state,
    });

    const res = await postSidecar(sidecar.port);
    const body = await res.text();
    // The hub WAS called (once) and the client did NOT get the hub's refusal:
    // the unmarked 503 fell through and the local pipeline answered instead.
    expect(hit).toBe(1);
    expect(body).not.toContain(SHUTDOWN_REFUSAL_LABEL);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(() => JSON.parse(body)).not.toThrow(); // a labelled local error, or a local message — never a torn socket
    // The local answer is a complete one: the same two legal shapes D1 pins.
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) expect(body).toContain("message_stop");
    else expect((JSON.parse(body) as { error?: { type?: string } })?.error?.type).toBeString();

    expect(state.alive).toBe(true); // one failure is not a flip
    const health: any = await (await fetch(`http://127.0.0.1:${sidecar.port}/health`)).json();
    expect(health.role).toBe("relay-nominal");
  }, 30_000);

  test("R2: CONTROL — the same hub answering normally is relayed (R1 is not a sidecar that always serves locally)", async () => {
    hubScript = "serve";
    const upstream = await startHub();
    const state = createRelayState({ upstream, proxyKey: PROXY_KEY });
    sidecar = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      relay: state,
    });

    const res = await postSidecar(sidecar.port);
    const body = await res.text();
    expect(body).toContain("msg_hub_2076"); // the HUB's answer, not a local one
    expect(hit).toBe(1);
    expect(state.alive).toBe(true);
    await sleep(10); // let any in-flight boot heartbeat land before reading the counter
    expect(state.consecutiveFail).toBe(0);
  }, 30_000);
});
