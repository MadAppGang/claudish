import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProxyServer } from "../../types.js";
import type { DiskCacheV3, SlimModelEntry } from "../all-models-cache.js";

/**
 * One endpoint name, one question, in a process whose HOME is a scratch folder.
 * SCENARIO is `<question>:<endpoint name>`.
 *
 * The user's endpoint is a local server. Every other host is refused and
 * recorded, so "the request reached the public host" is something this file
 * observes, never something it infers.
 */
const scenario = process.env.SCENARIO!;
const [question, name] = scenario.split(":") as [string, string];
const HOME = process.env.HOME!;
const USER_KEY = "user-endpoint-test-value";
const VENDOR_KEY = "vendor-account-test-value";
const PRIVATE_MODEL = "my-private-model";

interface Hit {
  host: "user" | "public";
  url: string;
  auth: string | null;
  model: string | null;
}
const hits: Hit[] = [];
const modelOf = (body: unknown): string | null => {
  try {
    return JSON.parse(String(body)).model ?? null;
  } catch {
    return null;
  }
};

const userHost = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.text();
    const url = new URL(request.url).pathname;
    hits.push({
      host: "user",
      url,
      auth: request.headers.get("authorization"),
      model: modelOf(body),
    });
    if (url.endsWith("/models")) {
      return Response.json({ object: "list", data: listed.map((id) => ({ id, object: "model" })) });
    }
    return Response.json({
      id: "test",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  },
});
const userOrigin = `http://127.0.0.1:${userHost.port}`;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (["127.0.0.1", "localhost"].includes(new URL(url).hostname)) return realFetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  hits.push({
    host: "public",
    url,
    auth: headers.get("authorization") ?? headers.get("x-api-key"),
    model: modelOf(init?.body),
  });
  throw new TypeError(`refused by the test: ${url}`);
}) as typeof fetch;

// The catalog is on disk before any runtime module loads.
const catalog: DiskCacheV3 = JSON.parse(
  readFileSync(
    new URL(
      "../../test-fixtures/catalog-v3/wire-g-20261012101007285-7770c36e.json",
      import.meta.url
    ),
    "utf8"
  )
);
for (const entry of catalog.entries) entry.inputModalities = ["text"];
mkdirSync(join(HOME, ".claudish"), { recursive: true });

const bindings = await import("../catalog-route-bindings.js");
const { writeAllModelsCache } = await import("../all-models-cache.js");
writeAllModelsCache(catalog);

const binding = bindings.CATALOG_ROUTE_BINDINGS[name] ?? bindings.LOOKUP_ONLY_ROUTE_BINDINGS[name]!;
const onRoute = (entry: SlimModelEntry) =>
  entry.aggregators?.find(
    (a) =>
      a.routeStatus === "mapped" &&
      a.route?.routeId === binding.routeId &&
      a.route.routeProfileId === binding.routeProfileId
  );
/** A model the catalog publishes on the route, with another wire id when there is one. */
const published =
  catalog.entries.find((e) => onRoute(e) && onRoute(e)!.externalModelId !== e.modelId) ??
  catalog.entries.find(onRoute);
assert.ok(published, `the test data publishes no model on ${binding.routeId}`);
const wireId = onRoute(published)!.externalModelId!;
const registry = catalog.routeRegistry!.registry;
const registryBase =
  registry.routes[binding.routeId]?.profiles[binding.routeProfileId]?.apis["chat-completions"]
    ?.baseUrl;
const listed = [published.modelId, wireId, PRIVATE_MODEL];

