/**
 * The local server's idle limit (255 s) is shorter than the default request deadline
 * (270 s). A request whose provider stays silent must be ended by the deadline, which
 * answers with a reason, and not by the server, which resets the connection.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { OpenAIAPIFormat } from "../adapters/openai-api-format.js";
import type { ProviderTransport } from "../providers/transport/types.js";
import { ComposedHandler } from "./composed-handler.js";

const ENDPOINT = "https://idle.invalid/v1/responses";
const SSE = `data: ${JSON.stringify({ type: "response.completed", response: {} })}\n\n`;
const realFetch = globalThis.fetch;
let handler: ComposedHandler | undefined;

afterEach(async () => {
  globalThis.fetch = realFetch;
  await handler?.shutdown();
});

/** One request to a healthy provider; `env` is what the server hands the app. */
async function request(env: object | undefined, onFetch: () => void): Promise<Response> {
  globalThis.fetch = (async () => {
    onFetch();
    return new Response(SSE, { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const model = "idle-model";
  handler = new ComposedHandler(
    {
      name: "idle-test",
      displayName: "Idle test",
      streamFormat: "openai-responses-sse",
      getEndpoint: () => ENDPOINT,
      getHeaders: async () => ({}),
      overrideStreamFormat: () => "openai-responses-sse",
    } as unknown as ProviderTransport,
    model,
    model,
    0,
    { adapter: new OpenAIAPIFormat(model), codeMode: "off", isInteractive: false }
  );
  const app = new Hono();
  app.post("/v1/messages", (c) =>
    (handler as ComposedHandler).handle(c, {
      model,
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    })
  );
  const response = await app.request("/v1/messages", { method: "POST" }, env);
  await response.text();
  return response;
}

test("the idle limit is lifted before the provider is called", async () => {
  const calls: unknown[] = [];
  const server = {
    timeout(req: unknown, seconds: number) {
      expect(this).toBe(server);
      expect(req).toBeInstanceOf(Request);
      calls.push(seconds);
    },
  };
  let atFetch: unknown[] = [];
  const response = await request(server, () => {
    atFetch = [...calls];
  });
  expect(response.status).toBe(200);
  expect(atFetch).toEqual([0]);
  expect(calls).toEqual([0]);
});

test("a request without a server, or with one that throws, is still answered", async () => {
  const broken = {
    timeout() {
      throw new Error("not supported");
    },
  };
  for (const env of [undefined, {}, broken]) {
    expect((await request(env, () => {})).status).toBe(200);
  }
});
