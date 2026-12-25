/**
 * A native request the Claude account pool signs writes one usage-ledger row per
 * account attempt: a quota rejection at once, the answer once its body ends,
 * with the tokens it reported and no label. A request the pool does not take
 * part in writes none.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
  "CLAUDISH_ALLOWANCE_LEDGER",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, beforeEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-native-ledger-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ALLOWANCE_LEDGER = "on";

const originalFetch = globalThis.fetch;
const { Hono } = await import("hono");
const { NativeHandler } = await import("./native-handler.js");
const { setNativePoolScope } = await import("./shared/native-account-swap.js");
const { FollowTrigger } = await import("../auth/accounts/claude-follow-trigger.js");
const { flushUsageLedger } = await import("../auth/accounts/ledger/ledger-writer.js");
const { statsOutput } = await import("../accounts-cli/views/stats-view.js");
const { H, INBOUND_BEARER, T, T_ACCESS, nativePoolSetup } = await import(
  "./shared/native-account-swap.test-helper.js"
);
type Setup = Awaited<ReturnType<typeof nativePoolSetup>>;

const setups: Setup[] = [];
let accountsDir = "";
let n = 0;
beforeEach(async () => {
  // The ledger's queue is shared by the process and picks a row's directory when
  // it is drained, so a row queued earlier is written out before each new directory.
  process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "earlier-rows");
  await flushUsageLedger();
  accountsDir = join(scratch, `ledger-${++n}`);
  process.env.CLAUDISH_ACCOUNTS_DIR = accountsDir;
});
afterEach(() => {
  globalThis.fetch = (() => {
    throw new Error("no network in this test");
  }) as unknown as typeof fetch;
  for (const setup of setups.splice(0)) setup.cleanup();
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const WINDOWS = {
  "anthropic-ratelimit-unified-5h-utilization": "0.41",
  "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
};
const QUOTA = {
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
  "content-type": "application/json",
};
const quotaRejection = () =>
  new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }),
    { status: 429, headers: QUOTA }
  );
const okJson = () =>
  new Response(
    JSON.stringify({
      id: "msg",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "fine" }],
      usage: {
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 11,
        cache_creation_input_tokens: 2,
      },
    }),
    { status: 200, headers: { "content-type": "application/json", ...WINDOWS } }
  );
const okStream = () => {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { id: "msg", usage: { input_tokens: 9, cache_read_input_tokens: 4 } },
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 6 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  return new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

async function harness(
  upstream: (authorization: string, n: number) => Response,
  opts: { pooled?: boolean } = {}
) {
  const s = await nativePoolSetup();
  setups.push(s);
  const outbound: string[] = [];
  const trigger = new FollowTrigger({
    spawn: () => new Promise(() => {}),
    suspend: async () => {},
  });
  const handler = new NativeHandler(undefined, undefined, undefined, undefined, {
    followTrigger: trigger,
  });
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    outbound.push(authorization);
    return upstream(authorization, outbound.length);
  }) as unknown as typeof fetch;
  const app = new Hono();
  app.post("/v1/messages", async (c) => {
    if (opts.pooled ?? true) setNativePoolScope(c, { item: s.b1, follow: true });
    return handler.handle(c, {
      model: "claude-opus-4-1",
      max_tokens: 16,
      metadata: { user_id: JSON.stringify({ session_id: "s-123" }) },
      messages: [{ role: "user", content: "hi" }],
    });
  });
  return {
    outbound,
    send: async () => {
      const response = await app.request("/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${INBOUND_BEARER}`, "content-type": "application/json" },
        body: "{}",
      });
      await response.text();
      await flushUsageLedger();
      return response;
    },
  };
}

function rawRows(): Record<string, unknown>[] {
  const raw = join(accountsDir, "usage", "raw");
  let names: string[] = [];
  try {
    names = readdirSync(raw);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => readFileSync(join(raw, name), "utf8").trim().split("\n"))
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

test("T serves a JSON answer: one row with its tokens and windows, no label", async () => {
  const h = await harness(() => okJson());
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
  const rows = rawRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    kind: "response",
    provider: "native-anthropic",
    accountId: T,
    label: null,
    session: "s-123",
    model: "claude-opus-4-1",
    outcome: "ok",
    inTok: 7,
    outTok: 3,
    cacheReadTok: 11,
    cacheWriteTok: 2,
    finalInTok: 20,
  });
  expect((rows[0]?.windows as unknown[] | null)?.length).toBeGreaterThan(0);
  const bytes = JSON.stringify(rows);
  expect(bytes).not.toContain(T_ACCESS);
  expect(bytes).not.toContain(INBOUND_BEARER);
  expect(bytes).not.toContain("target");

  const lines = (await statsOutput("native-anthropic", undefined, { json: false })) as string[];
  expect(lines.join("\n")).not.toContain("no usage records yet");
  expect(lines.join("\n")).toContain("1 request");
});

test("T serves a stream: the row is written when the body ends, with the stream's usage", async () => {
  const h = await harness(() => okStream());
  await h.send();
  const rows = rawRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    accountId: T,
    outcome: "ok",
    inTok: 9,
    cacheReadTok: 4,
    outTok: 6,
  });
});

test("T's quota rejection, then H serves on its own bearer: two rows, the rejection billed nothing", async () => {
  const h = await harness((authorization) =>
    authorization === `Bearer ${T_ACCESS}` ? quotaRejection() : okJson()
  );
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`, `Bearer ${INBOUND_BEARER}`]);
  const rows = rawRows();
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ accountId: T, outcome: "quota", inTok: 0, outTok: 0 });
  expect(rows[1]).toMatchObject({ accountId: H, outcome: "ok", inTok: 7, outTok: 3 });
  expect(String(rows[0]?.id).split(":")[0]).toBe(String(rows[1]?.id).split(":")[0]);
});

test("a 401 to T's stored login: one error row", async () => {
  const h = await harness(
    () =>
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
  );
  const response = await h.send();
  expect(response.status).toBe(403);
  const rows = rawRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ accountId: T, outcome: "error", inTok: 0 });
});

test("a request the pool does not take part in writes no row", async () => {
  const h = await harness(() => okJson(), { pooled: false });
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${INBOUND_BEARER}`]);
  expect(rawRows()).toEqual([]);
});
