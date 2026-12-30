/**
 * A routing chain in which every provider refused because its allowance is spent. A
 * retry meets the same refusals, so Claude Code gets one final 429 that names them. One
 * hop that a retry can fix keeps the whole chain retryable.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  type ProxyHandle,
  endpointsConfig,
  postMessage,
  startProxy,
} from "../recovery-contract/fixtures.js";
import { FallbackHandler } from "./fallback-handler.js";
import { extractUpstreamStatus, wrapAnthropicError } from "./shared/anthropic-error.js";
import { withClientStatus } from "./shared/client-status.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A hop's answer once claudish judged its refusal to be a spent allowance. */
const spent = (status: number, words: string) =>
  Response.json(wrapAnthropicError(400, `Plan limit reached. ${words}`, undefined, status, words), {
    status: 400,
  });
const KIMI = () => spent(403, "You've reached your usage limit for this billing cycle");
const ZEN = () => spent(429, "5-hour usage limit reached. Resets in 3hr 17min");
const refusal = (status: number, message: string) =>
  Response.json({ type: "error", error: { type: "api_error", message } }, { status });

async function exhaust(hops: Array<() => Response>, noRecovery?: string): Promise<Response> {
  const chain = new FallbackHandler(
    hops.map((answer, i) => ({
      name: `Provider ${i + 1}`,
      handler: { handle: async () => answer(), shutdown: async () => {} },
    }))
  );
  const app = new Hono();
  app.post("/", async (c) => withClientStatus(await chain.handle(c, { model: "k3" }), noRecovery));
  return app.request("/", { method: "POST" });
}

test("every allowance is spent: 429, final, with each provider and its reset time", async () => {
  const response = await exhaust([KIMI, ZEN]);
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
  const { error } = (await response.json()) as any;
  expect(error.type).toBe("all_providers_failed");
  expect(error.attempts).toHaveLength(2);
  expect(error.message).toContain("Provider 1: You've reached your usage limit");
  expect(error.message).toContain("Provider 2: 5-hour usage limit reached. Resets in 3hr 17min");
});

test("the probe and the advisor read the shape of one spent hop", async () => {
  const response = await exhaust([KIMI, ZEN], "advisor");
  expect(response.status).toBe(400);
  expect(extractUpstreamStatus(await response.text())).toBe(429);
});

test("one hop a retry can fix keeps the chain retryable", async () => {
  for (const [name, other] of [
    ["a short limit", () => refusal(429, "Rate limit reached for requests per minute")],
    ["a 429 that says nothing", () => refusal(429, "Too Many Requests")],
    ["a 429 with quota words that claudish did not judge", () => refusal(429, "check quota")],
    ["an unavailable endpoint", () => refusal(503, "Endpoint is unavailable")],
  ] as Array<[string, () => Response]>) {
    for (const hops of [
      [ZEN, other],
      [other, ZEN],
    ]) {
      const response = await exhaust(hops);
      expect([name, response.status]).toEqual([name, 503]);
      expect(response.headers.get("x-should-retry")).toBeNull();
    }
  }
});

test("one hop that could not be reached: not a spent chain", async () => {
  const unreachable = () => {
    throw new Error("connect ECONNREFUSED");
  };
  const response = await exhaust([ZEN, unreachable]);
  expect(response.status).toBe(424);
  expect(extractUpstreamStatus(await response.text())).toBeUndefined();
});

test("at the proxy's URL, with real hops", async () => {
  const provider = (message: string) => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: { type: "limit", message } }, { status: 429 }),
    });
    cleanups.push(() => server.stop(true));
    return server.port as number;
  };
  const ports = [
    provider("5-hour usage limit reached. Resets in 3hr 17min"),
    provider("You exceeded your current quota"),
  ];
  const modelChain = ["ep1@m1", "ep2@m2"];
  const proxy: ProxyHandle = await startProxy(
    endpointsConfig(ports.map((port, i) => ({ name: `ep${i + 1}`, port, model: `m${i + 1}` }))),
    { model: modelChain[0], modelChain }
  );
  cleanups.push(() => proxy.shutdown());
  const result = await postMessage(proxy.url, { model: "ep1@m1" });
  expect(result.status).toBe(429);
  expect(result.headers.get("x-should-retry")).toBe("false");
  expect(JSON.parse(result.body).error.message).toContain("Resets in 3hr 17min");
}, 30_000);
