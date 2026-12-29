/**
 * #2076 — a request received after the stop signal is refused (503), not served.
 *
 * Measured 28/12 on the hub (drained recreate, stop signal at 20:03:04Z, old
 * process gone at 20:03:35Z): the listening socket closes at the signal, but
 * the connections already open went on carrying NEW requests for the whole
 * 30-second grace. Of the 18 requests received after the signal, 8 were served
 * and 10 were cut mid-answer when the process finally exited.
 *
 * THE RULE THIS FILE PINS, through a real socket on a real proxy: from the
 * first instruction of `shutdown()`, a request on an inference route is
 * answered with a plain 503 — `Retry-After: 5`, `Connection: close`, a short
 * labelled body — before any capture, any routing and any provider call. A
 * request already in flight completes under the same bound as before (#630).
 *
 * WHICH CONNECTIONS CAN STILL CARRY A REQUEST — measured 29/12 on two runtimes
 * (bun 1.3.14 win32, and bun 1.4.5 linux in `oven/bun:1.4-alpine`, the image
 * the fleet builds from; CI pins 1.4.0):
 *
 *   - an IDLE keep-alive connection dies at the signal: `closeIdleConnections()`
 *     runs there and nothing reaches the proxy afterwards. Not this file's
 *     subject — a request written on it gets a transport error on both runtimes.
 *   - a connection that is BUSY when the signal lands is not closed then; when
 *     its response completes inside the grace it stays open, and the next
 *     request on it is the one the hub used to serve. This is the relay's shape
 *     (it keeps its connections) and the shape every test below uses: R1, R2,
 *     /health, the capture and the switch. A request counted here is therefore
 *     one whose response headers have ALREADY LEFT before the signal (the test
 *     reads the first bytes off the socket first) — a busy response whose
 *     headers have not left says `Connection: close` instead (R3, point 4).
 *   - a request that arrives BEHIND a response still in flight (pipelined):
 *     bun 1.4 delivers it once that response ends — and the gate refuses it
 *     (R6); bun 1.3.14 destroys the connection outright, shutdown or not, so
 *     the request never reaches the proxy and the gate cannot be observed on
 *     that runtime. R6 is therefore GATED on a capability MEASURED at load
 *     (`[ENV-GATE]`: reason + activation, named, where it cannot run — never
 *     a red for a runtime gap, never a silent skip).
 *
 * Those shapes are why the gate sits in the server's `fetch`, the first thing
 * any of them reaches: whatever connection a request rides, it is refused
 * before Hono runs.
 *
 * Mutation proof (each run by hand, red where this file says):
 *   - check removed (the gate never refuses): R1 and R2 go red on the status of
 *     the post-signal answer (served, 200), R6 on the same status;
 *   - `x-claudish-upstream-error` added to the answer: R1, R2 and R4 go red on
 *     the header (and the relay file on its fall-through);
 *   - refusal placed after the capture: R5 goes red — a third `req-*.json`;
 *   - `Connection: close` marking loop removed (point 4): R3 goes red;
 *   - kill switch ignored: R7 goes red on the served answer;
 *   - count line not written: R1, R2, R4 and R5 go red on their last assertion.
 *
 * Harness: the real proxy in-process on an EPHEMERAL port (`createProxyServer(0)`
 * → `proxy.port`, so no port is claimed), `installStubFetch` for the upstream
 * (never `Bun.serve` — #593), a raw `net.Socket` client with its own HTTP/1.1
 * reader (a keep-alive connection is the object under test, so `fetch` and its
 * pool would hide it), the #791 scratch config (`CLAUDISH_CONFIG_PATH` — the
 * real `~/.claudish/config.json` is pinned byte-identical across the file), and
 * answers keyed on the request's own prompt text: the stub cannot race — a
 * response shape belongs to the prompt that asked for it, never to a variable
 * a later `write()` may have overwritten. A prompt with no registered shape
 * gets a fast answer that NAMES it ("fast answer for …"), so a stray label is
 * loud, never a silent green.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createProxyServer } from "./proxy-server.js";
import { clearRuntimeRegistry } from "./providers/runtime-providers.js";
import { isQuotaExhaustion } from "./fork/failover.js";
import { SHUTDOWN_REFUSAL_LABEL } from "./fork/server/shutdown-refusal.js";
import { envDescribe } from "./test-support/env-gate.js";
import { sandboxedHomePath } from "./test-support/sandboxed-home-path.js";
import { installStubFetch } from "./test-support/stub-fetch.js";
import type { ProxyServer } from "./types.js";

// ---- harness -----------------------------------------------------------------

/**
 * Never dialed: the fetch stub answers everything under it. Not loopback on
 * purpose — `isLoopback` in the stub is then the proxy's own self-calls only
 * (the sibling route suites use the same shape).
 */