const { PREDEFINED_ENDPOINTS } = await import("../predefined-catalog.js");
const { BUILTIN_PROVIDERS } = await import("../provider-definitions.js");
/** Every variable that holds a real account key for the same route. */
const vendorKeyVars = [
  ...PREDEFINED_ENDPOINTS.filter((e) => e.name === name).flatMap((e) => [
    e.apiKeyEnvVar,
    ...(e.apiKeyAliases ?? []),
  ]),
  ...BUILTIN_PROVIDERS.filter((p) => bindings.routingProvidersForRoute(binding).includes(p.name))
    .flatMap((p) => [p.apiKeyEnvVar, ...(p.apiKeyAliases ?? [])])
    .filter(Boolean),
];
assert.ok(vendorKeyVars.length > 0);
const setVendorKeys = () => {
  for (const envVar of vendorKeyVars) process.env[envVar] = VENDOR_KEY;
};

type Entry = Record<string, unknown>;
const simple = (extra: Entry = { apiKey: USER_KEY }): Entry => ({
  kind: "simple",
  url: `${userOrigin}/v1`,
  format: "openai",
  ...extra,
});
const complex = (extra: Entry = { apiKey: USER_KEY }): Entry => ({
  kind: "complex",
  displayName: "The user's own endpoint",
  transport: "openai",
  baseUrl: userOrigin,
  ...extra,
});
const writeConfig = (entry: Entry | null, extra: Entry = {}) =>
  writeFileSync(
    join(HOME, ".claudish", "config.json"),
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {
        default: {
          name: "default",
          models: {},
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      ...(entry ? { customEndpoints: { [name]: entry } } : {}),
      ...extra,
    })
  );

