/**
 * The price of a request on `openrouter`: the rate its own catalog connection publishes, found
 * by the exact wire id the request was sent with.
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

  const FREE = { type: "free", input: 0, output: 0 };
  const flat = (input: number, output: number, cachedRead: number) => ({
    type: "flat",
    input,
    output,
    cachedRead,
  });
  const row = (wireId: string, pricing: unknown, profile = "gateway") =>
    connection("openrouter", profile, wireId, pricing);
  const entry = (
    modelId: string,
    aggregators: Array<ReturnType<typeof connection>>,
    aliases: string[] = []
  ) => ({
    modelId,
    aliases: aliases as never[],
    provider: "vendor",
    contextWindow: 400_000,
    aggregators,
  });

  writeAllModelsCache(
    catalog([
      // Read before the entry that owns the wire id, under a name that is only its alias.
      entry("namesake", [row("vendor/namesake", flat(8, 8, 8))], ["vendor/model"]),
      entry(
        "model",
        [
          row("vendor/model", flat(9, 9, 9), "decisions"),
          row("vendor/model:free", FREE),
          row("vendor/model:tee", flat(3, 12, 0.3)),
          row("vendor/model", flat(0.5, 2, 0.05)),
        ],
        ["vendor/model:free", "vendor/model:tee", "vendor/model:alias"]
      ),
      entry("unpriced-variant", [
        row("vendor/unpriced", flat(0.5, 2, 0.05)),
        row("vendor/unpriced:tee", { type: "unavailable" }),
      ]),
      entry("free-only", [row("vendor/free-only:free", FREE)], ["vendor/free-only"]),
    ]) as Parameters<typeof writeAllModelsCache>[0],
    ALL_MODELS_CACHE_PATH
  );
  await warmPricingCache();

  const price = (model: string) => getModelPricing("openrouter", model);
  const GUESS = { inputCostPer1M: 1, outputCostPer1M: 4, isEstimate: true };

  /** One request with 100,000 of its 101,000 prompt tokens cached, and what it wrote. */
  let file = 0;
  function turn(modelName: string) {
    const path = join(process.env.HOME!, `openrouter-${file++}.json`);
    process.env.CLAUDISH_TOKEN_FILE = path;
    const t = new TokenTracker(0, {
      contextWindow: 400_000,
      providerName: "openrouter",
      modelName,
    });
    t.update(101_000, 500, { cacheReadTokens: 100_000, cacheCreationTokens: 0 });
    return { cost: t.getTotalCost(), written: JSON.parse(readFileSync(path, "utf8")) };
  }

  test("the plain wire id has its own connection's price, not marked", () => {
    expect(price("vendor/model")).toEqual({
      inputCostPer1M: 0.5,
      outputCostPer1M: 2,
      cacheReadCostPer1M: 0.05,
    });
  });

  test("the canonical model id has the plain connection's price, not the first one's", () => {
    expect(price("model")).toEqual(price("vendor/model"));
  });

  test("a request with cached tokens is charged at the published rates and not marked", () => {
    const { cost, written } = turn("vendor/model");
    // 1,000 x 0.5 + 100,000 x 0.05 + 500 x 2, per million
    expect(cost).toBeCloseTo(0.0065, 10);
    expect(written).toMatchObject({ is_estimated: false, is_free: false });
  });

  test("a listed variant has the price of its own connection", () => {
    expect(price("vendor/model:tee")).toEqual({
      inputCostPer1M: 3,
      outputCostPer1M: 12,
      cacheReadCostPer1M: 0.3,
    });
  });

  test("a listed free variant is free and not marked", () => {
    expect(price("vendor/model:free")).toEqual({ inputCostPer1M: 0, outputCostPer1M: 0 });
    const { cost, written } = turn("vendor/model:free");
    expect(cost).toBe(0);
    expect(written).toMatchObject({ is_estimated: false, is_free: true });
  });

  /** Two trackers of one session: `first` runs on one model, then the session moves to another. */
  function switchModel(
    first: (t: InstanceType<typeof TokenTracker>) => void,
    next: string[],
    from = "vendor/model"
  ) {
    const path = join(process.env.HOME!, `openrouter-${file++}.json`);
    process.env.CLAUDISH_TOKEN_FILE = path;
    const on = (providerName: string, modelName: string) =>
      new TokenTracker(0, { contextWindow: 400_000, providerName, modelName });
    first(on("openrouter", from));
    on(next[0], next[1]).update(1_000, 10);
    return JSON.parse(readFileSync(path, "utf8"));
  }

  for (const [what, ...next] of [
    ["a free model", "openrouter", "vendor/model:free"],
    ["a subscription", "kimi-coding", "k3"],
  ]) {
    test(`a session with a paid turn is not free after a turn on ${what}`, () => {
      const written = switchModel((t) => t.update(100_000, 500), next);
      // 100,000 x 0.5 + 500 x 2, per million
      expect(written.total_cost).toBeCloseTo(0.051, 10);
      expect(written.is_free).toBe(false);
    });

    test(`a session with an unpriced prompt is not free after a turn on ${what}`, () => {
      const guess = { cacheReadTokens: 0, cacheCreationTokens: 0, inputEstimated: true } as const;
      const written = switchModel((t) => t.update(100_000, 0, guess), next);
      expect(written).toMatchObject({ total_cost: 0, is_free: false, is_estimated: true });
    });

    test(`a session only on ${what} is free`, () => {
      const written = switchModel(() => {}, next);
      expect(written).toMatchObject({ total_cost: 0, is_free: true, is_estimated: false });
    });
  }

  for (const [what, ...next] of [
    ["a subscription", "kimi-coding", "k3"],
    ["a published price", "openrouter", "vendor/model:tee"],
  ]) {
    test(`a charge at an estimated price stays marked after a turn at ${what}`, () => {
      const written = switchModel((t) => t.update(100_000, 500), next, "vendor/model:nitro");
      expect(written).toMatchObject({ is_estimated: true, is_free: false });
    });
  }

  test("a session charged only at published prices is not marked", () => {
    const written = switchModel((t) => t.update(100_000, 500), ["openrouter", "vendor/model:tee"]);
    expect(written).toMatchObject({ is_estimated: false, is_free: false });
  });

  test("a side turn at an estimated price stays marked after a turn at a published price", () => {
    const written = switchModel(
      (t) => t.addSideTurn(price("vendor/model:nitro"), 1_000, 10),
      ["openrouter", "vendor/model:tee"]
    );
    expect(written.is_estimated).toBe(true);
  });

  test("the output part of the cost is what the output was charged, whatever the prompt cost", () => {
    const cached = { cacheReadTokens: 100_000, cacheCreationTokens: 0 };
    const written = switchModel(
      (t) => {
        t.update(101_000, 500, cached);
        t.addBilledInputTokens(101_000, cached);
        t.updateWithDelta(101_000, 1_500, cached);
      },
      ["openrouter", "vendor/model:tee"]
    );
    // 2,000 x 2 + 10 x 12, per million
    expect(written.output_cost).toBeCloseTo(0.00412, 10);
    expect(written.total_cost).toBeGreaterThan(written.output_cost);
  });

  test("the output part of a running total is not counted again on every turn", () => {
    const written = switchModel(
      (t) => {
        t.accumulateBoth(1_000, 500);
        t.accumulateBoth(1_000, 500);
      },
      ["openrouter", "vendor/model:free"]
    );
    // 1,000 x 2, per million
    expect(written.output_cost).toBeCloseTo(0.002, 10);
  });

  test("a connection without a price leaves its cached tokens unpriced and is marked", () => {
    const { cost, written } = turn("vendor/unpriced:tee");
    // 1,000 x 1 + 500 x 4, per million; the 100,000 cached tokens cost nothing
    expect(cost).toBeCloseTo(0.003, 10);
    expect(written).toMatchObject({ is_estimated: true, is_free: false });
  });

  for (const [what, wireId] of [
    ["a variant the catalog does not list", "vendor/model:nitro"],
    ["a variant that is only an alias", "vendor/model:alias"],
  ]) {
    test(`${what} takes the plain id's price, as an estimate`, () => {
      expect(price(wireId)).toEqual({
        inputCostPer1M: 0.5,
        outputCostPer1M: 2,
        cacheReadCostPer1M: 0.05,
        isEstimate: true,
      });
    });
  }

  for (const [what, wireId] of [
    ["a model without an entry", "vendor/absent"],
    ["a variant of a model without an entry", "vendor/absent:nitro"],
    ["a listed variant without a price, whatever the plain id costs", "vendor/unpriced:tee"],
    ["an unlisted variant of a model listed only as free", "vendor/free-only:nitro"],
  ]) {
    test(`the generic guess stays for ${what}`, () => {
      expect(price(wireId)).toMatchObject(GUESS);
    });
  }
});
