import assert from "node:assert/strict";
import type { Context } from "hono";
import type { AdvisorModelPlan } from "../../handlers/advisor-route-plan.js";
import type { ProxyServer } from "../../types.js";
import type { SdkClientFactory } from "../onepassword.js";
import type { ProviderTransport } from "../transport/types.js";
import {
  type Entry,
  type Hit,
  PRIVATE_MODEL,
  USER_KEY,
  VENDOR_KEY,
  ask,
  breakConfig,
  chats,
  complex,
  deleteConfig,
  hits,
  listed,
  name,
  published,
  realFetch,
  register,
  registryBase,
  runQuestions,
  send,
  setVendorKeys,
  simple,
  startProxy,
  userChat,
  userHostAnswer,
  userOrigin,
  wireId,
  writeConfig,
  writeEndpoints,
} from "./user-endpoint-harness.js";

/** What a process does when the entry changes in the config while it runs. */

const OTHER_KEY = "changed-endpoint-test-value";
/** A second endpoint of the user's: a chain hop, and a name quota rules would match. */
const SECOND = "quota-router";
const changedText = (endpoint = name, program = "claudish") =>
  `Endpoint ${endpoint} changed in the config. Restart ${program} to use it.`;

/** Every request but the keyless catalog refresh. */
const modelHits = (): Hit[] => hits.filter((h) => !h.url.includes("/queryModels?"));
const specs = [published.modelId, wireId, PRIVATE_MODEL].map((model) => `${name}@${model}`);
const discover = async (proxy: ProxyServer, provider = name) =>
  (await (await realFetch(`${proxy.url}/v1/probe-discover?provider=${provider}`)).json()) as {
    model: string | null;
    reason: string | null;
  };

/** Each spec is answered with the refusal, and nothing is sent to any host. */
async function assertRefused(proxy: ProxyServer, models: string[], text = changedText()) {
  for (const model of models) {
    hits.length = 0;
    const { status, message } = await ask(proxy, model);
    assert.deepEqual(
      { model, status, message, sent: modelHits() },
      { model, status: 400, message: text, sent: [] }
    );
  }
}

/** The models list is refused with the same text, whatever list is held. */
async function assertListRefused(proxy: ProxyServer, provider = name) {
  hits.length = 0;
  const answer = await discover(proxy, provider);
  assert.deepEqual({ model: answer.model, sent: modelHits() }, { model: null, sent: [] });
  assert.ok(answer.reason?.includes(changedText(provider)), `list answered: ${answer.reason}`);
}

/** The user's endpoint serves the spec at its registered URL with its own key. */
async function assertServed(proxy: ProxyServer, model = PRIVATE_MODEL, auth = USER_KEY) {
  hits.length = 0;
  await send(proxy, `${name}@${model}`);
  assert.deepEqual(modelHits(), [{ ...userChat(model), auth: `Bearer ${auth}` }]);
}

/** Warm every way to reach the name, change the config, and expect only refusals. */
const change = (before: Entry | null, after: () => void) => async () => {
  setVendorKeys();
  writeConfig(before, { defaultProvider: name });
  const proxy = await startProxy();
  const everyWay = [...specs.slice(0, 2), PRIVATE_MODEL];
  for (const model of everyWay) await send(proxy, model);
  await discover(proxy);
  assert.ok(modelHits().length > 0, "nothing was sent before the change");
  after();
  await register();
  // The last spec was never asked for before the change: no handler is held for it.
  await assertRefused(proxy, [...everyWay, specs[2]!]);
  await assertListRefused(proxy);
  await proxy.shutdown();
};
const config = (entry: Entry | null) => () => writeConfig(entry, { defaultProvider: name });
const renamed = (entry: Entry) => () =>
  writeEndpoints({ [name.toUpperCase()]: entry }, { defaultProvider: name });

