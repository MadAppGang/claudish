/**
 * The price of a request on `openai-codex`: an API key is billed by the OpenAI API, whose
 * connection publishes the price, and an account by its subscription, whose connection
 * publishes none.
 */
import { expect, test } from "bun:test";
import { catalog, connection, isolatedFile } from "../../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { ALL_MODELS_CACHE_PATH, writeAllModelsCache } = await import(
    "../../providers/all-models-cache.js"
  );
  const { warmPricingCache } = await import("../../services/pricing-cache.js");
  const { getModelPricing } = await import("./remote-provider-types.js");
  const { TokenTracker } = await import("./token-tracker.js");

  const MODEL = "gpt-price-test";
  const KEY = { subscription: false };
  const ACCOUNT = { subscription: true };
  writeAllModelsCache(
    catalog([
      {
        modelId: MODEL,
        aliases: [],
        provider: "openai",
        contextWindow: 400_000,
        aggregators: [
          connection("openai", "codex-subscription", MODEL),
          connection("openai", "direct-api", MODEL, {
            type: "flat",
            input: 2,
            output: 10,
            cachedRead: 0.1,
          }),
        ],
      },
    ]) as Parameters<typeof writeAllModelsCache>[0],
    ALL_MODELS_CACHE_PATH
  );
  await warmPricingCache();

  const cached = (cacheReadTokens: number) => ({ cacheReadTokens, cacheCreationTokens: 0 });
  const tracker = () =>
    new TokenTracker(0, {
      contextWindow: 400_000,
      providerName: "openai-codex",
      modelName: MODEL,
      writesTokenFile: false,
    });

  test("a key-signed request has the OpenAI API's published price", () => {
    expect(getModelPricing("openai-codex", MODEL, KEY)).toEqual({
      inputCostPer1M: 2,
      outputCostPer1M: 10,
      cacheReadCostPer1M: 0.1,
    });
  });

  test("a key-signed first turn is charged at that price", () => {
    const t = tracker();
    t.updateWithDelta(101_000, 500, cached(100_000), KEY);
    // 1,000 x 2 + 100,000 x 0.1 + 500 x 10, per million
    expect(t.getTotalCost()).toBeCloseTo(0.017, 10);
  });

  test("the input of a retried leg is charged at that price", () => {
    const t = tracker();
    t.addBilledInputTokens(100_000, cached(90_000), KEY);
    // 10,000 x 2 + 90,000 x 0.1, per million
    expect(t.getTotalCost()).toBeCloseTo(0.029, 10);
  });

  test("a key-signed later turn is charged at that price for its whole prompt", () => {
    const t = tracker();
    t.updateWithDelta(100_000, 0, undefined, KEY);
    const first = t.getTotalCost();
    t.updateWithDelta(101_000, 500, cached(100_000), KEY);
    expect(t.getTotalCost() - first).toBeCloseTo(0.017, 10);
  });

  test("an account-signed request costs nothing", () => {
    expect(getModelPricing("openai-codex", MODEL, ACCOUNT)).toEqual({
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      isSubscription: true,
    });
    const t = tracker();
    t.updateWithDelta(101_000, 500, cached(100_000), ACCOUNT);
    t.addBilledInputTokens(100_000, cached(90_000), ACCOUNT);
    expect(t.getTotalCost()).toBe(0);
  });
});
