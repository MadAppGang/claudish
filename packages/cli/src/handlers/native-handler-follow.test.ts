/**
 * Automatic follow, the proxy's side. A response that is neither a unified
 * quota rejection nor a 401, to a request signed with claudish's stored token
 * for T, while the account Claude Code holds (H) is exhausted, starts one
 * follow child; it is never awaited. Inside the follow window a request whose
 * bearer is bound to H is forwarded as it came, never signed with T's stored
 * token, and H's quota rejection is answered with claudish's transient 429.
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
// Restored at the end: one Bun process runs every test file.
const ENV_KEYS = [
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDISH_DISABLE_KEYCHAIN",
  "CLAUDISH_ACCOUNT_STORE",
  "CLAUDISH_ACCOUNTS_DIR",
];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const scratch = mkdtempSync(join(tmpdir(), "claudish-native-follow-"));
process.env.HOME = join(scratch, "home");
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude-config");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDISH_DISABLE_KEYCHAIN = "1";
process.env.CLAUDISH_ACCOUNT_STORE = "file";
process.env.CLAUDISH_ACCOUNTS_DIR = join(scratch, "accounts");

const originalFetch = globalThis.fetch;
const { Hono } = await import("hono");
const { NativeHandler } = await import("./native-handler.js");
const { setNativePoolScope } = await import("./shared/native-account-swap.js");
const { FollowTrigger, itemBindingKey } = await import("../auth/accounts/claude-follow-trigger.js");
const { claudeAccountNode } = await import("../auth/accounts/state-store.js");
const { setClaudePriority } = await import("../auth/accounts/priority.js");
const { fingerprintOf } = await import("../auth/accounts/token-store.js");
const { flushUsageLedger } = await import("../auth/accounts/ledger/ledger-writer.js");
const { H, INBOUND_BEARER, T, T_ACCESS, nativePoolSetup } = await import(
  "./shared/native-account-swap.test-helper.js"
);
type Setup = Awaited<ReturnType<typeof nativePoolSetup>>;
type SpawnArgs = { to: string; from: string; item: string };

const setups: Setup[] = [];
afterEach(() => {
  globalThis.fetch = (() => {
    throw new Error("no network in this test");
  }) as unknown as typeof fetch;
  for (const setup of setups.splice(0)) setup.cleanup();
});
afterAll(async () => {
  // A queued ledger row picks its directory when it is drained, so the rows still
  // queued are written to the scratch directory before the environment is restored.
  await flushUsageLedger();
  globalThis.fetch = originalFetch;
  setKeychainTestDeps(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const heldRef = { provider: "native-anthropic" as const, id: H, label: "held" };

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
const perMinute = () =>
  new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow" } }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } }
  );
const ok = (text = "fine") =>
  new Response(
    JSON.stringify({
      id: "msg",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

interface Harness {
  s: Setup;
  spawns: SpawnArgs[];
  outbound: string[];
  send(bearer?: string): Promise<Response>;
}

async function harness(
  upstream: (authorization: string, n: number) => Response,
  opts: { spawn?: (args: SpawnArgs) => Promise<number | null>; follow?: boolean } = {}
): Promise<Harness> {
  const s = await nativePoolSetup();
  setups.push(s);
  const spawns: SpawnArgs[] = [];
  const outbound: string[] = [];
  const trigger = new FollowTrigger({
    spawn: (args) => {
      spawns.push(args);
      return opts.spawn ? opts.spawn(args) : new Promise(() => {});
    },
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
    setNativePoolScope(c, { item: s.b1, follow: opts.follow ?? true });
    return handler.handle(c, {
      model: "claude-opus-4-1",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    });
  });
  return {
    s,
    spawns,
    outbound,
    send: async (bearer = INBOUND_BEARER) =>
      app.request("/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: "{}",
      }),
  };
}

async function exhaustHeld(s: Setup): Promise<void> {
  await s.state.markExhausted(heldRef, Date.now() + 3_600_000);
}

test("T serves while H is exhausted: one follow child, H -> T on H's item", async () => {
  const h = await harness(() => ok());
  await exhaustHeld(h.s);
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
  expect(h.spawns).toEqual([{ to: T, from: H, item: itemBindingKey(h.s.b1) }]);
  // A second served request while the first child runs starts none.
  await h.send();
  expect(h.spawns).toHaveLength(1);
});

test("a launch that may not follow (print mode) signs from the pool and spawns nothing", async () => {
  const h = await harness(() => ok(), { follow: false });
  await exhaustHeld(h.s);
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
  expect(h.spawns).toEqual([]);
});

test("a spawner that never resolves does not delay the response", async () => {
  const h = await harness(() => ok());
  await exhaustHeld(h.s);
  const started = performance.now();
  const response = await h.send();
  expect(await response.json()).toMatchObject({ type: "message" });
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(h.spawns).toHaveLength(1);
});

test("H still serves and T comes first in the order: T signs, and the login returns to T", async () => {
  const h = await harness(() => ok());
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
  expect(h.spawns).toEqual([{ to: T, from: H, item: itemBindingKey(h.s.b1) }]);
});

/** Pins H first, so H fills before T and a T request is no return. */
async function heldFirst(s: Setup): Promise<void> {
  setClaudePriority(() => s.config, [H, T]);
}

