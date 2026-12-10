/**
 * Token weights: how much one token of each type draws from a window, relative
 * to one uncached input token. **Pure**.
 *
 * A vendor meters its limits with weights it does not publish. The catalog's
 * per-type prices of a connection are the best published proxy: a cache read
 * priced at a tenth of an input token draws about a tenth. The weights are the
 * ratios to the input price; a type the catalog does not price counts as an
 * input token, and the one-hour cache write takes the cache-write weight until
 * a price for it is published.
 */

import type { TokenWeights } from "./types.js";

/** Catalog prices per token type (any unit; only ratios are used). */
export interface TypePrices {
  input?: number;
  output?: number;
  cachedRead?: number;
  cachedWrite?: number;
}

/** The weights the prices imply, or null when there is no positive input price. */
export function tokenWeightsFromPricing(p: TypePrices): TokenWeights | null {
  const input = p.input;
  if (input === undefined || !Number.isFinite(input) || input <= 0) return null;
  const ratio = (v: number | undefined) =>
    v !== undefined && Number.isFinite(v) && v > 0 ? v / input : 1;
  const cacheWrite = ratio(p.cachedWrite);
  return {
    input: 1,
    cacheRead: ratio(p.cachedRead),
    cacheWrite,
    cacheWrite1h: cacheWrite,
    output: ratio(p.output),
  };
}
