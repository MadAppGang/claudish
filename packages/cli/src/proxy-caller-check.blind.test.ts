import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createConnection } from "node:net";
import { MODEL, cleanEnv, temp } from "./test-helpers/claude-behaviour.js";

const childFlag = "T_PROXY_HTTP_CONTRACT_CHILD";
const tokenPattern = /clsh_[A-Za-z0-9_-]{43}/;
const newToken = () => "clsh_" + randomBytes(32).toString("base64url");
const configuredToken = randomBytes(32).toString("base64url");
const key = ["not", "an", "anthropic", "key"].join("_");
const login = "Bearer " + ["sk", "ant", "oat01", "not.a.real.login"].join("-");
const messagesPath = "/v1/messages";
const payload = {
  model: MODEL,
  max_tokens: 8,
  messages: [{ role: "user", content: "hi" }],
};

function noCorsHeaders(headers: Headers) {
  const corsHeaders: string[] = [];
  headers.forEach((_value, name) => {
    if (name.startsWith("access-control-")) corsHeaders.push(name);
  });
  expect(corsHeaders).toEqual([]);
}

function post(base: string, path = messagesPath, headers: HeadersInit = {}, model = MODEL) {
  return fetch(base + path, {
    method: "POST",
    headers: new Headers({ "content-type": "application/json", ...headers }),
    body: JSON.stringify({ ...payload, model }),
  });
}

async function rawGet(port: number, path: string, host: string) {
  const raw = await new Promise<string>((resolve, reject) => {
    let received = "";
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    socket.on("end", () => resolve(received));
    socket.on("error", reject);
    socket.setTimeout(4_000, () => socket.destroy(new Error("Local HTTP request timed out")));
  });
  const end = raw.indexOf("\r\n\r\n");
  const [statusLine, ...lines] = raw.slice(0, end).split("\r\n");
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  let body = raw.slice(end + 4);
  if (headers.get("transfer-encoding") === "chunked") {
    let decoded = "";
    while (body.length) {
      const sizeEnd = body.indexOf("\r\n");
      const size = Number.parseInt(body.slice(0, sizeEnd), 16);
      if (!size) break;
      const start = sizeEnd + 2;
      decoded += body.slice(start, start + size);
      body = body.slice(start + size + 2);
    }
    body = decoded;
  }
  return new Response(body, { status: Number(statusLine.split(" ")[1]), headers });
}

