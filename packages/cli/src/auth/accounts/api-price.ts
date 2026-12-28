/**
 * What the Claude pool's recent use would cost on the metered Claude API (route binding
 * `anthropic/direct-api`), not on the subscription that served it. **Pure**: rows and the
 * catalog in, numbers out.
 *
 * Prices are the cloud models catalog's, per million tokens, never a figure written here:
 *
 * - Each row is priced as the model it names (`message.model` of a Claude Code transcript, or the
 *   model of a proxied response), matched to a Claude API connection by its wire id or canonical
 *   model id; a dated id (`claude-x-20261101`) takes its undated id's price when the dated one
 *   has none.
 * - A tiered connection is priced at its first tier, which the catalog keeps at the top level: the
 *   ledger sums tokens per hour, so a request's input size is no longer known.
 * - Input, cache reads and output each at their own price. Cache writes at the catalog's one
 *   cache-write price when the connection publishes one, the one-hour writes included (the
 *   catalog publishes no separate one-hour price). When it publishes none, at Anthropic's
 *   published multiples of the input price: a five-minute write at
 *   {@link CACHE_WRITE_5M_INPUT_MULTIPLE}, a one-hour write at
 *   {@link CACHE_WRITE_1H_INPUT_MULTIPLE}. The ledger keeps the one-hour writes apart
 *   (`cacheWrite1h`, part of `cacheWrite`).
 * - A model the catalog does not price is counted as unpriced tokens and adds nothing, so a
 *   figure is never larger than what the prices give.
 */

import type { DiskCacheV3 } from "../../providers/all-models-cache.js";
import { CATALOG_ROUTE_BINDINGS } from "../../providers/catalog-route-bindings.js";
import type { TokenCounts } from "./allowance/types.js";
import { type LedgerRow, ledgerRowTime } from "./ledger/ledger-row.js";

const DAY_MS = 86_400_000;

/**
 * A five-minute cache write costs this many times the base input price: Anthropic's published
 * prompt-caching price (Claude API docs, prompt caching, pricing). Used only where the catalog's
 * connection publishes no cache-write price.
 */
export const CACHE_WRITE_5M_INPUT_MULTIPLE = 1.25;
/** A one-hour cache write costs this many times the base input price, from the same source. */
export const CACHE_WRITE_1H_INPUT_MULTIPLE = 2;

/** The spans priced: the last 7 days and the last 30. */
export const API_PRICE_WEEK_MS = 7 * DAY_MS;
export const API_PRICE_MONTH_MS = 30 * DAY_MS;