/** No launch model, so each request's own model is the one that is routed. */
const startProxy = async (): Promise<ProxyServer> => {
  const { createProxyServer } = await import("../../proxy-server.js");
  return createProxyServer(0, undefined, undefined, false, undefined, undefined, { quiet: true });
};
const send = async (proxy: ProxyServer, model: string) => {
  const response = await realFetch(`${proxy.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  await response.text();
  return response.status;
};
const chats = () => hits.filter((h) => h.url.endsWith("/chat/completions"));
/** Requests to a model's host. The keyless catalog refresh is not one. */
const publicHits = () =>
  hits.filter((h) => h.host === "public" && !h.url.includes("/queryModels?"));
const register = async () => {
  const { ensureEndpointsRegistered } = await import("../endpoint-registration.js");
  ensureEndpointsRegistered({ force: true });
};
const userChat = (model: string): Hit => ({
  host: "user",
  url: "/v1/chat/completions",
  auth: `Bearer ${USER_KEY}`,
  model,
});

const questions: Record<string, () => Promise<void>> = {
  async request() {
    setVendorKeys();
    for (const entry of [simple(), complex()]) {
      writeConfig(entry);
      const proxy = await startProxy();
      for (const model of [published.modelId, wireId, PRIVATE_MODEL]) {
        hits.length = 0;
        await send(proxy, `${name}@${model}`);
        assert.deepEqual(chats(), [userChat(model)], `${entry.kind} ${name}@${model}`);
        assert.deepEqual(publicHits(), []);
      }
      await proxy.shutdown();
    }
  },

  async fallback() {
    writeConfig(simple(), { defaultProvider: name });
    const proxy = await startProxy();
    for (const model of [PRIVATE_MODEL, published.modelId]) {
      hits.length = 0;
      await send(proxy, model);
      assert.deepEqual(chats(), [userChat(model)], `bare ${model} by defaultProvider`);
      assert.deepEqual(publicHits(), []);
    }
    await proxy.shutdown();
  },

  async list() {
    setVendorKeys();
    writeConfig(simple());
    const proxy = await startProxy();
    hits.length = 0;
    const answer = (await (
      await realFetch(`${proxy.url}/v1/probe-discover?provider=${name}`)
    ).json()) as { model: string | null };
    assert.deepEqual(hits, [
      { host: "user", url: "/v1/models", auth: `Bearer ${USER_KEY}`, model: null },
    ]);
    assert.ok(answer.model && listed.includes(answer.model), JSON.stringify(answer));
    await proxy.shutdown();
  },

  async route() {
    writeConfig(simple());
    await register();
    const { explainRoute } = await import("../routing-rules.js");
    const { resolveConnection, resolveRouteProfile } = await import("../connection-resolver.js");
    const { resolveExternalId } = await import("../catalog-client.js");
    const { isGatewayBound } = await import("../gateway-wire-lists.js");
    const { routeOwnership } = await import("../route-candidates.js");
    const explained = await explainRoute(published.modelId, {
      defaultProvider: { provider: "", source: "config-file", legacyAutoPromoted: false },
    });
    assert.deepEqual(
      {
        gathered: explained.candidates.filter((c) => c.provider === name).map((c) => c.wireId),
        bound: bindings.catalogRouteForProvider(name),
        routed: bindings.routingProvidersForRoute(binding).includes(name),
        wireId: resolveExternalId(published.modelId, name),
        profile: resolveRouteProfile(name),
        connection: resolveConnection(name, published.modelId),
        gateway: isGatewayBound(name, registry),
        ownership: routeOwnership(name),
      },
      {
        gathered: [],
        bound: undefined,
        routed: false,
        wireId: null,
        profile: undefined,
        connection: { ok: false, reason: "not-catalog-routed" },
        gateway: false,
        ownership: "unknown",
      }
    );
  },

  async "probe-pick"() {
    writeConfig(simple());
    writeFileSync(
      join(HOME, ".claudish", "probe-models.json"),
      JSON.stringify({
        version: 3,
        generationId: "g-test",
        generatedAt: new Date().toISOString(),
        providers: { [name]: "vendor-probe-pick", openrouter: "openrouter-probe-pick" },
        unavailable: { [name]: "the vendor's own reason" },
      })
    );
    const { getProbeModel, getProbeUnavailability } = await import("../probe-catalog.js");
    assert.equal(
      getProbeModel(name),
      "vendor-probe-pick",
      "unregistered, the name is the vendor's"
    );
    await register();
    assert.equal(getProbeModel(name), null);
    assert.equal(getProbeUnavailability(name), null);
    assert.equal(getProbeModel("openrouter"), "openrouter-probe-pick");
  },

  async picker() {
    writeConfig(simple());
    const selector = await import("../../model-selector.js");
    const { createCatalogClient } = await import("../model-catalog.js");
    const client = createCatalogClient();
    const kimiIds = () => selector.servedModelsForProvider("kimi", client).map((m) => m.id);
    const kimiBefore = kimiIds();
    assert.ok(kimiBefore.length > 0);
    await register();
    const row = { id: published.modelId, aggregators: published.aggregators } as Parameters<
      typeof selector.resolveProviderExternalId
    >[1];
    assert.deepEqual(
      {
        served: selector.servedModelsForProvider(name, client).map((m) => m.id),
        loaded: (await selector.loadModelsForPickerProvider(name, client)).map((m) => m.id),
        wireId: selector.resolveProviderExternalId(name, row),
        price: selector.resolveProviderDisplayPrice(name, row),
      },
      { served: [], loaded: [], wireId: published.modelId, price: "N/A" }
    );
    // A user endpoint may be spelled like the vendor slug the Kimi list is read by.
    assert.deepEqual(kimiIds(), kimiBefore);
    assert.deepEqual(publicHits(), []);
  },

  async price() {
    writeConfig(simple());
    await register();
    const { getDynamicPricingSync, ownConnection } = await import(
      "../../services/pricing-cache.js"
    );
    assert.equal(ownConnection(published, name, published.modelId), undefined);
    assert.equal(getDynamicPricingSync(name, published.modelId), undefined);
    assert.equal(getDynamicPricingSync(name, wireId), undefined);
  },

  async bundled() {
    setVendorKeys();
    writeConfig(null);
    const proxy = await startProxy();
    hits.length = 0;
    await send(proxy, `${name}@${published.modelId}`);
    assert.ok(chats().length > 0);
    for (const hit of chats()) {
      assert.deepEqual(hit, {
        host: "public",
        url: `${registryBase}/chat/completions`,
        auth: `Bearer ${VENDOR_KEY}`,
        model: wireId,
      });
    }
    await proxy.shutdown();
    const { explainRoute } = await import("../routing-rules.js");
    const explained = await explainRoute(published.modelId);
    assert.deepEqual(
      explained.candidates.filter((c) => c.provider === name).map((c) => c.wireId),
      [wireId]
    );
    const { servedModelsForProvider } = await import("../../model-selector.js");
    const { createCatalogClient } = await import("../model-catalog.js");
    assert.ok(servedModelsForProvider(name, createCatalogClient()).length > 0);
  },

  async replaced() {
    setVendorKeys();
    writeConfig(null);
    const spec = `${name}@${published.modelId}`;
    const proxy = await startProxy();
    const discover = () => realFetch(`${proxy.url}/v1/probe-discover?provider=${name}`);
    // The bundled endpoint answers first, so every cache keyed by the name is warm.
    const blocked = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${registryBase}/models`) {
        return Response.json({ object: "list", data: [{ id: wireId, object: "model" }] });
      }
      return blocked(input, init);
    }) as typeof fetch;
    assert.equal(((await (await discover()).json()) as { model: string }).model, wireId);
    globalThis.fetch = blocked;
    await send(proxy, spec);
    assert.equal(chats()[0]?.host, "public");

    writeConfig(simple());
    await register();
    hits.length = 0;
    await discover();
    assert.ok(
      hits.some((h) => h.host === "user" && h.url === "/v1/models"),
      "the bundled endpoint's models list still answers for the user's endpoint"
    );
    await send(proxy, spec);
    for (const hit of hits.filter((h) => h.host === "public")) {
      assert.notEqual(hit.auth, `Bearer ${USER_KEY}`, `the user's key went to ${hit.url}`);
    }
    hits.length = 0;
    proxy.invalidateHandlerCache?.(name);
    await send(proxy, spec);
    assert.deepEqual(chats(), [userChat(published.modelId)]);
    await proxy.shutdown();
  },

  async "vendor-key"() {
    setVendorKeys();
    const apiKeys = Object.fromEntries(vendorKeyVars.map((envVar) => [envVar, VENDOR_KEY]));
    const entries: Record<string, Entry> = {
      "own key": simple(),
      "unset variable": simple({ apiKey: "${USER_ENDPOINT_TEST_UNSET}" }),
      "no apiKey": simple({}),
      "authScheme none": simple({ authScheme: "none" }),
      "complex, own key": complex(),
      "complex, no apiKey": complex({}),
    };
    for (const [label, entry] of Object.entries(entries)) {
      writeConfig(entry, { apiKeys });
      hits.length = 0;
      const proxy = await startProxy();
      await send(proxy, `${name}@${PRIVATE_MODEL}`);
      await realFetch(`${proxy.url}/v1/probe-discover?provider=${name}`);
      await proxy.shutdown();
      const leaked = hits.filter((h) => h.host === "user" && h.auth?.includes(VENDOR_KEY));
      assert.deepEqual(leaked, [], `${label}: the vendor account's key went to the user's host`);
      assert.deepEqual(publicHits(), [], label);
    }
  },

  async "vendor-key-named"() {
    setVendorKeys();
    writeConfig(simple({ apiKey: `\${${vendorKeyVars[0]}}` }));
    const proxy = await startProxy();
    hits.length = 0;
    await send(proxy, `${name}@${PRIVATE_MODEL}`);
    assert.deepEqual(chats(), [{ ...userChat(PRIVATE_MODEL), auth: `Bearer ${VENDOR_KEY}` }]);
    await proxy.shutdown();
  },
};

await questions[question]!();
process.stdout.write(`${JSON.stringify({ scenario, result: "passed" })}\n`);
process.exit(0);
