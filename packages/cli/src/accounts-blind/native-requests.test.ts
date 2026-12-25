import { setKeychainTestDeps } from "../providers/keychain.js";
setKeychainTestDeps({
  run() {
    throw new Error("unexpected keychain run");
  },
  runAsync() {
    throw new Error("unexpected async keychain run");
  },
  spawnAsync() {
    throw new Error("unexpected keychain spawn");
  },
});
const { afterAll, expect, test } = await import("bun:test");
// A queued ledger row picks its directory when it is drained. Registered before
// `installScratch`, whose own hook restores the environment, so the rows still
// queued are written to the scratch directory and not to the default ledger.
afterAll(async () => {
  const { flushUsageLedger } = await import("../auth/accounts/ledger/ledger-writer.js");
  await flushUsageLedger();
});
const { installScratch } = await import("./scratch.js");
installScratch();
const { Hono } = await import("hono");
const { NativeHandler } = await import("../handlers/native-handler.js");
const { setNativePoolScope } = await import("../handlers/shared/native-account-swap.js");
const { AccountRegistry } = await import("../auth/accounts/registry.js");
const { AccountPool, setAccountPoolForTests } = await import("../auth/accounts/pool.js");
const { claudeAccountNode } = await import("../auth/accounts/state-store.js");
const { H, T, H_TOKENS, switchSetup, runSwitch } = await import(
  "../auth/accounts/claude-handoff.test-helper.js"
);
const { recoverClaudeHandoff } = await import("../auth/accounts/claude-handoff.js");
const { itemFingerprints, readClaudeCodeItem } = await import("../auth/claude-code-credentials.js");
const { claudeCodeItemFor } = await import("../auth/claude-code-item.test-helper.js");
const { testUpstreamActive, resolveUpstreamUrl } = await import("../test-upstream.js");
const { readFileSync, writeFileSync } = await import("node:fs");
const provider = "native-anthropic";
const saved = new Map(
  ["CLAUDISH_TEST_UPSTREAM", "ANTHROPIC_BASE_URL", "CLAUDISH_ACCOUNTS_FAULT"].map(
    (k) => [k, process.env[k]] as const
  )
);
afterAll(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setKeychainTestDeps(null);
});
type Setup = Awaited<ReturnType<typeof switchSetup>>;
type Observation = { auth: string | null; key: string | null; body: string };
async function scenario(
  mode: string,
  act: (x: {
    setup: Setup;
    pool: InstanceType<typeof AccountPool>;
    calls: Observation[];
    profiles: string[];
    tokens: string[];
    send: (bearer?: string) => Promise<Response>;
    heldUuid: string;
  }) => Promise<void>
) {
  const calls: Observation[] = [];
  const profiles: string[] = [];
  const tokens: string[] = [];
  let heldUuid = "";
  let releaseHeldForRetry: (() => Promise<boolean>) | undefined;
  const storeFirst = ["retry", "twice", "unauthorized", "echo"].includes(mode);
  const inbound = storeFirst ? "sk-ant-oat01-test-held" : H_TOKENS.access;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/profile")) {
        profiles.push(req.headers.get("authorization") ?? "");
        return Response.json({
          account: {
            uuid: mode === "stranger" ? "99999999-9999-4999-8999-999999999999" : heldUuid,
            email_address: "user@example.invalid",
            email: "user@example.invalid",
          },
          organization: { uuid: "99999999-9999-4999-8999-999999999998" },
        });
      }
      if (path.endsWith("/token")) {
        tokens.push(await req.text());
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (path !== "/v1/messages") return new Response(null, { status: 404 });
      const auth = req.headers.get("authorization");
      calls.push({ auth, key: req.headers.get("x-api-key"), body: await req.text() });
      if (calls.length === 1 && releaseHeldForRetry) await releaseHeldForRetry();
      if (mode === "unauthorized" || mode === "inbound401")
        return Response.json(
          { type: "error", error: { type: "authentication_error", message: "login refused" } },
          { status: 401 }
        );
      if (mode === "twice" || (mode === "retry" && calls.length === 1))
        return Response.json(
          { error: { message: "quota" } },
          { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } }
        );
      if (mode === "echo") {
        const secret = auth!.slice(7);
        return new Response(
          "event: message_stop\ndata: " +
            JSON.stringify({ type: "message_stop", note: secret }) +
            "\n\n",
          { headers: { "content-type": "text/event-stream", "request-id": "echo-" + secret } }
        );
      }
      return Response.json({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "received" }],
        stop_reason: "end_turn",
      });
    },
  });
  const origin = upstream.url.origin;
  process.env.CLAUDISH_TEST_UPSTREAM = origin;
  process.env.ANTHROPIC_BASE_URL = origin;
  delete process.env.CLAUDISH_ACCOUNTS_FAULT;
  let cleanup = () => {};
  try {
    expect(testUpstreamActive()).toBe(true);
    for (const url of [
      "https://api.anthropic.com/v1/messages",
      "https://platform.claude.com/v1/oauth/token",
      "https://api.anthropic.com/api/oauth/profile",
    ]) {
      expect(new URL(resolveUpstreamUrl(url)).origin).toBe(origin);
    }
    const setup = await switchSetup(
      mode === "crash"
        ? { item: claudeCodeItemFor({ ...H_TOKENS, expiresAt: 1 }) }
        : storeFirst
          ? { item: claudeCodeItemFor({ ...H_TOKENS, access: inbound }) }
          : {}
    );
    cleanup = () => setup.fake.cleanup();
    const grant = setup.fake.grant("read");
    const item = await readClaudeCodeItem(grant, grant.binding, 1000);
    const fp = itemFingerprints(item)!.access;
    if (mode === "registered") {
      const config = JSON.parse(readFileSync(setup.config, "utf8"));
      const held = config.subscriptionAccounts[provider].accounts.find(
        (row: { id: string }) => row.id === H
      );
      held.identity.accountUuid = "11111111-1111-4111-8111-111111111111";
      writeFileSync(setup.config, JSON.stringify(config));
    }
    const registry = new AccountRegistry({ configPath: () => setup.config, env: setup.env });
    const row = registry.snapshot(provider).accounts[provider].find((r) => r.id === H)!;
    heldUuid = row.identity.accountUuid!;
    expect(heldUuid).toBeTruthy();
    const heldModes = ["held", "inbound401", "crash"];
    await setup.state.commitOwnership((doc) => {
      claudeAccountNode(doc, H).boundAccess = fp;
    });
    await setup.state.setActive(provider, heldModes.includes(mode) ? H : T);
    if (storeFirst || mode === "registered") {
      const held = { provider, id: H, label: row.label } as const;
      expect(await setup.state.markExhausted(held, Date.now() + 3_600_000)).toBe(true);
      // H regains capacity after the first send, so it can serve the retry.
      if (mode === "retry" || mode === "twice")
        releaseHeldForRetry = () => setup.state.clearExhausted(held);
    }
    const snapshot = registry.snapshot.bind(registry);
    if (mode === "disabled") expect(snapshot(provider).settings[provider]).toBeDefined();
    registry.snapshot = (scope) => {
      if (mode === "throws") throw new Error("unavailable registry");
      if (!["failed", "empty", "disabled"].includes(mode)) return snapshot(scope);
      const data = structuredClone(snapshot(scope));
      if (mode === "failed") data.config = { ...data.config, state: "failed" };
      if (mode === "empty") data.accounts[provider] = [];
      if (mode === "disabled") data.settings[provider]!.enabled = false;
      return data;
    };
    const ownership = setup.state.ownershipSnapshot.bind(setup.state);
    setup.state.ownershipSnapshot = (opts) => {
      const snap = structuredClone(ownership(opts));
      if (mode === "unreadable") snap.readable = false;
      if (mode === "absent") delete snap.accounts[T]!.owner;
      if (mode === "open") snap.handoff = { from: H, to: T };
      return snap;
    };
    const pool = new AccountPool(provider, {
      state: setup.state,
      registry,
      storeFactory: () => setup.store,
      env: setup.env,
      now: storeFirst || mode === "registered" ? Date.now : () => setup.fake.clock,
    });
    setAccountPoolForTests(provider, pool);
    const handler = new NativeHandler();
    const app = new Hono();
    app.post("/v1/messages", async (c) => {
      if (mode !== "unscoped")
        setNativePoolScope(c, { item: mode === "no item" ? null : grant.binding, follow: false });
      return handler.handle(c, await c.req.json());
    });
    const send = async (bearer = inbound) =>
      app.request("/v1/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-test",
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 32,
          stream: mode === "echo",
        }),
      });
    try {
      await act({ setup, pool, calls, profiles, tokens, send, heldUuid });
    } finally {
      await handler.shutdown();
    }
  } finally {
    setAccountPoolForTests(provider, null);
    cleanup();
    upstream.stop(true);
  }
}
test.each(["held", "crash"])(
  "REQ-12: %s keeps the inbound login and never exchanges its token",
  async (mode) => {
    await scenario(mode, async ({ setup, pool, calls, tokens, send }) => {
      if (mode === "crash") {
        setup.env.CLAUDISH_TEST_UPSTREAM = process.env.CLAUDISH_TEST_UPSTREAM;
        setup.env.CLAUDISH_ACCOUNTS_FAULT = "handoff-exit-after-save";
        await expect(runSwitch(setup)).rejects.toThrow();
        expect(setup.crashes).toEqual([70]);
        delete setup.env.CLAUDISH_ACCOUNTS_FAULT;
        expect(
          await recoverClaudeHandoff({ grant: setup.fake.grant("write"), deps: setup.deps })
        ).toBe("none");
      }
      expect(setup.state.ownershipSnapshot({ force: true }).accounts[H]?.owner).toBe("claude-code");
      const r = await send();
      await r.text();
      expect(r.status).toBe(200);
      expect(calls.map((c) => c.auth)).toEqual(["Bearer " + H_TOKENS.access]);
      expect(tokens).toEqual([]);
      expect(pool.observationState({ provider, id: H, label: "H" }).needsReauth).toBeFalsy();
    });
  }
);
test.each([
  "unreadable",
  "open",
  "absent",
  "held",
  "no item",
  "unscoped",
  "throws",
  "failed",
  "empty",
  "disabled",
])("REQ-24 REQ-26 REQ-27 REQ-29: %s forwards without a stored credential or key", async (mode) => {
  await scenario(mode, async ({ send, calls, tokens }) => {
    const r = await send();
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("received");
    expect(calls.map((c) => [c.auth, c.key])).toEqual([["Bearer " + H_TOKENS.access, null]]);
    expect(tokens).toEqual([]);
  });
});
test.each(["registered", "stranger", "inbound401"])(
  "REQ-28: attribution for %s across repeated requests",
  async (mode) => {
    await scenario(mode, async ({ send, calls, profiles, setup, pool }) => {
      const login = "sk-ant-oat01-test-unattributed";
      const settled = Promise.withResolvers<boolean>();
      const end = pool.endInboundBind.bind(pool);
      pool.endInboundBind = (input, success) => {
        end(input, success);
        settled.resolve(success);
      };
      for (let i = 0; i < 3; i++) {
        const r = await send(login);
        expect(r.status).toBe(mode === "inbound401" ? 401 : 200);
        await r.text();
        if (i === 0 && mode !== "inbound401") {
          const timer = setTimeout(
            () => settled.reject(new Error("profile attribution did not finish")),
            2500
          );
          try {
            const succeeded = await settled.promise;
            if (mode === "registered") expect(succeeded).toBe(true);
          } finally {
            clearTimeout(timer);
          }
        }
      }
      expect(calls[0]?.auth).toBe("Bearer " + login);
      expect(profiles).toEqual(mode === "inbound401" ? [] : ["Bearer " + login]);
      if (mode === "registered") {
        const target = pool.accounts().find((row) => row.id === T)!;
        const stored = await setup.store.read(target, { uncached: true });
        expect(stored).not.toBeNull();
        expect(calls.map((call) => call.auth)).toEqual([
          "Bearer " + login,
          "Bearer " + stored!.accessToken,
          "Bearer " + stored!.accessToken,
        ]);
      } else {
        expect(calls.map((c) => c.auth)).toEqual(Array(3).fill("Bearer " + login));
        expect(readFileSync(setup.state.path(), "utf8")).not.toContain(
          "99999999-9999-4999-8999-999999999999"
        );
      }
    });
  }
);
test.each(["retry", "twice", "unauthorized", "echo"])(
  "REQ-24 REQ-30: store-signed %s yields the specified client response",
  async (mode) => {
    await scenario(mode, async ({ send, calls, pool, setup }) => {
      const target = pool.accounts().find((row) => row.id === T)!;
      const stored = await setup.store.read(target, { uncached: true });
      expect(stored).not.toBeNull();
      const r = await send();
      const body = await r.text();
      const token = calls[0]?.auth?.slice(7);
      expect(token).toBeTruthy();
      expect(token).toBe(stored!.accessToken);
      if (mode === "retry" || mode === "twice") {
        expect(calls).toHaveLength(2);
        expect(calls[1]?.auth).toBe("Bearer sk-ant-oat01-test-held");
        expect(calls[1]?.body).toBe(calls[0]?.body);
        if (mode === "retry") expect(r.status).toBe(200);
        else if (r.headers.get("x-claudish-auth-verdict") === "transient") {
          expect(r.status).toBe(429);
          expect(body).toContain("Claude account retry deferred");
        } else {
          expect(r.status).toBeGreaterThanOrEqual(400);
          const error = JSON.parse(body).error;
          expect(error.type).toBe("rate_limit_error");
          expect(error.message).toContain("(2 of 2)");
          for (const row of pool.accounts()) expect(error.message).toContain(row.label);
        }
      } else if (mode === "unauthorized") {
        expect(r.status).toBe(403);
        expect(JSON.parse(body).error.type).toBe("permission_error");
        expect(body).toContain(
          "claudish login claude " + pool.accounts().find((r) => r.id === T)!.label
        );
      } else {
        expect(r.status).toBe(200);
        expect(body).toContain("message_stop");
        expect(body).not.toContain(token!);
        expect(r.headers.get("request-id")).toContain("echo-");
        const headers: [string, string][] = [];
        r.headers.forEach((value, name) => headers.push([name, value]));
        expect(JSON.stringify(headers)).not.toContain(token!);
      }
    });
  }
);
