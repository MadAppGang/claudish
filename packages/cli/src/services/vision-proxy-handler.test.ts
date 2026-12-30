/**
 * The image description inside a whole request: code mode, the session's cost,
 * the advisor's panel gateway, and what the debug log holds.
 *
 * Runs in a child process with a scratch HOME: the logger, the account list and
 * the token file are the process's own.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AdvisorModelPlan } from "../handlers/advisor-route-plan.js";
import type { ComposedHandlerOptions } from "../handlers/composed-handler.js";
import { isolatedFile } from "../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { CodexAPIFormat } = await import("../adapters/codex-api-format.js");
  const { OpenAIAPIFormat } = await import("../adapters/openai-api-format.js");
  const { AccountRegistry, setAccountRegistryForTests } = await import(
    "../auth/accounts/registry.js"
  );
  const { accountKeyForId, sessionKeyFor } = await import("../code-mode/ids.js");
  const { getCodeModeStores, resetCodeModeStores } = await import("../code-mode/stores.js");
  const { createAdvisorPanelGateway } = await import("../handlers/advisor-panel-gateway.js");
  const { buildAdvisorChains } = await import("../handlers/advisor-route-plan.js");
  const { ComposedHandler } = await import("../handlers/composed-handler.js");
  const { createImageDescribers } = await import("../handlers/image-describer.js");
  const { calculateCost } = await import("../handlers/shared/remote-provider-types.js");
  const { clearTokenFileTotals } = await import("../handlers/shared/token-tracker.js");
  const logger = await import("../logger.js");
  const { _resetCatalogClient, _setCatalogEntriesForTest } = await import(
    "../providers/catalog-client.js"
  );
  const { CODEX_DISCOVERY_TTL_MS, clearCodexModelsMemo } = await import(
    "../providers/codex-models-discovery.js"
  );
  const { _debug_resetImageMemory, describeImages, setImageDescriber } = await import(
    "./vision-proxy.js"
  );

  const VISION_MODEL = "claude-sonnet-5-5";
  const CODEX_MODEL = "gpt-6.1-sol";
  const CODEX = "https://chatgpt.com/backend-api/codex/responses";
  const UPSTREAM = "https://upstream.invalid/v1";
  const ACCOUNT = "acct-fake";
  const KEY = "sk-ant-api03-fake-0123456789abcdef";
  const IMAGE = "aW1hZ2UtYnl0ZXMtZm9yLXRoZS10ZXN0";
  const DESCRIPTION = "SYNTHETIC-IMAGE-DESCRIPTION";
  const NOTE = "[image omitted: this model does not accept image input]";
  const codexModels = readFileSync(
    join(import.meta.dir, "../test-fixtures/code-mode/codex-models-response.json"),
    "utf8"
  );

  const realFetch = globalThis.fetch;
  let tokenFile: string;
  let visionCalls = 0;
  let upstream: string[] = [];
  let models = codexModels;

  beforeEach(() => {
    visionCalls = 0;
    upstream = [];
    models = codexModels;
    tokenFile = join(mkdtempSync(join(tmpdir(), "vision-handler-")), "tokens.json");
    process.env.CLAUDISH_TOKEN_FILE = tokenFile;
    _setCatalogEntriesForTest([
      { modelId: VISION_MODEL, aliases: [], releaseDate: "2026-09-28", supportsVision: true },
    ]);
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === "https://api.anthropic.com/v1/messages") {
          visionCalls++;
          return Response.json({
            content: [{ type: "text", text: DESCRIPTION }],
            usage: { input_tokens: 1000, output_tokens: 100 },
          });
        }
        if (request.url.includes("/codex/models")) return new Response(models);
        if (request.url === CODEX || request.url === UPSTREAM) {
          upstream.push(await request.text());
          return new Response("captured", { status: 400 });
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
      },
      { preconnect: realFetch.preconnect }
    ) as typeof fetch;
  });
  afterEach(() => {
    setSystemTime();
    globalThis.fetch = realFetch;
    clearTokenFileTotals(tokenFile);
    delete process.env.CLAUDISH_TOKEN_FILE;
    setAccountRegistryForTests(null);
    clearCodexModelsMemo();
    resetCodeModeStores();
    _debug_resetImageMemory();
    _resetCatalogClient();
  });

  function catalogFile(modelId: string): string {
    const path = join(mkdtempSync(join(tmpdir(), "vision-catalog-")), "catalog.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 3,
        catalogGenerationId: "test-data",
        lastUpdated: new Date().toISOString(),
        entries: [{ modelId, aliases: [], inputModalities: ["text"] }],
        models: [],
        plans: [],
      })
    );
    return path;
  }

  /** An account list with the given ChatGPT account ids, or none configured. */
  function useAccounts(...ids: (string | undefined)[]): void {
    const dir = mkdtempSync(join(tmpdir(), "vision-accounts-"));
    const configPath = join(dir, "config.json");
    if (ids.length > 0) {
      writeFileSync(
        configPath,
        JSON.stringify({
          version: "1.0.0",
          defaultProfile: "default",
          profiles: {},
          subscriptionAccounts: {
            "openai-codex": {
              generation: 1,
              accounts: ids.map((chatgptAccountId, i) => ({
                id: `abc123def45${i}`,
                label: `account ${i}`,
                store: "file",
                addedAt: "2026-09-12T00:00:00.000Z",
                ...(chatgptAccountId ? { identity: { chatgptAccountId } } : {}),
              })),
            },
          },
        })
      );
    }
    setAccountRegistryForTests(
      new AccountRegistry({
        configPath: () => configPath,
        legacyCodexPath: () => join(dir, "codex-oauth.json"),
        env: { CLAUDISH_DISABLE_KEYCHAIN: "1" },
      })
    );
  }

  function codexHandler(codeMode: ComposedHandlerOptions["codeMode"]) {
    return new ComposedHandler(
      {
        name: "openai-codex",
        displayName: "OpenAI Codex",
        streamFormat: "openai-responses-sse",
        getEndpoint: () => CODEX,
        getHeaders: async () => ({}),
        refreshAuth: async () => ({
          auth: {
            arm: "oauth",
            endpoint: CODEX,
            headers: { Authorization: "Bearer tok_fake_codex", "chatgpt-account-id": ACCOUNT },
          },
        }),
        // biome-ignore lint/suspicious/noExplicitAny: the parts of a transport this request reads
      } as any,
      `openai-codex@${CODEX_MODEL}`,
      CODEX_MODEL,
      0,
      {
        adapter: new CodexAPIFormat(CODEX_MODEL),
        codeMode,
        catalogCachePath: catalogFile(CODEX_MODEL),
        connection: {
          provider: "openai-codex",
          modelId: CODEX_MODEL,
          externalModelId: CODEX_MODEL,
          generationId: "test-data",
          route: { routeId: "openai", routeProfileId: "codex-subscription" },
          profile: { kind: "direct", apis: { responses: { baseUrl: CODEX } } },
          wire: {
            status: "known",
            api: "responses",
            tokenParam: "max_output_tokens",
            toolsWithReasoning: "ok",
            reasoning: { status: "not_applicable" },
            speed: { status: "not_applicable" },
            evidence: [],
          },
          // biome-ignore lint/suspicious/noExplicitAny: a sparse connection
        } as any,
      }
    );
  }

  function plainHandler() {
    const id = "test-text-only-model";
    return new ComposedHandler(
      {
        name: "test-provider",
        displayName: "Test provider",
        streamFormat: "openai-sse",
        getEndpoint: () => UPSTREAM,
        getHeaders: async () => ({ "content-type": "application/json" }),
        // biome-ignore lint/suspicious/noExplicitAny: the parts of a transport this request reads
      } as any,
      id,
      id,
      0,
      {
        adapter: new OpenAIAPIFormat(id),
        catalogCachePath: catalogFile(id),
        connection: {
          provider: "test-provider",
          modelId: id,
          externalModelId: id,
          generationId: "test-data",
          route: { routeId: "test-provider", routeProfileId: "test" },
          profile: { kind: "direct", apis: { "chat-completions": { baseUrl: UPSTREAM } } },
          wire: {
            status: "known",
            api: "chat-completions",
            tokenParam: "max_tokens",
            toolsWithReasoning: "ok",
            reasoning: { status: "not_applicable" },
            speed: { status: "not_applicable" },
            evidence: [],
          },
          // biome-ignore lint/suspicious/noExplicitAny: a sparse connection
        } as any,
      }
    );
  }

  const body = (sessionId: string) => ({
    model: "test",
    max_tokens: 64,
    stream: true,
    metadata: { user_id: JSON.stringify({ session_id: sessionId }) },
    tools: [
      { name: "Read", description: "Read", input_schema: { type: "object", properties: {} } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE } },
        ],
      },
    ],
  });

  /** One turn whose describer may sign with a metered key. */
  async function send(handler: InstanceType<typeof ComposedHandler>, sessionId: string) {
    const { describerFor } = createImageDescribers({
      keyLookup: true,
      anthropicKey: async () => KEY,
      warn: () => {},
    });
    const app = new Hono();
    app.post("/", (c) => {
      setImageDescriber(
        c,
        describerFor(c, undefined, { kind: "inbound", fallbackKey: async () => undefined })
      );
      return handler.handle(c, body(sessionId));
    });
    await (await app.request("/", { method: "POST" })).text();
  }

  describe("code mode", () => {
    test("forced on: no description is asked for", async () => {
      useAccounts(ACCOUNT);
      await send(codexHandler("on"), crypto.randomUUID());
      expect(visionCalls).toBe(0);
      // The payload really is a code-mode one: its only tool is `exec`.
      expect(upstream[0]).toContain('"name":"exec"');
    });

    test("known on from the account's models: no description, turn after turn", async () => {
      useAccounts(ACCOUNT);
      const session = crypto.randomUUID();
      const handler = codexHandler("auto");
      await send(handler, session);
      await send(handler, session);
      expect(visionCalls).toBe(0);
    });

    test("not known on the first turn: no description; known off on the next: described", async () => {
      useAccounts(ACCOUNT);
      models = codexModels.replaceAll('"code_mode_only"', "null");
      const session = crypto.randomUUID();
      const handler = codexHandler("auto");
      await send(handler, session);
      expect(visionCalls).toBe(0);
      expect(upstream.at(-1)).toContain(NOTE);
      await send(handler, session);
      expect(visionCalls).toBe(1);
      expect(upstream.at(-1)).toContain(DESCRIPTION);
    });

    test("known off by the models, but the session already ran in code mode: none", async () => {
      useAccounts(ACCOUNT);
      models = codexModels.replaceAll('"code_mode_only"', "null");
      const session = crypto.randomUUID();
      const handler = codexHandler("auto");
      await send(handler, session);
      getCodeModeStores().scripts.pin(sessionKeyFor(session, accountKeyForId(ACCOUNT))!);
      await send(handler, session);
      expect(visionCalls).toBe(0);
    });

    test("the account's models do not list this one: described, also when that answer is stale", async () => {
      useAccounts(ACCOUNT);
      models = JSON.stringify({ models: [{ slug: "another-model" }] });
      const session = crypto.randomUUID();
      const handler = codexHandler("auto");
      await send(handler, session);
      expect(visionCalls).toBe(0);
      await send(handler, session);
      expect(visionCalls).toBe(1);
      expect(upstream.at(-1)).toContain(DESCRIPTION);

      _debug_resetImageMemory();
      setSystemTime(new Date(Date.now() + 2 * CODEX_DISCOVERY_TTL_MS));
      await send(handler, session);
      expect(visionCalls).toBe(2);
    });

    test("an unlisted model in a session that ran in code mode, or forced on: none", async () => {
      useAccounts(ACCOUNT);
      models = JSON.stringify({ models: [{ slug: "another-model" }] });
      const session = crypto.randomUUID();
      await send(codexHandler("auto"), session);
      getCodeModeStores().scripts.pin(sessionKeyFor(session, accountKeyForId(ACCOUNT))!);
      await send(codexHandler("auto"), session);
      await send(codexHandler("on"), crypto.randomUUID());
      expect(visionCalls).toBe(0);
    });

    test("one account of the pool is not known: no description", async () => {
      useAccounts(ACCOUNT, "acct-other");
      models = codexModels.replaceAll('"code_mode_only"', "null");
      const session = crypto.randomUUID();
      const handler = codexHandler("auto");
      await send(handler, session);
      await send(handler, session);
      expect(visionCalls).toBe(0);
    });

    test("an account without a ChatGPT account id is not known: no description", async () => {
      useAccounts(undefined);
      await send(codexHandler("auto"), crypto.randomUUID());
      expect(visionCalls).toBe(0);
    });

    test("turned off: described", async () => {
      useAccounts(ACCOUNT);
      await send(codexHandler("off"), crypto.randomUUID());
      expect(visionCalls).toBe(1);
      expect(upstream.join("")).toContain(DESCRIPTION);
    });

    test("no account configured, so the metered key signs: described", async () => {
      useAccounts();
      await send(codexHandler("auto"), crypto.randomUUID());
      expect(visionCalls).toBe(1);
    });
  });

  test("a metered description is added to the session's cost, and the session is not free", async () => {
    await send(plainHandler(), crypto.randomUUID());
    expect(visionCalls).toBe(1);
    expect(upstream.join("")).toContain(`[Image Description: ${DESCRIPTION}]`);
    const written = JSON.parse(readFileSync(tokenFile, "utf8"));
    expect(written.total_cost).toBeCloseTo(calculateCost("anthropic", VISION_MODEL, 1000, 100), 10);
    expect(written.is_free).toBe(false);
  });

  test("the advisor's panel gateway asks for no description", async () => {
    const handler = plainHandler();
    const spec = "google@test-text-only-model";
    const plan = {
      kind: "routed",
      spec,
      role: "panel",
      invocationMode: "explicit-model",
      explanation: {
        requestedModel: spec,
        routedModel: "test-text-only-model",
        source: "explicit",
        outcome: { kind: "ok" },
        candidates: [],
        warnings: [],
      },
      hops: [
        {
          provider: "google",
          displayName: "Google",
          modelSpec: spec,
          wireId: "test-text-only-model",
          billing: "metered",
        },
      ],
    } as Extract<AdvisorModelPlan, { kind: "routed" }>;
    const none = () => {
      throw new Error("unexpected handler");
    };
    const chains = await buildAdvisorChains([plan], {
      remote: async () => handler,
      openRouter: none,
      poe: async () => null,
      local: () => null,
      openRouterHandlers: new Map(),
      remoteProviderHandlers: new Map(),
      localProviderHandlers: new Map(),
      poeHandlers: new Map(),
    });
    const gateway = createAdvisorPanelGateway({
      plans: new Map([[`panel:${spec}`, plan]]),
      chains,
      childAuth: { controlled: true },
    });
    await gateway.call({
      plan,
      // biome-ignore lint/suspicious/noExplicitAny: a panel payload that carries an image
      payload: { ...body(crypto.randomUUID()), model: spec } as any,
      timeoutMs: 5000,
    });
    expect(upstream).toHaveLength(1);
    expect(upstream[0]).toContain(NOTE);
    expect(visionCalls).toBe(0);
    // The same handler asks once its request carries a describer.
    await send(handler, crypto.randomUUID());
    expect(visionCalls).toBe(1);
  });

  test("the debug log holds no credential, fingerprint, image or description", async () => {
    expect(homedir()).toBe(process.env.HOME!);
    const login = "sk-ant-oat01-fake-0123456789abcdef";
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    logger.initLogger(true, "debug", true);
    logger.setStderrQuiet(true);
    const replies = [
      () => Response.json({ content: [{ type: "text", text: DESCRIPTION }] }),
      // Upstream texts that echo what was sent.
      () =>
        Response.json(
          { type: "error", error: { type: "x", message: `bad ${login} ${KEY} ${IMAGE}` } },
          { status: 400 }
        ),
      () =>
        Response.json(
          { type: "error", error: { type: "x", message: `bad ${login} ${KEY} ${IMAGE}` } },
          { status: 401 }
        ),
      () => {
        throw new TypeError(`failed ${login} ${KEY} ${IMAGE}`);
      },
    ];
    for (const reply of replies) {
      for (const controlled of [true, false]) {
        _debug_resetImageMemory();
        const { describerFor } = createImageDescribers({
          childAuth: controlled
            ? { controlled }
            : { controlled, reason: "proxy-auth", where: "environment" },
          keyLookup: true,
          anthropicKey: async () => KEY,
          fetchImpl: (async () => reply()) as unknown as typeof fetch,
        });
        const c = {
          req: {
            header: (name: string) =>
              controlled && name.toLowerCase() === "authorization" ? `Bearer ${login}` : undefined,
          },
          // biome-ignore lint/suspicious/noExplicitAny: the parts of a Context this reads
        } as any;
        await describeImages(
          [{ type: "image_url", image_url: { url: `data:image/png;base64,${IMAGE}` } }],
          describerFor(c, [{ type: "text", text: "You are Claude Code." }], {
            kind: "inbound",
            fallbackKey: async () => undefined,
          })
        );
      }
    }
    await Bun.sleep(300);
    const written = readFileSync(logger.getLogFilePath()!, "utf8");
    expect(written).toContain("[VisionProxy]");
    expect(written).toContain("role: vision");
    for (const secret of [
      login,
      KEY,
      sha(login),
      sha(`Bearer ${login}`),
      sha(KEY),
      IMAGE,
      sha(`image/png\0${IMAGE}`),
      DESCRIPTION,
    ]) {
      expect(written.includes(secret), secret.slice(0, 12)).toBe(false);
    }
  });
});