if (process.env[childFlag] !== "1") {
  test("proxy HTTP contract with an isolated home", () => {
    const home = temp();
    try {
      const child = Bun.spawnSync([process.execPath, "--no-env-file", "test", import.meta.path], {
        env: {
          ...cleanEnv(home),
          [childFlag]: "1",
          CLAUDISH_ANTHROPIC_API_BILLING: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      const output = child.stdout.toString() + child.stderr.toString();
      expect(child.exitCode, output).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 35_000);
} else {
  // Set here and not in the spawn's `env`: the test preload deletes every provider
  // credential a `bun test` process starts with, before this file loads.
  process.env.ANTHROPIC_API_KEY = key;
  const upstreamCalls: Array<{ path: string; headers: Headers }> = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      upstreamCalls.push({ path: url.pathname + url.search, headers: request.headers });
      if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 7 });
      const { stream } = (await request.json()) as { stream?: boolean };
      const message = {
        id: "msg_local",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [{ type: "text", text: "stub reply" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (!stream) return Response.json(message);
      const events = [
        { type: "message_start", message: { ...message, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "stub reply" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } }
      );
    },
  });

  const catalogStub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  process.env.CLAUDISH_TEST_UPSTREAM = upstream.url.origin;
  process.env.CLAUDISH_CATALOG_URL = catalogStub.url.origin + "/queryModels?catalog=slim";
  const localReplies: Array<{ status: number; body?: unknown }> = [];
  const blockedFetches: string[] = [];
  const originalFetch = globalThis.fetch;
  const guardedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    // The tokenizer loads its WebAssembly (Wasm) from memory.
    if (url.protocol === "data:") return originalFetch(input, init);
    // The explicit Claude API transport can use the catalog endpoint directly.
    if (url.origin === "https://api.anthropic.com") {
      const localUrl = new URL(url.pathname + url.search, upstream.url);
      return originalFetch(input instanceof Request ? new Request(localUrl, input) : localUrl, {
        ...init,
        redirect: "manual",
      });
    }
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
      blockedFetches.push(url.origin);
      throw new Error("Only loopback HTTP is permitted in this suite");
    }
    const response = await originalFetch(input, { ...init, redirect: "manual" });
    if (url.port !== String(upstream.port) && url.pathname.endsWith(messagesPath)) {
      localReplies.push({
        status: response.status,
        body: response.headers.get("content-type")?.includes("application/json")
          ? await response.clone().json()
          : undefined,
      });
    }
    return response;
  };
  globalThis.fetch = Object.assign(guardedFetch, {
    preconnect(url: string | URL) {
      if (new URL(url).hostname !== "127.0.0.1") {
        blockedFetches.push(new URL(url).origin);
        throw new Error("Only loopback preconnect is permitted in this suite");
      }
      originalFetch.preconnect(url);
    },
  });

  const { writeAllModelsCache } = await import("./providers/all-models-cache.js");
  const { default: catalog } = await import(
    "./test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json"
  );
  writeAllModelsCache({
    ...catalog,
    lastUpdated: new Date().toISOString(),
  } as Parameters<typeof writeAllModelsCache>[0]);
  const apiModel = "anthropic@claude-sonnet-5-5";
  const { createProxyServer } = await import("./proxy-server.js");
  const { redactSecrets } = await import("./redact.js");
  const { log, logStderr, setDiagOutput } = await import("./logger.js");
  type Proxy = Awaited<ReturnType<typeof createProxyServer>>;
  const proxies: Proxy[] = [];
  const liveTokenOptions = { quiet: true, hooks: false, callerToken: configuredToken } as const;
  let configured: Proxy;
  let generated: Proxy;
  let origin: string;
  let tokenBase: string;

  async function start(token?: string) {
    const proxy = await createProxyServer(
      0,
      undefined,
      undefined,
      false,
      key,
      undefined,
      token === undefined ? { quiet: true, hooks: false } : liveTokenOptions
    );
    proxies.push(proxy);
    return proxy;
  }

  beforeAll(async () => {
    configured = await start(configuredToken);
    generated = await start();
    origin = `http://127.0.0.1:${configured.port}`;
    tokenBase = `${origin}/${configuredToken}`;
  });

  afterAll(async () => {
    try {
      await Promise.all(proxies.map((proxy) => proxy.shutdown()));
    } finally {
      upstream.stop(true);
      catalogStub.stop(true);
    }
    expect(blockedFetches).toEqual([]);
  });

  async function refused(
    send: () => Promise<Response>,
    proxy = configured,
    token = configuredToken
  ) {
    const count = proxy.modelRequestCount();
    const before = upstreamCalls.length;
    const reply = await send();
    const body = await reply.text();
    expect(upstreamCalls.length).toBe(before);
    expect(proxy.modelRequestCount()).toBe(count);
    expect(reply.status).toBe(403);
    expect(JSON.parse(body)).toMatchObject({
      type: "error",
      error: { type: "permission_error", message: expect.any(String) },
    });
    expect(body).not.toContain(token);
    noCorsHeaders(reply.headers);
  }

  test("returns the configured token as the first and only URL segment", () => {
    expect(configured.url).toBe(tokenBase);
  });

  test("generates distinct tokens in the public URL for two proxies", async () => {
    const other = await start();
    const extract = (proxy: Proxy) => {
      const url = new URL(proxy.url);
      expect(url.origin).toBe(`http://127.0.0.1:${proxy.port}`);
      expect(url.pathname).toMatch(new RegExp(`^/${tokenPattern.source}$`));
      expect(url.search + url.hash).toBe("");
      return url.pathname;
    };
    expect(extract(other)).not.toBe(extract(generated));
  });

  test("GET /health answers 200 without a token", async () => {
    const response = await fetch(origin + "/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    noCorsHeaders(response.headers);
  });

  test("forwards an inbound login bearer unchanged", async () => {
    const before = upstreamCalls.length;
    const reply = await post(generated.url, messagesPath, { authorization: login });
    await reply.text();
    expect(reply.status).toBe(200);
    expect(upstreamCalls.slice(before).map((call) => call.headers.get("authorization"))).toEqual([
      login,
    ]);
  });

  test.each([
    ["evil.example", "evil.example"],
    ["evil.example with port", "evil.example:PORT"],
    ["wildcard address", "0.0.0.0:PORT"],
    ["empty value", ""],
    ["userinfo syntax", "127.0.0.1@evil.example"],
    ["loopback lookalike", "localhost.evil.example"],
  ])("rejects Host with %s", async (_name, host) => {
    await refused(() =>
      rawGet(
        configured.port,
        `/${configuredToken}/health`,
        host.replace("PORT", String(configured.port))
      )
    );
  });

  test.each([
    "127.0.0.1",
    "127.42.1.8",
    "127.42.1.8:4321",
    "localhost",
    "localhost:4321",
    "[::1]",
    "[::1]:4321",
  ])("accepts the loopback Host %s", async (host) => {
    const reply = await rawGet(configured.port, "/health", host);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ status: "ok" });
    noCorsHeaders(reply.headers);
  });

  test.each([
    ["empty", ""],
    ["null", "null"],
    ["external", "https://evil.example"],
    ["same origin", "loopback"],
  ])("rejects the %s Origin even with a valid path token", async (_name, value) => {
    await refused(() =>
      post(tokenBase, messagesPath, { origin: value === "loopback" ? origin : value })
    );
  });

  test.each(["cross-site", "same-site", "same-origin", "", "unrecognized"])(
    "rejects Sec-Fetch-Site %j even with a valid path token",
    async (value) => {
      await refused(() => post(tokenBase, messagesPath, { "sec-fetch-site": value }));
    }
  );

  test("accepts Sec-Fetch-Site none", async () => {
    const reply = await fetch(tokenBase + "/health", { headers: { "sec-fetch-site": "none" } });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ status: "ok" });
    noCorsHeaders(reply.headers);
  });

  test.each([
    ["untrusted Host", "host", "evil.example"],
    ["Origin", "origin", "null"],
    ["Sec-Fetch-Site", "sec-fetch-site", "same-origin"],
  ])("GET /health still rejects %s", async (_name, header, value) => {
    await refused(() =>
      header === "host"
        ? rawGet(configured.port, "/health", value)
        : fetch(origin + "/health", { headers: { [header]: value } })
    );
  });

  test.each([
    ["missing", messagesPath],
    ["one character longer", `/${configuredToken}A${messagesPath}`],
    ["one character shorter", `/${configuredToken.slice(0, -1)}${messagesPath}`],
    [
      "one character changed",
      `/${configuredToken.slice(0, -1)}${configuredToken.endsWith("A") ? "B" : "A"}${messagesPath}`,
    ],
    ["in the query string", `${messagesPath}?token=${configuredToken}`],
    ["in a later segment", `/other/${configuredToken}${messagesPath}`],
  ])("rejects a token that is %s", async (_name, path) => {
    await refused(() => post(origin, path, { authorization: login }));
  });

  test.each([
    ["GET", "/"],
    ["GET", "/v1/models"],
    ["POST", "/v1/messages/count_tokens"],
    ["GET", "/v1/probe-discover"],
    ["GET", "/unknown"],
    ["OPTIONS", messagesPath],
    ["POST", "/health"],
  ])("checks the token on %s %s", async (method, path) => {
    await refused(() => fetch(origin + path, { method }));
  });

  test("rejects browser preflight even with the right path token", async () => {
    await refused(() =>
      fetch(tokenBase + messagesPath, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      })
    );
  });

  test.each(["/", "/health", "/v1/models"])("serves authenticated GET %s", async (path) => {
    const reply = await fetch(tokenBase + path);
    await reply.text();
    expect(reply.status).toBe(200);
    noCorsHeaders(reply.headers);
  });

  test("preserves the messages query string after the token segment", async () => {
    const before = upstreamCalls.length;
    const reply = await post(tokenBase, messagesPath + "?beta=true", { authorization: login });
    await reply.text();
    expect(reply.status).toBe(200);
    expect(upstreamCalls.slice(before).map((call) => call.path)).toEqual([
      "/v1/messages?beta=true",
    ]);
    noCorsHeaders(reply.headers);
  });

  test("serves authenticated count_tokens requests", async () => {
    const reply = await post(tokenBase, "/v1/messages/count_tokens", { authorization: login });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ input_tokens: 7 });
    noCorsHeaders(reply.headers);
  });

  test("dispatches authenticated probe discovery with its provider query", async () => {
    const reply = await fetch(tokenBase + "/v1/probe-discover?provider=contract-unknown-provider");
    const body = await reply.text();
    expect(reply.status, body).toBe(404);
    expect(JSON.parse(body)).toEqual(expect.objectContaining({ model: null }));
    noCorsHeaders(reply.headers);
  });

  test.each(["authorization", "x-api-key"])(
    "accepts a configured token via %s without forwarding it",
    async (header) => {
      const before = upstreamCalls.length;
      const value = header === "authorization" ? "Bearer " + configuredToken : configuredToken;
      const reply = await post(origin, messagesPath, { [header]: value });
      await reply.text();
      expect(reply.status).toBe(200);
      const calls = upstreamCalls.slice(before);
      expect(calls).toHaveLength(1);
      const forwarded = calls[0]!.headers as Headers & Iterable<[string, string]>;
      for (const [, value] of forwarded) expect(value).not.toContain(configuredToken);
      expect(calls[0]!.headers.get("x-api-key")).toBe(key);
      noCorsHeaders(reply.headers);
    }
  );

  test.each(["authorization", "x-api-key"])("rejects a generated token via %s", async (header) => {
    const url = new URL(generated.url);
    expect(url.pathname).toMatch(new RegExp(`^/${tokenPattern.source}$`));
    const token = url.pathname.slice(1);
    const value = header === "authorization" ? "Bearer " + token : token;
    await refused(() => post(url.origin, messagesPath, { [header]: value }), generated, token);
  });

  test("redactSecrets removes a token that this process never registered", () => {
    const foreignToken = newToken();
    const result = redactSecrets(`before http://127.0.0.1:1234/${foreignToken}/health after`);
    expect(result).not.toContain(foreignToken);
    expect(result).toContain("before");
    expect(result).toContain("/health after");
  });

  test.each([
    ["log", (text: string) => log(text, true)],
    ["logStderr", logStderr],
  ] as const)(
    "%s omits the token from the diagnostic text while the proxy runs",
    (_name, write) => {
      const lines: string[] = [];
      const consoleLog = spyOn(console, "log").mockImplementation((text: string) =>
        lines.push(text)
      );
      setDiagOutput({ write: (text) => lines.push(text), cleanup() {} });
      try {
        write("proxy address marker " + tokenBase);
        const output = lines.join("\n");
        expect(output).toContain("proxy address marker");
        expect(output).not.toContain(configuredToken);
      } finally {
        setDiagOutput(null);
        consoleLog.mockRestore();
      }
    }
  );

  describe("native signing in the MCP and TUI proxies", () => {
    // These shared listeners have process lifetime. This file runs in a disposable process.
    let runPrompt: typeof import("./mcp-server.js").runPromptViaProxy;
    let probeUrl: string;
    beforeAll(async () => {
      ({ runPromptViaProxy: runPrompt } = await import("./mcp-server.js"));
      const { ensureProbeProxy } = await import("./tui/probe-proxy.js");
      probeUrl = await ensureProbeProxy();
    });

    test("runPromptViaProxy refuses a bare name without upstream traffic", async () => {
      const requests = upstreamCalls.length;
      const replies = localReplies.length;
      await runPrompt(MODEL, "hi").catch(() => undefined);
      expect(upstreamCalls.length).toBe(requests);
      expect(localReplies.slice(replies)).toEqual([
        {
          status: 401,
          body: expect.objectContaining({
            type: "error",
            error: expect.objectContaining({ type: "authentication_error" }),
          }),
        },
      ]);
    });

    test("runPromptViaProxy still signs an explicit anthropic@ spec with the API key", async () => {
      const before = upstreamCalls.length;
      const result = await runPrompt(apiModel, "hi");
      expect(result.content).toBe("stub reply");
      expect(upstreamCalls.slice(before).map((call) => call.headers.get("x-api-key"))).toEqual([
        key,
      ]);
    });

    test("ensureProbeProxy refuses a bare name without upstream traffic", async () => {
      const before = upstreamCalls.length;
      const response = await post(probeUrl);
      expect(upstreamCalls.length).toBe(before);
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        type: "error",
        error: { type: "authentication_error" },
      });
      noCorsHeaders(response.headers);
    });

    test("ensureProbeProxy still signs an explicit anthropic@ spec with the API key", async () => {
      const before = upstreamCalls.length;
      const response = await post(probeUrl, messagesPath, {}, apiModel);
      const body = await response.text();
      expect(response.status, body).toBe(200);
      expect(upstreamCalls.slice(before).map((call) => call.headers.get("x-api-key"))).toEqual([
        key,
      ]);
    });
  });
}
