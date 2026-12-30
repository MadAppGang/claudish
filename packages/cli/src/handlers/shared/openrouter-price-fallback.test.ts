/**
 * The price of a request on a provider whose own connection publishes none: the rate of the
 * plain OpenRouter gateway connection on the same catalog entry, marked as an estimate.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { catalog, connection, isolatedFile } from "../../test-helpers/claude-behaviour.js";

await isolatedFile(import.meta, async () => {
  const { ALL_MODELS_CACHE_PATH, writeAllModelsCache } = await import(
    "../../providers/all-models-cache.js"
  );
  const { warmPricingCache } = await import("../../services/pricing-cache.js");
  const { getModelPricing } = await import("./remote-provider-types.js");
  const { TokenTracker } = await import("./token-tracker.js");

  const UNAVAILABLE = { type: "unavailable" };
  const flat = (input: number, output: number, cachedRead?: number) => ({
    type: "flat",
    input,
    output,
    ...(cachedRead === undefined ? {} : { cachedRead }),
  });
  const entry = (modelId: string, aggregators: Array<ReturnType<typeof connection>>) => ({
    modelId,
    aliases: [],
    provider: "deepseek",
    contextWindow: 400_000,
    aggregators,
  });
  const own = (modelId: string, pricing: unknown) =>
    connection("deepseek", "direct-api", modelId, pricing);
  const openrouter = (wireId: string, pricing: unknown, profile = "gateway") =>
    connection("openrouter", profile, wireId, pricing);

  writeAllModelsCache(
    catalog([
      entry("fallback", [
        own("fallback", UNAVAILABLE),
        openrouter("vendor/fallback", flat(9, 9, 9), "decisions"),
        openrouter("vendor/fallback:free", { type: "free", input: 0, output: 0 }),
        openrouter("vendor/fallback:tee", flat(7, 7, 7)),
        openrouter("vendor/fallback", flat(0.5, 2, 0.05)),
      ]),
      entry("own-price", [
        openrouter("vendor/own-price", flat(0.5, 2, 0.05)),
        own("own-price", flat(3, 12, 0.3)),
      ]),
      entry("no-price", [own("no-price", UNAVAILABLE), openrouter("vendor/no-price", UNAVAILABLE)]),
      entry("free-only", [
        own("free-only", UNAVAILABLE),
        openrouter("vendor/free-only:free", { type: "free", input: 0, output: 0 }),
      ]),
      entry("decisions-only", [
        own("decisions-only", UNAVAILABLE),
        openrouter("vendor/decisions-only", flat(9, 9, 9), "decisions"),
      ]),
      entry("unmapped", [
        own("unmapped", UNAVAILABLE),
        { ...openrouter("vendor/unmapped", flat(9, 9, 9)), routeStatus: "unknown" },
      ]),
    ]) as Parameters<typeof writeAllModelsCache>[0],
    ALL_MODELS_CACHE_PATH
  );
  await warmPricingCache();

  const GUESS = { inputCostPer1M: 1, outputCostPer1M: 4, isEstimate: true };

  test("the OpenRouter price of the same model is used, cached price included, as an estimate", () => {
    expect(getModelPricing("deepseek", "fallback")).toEqual({
      inputCostPer1M: 0.5,
      outputCostPer1M: 2,
      cacheReadCostPer1M: 0.05,
      isEstimate: true,
    });
  });

  test("the provider's own price wins and is not marked", () => {
    expect(getModelPricing("deepseek", "own-price")).toEqual({
      inputCostPer1M: 3,
      outputCostPer1M: 12,
      cacheReadCostPer1M: 0.3,
    });
  });

  test("a prompt with a cached part is charged at those rates and marked", () => {
    process.env.CLAUDISH_TOKEN_FILE = join(process.env.HOME!, "fallback-tokens.json");
    const t = new TokenTracker(0, {
      contextWindow: 400_000,
      providerName: "deepseek",
      modelName: "fallback",
    });
    t.updateWithDelta(101_000, 500, { cacheReadTokens: 100_000, cacheCreationTokens: 0 });
    // 1,000 x 0.5 + 100,000 x 0.05 + 500 x 2, per million
    expect(t.getTotalCost()).toBeCloseTo(0.0065, 10);
    const written = JSON.parse(readFileSync(process.env.CLAUDISH_TOKEN_FILE, "utf8"));
    expect(written).toMatchObject({ is_estimated: true, is_free: false });
  });

  test("a continuation is charged at those rates, its cached part at the cached price", () => {
    const t = new TokenTracker(0, {
      contextWindow: 400_000,
      providerName: "deepseek",
      modelName: "fallback",
      writesTokenFile: false,
    });
    t.updateWithDelta(100_000, 0);
    const first = t.getTotalCost();
    t.updateWithDelta(101_000, 500, { cacheReadTokens: 100_000, cacheCreationTokens: 0 });
    // 1,000 x 0.5 + 100,000 x 0.05 + 500 x 2, per million
    expect(t.getTotalCost() - first).toBeCloseTo(0.0065, 10);
  });

  test("only a price nobody published is a guess", () => {
    expect(getModelPricing("deepseek", "own-price").isGuess).toBeUndefined();
    expect(getModelPricing("deepseek", "fallback").isGuess).toBeUndefined();
    expect(getModelPricing("deepseek", "no-price").isGuess).toBe(true);
  });

  for (const model of ["no-price", "free-only", "decisions-only", "unmapped"]) {
    test(`the generic estimate stays for ${model}`, () => {
      expect(getModelPricing("deepseek", model)).toMatchObject(GUESS);
    });
  }

  test("a subscription still costs nothing", () => {
    expect(getModelPricing("deepseek", "fallback", { subscription: true })).toMatchObject({
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      isSubscription: true,
    });
  });
});