const UPSTREAM_BASE = "http://upstream.test";
const ROLE_MAP = { sonnet: "slow-ep@fake-slow" } as const;
const MODEL = "claude-sonnet-5";

/** A grace long enough that every stream below completes well inside it. */
const GRACE_MS = 5_000;
const COUNT_LINE = "[Shutdown] refused-after-signal=";

// #791 — the scratch config, never the real one; pinned byte-identical below.
const REAL_CONFIG_PATH = sandboxedHomePath(join(homedir(), ".claudish", "config.json"));
const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "claudish-2076-refuse-"));
const SCRATCH_CONFIG_PATH = join(SCRATCH_DIR, "config.json");

// Every name that could route a request elsewhere or decide a pin here. A host
// shell carrying one of them must not decide this file.
const SANDBOXED_KEYS = [
  "CLAUDISH_PROXY_KEY",
  "CLAUDISH_PROXY_KEY_PREVIOUS",
  "CLAUDISH_RELAY_UPSTREAM",
  "CLAUDISH_CAPTURE_DIR",
  "CLAUDISH_CAPTURE_HOST_DIR",
  // The two subjects of this file.
  "CLAUDISH_SHUTDOWN_REFUSE",
  "CLAUDISH_SHUTDOWN_GRACE_MS",
] as const;
const savedEnv: Record<string, string | undefined> = {};

const realConfigBefore = existsSync(REAL_CONFIG_PATH)
  ? readFileSync(REAL_CONFIG_PATH, "utf-8")
  : null;
const previousConfigPath = process.env.CLAUDISH_CONFIG_PATH;
process.env.CLAUDISH_CONFIG_PATH = SCRATCH_CONFIG_PATH;
writeFileSync(
  SCRATCH_CONFIG_PATH,
  JSON.stringify({
    customEndpoints: {
      "slow-ep": {
        kind: "simple",
        url: `${UPSTREAM_BASE}/v1`,
        format: "openai",
        apiKey: "test-key",
      },
    },
  }),
  "utf-8"
);

