import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProxyServerOptions } from "../../proxy-server.js";
import type { ProxyServer } from "../../types.js";
import type { DiskCacheV3, SlimModelEntry } from "../all-models-cache.js";

/**
 * One endpoint name in a process whose HOME is a scratch folder. SCENARIO is
 * `<endpoint name>:<question>,<question>`; each question starts from {@link reset}
 * and reports under its own name ({@link runQuestions}).
 *
 * The user's endpoint is a local server. Every other host is refused and
 * recorded, so "the request reached the public host" is something these files
 * observe, never something they infer.
 */
const [endpointName, questionList] = process.env.SCENARIO!.split(":") as [string, string];
export const name = endpointName;
export const HOME = process.env.HOME!;
export const USER_KEY = "user-endpoint-test-value";
export const VENDOR_KEY = "vendor-account-test-value";
export const PRIVATE_MODEL = "my-private-model";

export interface Hit {
  host: "user" | "public";
  url: string;
  auth: string | null;
  model: string | null;
}
export const hits: Hit[] = [];
/** A question's own answer for a request to the user's host, ahead of the default one. */
export const userHostAnswer: { of?: (path: string) => Response | undefined } = {};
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
    const own = userHostAnswer.of?.(url);
    if (own) return own;
    if (url.endsWith("/models")) {
      return Response.json({ object: "list", data: listed.map((id) => ({ id, object: "model" })) });
    }
    const chunk = (choice: Record<string, unknown>) =>
      `data: ${JSON.stringify({
        id: "test",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }],
      })}\n\n`;
    return new Response(
      `${chunk({ delta: { role: "assistant", content: "ok" } })}${chunk({ finish_reason: "stop" })}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } }
    );
  },
});
export const userOrigin = `http://127.0.0.1:${userHost.port}`;

export const realFetch = globalThis.fetch;
const guardedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
globalThis.fetch = guardedFetch;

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

export const bindings = await import("../catalog-route-bindings.js");
const { writeAllModelsCache } = await import("../all-models-cache.js");
writeAllModelsCache(catalog);

export const binding =
  bindings.CATALOG_ROUTE_BINDINGS[name] ?? bindings.LOOKUP_ONLY_ROUTE_BINDINGS[name]!;
const onRoute = (entry: SlimModelEntry) =>
  entry.aggregators?.find(
    (a) =>
      a.routeStatus === "mapped" &&
      a.route?.routeId === binding.routeId &&
      a.route.routeProfileId === binding.routeProfileId
  );
/** A model the catalog publishes on the route, with another wire id when there is one. */
const found =
  catalog.entries.find((e) => onRoute(e) && onRoute(e)!.externalModelId !== e.modelId) ??
  catalog.entries.find(onRoute);
assert.ok(found, `the test data publishes no model on ${binding.routeId}`);
export const published = found;
export const wireId = onRoute(published)!.externalModelId!;
export const registry = catalog.routeRegistry!.registry;
export const registryBase =
  registry.routes[binding.routeId]?.profiles[binding.routeProfileId]?.apis["chat-completions"]
    ?.baseUrl;
export const listed = [published.modelId, wireId, PRIVATE_MODEL];

const { PREDEFINED_ENDPOINTS } = await import("../predefined-catalog.js");
const { BUILTIN_PROVIDERS } = await import("../provider-definitions.js");
/** Every variable that holds a real account key for the same route. */
export const vendorKeyVars = [
  ...PREDEFINED_ENDPOINTS.filter((e) => e.name === name).flatMap((e) => [
    e.apiKeyEnvVar,
    ...(e.apiKeyAliases ?? []),
  ]),
  ...BUILTIN_PROVIDERS.filter((p) => bindings.routingProvidersForRoute(binding).includes(p.name))
    .flatMap((p) => [p.apiKeyEnvVar, ...(p.apiKeyAliases ?? [])])
    .filter(Boolean),
];
assert.ok(vendorKeyVars.length > 0);
export const setVendorKeys = () => {
  for (const envVar of vendorKeyVars) process.env[envVar] = VENDOR_KEY;
};

export type Entry = Record<string, unknown>;
export const simple = (extra: Entry = { apiKey: USER_KEY }): Entry => ({
  kind: "simple",
  url: `${userOrigin}/v1`,
  format: "openai",
  ...extra,
});
export const complex = (extra: Entry = { apiKey: USER_KEY }): Entry => ({
  kind: "complex",
  displayName: "The user's own endpoint",
  transport: "openai",
  baseUrl: userOrigin,
  ...extra,
});
export const writeEndpoints = (endpoints: Record<string, Entry>, extra: Entry = {}) =>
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
      ...(Object.keys(endpoints).length > 0 ? { customEndpoints: endpoints } : {}),
      ...extra,
    })
  );
