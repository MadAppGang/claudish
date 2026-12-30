/**
 * The price of a request, read from the cloud models catalog.
 *
 * `warmPricingCache()` registers `getDynamicPricingSync` with
 * `getModelPricing()`, which asks it first and falls to its own marked estimate
 * when this has no answer. Nothing here fetches from the network.
 *
 * A request is priced from the model's catalog entry: the one with a mapped
 *   connection of the provider whose wire id is the name, else found by alias or
 *   model id:
 *   1. the published rate of the provider's OWN mapped connection
 *      (`connectionRequestRatesForInput`: the band of the request's size, if known);
 *   2. else the published rate of the OpenRouter gateway connection on the same
 *      entry, marked an estimate: another seller's price for the same model;
 *   3. else nothing.
 *   An endpoint the user declared has no price here, whatever its name: nobody
 *   publishes what that host charges.
 * Entries are read through `getCatalogEntries()`, the disk catalog else the
 *   bundled recommended list, so a launch with no catalog file still prices by
 *   the catalog.
 *
 * A request on `openrouter` has no second step, and the exact wire id decides
 *   its price (`openRouterOwnRates`): a variant (`<id>:<variant>`) is another
 *   service with a price of its own.
 */

import {
  type ModelPricing,
  registerDynamicPricingLookup,
} from "../handlers/shared/remote-provider-types.js";
import type { AggregatorEntry } from "../model-loader.js";
import type { SlimModelEntry } from "../providers/all-models-cache.js";
import { getCatalogEntries } from "../providers/catalog-client.js";
import {
  catalogRouteMatchesProvider,
  isUserEndpoint,
} from "../providers/catalog-route-bindings.js";
import {
  connectionRequestRates,
  connectionRequestRatesForInput,
} from "../providers/connection-price.js";

/** A mapped connection of `provider` on `entry`: the one whose wire id is `name`, else the first. */
export function ownConnection(entry: SlimModelEntry, provider: string, name: string) {
  const own = (entry.aggregators ?? []).filter(
    (a) => a.routeStatus === "mapped" && catalogRouteMatchesProvider(a.route, provider)
  );
  return own.find((a) => a.externalModelId === name) ?? own[0];
}

/**
 * The catalog entry a request's model name prices from: the one with a mapped
 * connection of `provider` whose wire id is the name, then by alias, then by model
 * id. The wire id comes first, as in `resolveConnection`: it is what was sent, and
 * another entry may carry the same name as an alias.
 * Exported so a reader that must agree with the price (the Claude API meter's
 * model identity and context window) finds the same entry.
 */
export function catalogEntryForRequest(provider: string, name: string): SlimModelEntry | undefined {
  const entries = getCatalogEntries() ?? [];
  return (
    entries.find((e) =>
      (e.aggregators ?? []).some(
        (a) =>
          a.routeStatus === "mapped" &&
          a.externalModelId === name &&
          catalogRouteMatchesProvider(a.route, provider)
      )
    ) ??
    entries.find((e) => e.aliases.includes(name)) ??
    entries.find((e) => e.modelId === name)
  );
}

/** A connection's rates: for a request of `inputTokens`, or for one of unknown size. */
function requestRates(row: AggregatorEntry, inputTokens?: number): ModelPricing | undefined {
  return inputTokens === undefined
    ? connectionRequestRates(row)
    : connectionRequestRatesForInput(row, inputTokens);
}

/** The mapped connections of the plain OpenRouter gateway on `entry`. */
function openRouterConnections(entry: SlimModelEntry): AggregatorEntry[] {
  return (entry.aggregators ?? []).filter(
    (a) => a.routeStatus === "mapped" && catalogRouteMatchesProvider(a.route, "openrouter")
  );
}

/** Whether a wire id names a variant of an OpenRouter model: `<id>:<variant>`. */
function isVariant(wireId: string | undefined): boolean {
  return wireId?.includes(":") === true;
}

/**
 * The rate a request on `openrouter` is billed at: that of the connection with
 * exactly its wire id. A variant the catalog does not list takes the plain id's
 * rate, marked an estimate. A connection that publishes no rate answers nothing.
 */
function openRouterOwnRates(wireId: string, inputTokens?: number): ModelPricing | undefined {
  const connectionsOf = (id: string) => {
    const entry = catalogEntryForRequest("openrouter", id);
    return entry ? openRouterConnections(entry) : [];
  };
  const sent = connectionsOf(wireId);
  const listed = sent.find((a) => a.externalModelId === wireId);
  if (listed) return requestRates(listed, inputTokens);

  const plainId = isVariant(wireId) ? wireId.slice(0, wireId.lastIndexOf(":")) : wireId;
  const rows = plainId === wireId ? sent : connectionsOf(plainId);
  const row =
    rows.find((a) => a.externalModelId === plainId) ??
    rows.find((a) => !isVariant(a.externalModelId));
  const rates = row ? requestRates(row, inputTokens) : undefined;
  return rates && plainId !== wireId ? { ...rates, isEstimate: true } : rates;
}

/**
 * The rate the OpenRouter gateway publishes for the model of `entry`, for a
 * request another provider serves: marked an estimate, because that provider's
 * own bill may differ.
 *
 * One entry can hold several OpenRouter connections. The plain wire id comes
 * before its variants (`<id>:<variant>`), which are priced for another service. A
 * price of zero is skipped: that OpenRouter gives a model away does not make it
 * free anywhere else.
 */
function openRouterRates(entry: SlimModelEntry, inputTokens?: number): ModelPricing | undefined {
  const rows = openRouterConnections(entry);
  const plainFirst = [
    ...rows.filter((a) => !isVariant(a.externalModelId)),
    ...rows.filter((a) => isVariant(a.externalModelId)),
  ];
  for (const row of plainFirst) {
    const rates = requestRates(row, inputTokens);
    if (rates && rates.inputCostPer1M + rates.outputCostPer1M > 0) {
      return { ...rates, isEstimate: true };
    }
  }
  return undefined;
}

/**
 * Synchronous lookup of dynamic pricing for a provider + model.
 * Returns undefined if no dynamic pricing is available (caller should fall back).
 *
 * For `openrouter`: `openRouterOwnRates`, then undefined.
 *
 * For all other providers: the provider's own mapped connection's published
 * rate first (for `anthropic`, `anthropic/direct-api`), then the rate of the
 * model's OpenRouter connection (`openRouterRates`), then undefined. A `tiered`
 * rate is the band `inputTokens` falls in, else the first band as an estimate.
 */
export function getDynamicPricingSync(
  provider: string,
  modelName: string,
  inputTokens?: number
): ModelPricing | undefined {
  if (isUserEndpoint(provider)) return undefined;
  if (provider === "openrouter") return openRouterOwnRates(modelName, inputTokens);

  const entry = catalogEntryForRequest(provider, modelName);
  if (!entry) return undefined;

  const own = ownConnection(entry, provider, modelName);
  return (own ? requestRates(own, inputTokens) : undefined) ?? openRouterRates(entry, inputTokens);
}

/**
 * Lets `getModelPricing()` price by the catalog. Reads nothing itself: each lookup
 * reads the catalog entries of that moment. Call it before the first priced request.
 */
export async function warmPricingCache(): Promise<void> {
  registerDynamicPricingLookup(getDynamicPricingSync);
}