const nativeFetch = globalThis.fetch;
let upstreamCalls = 0;
/** Answers by the prompt text of the user turn; a prompt with no shape here gets `fastSse`. */
const answers = new Map<string, () => Response>();
let restoreFetch: (() => void) | null = null;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(ok: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timeout after ${ms} ms — ${what}`);
    await sleep(10);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, sleep(ms).then(() => undefined)]);
}

/** Unset one env name: the computed delete is the form biome's noDelete allows. */
function unsetEnv(key: string): void {
  delete process.env[key];
}

// ---- upstream shapes (fetch stub, no socket) ---------------------------------

function sseChunk(delta: Record<string, unknown>, finish_reason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-2076",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-slow",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
}

/**
 * An OpenAI SSE stream that lasts `pieceMs × pieces`: one text piece per tick,
 * the last carrying `stop` and `[DONE]`. The text a client reads is
 * `${label}1 ${label}2 … ${label}<pieces> `.
 */
function slowStream(label: string, pieceMs: number, pieces: number): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sseChunk({ role: "assistant", content: "" })));
      timer = setInterval(() => {
        n++;
        try {
          if (n < pieces) {
            controller.enqueue(encoder.encode(sseChunk({ content: `${label}${n} ` })));
          } else {
            controller.enqueue(
              encoder.encode(
                `${sseChunk({ content: `${label}${n} ` })}${sseChunk({}, "stop")}data: [DONE]\n\n`
              )
            );
            controller.close();
            if (timer) clearInterval(timer);
          }
        } catch {
          if (timer) clearInterval(timer); // the consumer is gone
        }
      }, pieceMs);
      timer.unref?.();
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function fastSse(text: string): Response {
  const sse = `${sseChunk({ role: "assistant", content: "" })}${sseChunk({ content: text })}${sseChunk({}, "stop")}data: [DONE]\n\n`;
  return new Response(new TextEncoder().encode(sse), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function isLoopback(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url);
}

/** The user text of an upstream chat request — the label the stub keys its answer on. */
async function promptOf(req: Request): Promise<string> {
  try {
    const body = (await req.json()) as { messages?: Array<{ role?: string; content?: unknown }> };
    const messages = body.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role !== "user") continue;
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) {
        const part = (m.content as Array<{ type?: string; text?: string }>).find(
          (p) => p?.type === "text"
        );
        if (typeof part?.text === "string") return part.text;
      }
    }
  } catch {
    // not JSON: an unlabelled request
  }
  return "";
}

function answerFor(prompt: string): Response {
  const shape = answers.get(prompt);
  return shape ? shape() : fastSse(`fast answer for ${prompt}`);
}

async function stubHandler(req: Request): Promise<Response> {
  if (isLoopback(req.url)) return nativeFetch(req);
  // Catalog and pricing warm-ups at boot are egress but not this request:
  // answered here, never counted (#1076), never forwarded — a route-test file
  // is hermetic (test-support/catalog-network-guard.ts).
  if (!req.url.startsWith(`${UPSTREAM_BASE}/`)) {
    return new Response("{}", { status: 503, headers: { "content-type": "application/json" } });
  }
  upstreamCalls++;
  return answerFor(await promptOf(req));
}

// ---- a raw keep-alive HTTP/1.1 client ----------------------------------------

interface RawResponse {
  status: number;
  /** Lower-cased names; repeats joined with ", ". */
  headers: Record<string, string>;
  body: string;
}

const CRLF = Buffer.from("\r\n");

/** One complete HTTP/1.1 response off a byte buffer, or null while incomplete. */
function parseResponse(
  buf: Buffer,
  connectionClosed: boolean
): { res: RawResponse; rest: Buffer } | null {
  const headEnd = buf.indexOf("\r\n\r\n");
  if (headEnd < 0) return null;
  const head = buf.subarray(0, headEnd).toString("latin1");
  const [statusLine, ...headerLines] = head.split("\r\n");
  const status = Number.parseInt(statusLine.split(" ")[1] ?? "", 10);
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  const bodyStart = headEnd + 4;
  const transferEncoding = headers["transfer-encoding"]?.toLowerCase() ?? "";
  if (transferEncoding.includes("chunked")) {
    let pos = bodyStart;
    const parts: Buffer[] = [];
    for (;;) {
      const eol = buf.indexOf(CRLF, pos);
      if (eol < 0) return null;
      const size = Number.parseInt(buf.subarray(pos, eol).toString("latin1"), 16);
      if (!Number.isFinite(size)) return null;
      if (size === 0) {
        // The last chunk, optional trailers, the blank line.
        const end = buf.indexOf("\r\n\r\n", pos);
        if (end < 0) return null;
        return {
          res: { status, headers, body: Buffer.concat(parts).toString("utf8") },
          rest: buf.subarray(end + 4),
        };
      }
      if (buf.length < eol + 2 + size + 2) return null;
      parts.push(buf.subarray(eol + 2, eol + 2 + size));
      pos = eol + 2 + size + 2;
    }
  }
  const contentLength = headers["content-length"];
  if (contentLength !== undefined) {
    const n = Number.parseInt(contentLength, 10);
    if (buf.length < bodyStart + n) return null;
    return {
      res: { status, headers, body: buf.subarray(bodyStart, bodyStart + n).toString("utf8") },
      rest: buf.subarray(bodyStart + n),
    };
  }
  // No framing: the body ends with the connection.
  if (!connectionClosed) return null;
  return {
    res: { status, headers, body: buf.subarray(bodyStart).toString("utf8") },
    rest: Buffer.alloc(0),
  };
}

/** One TCP connection; responses are read in order, as HTTP/1.1 delivers them. */
class RawConn {
  closed = false;
  private buffer: Buffer = Buffer.alloc(0);
  private received = 0;
  private ready: RawResponse[] = [];
  private wakeups = new Set<() => void>();

  private constructor(readonly socket: net.Socket) {
    socket.on("data", (data: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, data]);
      this.received += data.length;
      this.absorb();
      this.wake();
    });
    socket.on("close", () => {
      this.closed = true;
      this.wake();
    });
    socket.on("error", () => {
      // A reset is a verdict this file reads through `closed`, never a crash.
    });
  }

  static open(port: number): Promise<RawConn> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => resolve(new RawConn(socket)));
      socket.once("error", reject);
    });
  }

  write(text: string): void {
    this.socket.write(text);
  }

  destroy(): void {
    this.socket.destroy();
  }

  /** Resolves once `atLeast` bytes are on this side: the server has written them. */
  waitBytes(atLeast: number, timeoutMs: number, what: string): Promise<void> {
    return this.waitFor(timeoutMs, what, () => (this.received >= atLeast ? true : undefined)).then(
      () => undefined
    );
  }

  /** The next complete response on this connection, in arrival order. */
  next(timeoutMs: number, what: string): Promise<RawResponse> {
    return this.waitFor(timeoutMs, what, () => this.ready.shift());
  }

  private waitFor<T>(timeoutMs: number, what: string, take: () => T | undefined): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const stop = () => {
        clearTimeout(timer);
        this.wakeups.delete(check);
      };
      const check = () => {
        if (settled) return;
        const value = take();
        if (value !== undefined) {
          settled = true;
          stop();
          resolve(value);
          return;
        }
        if (this.closed) {
          settled = true;
          stop();
          reject(this.hung(what, "the connection closed"));
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stop();
        reject(this.hung(what, `${timeoutMs} ms elapsed`));
      }, timeoutMs);
      this.wakeups.add(check);
      check();
    });
  }

  private wake(): void {
    for (const cb of [...this.wakeups]) cb();
  }

  private absorb(): void {
    for (;;) {
      const parsed = parseResponse(this.buffer, this.closed);
      if (parsed === null) break;
      this.buffer = Buffer.from(parsed.rest);
      this.ready.push(parsed.res);
    }
  }

  private hung(what: string, why: string): Error {
    const arrived = this.buffer.toString("latin1").replace(/\r\n/g, "␍␊").slice(0, 160);
    return new Error(
      `no answer for ${what} — ${why}; bytes left on the wire: ${JSON.stringify(arrived)}`
    );
  }
}

function post(port: number, path: string, body: unknown): string {
  const payload = JSON.stringify(body);
  return (
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
    `anthropic-version: 2023-06-01\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n` +
    `Connection: keep-alive\r\n\r\n${payload}`
  );
}

function get(port: number, path: string): string {
  return `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
}

