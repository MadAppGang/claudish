/**
 * A `tiered` price is billed by the band the turn's whole prompt falls in, its cached part
 * included.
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
  const { TokenTracker, clearTokenFileTotals } = await import("./token-tracker.js");

  const BANDS = {
    type: "tiered",
    input: 2,
    output: 6,
    cachedRead: 0.5,
    tiers: [
      { maxInputTokens: 200_000, input: 2, output: 6, cachedRead: 0.5 },
      { input: 4, output: 12, cachedRead: 1 },
    ],
  };
  const entry = (modelId: string, aggregators: Array<ReturnType<typeof connection>>) => ({
    modelId,
    aliases: [],
    provider: "x-ai",
    contextWindow: 2_000_000,
    aggregators,
  });
  writeAllModelsCache(
    catalog([
      entry("banded", [connection("x-ai", "direct-api", "banded", BANDS)]),
      entry("banded-elsewhere", [
        connection("x-ai", "direct-api", "banded-elsewhere", { type: "unavailable" }),
        connection("openrouter", "gateway", "x-ai/banded-elsewhere", BANDS),
      ]),
      entry("banded-openrouter", [
        connection("openrouter", "gateway", "x-ai/banded-openrouter", BANDS),
      ]),
    ]) as Parameters<typeof writeAllModelsCache>[0],
    ALL_MODELS_CACHE_PATH
  );
  await warmPricingCache();

  let file = 0;
  function tracker(modelName = "banded", providerName = "x-ai") {
    const path = join(process.env.HOME!, `bands-${file++}.json`);
    process.env.CLAUDISH_TOKEN_FILE = path;
    clearTokenFileTotals(path);
    const t = new TokenTracker(0, { contextWindow: 2_000_000, providerName, modelName });
    return { t, written: () => JSON.parse(readFileSync(path, "utf8")) };
  }
  const cached = (cacheReadTokens: number) => ({ cacheReadTokens, cacheCreationTokens: 0 });

  for (const strategy of ["update", "updateWithDelta"] as const) {
    test(`${strategy} prices a turn below and a turn above the first band's limit`, () => {
      const { t, written } = tracker();
      t[strategy](200_000, 1_000);
      // 200,000 x 2 + 1,000 x 6, per million
      expect(t.getTotalCost()).toBeCloseTo(0.406, 10);
      expect(written()).toMatchObject({ input_per_m: 2, output_per_m: 6, is_estimated: false });

      const before = t.getTotalCost();
      t[strategy](201_000, 1_000, cached(200_000));
      // 1,000 x 4 + 200,000 x 1 + 1,000 x 12, per million
      expect(t.getTotalCost() - before).toBeCloseTo(0.216, 10);
      expect(written()).toMatchObject({ input_per_m: 4, output_per_m: 12, is_estimated: false });
    });
  }

  for (const strategy of ["update", "updateWithDelta"] as const) {
    test(`${strategy} chooses no band by a prompt size nobody measured`, () => {
      const { t, written } = tracker();
      t[strategy](300_000, 1_000, { ...cached(0), inputEstimated: true });
      // 1,000 x 6, per million
      expect(t.getTotalCost()).toBeCloseTo(0.006, 10);
      expect(written()).toMatchObject({ output_per_m: 6, is_estimated: true });
    });
  }

  test("the input of a retried leg is priced by its own size", () => {
    const { t } = tracker();
    t.addBilledInputTokens(300_000, cached(290_000));
    // 10,000 x 4 + 290,000 x 1, per million
    expect(t.getTotalCost()).toBeCloseTo(0.33, 10);
  });

  test("an OpenRouter price used for another provider has bands too, and stays an estimate", () => {
    const { t, written } = tracker("banded-elsewhere");
    t.updateWithDelta(300_000, 0);
    expect(t.getTotalCost()).toBeCloseTo(1.2, 10);
    expect(written().is_estimated).toBe(true);
  });

  test("a request on openrouter is priced by the band of its own connection", () => {
    const { t, written } = tracker("x-ai/banded-openrouter", "openrouter");
    t.update(300_000, 0);
    expect(t.getTotalCost()).toBeCloseTo(1.2, 10);
    expect(written().is_estimated).toBe(false);
  });

  test("running totals keep the first band, because their sum is no request's size", () => {
    const { t, written } = tracker();
    t.accumulateBoth(150_000, 0);
    t.accumulateBoth(150_000, 0);
    expect(t.getTotalCost()).toBeCloseTo(0.6, 10);
    expect(written().is_estimated).toBe(true);
  });
});
