/**
 * The status Claude Code gets for a refusal, read off a real proxy's own URL.
 *
 * Inside claudish a refusal is a 400 that carries `upstream_status`; Claude Code
 * re-sends a 400 with features removed, so the outer edge gives it a status it
 * takes as final.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createProxyServer } from "../../proxy-server.js";
import {
  type ProxyHandle,
  endpointsConfig,
  postMessage,
  startProxy,
} from "../../recovery-contract/fixtures.js";
import { serveProxyOptions } from "../../serve-command.js";
import { withClientStatus } from "./client-status.js";
import {
  CONNECTION_FAULT_HEADER,
  connectionFaultHeaders,
  hasStreamFailureMarker,
  streamFailureHeaders,
} from "./recovery-marker.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setEnv(name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  cleanups.push(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

/** An upstream that answers every request with one status and body. */
function upstream(status: number, error: Record<string, unknown>, headers = {}) {
  let hits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return Response.json({ type: "error", error }, { status, headers });
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    port: server.port as number,
    origin: server.url.origin,
    hits: () => hits,
  };
}

async function proxyFor(ports: number[], modelChain?: string[]): Promise<ProxyHandle> {
  const handle = await startProxy(
    endpointsConfig(ports.map((port, i) => ({ name: `ep${i + 1}`, port, model: `m${i + 1}` }))),
    modelChain ? { model: modelChain[0], modelChain } : {}
  );
  cleanups.push(() => handle.shutdown());
  return handle;
}

const REFUSALS = [
  { upstreamStatus: 401, type: "authentication_error", message: "key was revoked", status: 424 },
  { upstreamStatus: 402, type: "billing", message: "insufficient balance on file", status: 424 },
  { upstreamStatus: 403, type: "permission_error", message: "blocked by policy", status: 424 },
  {
    upstreamStatus: 429,
    type: "insufficient_quota",
    message: "you exceeded your current quota",
    status: 429,
  },
] as const;

describe("a provider's refusal, at the proxy's URL", () => {
  for (const row of REFUSALS) {
    test(`upstream ${row.upstreamStatus} is answered ${row.status} with the provider's message`, async () => {
      const provider = upstream(row.upstreamStatus, { type: row.type, message: row.message });
      const proxy = await proxyFor([provider.port]);
      const result = await postMessage(proxy.url, { model: "ep1@m1", stream: true });

      expect(result.status).toBe(row.status);
      expect(result.headers.get("x-should-retry")).toBe(row.status === 429 ? "false" : null);
      const body = JSON.parse(result.body);
      expect(body.type).toBe("error");
      expect(body.error.upstream_status).toBe(row.upstreamStatus);
      expect(body.error.provider_message).toBe(row.message);
      expect(body.error.message).toContain(row.message);
    }, 30_000);
  }

  for (const marker of ["1", "advisor"]) {
    test(`x-claudish-no-recovery: ${marker} keeps the internal 400`, async () => {
      const provider = upstream(403, { type: "permission_error", message: "blocked by policy" });
      const proxy = await proxyFor([provider.port]);
      const result = await postMessage(proxy.url, {
        model: "ep1@m1",
        headers: { "x-claudish-no-recovery": marker },
      });
      expect(result.status).toBe(400);
      expect(JSON.parse(result.body).error.upstream_status).toBe(403);
    }, 30_000);
  }

  test("an exhausted chain is answered 424 and still names every attempt", async () => {
    const first = upstream(403, { type: "permission_error", message: "blocked by policy" });
    const second = upstream(404, { type: "not_found_error", message: "no such model here" });
    const proxy = await proxyFor([first.port, second.port], ["ep1@m1", "ep2@m2"]);
    const result = await postMessage(proxy.url, { model: "ep1@m1" });

    // Both hops ran: the chain itself still read the 400 with `upstream_status`.
    expect([first.hits(), second.hits()]).toEqual([1, 1]);
    expect(result.status).toBe(424);
    const { error } = JSON.parse(result.body);
    expect(error.type).toBe("all_providers_failed");
    expect(error.attempts).toHaveLength(2);
    expect(result.body).toContain("blocked by policy");
    expect(result.body).toContain("no such model here");
  }, 30_000);

  test("an unreachable provider is answered 424 connection_error, never 401", async () => {
    setEnv("CLAUDISH_RECOVERY", "0");
    const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = gone.port as number;
    gone.stop(true);
    const proxy = await proxyFor([port]);
    const result = await postMessage(proxy.url, { model: "ep1@m1" });

    expect(result.status).toBe(424);
    expect(result.headers.get(CONNECTION_FAULT_HEADER)).toBe("1");
    expect(JSON.parse(result.body).error.type).toBe("connection_error");
  }, 30_000);

  test("a context overflow and a real upstream 400 stay 400", async () => {
    const overflow = upstream(400, {
      type: "invalid_request_error",
      code: "context_length_exceeded",
      message: "This model's maximum context length is 128000 tokens",
    });
    const invalid = upstream(400, { type: "invalid_request_error", message: "messages: bad role" });
    const proxy = await proxyFor([overflow.port, invalid.port]);

    const tooLong = await postMessage(proxy.url, { model: "ep1@m1" });
    expect(tooLong.status).toBe(400);
    expect(JSON.parse(tooLong.body).error.message).toStartWith("prompt is too long");

    const bad = await postMessage(proxy.url, { model: "ep2@m2" });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("messages: bad role");
  }, 30_000);

  test("a claudish serve client gets a readable error body for a refused slot", async () => {
    const provider = upstream(403, { type: "permission_error", message: "blocked by policy" });
    // Holds the config with the endpoint while the serve proxy runs.
    await proxyFor([provider.port]);
    const slots = new Map([["gpt-slot", { provider: "ep1", model: "m1" }]] as const);
    const serve = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      serveProxyOptions(new Map(slots), ["gpt-slot"], false)
    );
    cleanups.push(() => serve.shutdown());
    const response = await fetch(`${serve.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-slot",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(response.status).toBe(424);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.json();
    expect(body.type).toBe("error");
    expect(body.error.message).toContain("blocked by policy");
  }, 30_000);

  for (const status of [400, 401, 403, 429]) {
    test(`Anthropic's own ${status} reaches Claude Code unchanged`, async () => {
      const anthropic = upstream(
        status,
        { type: "some_error", message: "Anthropic said so" },
        { "retry-after": "7" }
      );
      setEnv("CLAUDISH_TEST_UPSTREAM", anthropic.origin);
      const proxy = await proxyFor([]);
      const result = await postMessage(proxy.url, {
        model: "claude-haiku-5-5",
        headers: { authorization: "Bearer sk-ant-oat01-fake-0000000000" },
      });
      expect(anthropic.hits()).toBe(1);
      expect(result.status).toBe(status);
      expect(result.headers.get("retry-after")).toBe("7");
      expect(result.headers.get("x-should-retry")).toBeNull();
      expect(JSON.parse(result.body)).toEqual({
        type: "error",
        error: { type: "some_error", message: "Anthropic said so" },
      });
    }, 30_000);
  }
});