/** An Anthropic-shaped ask whose user text labels the answer the stub will give. */
function ask(stream: boolean, prompt: string): Record<string, unknown> {
  return { model: MODEL, max_tokens: 64, stream, messages: [{ role: "user", content: prompt }] };
}

const CHAT_ASK = {
  model: MODEL,
  max_tokens: 64,
  stream: false,
  messages: [{ role: "user", content: "say hi" }],
};

// ---- proxies, shutdown, and the stderr line ----------------------------------

let currentProxy: ProxyServer | null = null;
let stoppingShutdown: Promise<string[]> | null = null;
const sockets: RawConn[] = [];
const scratchDirs: string[] = [];

async function openConn(port: number): Promise<RawConn> {
  const conn = await RawConn.open(port);
  sockets.push(conn);
  return conn;
}

async function startProxy(): Promise<ProxyServer> {
  upstreamCalls = 0;
  answers.clear();
  const proxy = await createProxyServer(0, undefined, undefined, false, undefined, ROLE_MAP, {
    quiet: true,
  });
  currentProxy = proxy;
  return proxy;
}

/** Every `[Shutdown] refused-after-signal=` line the shutdown wrote, in order. */
function refusalLines(chunks: readonly string[]): string[] {
  return chunks.flatMap((chunk) => chunk.split("\n")).filter((line) => line.startsWith(COUNT_LINE));
}

/**
 * Call `shutdown()` under a known grace and a spy on stderr; resolves — once
 * the shutdown itself has — to the count lines it wrote. Not awaited at once:
 * the synchronous part of `shutdown()` (the gate arming, `server.close()`)
 * runs at the call, so a test can send its post-signal request right after.
 */
function beginShutdown(proxy: ProxyServer, graceMs: number = GRACE_MS): Promise<string[]> {
  process.env.CLAUDISH_SHUTDOWN_GRACE_MS = String(graceMs);
  const written: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const stopping = proxy
    .shutdown()
    .finally(() => {
      process.stderr.write = original;
    })
    .then(() => refusalLines(written));
  stoppingShutdown = stopping;
  return stopping;
}

