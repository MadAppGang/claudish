/**
 * Who signs the image description claudish asks a Claude model for when the
 * session's model takes no image input, seen from outside the proxy: the request
 * Anthropic receives and the request the foreign model receives.
 *
 * Runs in a child process: the catalog path, the credential cache and the
 * endpoint registry are fixed at module load.
 */
// REGRESSION: the image description call was signed only with the inbound x-api-key (claudish's placeholder, or nothing), so Anthropic refused it and the foreign model never got a description.
import { afterEach, expect, test } from "bun:test";
import type { ChildAuthControl } from "../child-auth-types.js";
import type { DiskCacheV3 } from "../providers/all-models-cache.js";
import type { ProxyServerOptions } from "../proxy-server.js";
import { KEY, LOGIN, isolatedFile } from "../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { credentials: credentialAuthority } = await import("../auth/credentials/authority.js");
  const { createProxyServer } = await import("../proxy-server.js");
  const { writeAllModelsCache } = await import("../providers/all-models-cache.js");
  const { CLAUDISH_PLACEHOLDER_API_KEY, CLAUDISH_PLACEHOLDER_AUTH_TOKEN } = await import(
    "../auth/claudish-placeholder.js"
  );

  const ANTHROPIC = "https://api.anthropic.com/v1/messages";
  const OPENROUTER = "https://openrouter.ai/api/v1";
  const FOREIGN_MODEL = "test-vendor/test-text-only-model";
  const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
  const DESCRIPTION = "SYNTHETIC-IMAGE-DESCRIPTION";
  const OMISSION_NOTE = "[image omitted: this model does not accept image input]";
  const PLACEHOLDER_HEADERS = {
    authorization: `Bearer ${CLAUDISH_PLACEHOLDER_AUTH_TOKEN}`,
    "x-api-key": CLAUDISH_PLACEHOLDER_API_KEY,
  };
  const PROXY_AUTH: ChildAuthControl = {
    controlled: false,
    reason: "proxy-auth",
    where: "environment",
  };

  const generationId = "vision-signing-test-data";
  const catalog: DiskCacheV3 = {
    version: 3,
    lastUpdated: new Date().toISOString(),
    catalogGenerationId: generationId,
    models: [],
    plans: [],
    entries: [
      {
        modelId: "test-text-only-model",
        aliases: [],
        provider: "test-vendor",
        inputModalities: ["text"],
        outputModalities: ["text"],
        aggregators: [
          {
            sourceProviderId: "openrouter",
            sourceCollectorId: "test-data",
            confidence: "api_official",
            routeStatus: "mapped",
            route: { routeId: "openrouter", routeProfileId: "gateway" },
            externalModelId: FOREIGN_MODEL,
            wire: {
              status: "known",
              api: "chat-completions",
              tokenParam: "max_tokens",
              toolsWithReasoning: "ok",
              reasoning: { status: "not_applicable" },
              speed: { status: "not_applicable" },
              evidence: [],
            },
          },
        ],
      },
      {
        modelId: "claude-sonnet-5-5",
        aliases: [],
        provider: "anthropic",
        releaseDate: "2026-09-28",
        supportsVision: true,
      },
    ],
    routeRegistry: {
      generationId,
      registry: {
        registryVersion: "3.7.0",
        routes: {
          openrouter: {
            routeId: "openrouter",
            profiles: {
              gateway: { kind: "gateway", apis: { "chat-completions": { baseUrl: OPENROUTER } } },
            },
          },
        },
      },
    },
  };
  writeAllModelsCache(catalog);
  process.env.OPENROUTER_API_KEY = "sk-or-test-fake-0000000000";

  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_API_KEY;
    credentialAuthority.invalidate("native-anthropic");
  });

  interface Received {
    authorization: string | null;
    apiKey: string | null;
    // biome-ignore lint/suspicious/noExplicitAny: a captured JSON request body
    body: any;
  }

  /** Send one turn with an image through a proxy whose upstreams are both fake. */
  async function sendImage(setup: {
    childAuth: ChildAuthControl;
    headers: Record<string, string>;
    /** Differs per test, so no test can be answered from another's description. */
    imageData: string;
    accepts: (request: Received) => boolean;
  }) {
    const anthropic: Received[] = [];
    const foreign: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === ANTHROPIC && request.method === "POST") {
          const received: Received = {
            authorization: request.headers.get("authorization"),
            apiKey: request.headers.get("x-api-key"),
            body: await request.json(),
          };
          anthropic.push(received);
          return setup.accepts(received)
            ? Response.json({
                id: "msg_fake",
                type: "message",
                role: "assistant",
                model: received.body.model,
                content: [{ type: "text", text: DESCRIPTION }],
                stop_reason: "end_turn",
                usage: { input_tokens: 10, output_tokens: 5 },
              })
            : Response.json(
                { type: "error", error: { type: "authentication_error", message: "refused" } },
                { status: 401 }
              );
        }
        if (request.url === `${OPENROUTER}/chat/completions`) {
          foreign.push(await request.text());
          const chunk = {
            id: "fake",
            choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        throw new Error(`Unexpected fetch: ${request.url}`);
      },
      { preconnect: realFetch.preconnect }
    );

    const options: ProxyServerOptions & { childAuth: ChildAuthControl } = {
      quiet: true,
      hooks: false,
      advisorKeyLookup: true,
      childAuth: setup.childAuth,
    };
    const proxy = await createProxyServer(
      0,
      undefined,
      `openrouter@${FOREIGN_MODEL}`,
      false,
      undefined,
      undefined,
      options
    );
    try {
      const response = await realFetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...setup.headers,
        },
        body: JSON.stringify({
          model: `openrouter@${FOREIGN_MODEL}`,
          max_tokens: 64,
          stream: true,
          system: [
            { type: "text", text: IDENTITY, cache_control: { type: "ephemeral" } },
            { type: "text", text: "Session instructions.\nSecond line." },
          ],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What is in this image?" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: setup.imageData },
                },
              ],
            },
          ],
        }),
      });
      const answer = await response.text();
      expect(response.status, answer).toBe(200);
    } finally {
      await proxy.shutdown();
    }
    expect(foreign, "the foreign model receives the turn once").toHaveLength(1);
    expect(foreign[0]).not.toContain(setup.imageData);
    return { anthropic, foreign: foreign[0] };
  }

  const credentials = (requests: Received[]) =>
    requests.map(({ authorization, apiKey }) => ({ authorization, apiKey }));

  test("a controlled launch signs the image description with Claude Code's login", async () => {
    const bearer = `Bearer ${LOGIN}`;
    const { anthropic, foreign } = await sendImage({
      childAuth: { controlled: true },
      headers: { authorization: bearer, "anthropic-beta": "oauth-2025-04-20" },
      imageData: "bG9naW4=",
      accepts: (request) => request.authorization === bearer && request.apiKey === null,
    });

    expect(credentials(anthropic)).toEqual([{ authorization: bearer, apiKey: null }]);
    expect(anthropic[0].body.system).toEqual([
      { type: "text", text: IDENTITY },
      { type: "text", text: expect.stringContaining("Describe this image in detail") },
    ]);
    expect(foreign).toContain(DESCRIPTION);
  }, 30_000);

  test("a proxy-auth launch signs the image description with the configured ANTHROPIC_API_KEY", async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const { anthropic, foreign } = await sendImage({
      childAuth: PROXY_AUTH,
      headers: PLACEHOLDER_HEADERS,
      imageData: "a2V5",
      accepts: (request) => request.apiKey === KEY && request.authorization === null,
    });

    expect(credentials(anthropic)).toEqual([{ authorization: null, apiKey: KEY }]);
    expect(foreign).toContain(DESCRIPTION);
  }, 30_000);

  test("a proxy-auth launch with no key asks for no description and sends the omission note", async () => {
    const { anthropic, foreign } = await sendImage({
      childAuth: PROXY_AUTH,
      headers: PLACEHOLDER_HEADERS,
      imageData: "bm9uZQ==",
      accepts: () => false,
    });

    expect(foreign).toContain(OMISSION_NOTE);
    expect(credentials(anthropic)).toEqual([]);
  }, 30_000);
});
