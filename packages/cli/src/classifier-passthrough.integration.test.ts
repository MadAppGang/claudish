// HTTP-level integration test for classifier passthrough. Drives the REAL proxy
// server (Hono + @hono/node-server) over loopback and stubs the outbound `fetch`
// so NativeHandler's call to api.anthropic.com is intercepted — no real network,
// no credentials. Validates the routing short-circuit end to end: reroute to
// native, model rewrite, `thinking` strip (Risk R1), and verbatim forwarding of
// the system array (incl. the billing block) and the inbound OAuth header.

import { afterEach, describe, expect, test } from "bun:test";
import type { SlimModelEntry } from "./providers/all-models-cache.js";
import { _resetCatalogClient, _setCatalogEntriesForTest } from "./providers/catalog-client.js";
import { createProxyServer } from "./proxy-server.js";

const realFetch = globalThis.fetch.bind(globalThis);

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Replace global fetch: capture + canned-answer api.anthropic.com, neutralize everything else. */
function stubFetch(): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    if (url.includes("api.anthropic.com")) {
      const headers: Record<string, string> = {};
      const h = (init?.headers ?? {}) as Record<string, string>;
      for (const k of Object.keys(h)) headers[k.toLowerCase()] = h[k];
      calls.push({ url, headers, body: JSON.parse(init?.body as string) });
      return new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5",
          content: [{ type: "text", text: "allow" }],
          stop_reason: "end_turn",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    // Neutralize background warmers (pricing / recommended / catalog) and anything else.
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const CLASSIFIER_BODY = {
  model: "claude-opus-4-8",
  thinking: { type: "enabled", budget_tokens: 1024 },
  temperature: 0,
  max_tokens: 64,
  system: [
    { type: "text", text: "x-anthropic-billing-header: opaque-billing-token" },
    {
      type: "text",
      text: "You are a security monitor for autonomous AI coding agents. Decide whether the tool call is safe.",
    },
  ],
  messages: [{ role: "user", content: "classify this tool call" }],
};

function sonnet(modelId: string, releaseDate: string): SlimModelEntry {
  return { modelId, aliases: [], releaseDate };
}

describe("classifier passthrough (HTTP)", () => {
  let proxy: Awaited<ReturnType<typeof createProxyServer>> | null = null;

  afterEach(async () => {
    globalThis.fetch = realFetch;
    _resetCatalogClient();
    if (proxy) await proxy.shutdown();
    proxy = null;
  });

  test("reroutes classifier → native: rewrites model, strips thinking, preserves system + OAuth", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model: "claude-sonnet-5" },
    });

    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-oauth-token",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(CLASSIFIER_BODY),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    const fwd = calls[0];
    expect(fwd.url).toContain("api.anthropic.com/v1/messages");
    // Model rewritten to the configured classifier model.
    expect(fwd.body.model).toBe("claude-sonnet-5");
    // thinking stripped (Risk R1); other sampling params left intact.
    expect(fwd.body.thinking).toBeUndefined();
    expect(fwd.body.temperature).toBe(0);
    // system array forwarded VERBATIM, including the x-anthropic-billing-header block.
    expect(fwd.body.system).toEqual(CLASSIFIER_BODY.system);
    // Inbound Claude Max OAuth + anthropic-beta forwarded to Anthropic.
    expect(fwd.headers.authorization).toBe("Bearer test-oauth-token");
    expect(fwd.headers["anthropic-beta"]).toContain("claude-code-20250219");
  });

  test("does NOT rewrite a non-classifier request (model + thinking preserved)", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model: "claude-sonnet-5" },
    });

    const normalBody = {
      model: "claude-opus-4-8",
      thinking: { type: "enabled", budget_tokens: 1024 },
      system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64,
    };
    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
      body: JSON.stringify(normalBody),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1); // claude-opus-4-8 is itself native → still hits Anthropic...
    expect(calls[0].body.model).toBe("claude-opus-4-8"); // ...but NOT rewritten
    expect(calls[0].body.thinking).toEqual(normalBody.thinking); // and thinking preserved
  });

  test("opt-in off: classifier-shaped request is NOT rewritten", async () => {
    const calls = stubFetch();
    proxy = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: false, model: "claude-sonnet-5" },
    });

    const res = await realFetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
      body: JSON.stringify(CLASSIFIER_BODY),
    });

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    expect(calls[0].body.model).toBe("claude-opus-4-8"); // untouched — gate is off
    expect(calls[0].body.thinking).toEqual(CLASSIFIER_BODY.thinking); // untouched
  });

  /** A proxy with the passthrough on; `model` is the one the user named, if any. */
  async function startProxy(model?: string) {
    const started = await createProxyServer(0, undefined, undefined, false, undefined, undefined, {
      quiet: true,
      classifier: { enabled: true, model },
    });
    proxy = started;
    return (body: unknown = CLASSIFIER_BODY) =>
      realFetch(`${started.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-oauth-token" },
        body: JSON.stringify(body),
      });
  }

  test("no named model: sends the newest Sonnet, never an opt-in id", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([
      sonnet("claude-sonnet-5", "2026-06-30"),
      sonnet("claude-sonnet-5-5", "2026-09-28"),
      sonnet("claude-sonnet-6-contributor", "2027-01-01"),
      sonnet("claude-opus-6", "2027-01-01"),
    ]);
    const post = await startProxy();

    const res = await post();
    expect(res.status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5-5"]);
    expect(calls[0].body.thinking).toBeUndefined();
  });

  test("no named model: follows a catalog replaced between two requests", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5", "2026-06-30")]);
    const post = await startProxy();

    expect((await post()).status).toBe(200);
    _setCatalogEntriesForTest([
      sonnet("claude-sonnet-5", "2026-06-30"),
      sonnet("claude-sonnet-5-5", "2026-09-28"),
    ]);
    expect((await post()).status).toBe(200);

    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5", "claude-sonnet-5-5"]);
  });

  test("no named model and no catalog: 400 naming both settings, nothing sent upstream", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy();

    const res = await post();
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("--classifier-model");
    expect(body.error.message).toContain("CLAUDISH_CLASSIFIER_MODEL");
    expect(calls).toEqual([]);

    // Once a catalog exists the same proxy serves the next request.
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5-5", "2026-09-28")]);
    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-sonnet-5-5"]);
  });

  test("no catalog: a request that is not the classifier is unaffected", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy();

    const res = await post({ ...CLASSIFIER_BODY, system: "You are Claude Code." });
    expect(res.status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-opus-4-8"]);
  });

  test("a named model is sent unchanged with no catalog", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest(null);
    const post = await startProxy("claude-haiku-4-5");

    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-haiku-4-5"]);
  });

  test("a named model wins over a newer Sonnet in the catalog", async () => {
    const calls = stubFetch();
    _setCatalogEntriesForTest([sonnet("claude-sonnet-5-5", "2026-09-28")]);
    const post = await startProxy("claude-haiku-4-5");

    expect((await post()).status).toBe(200);
    expect(calls.map((call) => call.body.model)).toEqual(["claude-haiku-4-5"]);
  });
});