beforeEach(() => {
  for (const key of SANDBOXED_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  restoreFetch = installStubFetch(stubHandler);
});

afterEach(async () => {
  for (const conn of sockets.splice(0)) conn.destroy();
  const proxy = currentProxy;
  currentProxy = null;
  const pending = stoppingShutdown;
  stoppingShutdown = null;
  try {
    if (proxy && pending) {
      await withTimeout(
        pending.catch(() => []),
        10_000
      );
    } else if (proxy) {
      // A proxy a failed test left running: nothing here must hold the next
      // test for the production 30 s, and a cleanup is not under test.
      process.env.CLAUDISH_SHUTDOWN_GRACE_MS = "1000";
      process.env.CLAUDISH_SHUTDOWN_REFUSE = "0";
      await withTimeout(
        proxy.shutdown().catch(() => undefined),
        8_000
      );
    }
  } finally {
    restoreFetch?.();
    restoreFetch = null;
    for (const key of SANDBOXED_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (previousConfigPath === undefined) unsetEnv("CLAUDISH_CONFIG_PATH");
  else process.env.CLAUDISH_CONFIG_PATH = previousConfigPath;
  // #791 pin: nothing this file did may touch the real config.
  const after = existsSync(REAL_CONFIG_PATH) ? readFileSync(REAL_CONFIG_PATH, "utf-8") : null;
  expect(after).toBe(realConfigBefore);
  // The registry channel of the same leak: `slow-ep` must not outlive the file.
  clearRuntimeRegistry();
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

/** The refusal's whole contract on one real answer. */
function expectRefusal(res: RawResponse): void {
  expect(res.status).toBe(503);
  expect(res.headers["retry-after"]).toBe("5");
  expect(res.headers.connection).toBe("close");
  expect(res.headers["content-type"]).toBe("application/json");
  // Unmarked on purpose (#1213, #318): a relay must fall through, not pass it on.
  expect(res.headers["x-claudish-upstream-error"]).toBeUndefined();
  expect(res.headers["x-claudish-drain-freeze"]).toBeUndefined();
  // A synthetic answer: no model served it, so none is named (#1128).
  expect(res.headers["x-claudish-served-model"]).toBeUndefined();
  const parsed = JSON.parse(res.body) as { type: string; error: { type: string; message: string } };
  expect(parsed.type).toBe("error");
  expect(parsed.error.type).toBe("api_error");
  expect(parsed.error.message).toContain(SHUTDOWN_REFUSAL_LABEL);
  expect(isQuotaExhaustion(503, res.body)).toBe(false);
}

function expectCompleteStream(res: RawResponse, lastPiece: string): void {
  expect(res.status).toBe(200);
  expect(res.body).toContain("event: message_start");
  expect(res.body).toContain(lastPiece);
  expect(res.body).toContain("event: message_stop");
}

/** The text blocks of a non-streamed Anthropic message. */
function messageText(json: string): string {
  const msg = JSON.parse(json) as { content: Array<{ type: string; text?: string }> };
  return msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
}

// ---- capability, MEASURED at load --------------------------------------------

type PipelinedDelivery = "delivered" | "cut" | `error:${string}`;

/**
 * One loopback round trip on a private `serve()` (the proxy's own adapter and
 * runtime): two requests written back to back on ONE connection, the first
 * answered with a chunked stream. "delivered" ⇔ the stream ends AND the second
 * request is answered. "cut" ⇔ the connection died with the second request
 * never answered. Anything else is an instrument error (`error:*`) — which
 * runs the gated class below, never skips it: a broken probe must not hide a red.
 */
async function probePipelinedDelivery(): Promise<PipelinedDelivery> {
  const encoder = new TextEncoder();
  let server: ReturnType<typeof serve> | undefined;
  let socket: net.Socket | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    server = serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        if (new URL(req.url).pathname !== "/stream") return new Response("second", { status: 503 });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("begin\n"));
              timer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode("piece\n"));
                } catch {
                  if (timer) clearInterval(timer);
                }
              }, 50);
              timer.unref?.();
              setTimeout(() => {
                if (timer) clearInterval(timer);
                try {
                  controller.close();
                } catch {
                  // the consumer is gone
                }
              }, 400).unref?.();
            },
            cancel() {
              if (timer) clearInterval(timer);
            },
          }),
          { headers: { "content-type": "text/plain" } }
        );
      },
    });
    await new Promise<void>((res) => {
      const done = () => res();
      try {
        (server as unknown as { once?: (e: string, f: () => void) => void }).once?.(
          "listening",
          done
        );
      } catch {
        done();
      }
      setTimeout(done, 400); // already listening, or will never be
    });
    const addr = (server as unknown as { address?: () => unknown }).address?.();
    const port =
      typeof addr === "object" && addr && "port" in addr
        ? Number((addr as { port: number }).port)
        : 0;
    if (!port) return "error:listen";

    const wire = await new Promise<string>((resolve) => {
      let text = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve(text);
      };
      socket = net.connect(port, "127.0.0.1", () => {
        socket!.write(
          "GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\nGET /second HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
        );
      });
      socket.on("data", (data: Buffer) => {
        text += data.toString("latin1");
        if (text.includes("second")) finish();
      });
      socket.on("close", finish);
      socket.on("error", finish);
      setTimeout(finish, 2_500); // the socket never holds the probe
    });
    const delivered =
      wire.includes("HTTP/1.1 503") && wire.includes("second") && wire.includes("0\r\n\r\n");
    return delivered ? "delivered" : "cut";
  } catch (e) {
    return `error:${String((e as Error)?.message ?? e).slice(0, 40)}`;
  } finally {
    try {
      socket?.destroy();
    } catch {
      // already gone
    }
    try {
      (server as unknown as { close?: (cb?: () => void) => void })?.close?.();
    } catch {
      // already gone
    }
  }
}

/**
 * Declared after the harness constants and before any `describe` — a top-level
 * await must not lose a registration (#1676), which the pin below reads back.
 */
