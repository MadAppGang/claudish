/**
 * A Claude Code login seen on ANY request of a proxy keeps every later image
 * description off a metered key, the auto-mode classifier's request included: it
 * is answered before the main route is reached.
 *
 * Runs in a child process: the catalog path, the credential cache and the
 * endpoint registry are fixed at module load.
 */
import { afterEach, expect, test } from "bun:test";
import { CLASSIFIER_SYSTEM_MARKER } from "../classifier-passthrough.js";
import type { DiskCacheV3 } from "../providers/all-models-cache.js";
import { KEY, LOGIN, isolatedFile } from "../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { createProxyServer } = await import("../proxy-server.js");
  const { writeAllModelsCache } = await import("../providers/all-models-cache.js");

  const ANTHROPIC = "https://api.anthropic.com/v1/messages";
  const OPENROUTER = "https://openrouter.ai/api/v1";
  const FOREIGN_MODEL = "test-vendor/test-text-only-model";
  const OMISSION_NOTE = "[image omitted: this model does not accept image input]";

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

  process.env.ANTHROPIC_API_KEY = KEY;

  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test.each([true, false])(
    "classifier login first: %p",
    async (classifierFirst) => {
      const anthropic: { authorization: string | null; apiKey: string | null }[] = [];
      const foreign: string[] = [];
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request = new Request(input, init);
          if (request.url.startsWith(ANTHROPIC)) {
            anthropic.push({
              authorization: request.headers.get("authorization"),
              apiKey: request.headers.get("x-api-key"),
            });
            return Response.json({
              id: "msg_fake",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-5-5",
              content: [{ type: "text", text: "SYNTHETIC-ANSWER" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 5 },
            });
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
      const proxy = await createProxyServer(
        0,
        undefined,
        `openrouter@${FOREIGN_MODEL}`,
        false,
        undefined,
        undefined,
        {
          quiet: true,
          hooks: false,
          advisorKeyLookup: true,
          childAuth: { controlled: true },
          classifier: { enabled: true },
        }
      );
      const post = async (headers: Record<string, string>, body: Record<string, unknown>) => {
        const response = await realFetch(`${proxy.url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ model: `openrouter@${FOREIGN_MODEL}`, max_tokens: 64, ...body }),
        });
        const answer = await response.text();
        expect(response.status, answer).toBe(200);
      };
      try {
        if (classifierFirst) {
          await post(
            { authorization: `Bearer ${LOGIN}` },
            {
              system: [{ type: "text", text: CLASSIFIER_SYSTEM_MARKER }],
              messages: [{ role: "user", content: "run ls" }],
            }
          );
          expect(anthropic).toEqual([{ authorization: `Bearer ${LOGIN}`, apiKey: null }]);
        }
        await post(
          {},
          {
            stream: true,
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: "image/png",
                      data: classifierFirst ? "Zmlyc3Q=" : "bm9uZQ==",
                    },
                  },
                ],
              },
            ],
          }
        );
      } finally {
        await proxy.shutdown();
      }
      expect(foreign).toHaveLength(1);
      expect(foreign[0].includes(OMISSION_NOTE)).toBe(classifierFirst);
      // Without a login seen, the configured key signs the description.
      expect(anthropic.filter((request) => request.apiKey !== null)).toHaveLength(
        classifierFirst ? 0 : 1
      );
    },
    30_000
  );
});