/** H is the account in use, with one window's reading at `used` and no switch-at set. */
async function heldAt(s: Setup, used: number, slot: "5h" | "7d" = "7d"): Promise<void> {
  await s.state.setActive("native-anthropic", H);
  await s.state.recordUsage(heldRef, {
    observedAt: Date.now() - 1_000,
    windows: [{ slot, displayId: slot, usedFraction: used, resetAt: Date.now() + 3_600_000 }],
  });
}

for (const slot of ["7d", "5h"] as const) {
  test(`H at 99 % of its ${slot} window: signed on T before any rejection, and the switch starts`, async () => {
    const h = await harness(() => ok());
    await heldAt(h.s, 0.99, slot);
    const response = await h.send();
    expect(response.status).toBe(200);
    expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
    expect(h.spawns).toEqual([{ to: T, from: H, item: itemBindingKey(h.s.b1) }]);
  });

  test(`H first in the order at 98 % of its ${slot} window: H keeps serving, no switch`, async () => {
    const h = await harness(() => ok());
    await heldFirst(h.s);
    await heldAt(h.s, 0.98, slot);
    const response = await h.send();
    expect(response.status).toBe(200);
    expect(h.outbound).toEqual([`Bearer ${INBOUND_BEARER}`]);
    expect(h.spawns).toEqual([]);
  });
}

test("a per-minute 429 to T: no follow child", async () => {
  const h = await harness(() => perMinute());
  await exhaustHeld(h.s);
  const response = await h.send();
  expect(response.status).toBe(429);
  expect(h.spawns).toEqual([]);
});

test("a unified quota rejection to T: no follow child", async () => {
  const h = await harness(() => quotaRejection());
  await exhaustHeld(h.s);
  const response = await h.send();
  expect(response.status).toBe(429);
  expect(h.outbound[0]).toBe(`Bearer ${T_ACCESS}`);
  expect(h.spawns).toEqual([]);
});

test("a 401 to T's stored token: no follow child", async () => {
  const h = await harness(
    () =>
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
  );
  await exhaustHeld(h.s);
  await h.send();
  expect(h.spawns).toEqual([]);
});

test("follow off: no follow child", async () => {
  const h = await harness(() => ok());
  const doc = JSON.parse(readFileSync(h.s.config, "utf8"));
  doc.subscriptionAccounts["native-anthropic"].follow = "off";
  writeFileSync(h.s.config, JSON.stringify(doc));
  await exhaustHeld(h.s);
  await h.send();
  expect(h.spawns).toEqual([]);
});

test("a suspended follow: no follow child", async () => {
  const h = await harness(() => ok());
  await exhaustHeld(h.s);
  await h.s.state.commitFollow(() => ({ followSuspended: { at: Date.now(), reason: "x" } }));
  await h.send();
  expect(h.spawns).toEqual([]);
});

test("a child that exits 3 suspends the follow in this process too", async () => {
  const suspended: string[] = [];
  const trigger = new FollowTrigger({
    spawn: async () => 3,
    suspend: async (reason) => {
      suspended.push(reason);
    },
  });
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(suspended).toHaveLength(1);
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(false);
});

