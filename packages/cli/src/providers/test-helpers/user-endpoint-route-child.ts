import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Entry,
  HOME,
  PRIVATE_MODEL,
  USER_KEY,
  VENDOR_KEY,
  binding,
  bindings,
  chats,
  complex,
  hits,
  listed,
  name,
  publicHits,
  published,
  realFetch,
  register,
  registry,
  registryBase,
  reset,
  runQuestions,
  send,
  setVendorKeys,
  simple,
  startProxy,
  userChat,
  vendorKeyVars,
  wireId,
  writeConfig,
} from "./user-endpoint-harness.js";

/** What a process that STARTS with the user's entry (or without it) does. */
const questions: Record<string, () => Promise<void>> = {
  async request() {
    for (const entry of [simple(), complex()]) {
      await reset();
      setVendorKeys();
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

  async "vendor-key"() {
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
      await reset();
      setVendorKeys();
      writeConfig(entry, { apiKeys });
      const proxy = await startProxy();
      await send(proxy, `${name}@${PRIVATE_MODEL}`);
      await realFetch(`${proxy.url}/v1/probe-discover?provider=${name}`);
      await proxy.shutdown();
      assert.ok(
        hits.length > 0 || label === "unset variable" || label.includes("no apiKey"),
        label
      );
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

await runQuestions(questions);