/** One model's Claude API prices, USD per million tokens; null where the catalog has none. */
export interface ClaudeApiPrice {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

/** One span's figure: `usd` null when no token in it is priced (or none was used). */
export interface ApiPriceSpan {
  usd: number | null;
  tokens: number;
  unpricedTokens: number;
}

export interface ApiPriceFigures {
  lastWeek: ApiPriceSpan;
  lastMonth: ApiPriceSpan;
}

function priceValue(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

type Connection = NonNullable<DiskCacheV3["entries"][number]["aggregators"]>[number];

/** A connection's price when it is a priced Claude API connection; null otherwise. */
function connectionPrice(a: Connection): ClaudeApiPrice | null {
  const binding = CATALOG_ROUTE_BINDINGS.anthropic;
  if (!binding || a.routeStatus !== "mapped") return null;
  if (a.route?.routeId !== binding.routeId) return null;
  if (a.route.routeProfileId !== binding.routeProfileId) return null;
  const p = a.pricing;
  if (p?.type !== "flat" && p?.type !== "tiered") return null;
  const input = priceValue(p.input);
  const output = priceValue(p.output);
  if (input === null || output === null || input <= 0) return null;
  return {
    input,
    output,
    cacheRead: priceValue(p.cachedRead),
    cacheWrite: priceValue(p.cachedWrite),
  };
}

/** The Claude API connections' prices, keyed by wire id and by canonical model id. */
export function claudeApiPricesOf(catalog: DiskCacheV3 | null): Map<string, ClaudeApiPrice> {
  const out = new Map<string, ClaudeApiPrice>();
  for (const entry of catalog?.entries ?? []) {
    for (const a of entry.aggregators ?? []) {
      const price = connectionPrice(a);
      if (price === null) continue;
      for (const key of [a.externalModelId, entry.modelId]) {
        if (typeof key === "string" && key.length > 0 && !out.has(key)) out.set(key, price);
      }
    }
  }
  return out;
}

/** The price of `model`: its own id, else its id without a trailing date; null when unpriced. */
export function claudeApiPriceFor(
  prices: ReadonlyMap<string, ClaudeApiPrice>,
  model: string
): ClaudeApiPrice | null {
  return prices.get(model) ?? prices.get(model.replace(/-\d{8}$/u, "")) ?? null;
}

/** A Claude pool usage row's account (null: not known which), model and tokens; null for any other row. */
function usageOf(
  row: LedgerRow
): { accountId: string | null; model: string; tokens: TokenCounts } | null {
  if (row.provider !== "native-anthropic") return null;
  switch (row.kind) {
    case "response":
      return {
        accountId: row.accountId,
        model: row.model,
        tokens: {
          input: row.inTok,
          cacheRead: row.cacheReadTok,
          cacheWrite: row.cacheWriteTok,
          ...(row.cacheWrite1hTok !== undefined ? { cacheWrite1h: row.cacheWrite1hTok } : {}),
          output: row.outTok,
        },
      };
    case "harness-usage":
    case "rollup":
    case "harness-rollup":
      return { accountId: row.accountId, model: row.model, tokens: row.tokens };
    default:
      return null;
  }
}

function count(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : 0;
}

/** One row's tokens priced: the dollars and the tokens no price covered. */
function priceRow(
  tokens: TokenCounts,
  price: ClaudeApiPrice | null
): { usd: number; tokens: number; unpriced: number } {
  const writes = count(tokens.cacheWrite);
  // The one-hour writes are part of the cache writes, never more than they are.
  const oneHour = Math.min(count(tokens.cacheWrite1h), writes);
  const writeParts: [number, number | null][] =
    price === null
      ? [[writes, null]]
      : price.cacheWrite !== null
        ? // A published cache-write price is used for every write.
          [[writes, price.cacheWrite]]
        : [
            [writes - oneHour, price.input * CACHE_WRITE_5M_INPUT_MULTIPLE],
            [oneHour, price.input * CACHE_WRITE_1H_INPUT_MULTIPLE],
          ];
  const parts: [number, number | null][] = [
    [count(tokens.input), price?.input ?? null],
    [count(tokens.cacheRead), price?.cacheRead ?? null],
    ...writeParts,
    [count(tokens.output), price?.output ?? null],
  ];
  let usd = 0;
  let all = 0;
  let unpriced = 0;
  for (const [n, perMillion] of parts) {
    all += n;
    if (perMillion === null) unpriced += n;
    else usd += (n * perMillion) / 1_000_000;
  }
  return { usd, tokens: all, unpriced };
}

/** One span's running sum, before it becomes an ApiPriceSpan. */
type SpanSum = { usd: number; priced: boolean; tokens: number; unpriced: number };

function emptySum(): SpanSum {
  return { usd: 0, priced: false, tokens: 0, unpriced: 0 };
}

function addCost(s: SpanSum, cost: { usd: number; tokens: number; unpriced: number }): void {
  s.usd += cost.usd;
  s.tokens += cost.tokens;
  s.unpriced += cost.unpriced;
  if (cost.tokens > cost.unpriced) s.priced = true;
}

function spanOf(s: SpanSum): ApiPriceSpan {
  return { usd: s.priced ? s.usd : null, tokens: s.tokens, unpricedTokens: s.unpriced };
}

/**
 * Each Claude pool usage row at or before `now`, with its time, its account and its priced tokens. A
 * request a raw segment holds twice (two feeds wrote it) counts once, its first row, as it does in
 * the model, the usage store and a day's summary.
 */
function* pricedRows(
  rows: readonly LedgerRow[],
  prices: ReadonlyMap<string, ClaudeApiPrice>,
  now: number
): Generator<{ at: number; accountId: string | null; cost: ReturnType<typeof priceRow> }> {
  const counted = new Set<string>();
  for (const row of rows) {
    const use = usageOf(row);
    if (use === null) continue;
    if (row.kind === "harness-usage") {
      if (counted.has(row.id)) continue;
      counted.add(row.id);
    }
    const at = ledgerRowTime(row);
    if (!(at <= now)) continue;
    yield {
      at,
      accountId: use.accountId,
      cost: priceRow(use.tokens, claudeApiPriceFor(prices, use.model)),
    };
  }
}

/**
 * The Claude API price of the Claude pool's use in the last 7 and 30 days before `now`, from the
 * ledger's usage rows (Claude Code's own from its transcripts, and proxied responses; hourly
 * rollups for compacted days). Null when the catalog prices no Claude API connection.
 */
export function apiPriceOfRows(
  rows: readonly LedgerRow[],
  prices: ReadonlyMap<string, ClaudeApiPrice>,
  now: number
): ApiPriceFigures | null {
  if (prices.size === 0) return null;
  const week = emptySum();
  const month = emptySum();
  for (const { at, cost } of pricedRows(rows, prices, now)) {
    if (at >= now - API_PRICE_MONTH_MS) addCost(month, cost);
    if (at >= now - API_PRICE_WEEK_MS) addCost(week, cost);
  }
  return { lastWeek: spanOf(week), lastMonth: spanOf(month) };
}

/**
 * The same rows' last 7 days before `now`, per account id (the account that served each row): an
 * account with no usage row in the week is absent. Null when the catalog prices no Claude API
 * connection.
 */
export function apiPriceByAccount(
  rows: readonly LedgerRow[],
  prices: ReadonlyMap<string, ClaudeApiPrice>,
  now: number
): Map<string, ApiPriceSpan> | null {
  if (prices.size === 0) return null;
  const sums = new Map<string, SpanSum>();
  for (const { at, accountId, cost } of pricedRows(rows, prices, now)) {
    if (accountId === null || at < now - API_PRICE_WEEK_MS) continue;
    let s = sums.get(accountId);
    if (s === undefined) {
      s = emptySum();
      sums.set(accountId, s);
    }
    addCost(s, cost);
  }
  return new Map([...sums].map(([id, s]) => [id, spanOf(s)]));
}