export const writeConfig = (entry: Entry | null, extra: Entry = {}) =>
  writeEndpoints(entry ? { [name]: entry } : {}, extra);

/** The config file as another program may leave it: broken, or gone. */
export const breakConfig = () =>
  writeFileSync(join(HOME, ".claudish", "config.json"), '{"customEndpoints":');
export const deleteConfig = () => rmSync(join(HOME, ".claudish", "config.json"));

/** No launch model, so each request's own model is the one that is routed. */
export const startProxy = async (
  options: ProxyServerOptions = {},
  model?: string
): Promise<ProxyServer> => {
  const { createProxyServer } = await import("../../proxy-server.js");
  return createProxyServer(0, undefined, model, false, undefined, undefined, {
    quiet: true,
    ...options,
  });
};
/** POST one turn (or a token count) and read the status and the error message. */
export const ask = async (proxy: ProxyServer, model: string, path = "/v1/messages") => {
  const response = await realFetch(`${proxy.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const body = await response.text();
  let message: string | undefined;
  try {
    message = JSON.parse(body).error?.message;
  } catch {
    message = body;
  }
  return { status: response.status, message };
};
export const send = async (proxy: ProxyServer, model: string) => (await ask(proxy, model)).status;
export const chats = () => hits.filter((h) => h.url.endsWith("/chat/completions"));
/** Requests to a model's host. The keyless catalog refresh is not one. */
export const publicHits = () =>
  hits.filter((h) => h.host === "public" && !h.url.includes("/queryModels?"));
export const register = async () => {
  const { ensureEndpointsRegistered } = await import("../endpoint-registration.js");
  ensureEndpointsRegistered({ force: true });
};
export const userChat = (model: string): Hit => ({
  host: "user",
  url: "/v1/chat/completions",
  auth: `Bearer ${USER_KEY}`,
  model,
});

const startEnv = { ...process.env };
/**
 * The state of a process that has registered nothing: no config, no endpoint, no
 * key variable, no memoized key or models list.
 */
export async function reset(): Promise<void> {
  const [runtime, predefined, registration, authority, discovery, gateways, op, diagnostics, vars] =
    await Promise.all([
      import("../runtime-providers.js"),
      import("../predefined-endpoints.js"),
      import("../endpoint-registration.js"),
      import("../../auth/credentials/authority.js"),
      import("../model-discovery.js"),
      import("../gateway-wire-lists.js"),
      import("../../auth/credentials/op-source.js"),
      import("../endpoint-diagnostics.js"),
      import("../../auth/credentials/vault-filled-vars.js"),
    ]);
  for (const key of Object.keys(process.env)) if (!(key in startEnv)) delete process.env[key];
  Object.assign(process.env, startEnv);
  for (const file of ["config.json", "probe-models.json"]) {
    rmSync(join(HOME, ".claudish", file), { force: true });
  }
  runtime.clearRuntimeRegistry();
  predefined.__resetPredefinedStateForTests();
  registration.invalidateEndpointRegistration();
  diagnostics.__resetEndpointDiagnosticsForTests();
  authority.credentials.invalidate();
  discovery.invalidateModelDiscovery();
  gateways._resetGatewayWireListsForTest();
  vars.__resetVaultFilledVarsForTests();
  op.__setOpSourceSeamsForTests(undefined);
  op.invalidateOpResolutionCache();
  globalThis.fetch = guardedFetch;
  userHostAnswer.of = undefined;
  hits.length = 0;
}

/** Run the questions SCENARIO names, one after another, one JSON line for each. */
export async function runQuestions(questions: Record<string, () => Promise<void>>): Promise<never> {
  for (const question of questionList.split(",")) {
    let error: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await reset();
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no answer in 20 s")), 20_000);
      });
      await Promise.race([questions[question]!(), late]);
    } catch (err) {
      error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    } finally {
      clearTimeout(timer);
    }
    process.stdout.write(`${JSON.stringify({ question, error })}\n`);
  }
  process.exit(0);
}