test("a child that exits 1 backs off; one that exits 0 waits 60 s", async () => {
  let now = 1_000_000;
  const codes = [1, 0];
  const trigger = new FollowTrigger({
    spawn: async () => codes.shift() ?? 0,
    suspend: async () => {},
    now: () => now,
  });
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  now += 9 * 60_000;
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(false);
  now += 2 * 60_000;
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  now += 30_000;
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(false);
  now += 31_000;
  expect(trigger.fire({ item: "k", from: H, to: T })).toBe(true);
});

// ---------------------------------------------------------------------------
// The follow window
// ---------------------------------------------------------------------------

/** The switch H -> T has committed: T is Claude Code's, H's bearer stays bound to H. */
async function switched(s: Setup, at: number): Promise<void> {
  await s.state.commitOwnership((doc) => {
    const held = claudeAccountNode(doc, H);
    held.owner = "claudish";
    delete held.heldItem;
    held.boundAccess = fingerprintOf(INBOUND_BEARER);
    const target = claudeAccountNode(doc, T);
    target.owner = "claude-code";
    target.heldItem = { ...s.b1 };
    target.boundAccess = fingerprintOf("sk-ant-oat01-the-new-login");
  });
  await s.state.commitFollow(() => ({
    lastFollow: { at, from: H, to: T, outcome: "switched", item: itemBindingKey(s.b1) },
  }));
}

function claimOn(s: Setup, startedAt: number) {
  return s.state.commitFollow(() => ({
    follow: {
      id: "claim",
      from: H,
      to: T,
      item: itemBindingKey(s.b1),
      pid: process.pid,
      lstart: "x",
      startedAt,
    },
  }));
}

test("in the window after the commit, H's quota rejection is the transient 429", async () => {
  const h = await harness(() => quotaRejection());
  await exhaustHeld(h.s);
  await switched(h.s, Date.now());
  const response = await h.send();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-claudish-auth-verdict")).toBe("transient");
  const body = await response.text();
  expect(body).toContain("retry this request");
  expect(body).not.toContain(INBOUND_BEARER);
  expect(h.outbound).toEqual([`Bearer ${INBOUND_BEARER}`]);
  expect(h.spawns).toEqual([]);
});

test("while the claim is open, H's bearer is never signed with T's stored token", async () => {
  const h = await harness(() => quotaRejection());
  await exhaustHeld(h.s);
  await claimOn(h.s, Date.now());
  const response = await h.send();
  expect(h.outbound).toEqual([`Bearer ${INBOUND_BEARER}`]);
  expect(h.outbound.some((auth) => auth.includes(T_ACCESS))).toBe(false);
  expect(response.status).toBe(429);
  expect(response.headers.get("x-claudish-auth-verdict")).toBe("transient");
  expect(h.spawns).toEqual([]);
});

test("after the window, H's quota rejection reaches the client as it came", async () => {
  const h = await harness(() => quotaRejection());
  await exhaustHeld(h.s);
  await switched(h.s, Date.now() - 120_000);
  const response = await h.send();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-claudish-auth-verdict")).toBeNull();
  expect(response.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
});

test("in the window, a bearer not bound to H gets its rejection as it came", async () => {
  const h = await harness(() => quotaRejection());
  await switched(h.s, Date.now());
  const response = await h.send("sk-ant-oat01-somebody-else");
  expect(response.status).toBe(429);
  expect(response.headers.get("x-claudish-auth-verdict")).toBeNull();
});

test("in the window, a success with H's bearer is forwarded unchanged", async () => {
  const h = await harness(() => ok());
  await switched(h.s, Date.now());
  const response = await h.send();
  expect(response.status).toBe(200);
  expect(h.outbound).toEqual([`Bearer ${INBOUND_BEARER}`]);
});

test("T's stored token echoed by the upstream never reaches the client", async () => {
  const h = await harness(() => ok(`echo ${T_ACCESS}`));
  await exhaustHeld(h.s);
  const response = await h.send();
  const body = await response.text();
  expect(h.outbound).toEqual([`Bearer ${T_ACCESS}`]);
  expect(body).not.toContain(T_ACCESS);
  expect(h.spawns).toHaveLength(1);
});
