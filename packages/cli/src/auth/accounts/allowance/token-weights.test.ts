import { describe, expect, test } from "bun:test";
import { requestCostCu } from "./capacity.js";
import { DEFAULT_ALLOWANCE_CONFIG, cuOf } from "./constants.js";
import { tokenWeightsFromPricing } from "./token-weights.js";

const tokens = { input: 2, cacheRead: 900, cacheWrite: 120, cacheWrite1h: 100, output: 7 };

describe("weighted tokens", () => {
  test("no weights: every token counts once, as before", () => {
    expect(cuOf(tokens, { provider: "anthropic" })).toBe(2 + 900 + 120 + 7);
  });

  test("weights: each type at its weight, a one-hour write at its own", () => {
    const tokenWeights = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, output: 5 };
    // 2·1 + 900·0.1 + 20·1.25 + 100·2 + 7·5
    expect(cuOf(tokens, { provider: "anthropic", tokenWeights })).toBeCloseTo(
      2 + 90 + 25 + 200 + 35,
      9
    );
  });

  test("a request's cost reads its context at the cache-read weight", () => {
    const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" as const };
    const plain = requestCostCu(10_000, cfg);
    const weighted = requestCostCu(10_000, {
      ...cfg,
      tokenWeights: { input: 1, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, output: 5 },
    });
    expect(plain).toBe(10_000 + cfg.REQ_OUTPUT_EST);
    expect(weighted).toBeCloseTo(1_000 + 5 * cfg.REQ_OUTPUT_EST, 9);
  });

  test("weights from catalog prices: ratios to the input price, a missing price as input", () => {
    expect(
      tokenWeightsFromPricing({ input: 5, output: 25, cachedRead: 0.5, cachedWrite: 6.25 })
    ).toEqual({
      input: 1,
      cacheRead: 0.1,
      cacheWrite: 1.25,
      cacheWrite1h: 1.25,
      output: 5,
    });
    expect(tokenWeightsFromPricing({ input: 8, output: 40, cachedRead: 0.2 })).toEqual({
      input: 1,
      cacheRead: 0.025,
      cacheWrite: 1,
      cacheWrite1h: 1,
      output: 5,
    });
    expect(tokenWeightsFromPricing({ output: 40 })).toBeNull();
    expect(tokenWeightsFromPricing({ input: 0, output: 1 })).toBeNull();
  });
});
