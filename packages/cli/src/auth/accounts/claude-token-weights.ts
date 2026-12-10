/**
 * The token weights of the Claude pool, from the cloud models catalog's prices
 * of the Claude API connections (route binding `anthropic/direct-api`).
 *
 * Every Claude model is priced in the same ratios today (a cache read a tenth
 * of an input token, a write 1.25×, output 5×), so the pool takes the median of
 * each ratio over every priced connection rather than one model's: a model
 * priced differently moves no weight unless most do. No catalog, or no priced
 * connection: null, and every token counts once.
 */

import { type DiskCacheV3, readAllModelsCache } from "../../providers/all-models-cache.js";
import { CATALOG_ROUTE_BINDINGS } from "../../providers/catalog-route-bindings.js";
import { tokenWeightsFromPricing } from "./allowance/token-weights.js";
import type { TokenWeights } from "./allowance/types.js";

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** The weights the catalog's Claude API prices imply; null with no priced connection. */
export function claudeTokenWeightsOf(catalog: DiskCacheV3 | null): TokenWeights | null {
  const binding = CATALOG_ROUTE_BINDINGS.anthropic;
  if (!catalog || !binding) return null;
  const all: TokenWeights[] = [];
  for (const entry of catalog.entries) {
    for (const a of entry.aggregators ?? []) {
      if (a.routeStatus !== "mapped") continue;
      if (a.route?.routeId !== binding.routeId) continue;
      if (a.route.routeProfileId !== binding.routeProfileId) continue;
      if (a.pricing?.type !== "flat") continue;
      const w = tokenWeightsFromPricing(a.pricing);
      if (w) all.push(w);
    }
  }
  if (all.length === 0) return null;
  const at = (k: keyof TokenWeights) => median(all.map((w) => w[k]));
  return {
    input: 1,
    cacheRead: at("cacheRead"),
    cacheWrite: at("cacheWrite"),
    cacheWrite1h: at("cacheWrite1h"),
    output: at("output"),
  };
}

/** {@link claudeTokenWeightsOf} over the catalog on disk (else the bundled recommended list). */
export function claudeTokenWeights(): TokenWeights | null {
  try {
    return claudeTokenWeightsOf(readAllModelsCache());
  } catch {
    return null;
  }
}