describe("withClientStatus", () => {
  const refusal = (error: Record<string, unknown>, status = 400, headers = {}) =>
    Response.json({ type: "error", error }, { status, headers });

  test("leaves every other answer the same object", async () => {
    const answers = [
      new Response("event: message_start\n\n", { status: 200 }),
      refusal({ type: "overloaded_error", message: "held", upstream_status: 503 }, 503, {
        "x-claudish-recovery": "1",
      }),
      refusal({ type: "overloaded_error", message: "cut" }, 503, connectionFaultHeaders()),
      refusal({ type: "rate_limit_error", message: "slow down", upstream_status: 429 }, 429),
      refusal({ type: "invalid_request_error", message: "outdated", upstream_status: 426 }),
      refusal({
        type: "invalid_request_error",
        message: "prompt is too long — provider said 403",
        upstream_status: 403,
      }),
      new Response("not json", { status: 400 }),
    ];
    for (const answer of answers) expect(await withClientStatus(answer, undefined)).toBe(answer);
    // The body was only peeked at.
    expect(await answers.at(-1)?.text()).toBe("not json");
  });

  test("a non-streamed turn whose stream ended in a terminal error is answered 424", async () => {
    const refused = { type: "invalid_request_error", message: "cyber_policy: flagged" };
    const answer = await withClientStatus(refusal(refused, 400, streamFailureHeaders()), undefined);
    expect(answer.status).toBe(424);
    expect(hasStreamFailureMarker(answer.headers)).toBe(true);
    expect((await answer.json()).error).toEqual(refused);

    const overflow = refusal(
      { type: "invalid_request_error", message: "prompt is too long: 300000 tokens" },
      400,
      streamFailureHeaders()
    );
    expect(await withClientStatus(overflow, undefined)).toBe(overflow);
    const retryable = refusal({ type: "api_error", message: "cut" }, 500, streamFailureHeaders());
    expect(await withClientStatus(retryable, undefined)).toBe(retryable);
  });

  test("keeps the body bytes and the headers of an answer it rewrites", async () => {
    const answer = refusal(
      { type: "invalid_request_error", message: "é", upstream_status: 401 },
      400,
      {
        "x-claudish-auth-verdict": "terminal",
      }
    );
    const before = await answer.clone().text();
    const rewritten = await withClientStatus(answer, undefined);
    expect(rewritten.status).toBe(424);
    expect(rewritten.headers.get("x-claudish-auth-verdict")).toBe("terminal");
    expect(await rewritten.text()).toBe(before);
  });
});
