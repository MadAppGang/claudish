import { describe, expect, test } from "bun:test";
import type { DiskCacheV3 } from "../../providers/all-models-cache.js";
import { claudeTokenWeightsOf } from "./claude-token-weights.js";

function catalog(
  connections: { routeId: string; profile?: string; pricing: Record<string, unknown> }[]
): DiskCacheV3 {
  return {
    version: 3,
    lastUpdated: "2026-12-06T00:00:00Z",
    models: [],
    plans: [],
    catalogGenerationId: "g-test",
    entries: connections.map((c, i) => ({
      modelId: `claude-model-${i}`,
      aliases: [],
      aggregators: [
        {
          sourceProviderId: "x",
          sourceCollectorId: "x",
          confidence: "high",
          routeStatus: "mapped",
          route: { routeId: c.routeId, routeProfileId: c.profile ?? "direct-api" },
          externalModelId: `claude-model-${i}`,
          pricing: c.pricing,
        },
      ],
    })),
  } as unknown as DiskCacheV3;
}

describe("the Claude pool's token weights", () => {
  test("the median ratio over the Claude API connections; other routes ignored", () => {
    const w = claudeTokenWeightsOf(
      catalog([
        {
          routeId: "anthropic",
          pricing: { type: "flat", input: 5, output: 25, cachedRead: 0.5, cachedWrite: 6.25 },
        },
        {
          routeId: "anthropic",
          pricing: { type: "flat", input: 3, output: 15, cachedRead: 0.3, cachedWrite: 3.75 },
        },
        { routeId: "anthropic", pricing: { type: "flat", input: 1, output: 9, cachedRead: 0.5 } },
        {
          routeId: "openrouter",
          profile: "gateway",
          pricing: { type: "flat", input: 1, output: 100, cachedRead: 1 },
        },
        { routeId: "anthropic", pricing: { type: "tiered", input: 1, output: 100 } },
      ])
    );
    expect(w?.input).toBe(1);
    expect(w?.cacheRead).toBeCloseTo(0.1, 9);
    expect(w?.cacheWrite).toBeCloseTo(1.25, 9);
    expect(w?.output).toBeCloseTo(5, 9);
  });

  test("no catalog, or no priced Claude API connection: null", () => {
    expect(claudeTokenWeightsOf(null)).toBeNull();
    expect(
      claudeTokenWeightsOf(
        catalog([{ routeId: "openrouter", pricing: { type: "flat", input: 1 } }])
      )
    ).toBeNull();
  });
});