const PIPELINED_DELIVERY: PipelinedDelivery = await probePipelinedDelivery();
const RUNTIME = `bun ${process.versions.bun ?? "n/a"} ${process.platform}/${process.arch}`;

const R6_TITLE =
  "R6: a request that arrives BEHIND a stream still in flight is refused as soon as that stream ends";
const GATE_ID = "pipelined-request-delivery-2076";
// Only a MEASURED absence ("cut") skips the class; an instrument error runs it.
const gateActive = PIPELINED_DELIVERY !== "cut";

// ---- the gate, through a real keep-alive connection --------------------------

describe("#2076 — a request received after the stop signal is refused", () => {
  test("R1: the next request on a connection open at the signal gets the 503 — the provider is never called; the request in flight completes", async () => {
    const proxy = await startProxy();
    const port = proxy.port;

    // The stream that keeps the grace open after the first connection turns idle.
    answers.set("keeper", () => slowStream("keeper", 400, 6));
    const keeper = await openConn(port);
    keeper.write(post(port, "/v1/messages", ask(true, "keeper")));
    await keeper.waitBytes(1, 3_000, "the keeper stream's first bytes");

    // The request in flight when the signal lands — its headers have left, so
    // it is a BUSY connection the signal leaves open (measured: forms A/C, D).
    answers.set("in flight", () => slowStream("in flight", 250, 4));
    const first = await openConn(port);
    first.write(post(port, "/v1/messages", ask(true, "in flight")));
    await first.waitBytes(1, 3_000, "the in-flight stream's first bytes");
    expect(upstreamCalls).toBe(2);

    const stopping = beginShutdown(proxy);

    // (4) A stream whose headers left before the signal is untouched: it
    // finishes inside the grace, whole, on a connection still reusable.
    const inFlight = await first.next(GRACE_MS, "the in-flight stream");
    expectCompleteStream(inFlight, "in flight4");
    expect(inFlight.headers.connection).not.toBe("close");
    expect(first.closed).toBe(false);

    // The exact request the hub used to serve and then cut: received after
    // the signal, on that connection.
    const callsBefore = upstreamCalls;
    first.write(post(port, "/v1/messages", ask(true, "after the signal")));
    const refused = await first.next(3_000, "the post-signal request's answer");
    expectRefusal(refused);
    expect(upstreamCalls).toBe(callsBefore);

    // The keeper proves the grace was still open when the refusal went out.
    expectCompleteStream(await keeper.next(GRACE_MS, "the keeper stream"), "keeper6");
    expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}1`]);
  }, 12_000);

  test("R2: the three inference routes are refused alike, and the last line of the shutdown counts them", async () => {
    const proxy = await startProxy();
    const port = proxy.port;

    answers.set("keeper", () => slowStream("keeper", 400, 6));
    const keeper = await openConn(port);
    keeper.write(post(port, "/v1/messages", ask(true, "keeper")));
    await keeper.waitBytes(1, 3_000, "the keeper stream's first bytes");

    answers.set("held", () => slowStream("held", 200, 3));
    const held: RawConn[] = [];
    for (let i = 0; i < 3; i++) {
      const conn = await openConn(port);
      conn.write(post(port, "/v1/messages", ask(true, "held")));
      await conn.waitBytes(1, 3_000, `held stream ${i + 1}'s first bytes`);
      held.push(conn);
    }
    expect(upstreamCalls).toBe(4);

    const stopping = beginShutdown(proxy);
    for (let i = 0; i < held.length; i++) {
      expectCompleteStream(await held[i]!.next(GRACE_MS, `held stream ${i + 1}`), "held3");
    }

    const routes: Array<[string, Record<string, unknown>]> = [
      [
        "/v1/messages/count_tokens",
        { model: MODEL, messages: [{ role: "user", content: "say hi" }] },
      ],
      ["/v1/chat/completions", CHAT_ASK],
      ["/v1/messages", ask(true, "say hi")],
    ];
    for (let i = 0; i < held.length; i++) held[i]!.write(post(port, routes[i]![0], routes[i]![1]));
    for (let i = 0; i < held.length; i++) {
      expectRefusal(await held[i]!.next(3_000, `the refusal on ${routes[i]![0]}`));
    }
    // Four streams were admitted before the signal; none of the three refusals
    // reached a provider, on any ingress.
    expect(upstreamCalls).toBe(4);

    expectCompleteStream(await keeper.next(GRACE_MS, "the keeper stream"), "keeper6");
    // (6) One line, with the count.
    expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}3`]);
  }, 12_000);

  test("R3: a response whose headers have not left when the signal lands says Connection: close — and still completes", async () => {
    const proxy = await startProxy();
    const port = proxy.port;

    // The /compact shape: `stream:false`, so nothing is written to the client
    // until the upstream has answered (1.0 s here). Its headers are still
    // pending when the signal lands.
    answers.set("buffered", () => slowStream("buffered", 250, 4));
    const conn = await openConn(port);
    conn.write(post(port, "/v1/messages", ask(false, "buffered")));
    await waitFor(() => upstreamCalls === 1, 3_000, "the buffered request admitted upstream");

    const stopping = beginShutdown(proxy);

    const answer = await conn.next(GRACE_MS, "the buffered answer");
    expect(answer.status).toBe(200);
    expect(answer.headers.connection).toBe("close");
    expect(messageText(answer.body)).toContain("buffered4");

    // Nothing was refused in this shutdown, and the line says so: its presence
    // tells an operator the gate was armed.
    expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}0`]);
  }, 12_000);

  test("R4: /health keeps answering during the grace — the gate refuses the inference routes only", async () => {
    const proxy = await startProxy();
    const port = proxy.port;

    answers.set("keeper", () => slowStream("keeper", 400, 6));
    const keeper = await openConn(port);
    keeper.write(post(port, "/v1/messages", ask(true, "keeper")));
    await keeper.waitBytes(1, 3_000, "the keeper stream's first bytes");

    answers.set("held", () => slowStream("held", 200, 3));
    const conn = await openConn(port);
    conn.write(post(port, "/v1/messages", ask(true, "held")));
    await conn.waitBytes(1, 3_000, "the held stream's first bytes");
    expect(upstreamCalls).toBe(2);

    const stopping = beginShutdown(proxy);
    expectCompleteStream(await conn.next(GRACE_MS, "the held stream"), "held3");

    conn.write(get(port, "/health"));
    const health = await conn.next(3_000, "/health during the grace");
    expect(health.status).toBe(200);
    const parsed = JSON.parse(health.body) as { status: string; instanceId: unknown };
    expect(parsed.status).toBe("ok");
    expect(typeof parsed.instanceId).toBe("string");
    expect(health.body).not.toContain(SHUTDOWN_REFUSAL_LABEL);

    // The control: the same connection, a moment later, is refused on an
    // inference route — /health passed because it is not refused, not because
    // the gate was off.
    conn.write(post(port, "/v1/messages", ask(true, "after health")));
    expectRefusal(await conn.next(3_000, "the inference request after /health"));

    expectCompleteStream(await keeper.next(GRACE_MS, "the keeper stream"), "keeper6");
    expect(upstreamCalls).toBe(2);
    expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}1`]);
  }, 12_000);

  test("R5: before any capture — a refused request writes no capture file", async () => {
    const captureDir = mkdtempSync(join(tmpdir(), "claudish-2076-capture-"));
    scratchDirs.push(captureDir);
    process.env.CLAUDISH_CAPTURE_DIR = captureDir;
    const captures = () => readdirSync(captureDir).filter((name) => /^req-\d+-/.test(name));

    const proxy = await startProxy();
    const port = proxy.port;

    answers.set("keeper", () => slowStream("keeper", 400, 6));
    const keeper = await openConn(port);
    keeper.write(post(port, "/v1/messages", ask(true, "keeper")));
    await keeper.waitBytes(1, 3_000, "the keeper stream's first bytes");

    answers.set("held", () => slowStream("held", 200, 3));
    const conn = await openConn(port);
    conn.write(post(port, "/v1/messages", ask(true, "held")));
    await conn.waitBytes(1, 3_000, "the held stream's first bytes");
    expect(upstreamCalls).toBe(2);

    const stopping = beginShutdown(proxy);
    expectCompleteStream(await conn.next(GRACE_MS, "the held stream"), "held3");

    // The served requests ARE captured — capture is on, so the zero below is
    // the gate's and not a capture that was off. Capture writes are
    // fire-and-forget: wait for them.
    await waitFor(() => captures().length >= 2, 3_000, "the served requests' captures");
    const served = captures().sort();
    expect(served).toHaveLength(2);

    conn.write(post(port, "/v1/messages", ask(true, "after the signal")));
    expectRefusal(await conn.next(3_000, "the refused request's answer"));
    // Let any racing write land before reading the directory again.
    await sleep(400);
    expect(captures().sort()).toEqual(served);

    expectCompleteStream(await keeper.next(GRACE_MS, "the keeper stream"), "keeper6");
    expect(upstreamCalls).toBe(2);
    expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}1`]);
  }, 12_000);

  test("R7: CLAUDISH_SHUTDOWN_REFUSE=0 restores today's behaviour — served, nothing marked, no count line", async () => {
    process.env.CLAUDISH_SHUTDOWN_REFUSE = "0";
    const proxy = await startProxy();
    const port = proxy.port;

    answers.set("keeper", () => slowStream("keeper", 400, 6));
    const keeper = await openConn(port);
    keeper.write(post(port, "/v1/messages", ask(true, "keeper")));
    await keeper.waitBytes(1, 3_000, "the keeper stream's first bytes");

    // A buffered answer whose headers are pending at the signal.
    answers.set("buffered", () => slowStream("buffered", 250, 4));
    const pending = await openConn(port);
    pending.write(post(port, "/v1/messages", ask(false, "buffered")));
    await waitFor(() => upstreamCalls === 2, 3_000, "the buffered request admitted upstream");

    // A stream that completes early and leaves its connection open.
    answers.set("held", () => slowStream("held", 200, 3));
    const conn = await openConn(port);
    conn.write(post(port, "/v1/messages", ask(true, "held")));
    await conn.waitBytes(1, 3_000, "the held stream's first bytes");

    const stopping = beginShutdown(proxy);
    expectCompleteStream(await conn.next(GRACE_MS, "the held stream"), "held3");

    // Today: the post-signal request is served — and would be cut at the exit
    // had it lasted long enough.
    answers.set("after the signal", () => fastSse("served after the signal"));
    conn.write(post(port, "/v1/messages", ask(true, "after the signal")));
    const second = await conn.next(3_000, "the post-signal request's answer");
    expectCompleteStream(second, "served after the signal");
    expect(upstreamCalls).toBe(4);

    // Today: a pending response is not marked — the client may still read its
    // connection as reusable.
    const buffered = await pending.next(GRACE_MS, "the buffered answer");
    expect(buffered.status).toBe(200);
    expect(buffered.headers.connection).not.toBe("close");

    expectCompleteStream(await keeper.next(GRACE_MS, "the keeper stream"), "keeper6");
    expect(refusalLines(await stopping)).toEqual([]);
  }, 12_000);
});