/** A 1Password client whose read waits for {@link open}, over the config on disk. */
async function slowVault(values: Record<string, string>) {
  const op = await import("../../auth/credentials/op-source.js");
  const lib = await import("../onepassword.js");
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let started = () => {};
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const reads: string[] = [];
  delete process.env.CLAUDISH_DISABLE_OP;
  lib.setScreenLockProbe(() => false);
  lib.setAppLockProbe(() => false);
  lib.setPeerLockProbe(() => false);
  const factory = async () => ({
    secrets: {
      resolveAll: async (refs: string[]) => {
        reads.push(...refs);
        started();
        await gate;
        return {
          individualResponses: Object.fromEntries(
            refs.map((ref) => [ref, { content: { secret: values[ref] } }])
          ),
        };
      },
    },
  });
  op.__setOpSourceSeamsForTests({
    sdkFactory: factory as unknown as SdkClientFactory,
    auth: { kind: "token", token: "ops_test" },
  });
  op.__resetSniffForTests();
  return { open: () => open(), reading, reads };
}
const REF = "op://vault/endpoint/key";
const OTHER_REF = "op://vault/other/key";
const VAULT = { [REF]: USER_KEY, [OTHER_REF]: OTHER_KEY };

/** An advisor's panel chain for `spec`, built once at startup and held. */
async function heldAdvisor(hops: string[]) {
  const { createHandlerSet } = await import("../../handlers/handler-set.js");
  const { buildAdvisorChains } = await import("../../handlers/advisor-route-plan.js");
  const { createAdvisorPanelGateway } = await import("../../handlers/advisor-panel-gateway.js");
  const spec = hops.join("+");
  const plan = {
    kind: "routed",
    spec,
    role: "panel",
    invocationMode: "explicit-model",
    explanation: { catalogSource: "disk" },
    hops: hops.map((modelSpec) => ({
      provider: modelSpec.split("@")[0]!,
      displayName: modelSpec.split("@")[0]!,
      modelSpec,
      wireId: modelSpec.split("@")[1]!,
      billing: "metered",
    })),
  } as unknown as Extract<AdvisorModelPlan, { kind: "routed" }>;
  const set = createHandlerSet({ port: 0, quiet: true, requestRole: "advisor" });
  const chains = await buildAdvisorChains([plan], set);
  const gateway = createAdvisorPanelGateway({
    plans: new Map([[`panel:${spec}`, plan]]),
    chains,
    childAuth: { kind: "uncontrolled" } as never,
  });
  return () =>
    gateway.call({
      plan,
      payload: { model: spec, max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      timeoutMs: 15_000,
    } as never);
}

const questions: Record<string, () => Promise<void>> = {
  added: change(null, config(simple())),
  "added-case": change(null, renamed(simple())),
  "changed-url": change(simple(), config(simple({ apiKey: USER_KEY, url: `${userOrigin}/v2` }))),
  "changed-key": change(simple(), config(simple({ apiKey: OTHER_KEY }))),
  "changed-variable": async () => {
    process.env.USER_ENDPOINT_TEST_A = USER_KEY;
    process.env.USER_ENDPOINT_TEST_B = USER_KEY;
    await change(
      simple({ apiKey: "${USER_ENDPOINT_TEST_A}" }),
      config(simple({ apiKey: "${USER_ENDPOINT_TEST_B}" }))
    )();
  },
  "changed-scheme": change(
    complex(),
    config(complex({ apiKey: USER_KEY, authScheme: "x-api-key" }))
  ),
  "changed-format": change(simple(), config(simple({ apiKey: USER_KEY, format: "anthropic" }))),
  removed: change(simple(), config(null)),
  "changed-case": change(simple(), renamed(simple())),
  invalid: change(simple(), config({ kind: "simple", url: "not a url" })),

  async restored() {
    writeConfig(simple(), { defaultProvider: name });
    const proxy = await startProxy();
    await send(proxy, specs[2]!);
    config(simple({ apiKey: OTHER_KEY }))();
    await register();
    // A chain and a spec first asked for during the change must recover too.
    await assertRefused(proxy, [...specs, PRIVATE_MODEL]);
    config(simple())();
    // Nothing registers again: the next request reads the entry itself.
    for (const model of listed) await assertServed(proxy, model);
    hits.length = 0;
    await send(proxy, PRIVATE_MODEL);
    assert.deepEqual(modelHits(), [userChat(PRIVATE_MODEL)]);
    assert.ok((await discover(proxy)).model);
    await proxy.shutdown();
  },

  async "unreadable-config"() {
    writeConfig(simple());
    const proxy = await startProxy();
    config(simple({ apiKey: OTHER_KEY }))();
    await register();
    breakConfig();
    await assertRefused(proxy, [specs[2]!]);
    await proxy.shutdown();
  },

  async "broken-config"() {
    writeConfig(simple());
    const proxy = await startProxy();
    await assertServed(proxy);
    // A torn file says nothing about the entry.
    breakConfig();
    await register();
    for (const model of listed) await assertServed(proxy, model);
    writeConfig(null);
    await register();
    await assertRefused(proxy, specs);
    writeConfig(simple());
    await assertServed(proxy);
    // A file that is not there does: the entry is gone.
    deleteConfig();
    await register();
    await assertRefused(proxy, specs);
    await proxy.shutdown();
  },

  async "changed-header"() {
    const headers = (value: Record<string, string>) =>
      complex({ apiKey: USER_KEY, headers: value });
    await change(headers({ "X-Team": "a" }), config(headers({ "X-Team": "b" })))();
    const { reset } = await import("./user-endpoint-harness.js");
    await reset();
    // A header object keeps both spellings, so the case decides what is signed.
    await change(
      headers({ Authorization: "test-data" }),
      config(headers({ authorization: "test-data" }))
    )();
  },

  // LiteLLM takes only the base URL: the two entries reach different hosts' paths.
  "litellm-path": change(
    complex({
      apiKey: USER_KEY,
      transport: "litellm",
      baseUrl: `${userOrigin}/a`,
      apiPath: "/b",
    }),
    config(
      complex({ apiKey: USER_KEY, transport: "litellm", baseUrl: `${userOrigin}/a/b`, apiPath: "" })
    )
  ),

  async "same-meaning"() {
    writeConfig(simple());
    const proxy = await startProxy();
    await assertServed(proxy);
    writeConfig(
      simple({ url: `${userOrigin.replace("http", "HTTP")}/v1/`, apiKey: ` ${USER_KEY} ` })
    );
    await register();
    await assertServed(proxy);
    const { endpointIdentity } = await import("../endpoint-change.js");
    const identity = (url: string) =>
      endpointIdentity(simple({ url, apiKey: "k" }) as never, "user");
    assert.equal(identity("https://Host.example:443/v1/"), identity("https://host.example/v1"));
    assert.notEqual(identity("https://host.example/V1"), identity("https://host.example/v1"));
    await proxy.shutdown();
  },

  async harmless() {
    writeConfig(complex({ apiKey: USER_KEY, models: ["a"] }));
    const proxy = await startProxy();
    await assertServed(proxy);
    writeConfig(complex({ apiKey: USER_KEY, models: ["b"], displayName: "Another name" }));
    await register();
    await assertServed(proxy);
    await assertServed(proxy, published.modelId);
    const { getProviderByName } = await import("../provider-definitions.js");
    assert.equal(getProviderByName(name)?.displayName, "Another name");
    await proxy.shutdown();
  },

  async "new-value"() {
    process.env.USER_ENDPOINT_TEST_A = USER_KEY;
    writeConfig(simple({ apiKey: "${USER_ENDPOINT_TEST_A}" }));
    const proxy = await startProxy();
    await assertServed(proxy);
    process.env.USER_ENDPOINT_TEST_A = OTHER_KEY;
    await register();
    proxy.invalidateHandlerCache?.(name);
    await assertServed(proxy, PRIVATE_MODEL, OTHER_KEY);
    await proxy.shutdown();
  },

  async unchanged() {
    writeConfig(simple());
    await register();
    const { createHandlerSet } = await import("../../handlers/handler-set.js");
    const set = createHandlerSet({ port: 0, quiet: true });
    const held = await set.remote(specs[2]!);
    await register();
    assert.ok(held);
    assert.equal(await set.remote(specs[2]!), held);
    await held.shutdown();
  },

  async "new-name"() {
    writeConfig(simple());
    const proxy = await startProxy();
    await assertServed(proxy);
    writeEndpoints({
      [name]: simple(),
      "added-later": simple({ apiKey: OTHER_KEY, url: `${userOrigin}/later` }),
    });
    await register();
    hits.length = 0;
    await send(proxy, `added-later@${PRIVATE_MODEL}`);
    assert.deepEqual(modelHits(), [
      {
        host: "user",
        url: "/later/chat/completions",
        auth: `Bearer ${OTHER_KEY}`,
        model: PRIVATE_MODEL,
      },
    ]);
    await assertServed(proxy);
    await proxy.shutdown();
  },

  async "pinned-chain"() {
    const chain = [`${SECOND}@${PRIVATE_MODEL}`, `${name}@${PRIVATE_MODEL}`];
    writeEndpoints({ [SECOND]: simple(), [name]: simple() });
    const warm = await startProxy({ modelChain: chain }, chain[0]);
    const cold = await startProxy({ modelChain: chain }, chain[0]);
    await send(warm, chain[0]!);
    assert.equal(modelHits().length, 1);
    writeEndpoints({ [SECOND]: simple({ apiKey: OTHER_KEY }), [name]: simple() });
    await register();
    // The next hop is ready and has a key. It must not get this request.
    await assertRefused(warm, [chain[0]!], changedText(SECOND));
    await assertRefused(cold, [chain[0]!], changedText(SECOND));
    await warm.shutdown();
    await cold.shutdown();
  },

  async advisor() {
    writeEndpoints({ [SECOND]: simple(), [name]: simple() });
    await register();
    const held = await heldAdvisor([specs[2]!, `${SECOND}@${PRIVATE_MODEL}`]);
    const before = await held();
    assert.equal(before.status, 200, before.bodyText);
    writeEndpoints({ [SECOND]: simple(), [name]: simple({ apiKey: OTHER_KEY }) });
    await register();
    hits.length = 0;
    const after = await held();
    assert.deepEqual({ status: after.status, sent: modelHits() }, { status: 400, sent: [] });
    assert.ok(after.bodyText.includes(changedText()), after.bodyText);
  },

  async "count-tokens"() {
    writeConfig(simple());
    const proxy = await startProxy();
    const path = "/v1/messages/count_tokens";
    assert.equal((await ask(proxy, specs[2]!, path)).status, 200);
    writeConfig(simple({ apiKey: OTHER_KEY }));
    await register();
    assert.deepEqual(await ask(proxy, specs[2]!, path), { status: 400, message: changedText() });
    await proxy.shutdown();
  },

  async probe() {
    writeEndpoints({ [SECOND]: simple() });
    const proxy = await startProxy();
    const { probeLink } = await import("../probe-live.js");
    const link = {
      provider: SECOND,
      modelSpec: `${SECOND}@${PRIVATE_MODEL}`,
      hasCredentials: true,
    };
    writeEndpoints({ [SECOND]: simple({ apiKey: OTHER_KEY }) });
    await register();
    hits.length = 0;
    const result = await probeLink(proxy.url, link, 10_000);
    assert.deepEqual(
      {
        state: result.state,
        message: result.errorMessage,
        action: result.chainAction,
        sent: modelHits(),
      },
      { state: "error", message: changedText(SECOND), action: "stop", sent: [] }
    );
    await assertListRefused(proxy, SECOND);
    await proxy.shutdown();
  },

  async "during-key-read"() {
    for (const read of ["request", "list"] as const) {
      const vault = await slowVault(VAULT);
      writeConfig(simple({ apiKey: REF }));
      const proxy = await startProxy();
      hits.length = 0;
      const answer = read === "request" ? ask(proxy, specs[2]!) : discover(proxy);
      await vault.reading;
      writeConfig(simple({ apiKey: OTHER_REF, url: `${userOrigin}/v2` }));
      await register();
      vault.open();
      const text = JSON.stringify(await answer);
      assert.deepEqual({ read, sent: modelHits() }, { read, sent: [] });
      assert.ok(text.includes(changedText()), text);
      await proxy.shutdown();
      const { reset } = await import("./user-endpoint-harness.js");
      await reset();
    }
  },

  async "before-send"() {
    const { ComposedHandler } = await import("../../handlers/composed-handler.js");
    const { Hono } = await import("hono");
    for (const site of ["getHeaders", "enqueueRequest"] as const) {
      writeConfig(simple());
      const { reset } = await import("./user-endpoint-harness.js");
      await register();
      const lands = async () => {
        writeConfig(simple({ apiKey: OTHER_KEY }));
        await register();
      };
      const transport = {
        name,
        displayName: name,
        streamFormat: "openai-sse",
        getEndpoint: () => `${userOrigin}/v1/chat/completions`,
        getHeaders: async () => {
          if (site === "getHeaders") await lands();
          return { Authorization: `Bearer ${USER_KEY}` };
        },
        ...(site === "enqueueRequest"
          ? {
              enqueueRequest: async (send: () => Promise<Response>) => {
                await lands();
                return send();
              },
            }
          : {}),
      } as unknown as ProviderTransport;
      const handler = new ComposedHandler(transport, specs[2]!, PRIVATE_MODEL, 0, {});
      const app = new Hono();
      app.post("/", async (c: Context) => handler.handle(c, await c.req.json()));
      hits.length = 0;
      const response = await app.request("/", {
        method: "POST",
        body: JSON.stringify({ max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      });
      const body = (await response.json()) as { error?: { message?: string } };
      assert.deepEqual(
        { site, status: response.status, message: body.error?.message, sent: modelHits() },
        { site, status: 400, message: changedText(), sent: [] }
      );
      await handler.shutdown();
      await reset();
    }
  },

  async "litellm-list"() {
    const { LiteLLMProviderTransport } = await import("../transport/litellm.js");
    const original = LiteLLMProviderTransport.prototype.getHeaders;
    const entry = { transport: "litellm", baseUrl: `${userOrigin}/litellm` };
    writeConfig(complex({ apiKey: USER_KEY, ...entry }));
    const proxy = await startProxy();
    LiteLLMProviderTransport.prototype.getHeaders = async function () {
      writeConfig(complex({ apiKey: OTHER_KEY, ...entry }));
      await register();
      return original.call(this);
    };
    try {
      await assertListRefused(proxy);
    } finally {
      LiteLLMProviderTransport.prototype.getHeaders = original;
    }
    await proxy.shutdown();
  },

  async "direct-list"() {
    const { discoverProviderModels, getDiscoveryFailure } = await import("../model-discovery.js");
    writeConfig(simple());
    await register();
    assert.ok((await discoverProviderModels(name)).length > 0);
    writeConfig(simple({ apiKey: OTHER_KEY }));
    await register();
    hits.length = 0;
    // The held list is the registered endpoint's, and it is not offered either.
    assert.deepEqual(await discoverProviderModels(name), []);
    assert.equal(getDiscoveryFailure(name)?.kind, "endpoint-changed");
    assert.deepEqual(modelHits(), []);
  },

  async responses() {
    const { OpenAIProviderTransport } = await import("../transport/openai.js");
    const { reset } = await import("./user-endpoint-harness.js");
    const original = OpenAIProviderTransport.prototype.enqueueRequest;
    const realTimeout = globalThis.setTimeout;
    const entry = { wire: { api: "responses" } };
    // The first send, and the second one that repairs a cut stream.
    for (const landsAt of [1, 2]) {
      let sends = 0;
      writeConfig(complex({ apiKey: USER_KEY, ...entry }));
      const proxy = await startProxy();
      userHostAnswer.of = (path) =>
        path.endsWith("/responses")
          ? new Response(
              `event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n`,
              { headers: { "content-type": "text/event-stream" } }
            )
          : undefined;
      OpenAIProviderTransport.prototype.enqueueRequest = async function (send, opts) {
        if (++sends === landsAt) {
          writeConfig(complex({ apiKey: OTHER_KEY, ...entry }));
          await register();
        }
        return original.call(this, send, opts);
      };
      // The turn waits 3 s before its second send.
      globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
        realTimeout(fn, ms === 3_000 ? 0 : ms, ...rest)) as typeof setTimeout;
      hits.length = 0;
      try {
        const { message } = await ask(proxy, specs[2]!);
        assert.deepEqual(
          { landsAt, sends, sent: modelHits().length },
          { landsAt, sends: landsAt, sent: landsAt - 1 }
        );
        assert.ok(message?.includes(changedText()), `answered: ${message}`);
      } finally {
        OpenAIProviderTransport.prototype.enqueueRequest = original;
        globalThis.setTimeout = realTimeout;
      }
      await proxy.shutdown();
      await reset();
    }
  },

  async "no-vault-read"() {
    const vault = await slowVault(VAULT);
    vault.open();
    writeConfig(simple({ apiKey: REF }), { defaultProvider: name });
    const proxy = await startProxy();
    config(simple({ apiKey: OTHER_REF }))();
    await register();
    await assertRefused(proxy, [...specs, PRIVATE_MODEL]);
    await assertListRefused(proxy);
    const { credentials } = await import("../../auth/credentials/authority.js");
    assert.equal(await credentials.isAvailable(name), true);
    assert.deepEqual(vault.reads, []);
    await proxy.shutdown();
  },

  async "shared-variable"() {
    writeEndpoints({ "my.api": simple() });
    await register();
    // Its key variable is the other one's, and that one is gone from the config.
    process.env.CUSTOM_MY_API_KEY = USER_KEY;
    writeEndpoints({ "my-api": simple({ apiKey: OTHER_KEY, url: `${userOrigin}/v2` }) });
    const proxy = await startProxy();
    hits.length = 0;
    const { status, message } = await ask(proxy, `my-api@${PRIVATE_MODEL}`);
    assert.deepEqual({ ok: status === 200, sent: modelHits() }, { ok: false, sent: [] });
    assert.ok(message?.includes(changedText("my.api")), `answered: ${message}`);
    // Put back, and nothing asks for it: the new name is free at the next registration.
    writeEndpoints({
      "my.api": simple(),
      "my-api": simple({ apiKey: OTHER_KEY, url: `${userOrigin}/v2` }),
    });
    await register();
    assert.equal(await send(proxy, `my-api@${PRIVATE_MODEL}`), 200);
    await proxy.shutdown();
  },

  async "child-env"() {
    const { buildPaneEnv } = await import("../../pane/pane-launch.js");
    const { claudeCodePrintEnv } = await import("../../mcp/run-prompt-claude-code.js");
    const { customEndpointKeyEnvVar } = await import("../endpoint-key-env.js");
    const { reset } = await import("./user-endpoint-harness.js");
    const envVar = customEndpointKeyEnvVar(name);
    /** The key as a pane, its restored snapshot and a print child get it. */
    const handedDown = () => {
      const pane = buildPaneEnv({
        parentEnv: process.env,
        slotEnv: {},
        cwd: process.cwd(),
        ctlDir: process.cwd(),
        configFile: null,
      }).magmuxEnv;
      const snapshot = JSON.parse(pane.CLAUDISH_PANE_ENV!) as Record<string, string>;
      return [pane, snapshot, claudeCodePrintEnv(process.env)].map((env) => env[envVar]);
    };
    const kept = [USER_KEY, USER_KEY, USER_KEY];
    const withheld = [undefined, undefined, undefined];

    const vault = await slowVault(VAULT);
    vault.open();
    writeConfig(simple({ apiKey: REF }));
    const proxy = await startProxy();
    await assertServed(proxy);
    const expect = (edit: string, keys: (string | undefined)[]) =>
      assert.deepEqual({ edit, keys: handedDown() }, { edit, keys });
    // Nothing registers after an edit: the spawn itself reads the config.
    expect("none", kept);
    writeConfig(simple({ apiKey: REF, url: `${userOrigin}/v2` }));
    expect("url", withheld);
    writeConfig(simple({ apiKey: OTHER_REF }));
    expect("key", withheld);
    writeConfig(null);
    expect("removed", withheld);
    breakConfig();
    expect("broken file", kept);
    writeConfig(simple({ apiKey: REF }));
    expect("put back", kept);
    await proxy.shutdown();

    await reset();
    process.env[envVar] = USER_KEY;
    writeConfig(simple({ apiKey: OTHER_KEY }));
    const exported = await startProxy();
    await assertServed(exported);
    writeConfig(null);
    expect("removed, exported by the user", kept);
    await exported.shutdown();
  },

  async "keyless-bundled"() {
    const extra = { predefinedEndpoints: { enable: [name] }, defaultProvider: SECOND };
    const served = async (proxy: ProxyServer) => {
      hits.length = 0;
      const { status, message } = await ask(proxy, published.modelId);
      assert.deepEqual(
        { status, message, sent: chats() },
        { status: 200, message: undefined, sent: [userChat(published.modelId)] }
      );
    };
    writeEndpoints({ [SECOND]: simple() }, extra);
    const warm = await startProxy();
    const cold = await startProxy();
    const chain = [specs[0]!, `${SECOND}@${PRIVATE_MODEL}`];
    const pinned = await startProxy({ modelChain: chain }, chain[0]);
    await served(warm);
    writeEndpoints({ [SECOND]: simple(), [name]: simple({ apiKey: OTHER_KEY }) }, extra);
    await register();
    // It never had a key, so it was never a hop, and it does not stop the others.
    await served(warm);
    await served(cold);
    assert.equal(await send(pinned, chain[0]!), 200);
    await assertRefused(cold, [specs[0]!]);
    await pinned.shutdown();
    await warm.shutdown();
    await cold.shutdown();
  },

  async "bare-chain"() {
    setVendorKeys();
    const extra = { defaultProvider: SECOND };
    writeEndpoints({ [SECOND]: simple() }, extra);
    const proxy = await startProxy();
    writeEndpoints({ [SECOND]: simple(), [name]: simple({ apiKey: OTHER_KEY }) }, extra);
    await register();
    // The fallback hop is ready and has a key. Its models list may be read, but it
    // must not get this request.
    hits.length = 0;
    const answer = await ask(proxy, published.modelId);
    assert.deepEqual(
      { ...answer, sent: chats() },
      { status: 400, message: changedText(), sent: [] }
    );
    await proxy.shutdown();
  },

  async "reference-on-disk"() {
    const vault = await slowVault(VAULT);
    vault.open();
    writeConfig(simple({ apiKey: REF }));
    const proxy = await startProxy();
    // Edited on disk, and nothing has registered since: the registered URL must
    // not get the key of the edited entry.
    writeConfig(simple({ apiKey: OTHER_REF, url: `${userOrigin}/v2` }));
    await assertServed(proxy);
    assert.deepEqual(vault.reads, [REF]);
    await proxy.shutdown();
  },

  async "reference-over-bundled"() {
    const vault = await slowVault(VAULT);
    vault.open();
    writeConfig(null, { predefinedEndpoints: { enable: [name] } });
    const proxy = await startProxy();
    writeConfig(simple({ apiKey: REF }), { predefinedEndpoints: { enable: [name] } });
    hits.length = 0;
    await send(proxy, specs[0]!);
    const leaked = modelHits().filter((h) => h.auth?.includes(USER_KEY));
    assert.deepEqual({ leaked, reads: vault.reads }, { leaked: [], reads: [] });
    await proxy.shutdown();
  },

  async "bundled-key-kept"() {
    // Without a change, the bundled endpoint still answers after a re-registration.
    setVendorKeys();
    writeConfig(null);
    const proxy = await startProxy();
    await register();
    hits.length = 0;
    await send(proxy, specs[0]!);
    assert.deepEqual(modelHits()[0], {
      host: "public",
      url: `${registryBase}/chat/completions`,
      auth: `Bearer ${VENDOR_KEY}`,
      model: wireId,
    });
    await proxy.shutdown();
  },

  /** Last: it tells the process that it is the MCP server. */
  async "mcp-server"() {
    writeConfig(simple());
    const held = await startProxy({ hostMode: "mcp" });
    await assertServed(held);
    writeConfig(simple({ apiKey: OTHER_KEY }));
    // The second proxy reads the changed config. Nothing registers after it.
    const second = await startProxy({ hostMode: "mcp", probeProxy: true, hooks: false });
    const text = changedText(name, "Claude Code");
    await assertRefused(held, [specs[2]!, specs[0]!], text);
    await assertRefused(second, [specs[2]!], text);
    writeConfig(simple());
    await assertServed(held);
    await held.shutdown();
    await second.shutdown();
  },
};

await runQuestions(questions);
