/**
 * A request to a cloud provider gets the limit on a stream without content, and one to a
 * local server does not. The timer is caught as it is set, so nothing waits for it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import { clearRuntimeRegistry, registerRuntimeProvider } from "../providers/runtime-providers.js";
import type { ProviderTransport, StreamFormat } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";

/** No other timer in the process is about this long. */
const LIMIT = 298_765;
const CLOUD = "https://stall.invalid/v1/chat/completions";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const saved = {
  CLAUDISH_STREAM_STALL_MS: process.env.CLAUDISH_STREAM_STALL_MS,
  CLAUDISH_TOKEN_FILE: process.env.CLAUDISH_TOKEN_FILE,
};
let dir: string;
let limits: Array<() => void> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-stream-stall-"));
  process.env.CLAUDISH_TOKEN_FILE = join(dir, "tokens.json");
  process.env.CLAUDISH_STREAM_STALL_MS = String(LIMIT);
  limits = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    // The guard subtracts the time since its start, a millisecond or so.
    if (ms !== undefined && ms > LIMIT - 1_000 && ms <= LIMIT) limits.push(fn);
    return realSetTimeout(fn, ms, ...(rest as []));
  }) as typeof setTimeout;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  clearRuntimeRegistry();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** An answer that says nothing and stays open. */
const silent = (onCancel?: () => void) =>
  new Response(
    new ReadableStream({
      start: (controller) => controller.enqueue(new TextEncoder().encode(": keepalive\n\n")),
      cancel: onCancel,
    }),
    { headers: { "content-type": "text/event-stream" } }
  );

async function request(
  name: string,
  endpoint: string,
  streamFormat: StreamFormat = "openai-sse",
  answer: (init?: RequestInit) => Response | Promise<Response> = () => silent()
) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== endpoint) throw new Error(`no network in this test: ${url}`);
    return answer(init);
  }) as unknown as typeof fetch;
  const transport = {
    name,
    displayName: "Test Cloud",
    streamFormat,
    getEndpoint: () => endpoint,
    getHeaders: async () => ({}),
    overrideStreamFormat: () => streamFormat,
  } as unknown as ProviderTransport;
  const handler = new ComposedHandler(transport, "m", "m", 0, {
    adapter: new OpenAIAPIFormat("m"),
    isInteractive: false,
  });
  const app = new Hono();
  app.post("/v1/messages", (c) =>
    handler.handle(c, {
      model: "m",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    })
  );
  const response = await app.request("/v1/messages", {
    method: "POST",
    headers: { "x-claudish-no-recovery": "1" },
  });
  return { response, close: () => handler.shutdown() };
}

test.each(["openai-sse", "anthropic-sse", "gemini-sse", "ollama-jsonl"] as const)(
  "%s from a cloud provider ends with an error that names it",
  async (streamFormat) => {
    let signal: AbortSignal | null | undefined;
    const { response, close } = await request("stall-cloud", CLOUD, streamFormat, (init) => {
      signal = init?.signal;
      return silent();
    });
    expect(limits).toHaveLength(1);
    expect(signal?.aborted).toBe(false);
    limits[0]();
    expect(signal?.aborted).toBe(true);
    const answer = await response.text();
    expect(answer).toContain('"type":"api_error"');
    expect(answer).toContain("Test Cloud sent no content for 298.765 s.");
    await close();
  }
);

test("a stream that ends by itself does not abort the request", async () => {
  let signal: AbortSignal | null | undefined;
  const { response, close } = await request("stall-cloud", CLOUD, "openai-sse", (init) => {
    signal = init?.signal;
    const chunk = { choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  expect(await response.text()).toContain('"stop_reason":"end_turn"');
  expect(limits.length).toBeGreaterThan(0);
  expect(signal?.aborted).toBe(false);
  await close();
});

test("the connection to the provider is closed", async () => {
  let closed!: () => void;
  const connectionClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => silent(closed) });
  try {
    const { response, close } = await request("stall-cloud", CLOUD, "openai-sse", (init) =>
      realFetch(server.url, init)
    );
    limits[0]();
    await connectionClosed;
    expect(await response.text()).toContain("Test Cloud sent no content");
    await close();
  } finally {
    server.stop(true);
  }
}, 5_000);

test("a Responses turn closes each stalled connection and the next request still goes out", async () => {
  // The two waits before a retry (3 s and 15 s) end at once.
  const withLimits = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
    withLimits(fn, ms === 3_000 || ms === 15_000 ? 0 : ms, ...(rest as []))) as typeof setTimeout;
  const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const reasoning = event({
    type: "response.output_item.added",
    item: { type: "reasoning", id: "rs_1" },
  });
  const healthy =
    event({ type: "response.output_text.delta", delta: "RECOVERED" }) +
    event({ type: "response.completed", response: { usage: {} } });
  const closed: number[] = [];
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: () => {
      const n = ++requests;
      const headers = { "content-type": "text/event-stream" };
      if (n === 3) return new Response(healthy, { headers });
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(new TextEncoder().encode(reasoning)),
        cancel: () => void closed.push(n),
      });
      return new Response(body, { headers });
    },
  });
  const until = async (isTrue: () => boolean) => {
    while (!isTrue()) await Bun.sleep(1);
  };
  try {
    const { response, close } = await request(
      "stall-cloud",
      CLOUD,
      "openai-responses-sse",
      (init) => realFetch(server.url, init)
    );
    const answer = response.text();
    for (const n of [1, 2]) {
      await until(() => limits.length === n);
      limits[n - 1]();
      await until(() => closed.length === n);
    }
    expect(await answer).toContain("RECOVERED");
    expect(await answer).not.toContain('"type":"error"');
    expect(closed).toEqual([1, 2]);
    expect(requests).toBe(3);
    await close();
  } finally {
    server.stop(true);
  }
}, 10_000);

test("a local server has no limit", async () => {
  registerRuntimeProvider({ name: "Stall-Box", isLocal: true } as never);
  for (const [name, endpoint] of [
    ["ollama", "https://my-ollama.example.com/v1/chat/completions"],
    ["Stall-Box", CLOUD],
    ["custom-url", CLOUD],
    ["my-endpoint", "http://127.0.0.1:9/v1/chat/completions"],
    ["my-endpoint", "http://192.168.1.20:8000/v1/chat/completions"],
  ]) {
    const { response, close } = await request(name, endpoint);
    expect([name, endpoint, limits.length]).toEqual([name, endpoint, 0]);
    await response.body?.cancel();
    await close();
  }
});