// GATED, never deleted: on a runtime that destroys a connection receiving a
// request behind a response still in flight, the pipelined request never
// reaches the proxy — the gate cannot be observed on that shape. One named
// skip with its [ENV-GATE] manifest (reason + activation) there, never a red
// for a runtime gap. The scoped `gated` records the title, so the manifest
// names it even where the class is skipped (a plain `test` would not: the
// manifest then reads "0 test(s) NOT executed").
envDescribe({
  id: GATE_ID,
  active: gateActive,
  reason: `this runtime destroys a connection that receives a request behind a response still in flight, shutdown or not — that request never reaches the proxy, so the gate cannot be observed on this shape. Measured at load: "${PIPELINED_DELIVERY}" on ${RUNTIME} (@hono/node-server, the proxy's adapter)`,
  activation:
    "a runtime that delivers a request pipelined behind an in-flight response (measured 29/12: bun 1.4 — 1.4.5 linux in oven/bun:1.4-alpine, the fleet's base image; CI pins 1.4.0)",
})((gated) => {
  gated(
    R6_TITLE,
    async () => {
      const proxy = await startProxy();
      const port = proxy.port;

      answers.set("in flight", () => slowStream("in flight", 250, 4));
      const conn = await openConn(port);
      conn.write(post(port, "/v1/messages", ask(true, "in flight")));
      await conn.waitBytes(1, 3_000, "the in-flight stream's first bytes");
      expect(upstreamCalls).toBe(1);

      const stopping = beginShutdown(proxy);
      // Behind the stream still in flight: the runtime holds it until that
      // response ends — a relay reusing a busy connection.
      conn.write(post(port, "/v1/messages", ask(true, "behind the stream")));

      // The in-flight stream is untouched, and ends whole.
      expectCompleteStream(await conn.next(GRACE_MS, "the in-flight stream"), "in flight4");
      // The queued request is the gate's, the moment the stream has ended.
      expectRefusal(await conn.next(3_000, "the queued request's answer"));
      expect(upstreamCalls).toBe(1);
      expect(refusalLines(await stopping)).toEqual([`${COUNT_LINE}1`]);
    },
    12_000
  );
});

// What a manifest cannot vouch for is pinned here, on every runtime: the gated
// class IS registered under its one title (a top-level await must not lose it
// — #1676), and its `active` is the measured probe, never a constant.
test("the gated class registers its one test on the measurement — a top-level await must not lose it (#1676)", () => {
  const registry = (
    globalThis as typeof globalThis & {
      __claudishEnvGate?: Array<{ cls: { id: string; active: boolean }; testNames: string[] }>;
    }
  ).__claudishEnvGate;
  const entry = registry?.find((e) => e.cls.id === GATE_ID);
  expect(entry?.testNames).toEqual([R6_TITLE]);
  expect(entry?.cls.active).toBe(gateActive);
});
