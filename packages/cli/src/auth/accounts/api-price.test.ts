import { describe, expect, test } from "bun:test";
import type { DiskCacheV3 } from "../../providers/all-models-cache.js";
import {
  API_PRICE_MONTH_MS,
  API_PRICE_WEEK_MS,
  apiPriceByAccount,
  apiPriceOfRows,
  claudeApiPriceFor,
  claudeApiPricesOf,
} from "./api-price.js";
import type { LedgerRow } from "./ledger/ledger-row.js";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const A = "aaaaaaaaaaaa";

type Connection = {
  model: string;
  wire?: string;
  routeId?: string;
  profile?: string;
  pricing: Record<string, unknown>;
};

function catalog(connections: Connection[]): DiskCacheV3 {
  return {
    version: 3,
    lastUpdated: "2026-12-06T00:00:00Z",
    models: [],
    plans: [],
    catalogGenerationId: "g-test",
    entries: connections.map((c) => ({
      modelId: c.model,
      aliases: [],
      aggregators: [
        {
          sourceProviderId: "x",
          sourceCollectorId: "x",
          confidence: "high",
          routeStatus: "mapped",
          route: { routeId: c.routeId ?? "anthropic", routeProfileId: c.profile ?? "direct-api" },
          externalModelId: c.wire ?? c.model,
          pricing: c.pricing,
        },
      ],
    })),
  } as unknown as DiskCacheV3;
}

const PRICED = catalog([
  // USD per million tokens.
  {
    model: "claude-opus-5-5",
    pricing: { type: "flat", input: 4, output: 20, cachedRead: 0.2, cachedWrite: 5 },
  },
  { model: "claude-sonnet-5-5", pricing: { type: "flat", input: 2, output: 10, cachedRead: 0.1 } },
  {
    model: "claude-haiku-5-5",
    pricing: {
      type: "tiered",
      input: 0.1,
      output: 0.5,
      cachedRead: 0.01,
      tiers: [
        { maxInputTokens: 100_000, input: 0.1, output: 0.5, cachedRead: 0.01 },
        { maxInputTokens: 1_000_000, input: 0.5, output: 2.5, cachedRead: 0.05 },
      ],
    },
  },
  { model: "claude-opus-4-5", wire: "claude-opus-4-5-20251101", pricing: { type: "unavailable" } },
  // The subscription route and a gateway are never the metered Claude API.
  {
    model: "claude-opus-5-5",
    profile: "claude-code-subscription",
    pricing: { type: "flat", input: 99, output: 99 },
  },
  {
    model: "claude-gateway-only",
    routeId: "openrouter",
    profile: "gateway",
    pricing: { type: "flat", input: 1, output: 1 },
  },
]);

function harness(
  at: number,
  model: string,
  t: {
    input?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite1h?: number;
    output?: number;
  }
): LedgerRow {
  return {
    v: 1,
    kind: "harness-usage",
    at,
    provider: "native-anthropic",
    id: `h:req_${at}${model.length}`,
    accountId: A,
    item: "0123456789abcdef",
    session: null,
    model,
    tokens: {
      input: t.input ?? 0,
      cacheRead: t.cacheRead ?? 0,
      cacheWrite: t.cacheWrite ?? 0,
      ...(t.cacheWrite1h ? { cacheWrite1h: t.cacheWrite1h } : {}),
      output: t.output ?? 0,
    },
  } as LedgerRow;
}

describe("the Claude API's prices from the cloud models catalog", () => {
  test("the direct-api connections' prices, by canonical model id and wire id", () => {
    const prices = claudeApiPricesOf(PRICED);
    expect(claudeApiPriceFor(prices, "claude-opus-5-5")).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 5,
    });
    // A tiered price is its first tier, which the catalog keeps at the top level.
    expect(claudeApiPriceFor(prices, "claude-haiku-5-5")?.input).toBe(0.1);
    // Not published: no price.
    expect(claudeApiPriceFor(prices, "claude-sonnet-5-5")?.cacheWrite).toBeNull();
    expect(claudeApiPriceFor(prices, "claude-opus-4-5-20251101")).toBeNull();
    expect(claudeApiPriceFor(prices, "claude-gateway-only")).toBeNull();
    expect(claudeApiPriceFor(prices, "other")).toBeNull();
  });

  test("a dated model id from a transcript takes its undated id's price", () => {
    const prices = claudeApiPricesOf(PRICED);
    expect(claudeApiPriceFor(prices, "claude-sonnet-5-5-20261101")?.input).toBe(2);
  });

  test("no catalog: no prices", () => {
    expect(claudeApiPricesOf(null).size).toBe(0);
  });
});

describe("what the last week's and month's Claude use would cost on the Claude API", () => {
  test("each token type at its own price, the model each row names, 7 and 30 days back", () => {
    const rows = [
      // Opus, 2 days ago: 1M input $4, 2M output $40, 10M cache read $2,
      // 1M cache write of which 0.4M one-hour, all at the write price $5.
      harness(NOW - 2 * D, "claude-opus-5-5", {
        input: 1e6,
        output: 2e6,
        cacheRead: 10e6,
        cacheWrite: 1e6,
        cacheWrite1h: 4e5,
      }),
      // Sonnet, 20 days ago: 1M input $2, 1M output $10.
      harness(NOW - 20 * D, "claude-sonnet-5-5", { input: 1e6, output: 1e6 }),
      // 40 days ago: outside both spans.
      harness(NOW - 40 * D, "claude-opus-5-5", { input: 1e9 }),
    ];
    const r = apiPriceOfRows(rows, claudeApiPricesOf(PRICED), NOW)!;
    expect(r.lastWeek.usd).toBeCloseTo(51, 6);
    expect(r.lastWeek.unpricedTokens).toBe(0);
    expect(r.lastWeek.tokens).toBe(14e6);
    expect(r.lastMonth.usd).toBeCloseTo(63, 6);
    expect(r.lastMonth.tokens).toBe(16e6);
  });

  test("hourly rollups and proxied responses count too; other providers do not", () => {
    const rollup = {
      v: 1,
      kind: "harness-rollup",
      id: "r1",
      hour: NOW - 3 * D,
      provider: "native-anthropic",
      accountId: A,
      session: null,
      model: "claude-sonnet-5-5",
      n: 4,
      tokens: { input: 1e6, cacheRead: 0, cacheWrite: 0, output: 0 },
    } as LedgerRow;
    const response = {
      v: 1,
      kind: "response",
      at: NOW - 1 * D,
      id: "abc:0:native",
      provider: "native-anthropic",
      accountId: A,
      label: null,
      planClass: null,
      session: null,
      model: "claude-sonnet-5-5",
      reason: null,
      outcome: "ok",
      inTok: 0,
      cacheReadTok: 0,
      cacheWriteTok: 0,
      outTok: 1e6,
      finalInTok: 0,
      windows: null,
    } as LedgerRow;
    const codex = { ...response, provider: "openai-codex", outTok: 9e9 } as LedgerRow;
    const r = apiPriceOfRows([rollup, response, codex], claudeApiPricesOf(PRICED), NOW)!;
    expect(r.lastWeek.usd).toBeCloseTo(12, 6);
  });

  test("a request the ledger holds twice counts once, its first row", () => {
    const first = harness(NOW - D, "claude-opus-5-5", { input: 1e6 });
    const again = harness(NOW - D, "claude-opus-5-5", { input: 3e6 });
    const rows = [first, harness(NOW - 2 * D, "claude-opus-5-5", { input: 1e6 }), again];
    const prices = claudeApiPricesOf(PRICED);
    const all = { usd: 8, tokens: 2e6, unpricedTokens: 0 };
    expect(apiPriceOfRows(rows, prices, NOW)).toEqual({ lastWeek: all, lastMonth: all });
    expect(apiPriceByAccount(rows, prices, NOW)?.get(A)).toEqual(all);
  });

  test("tokens of a model with no price are counted as unpriced, never guessed", () => {
    const rows = [
      harness(NOW - D, "claude-opus-5-5", { input: 1e6 }),
      harness(NOW - D, "claude-opus-4-5-20251101", { output: 5e6 }),
    ];
    const r = apiPriceOfRows(rows, claudeApiPricesOf(PRICED), NOW)!;
    expect(r.lastWeek.usd).toBeCloseTo(4, 6);
    expect(r.lastWeek.unpricedTokens).toBe(5e6);
  });

  test("no published cache-write price: 5-minute writes at 1.25 × input, 1-hour writes at 2 ×", () => {
    // Sonnet: input $2/M, no cachedWrite. 2M five-minute writes at $2.50/M and 1M one-hour
    // writes at $4/M.
    const rows = [harness(NOW - D, "claude-sonnet-5-5", { cacheWrite: 3e6, cacheWrite1h: 1e6 })];
    const r = apiPriceOfRows(rows, claudeApiPricesOf(PRICED), NOW)!;
    expect(r.lastWeek.usd).toBeCloseTo(9, 6);
    expect(r.lastWeek.unpricedTokens).toBe(0);
  });

  test("a published cache-write price is used for every write, the one-hour ones included", () => {
    // Opus publishes $5/M: 3M writes, 1M of them one-hour, at $5/M.
    const rows = [harness(NOW - D, "claude-opus-5-5", { cacheWrite: 3e6, cacheWrite1h: 1e6 })];
    expect(apiPriceOfRows(rows, claudeApiPricesOf(PRICED), NOW)!.lastWeek.usd).toBeCloseTo(15, 6);
  });

  test("nothing priced, or no use in the span: no figure", () => {
    const unpriced = apiPriceOfRows(
      [harness(NOW - D, "claude-opus-4-5-20251101", { output: 5e6 })],
      claudeApiPricesOf(PRICED),
      NOW
    )!;
    expect(unpriced.lastWeek.usd).toBeNull();
    const empty = apiPriceOfRows([], claudeApiPricesOf(PRICED), NOW)!;
    expect(empty.lastWeek).toEqual({ usd: null, tokens: 0, unpricedTokens: 0 });
    expect(empty.lastMonth.usd).toBeNull();
  });

  test("no prices at all (no catalog): null", () => {
    expect(
      apiPriceOfRows([harness(NOW - D, "claude-opus-5-5", { input: 1 })], new Map(), NOW)
    ).toBeNull();
  });

  test("the spans are 7 and 30 days", () => {
    expect(API_PRICE_WEEK_MS).toBe(7 * D);
    expect(API_PRICE_MONTH_MS).toBe(30 * D);
  });
});

describe("each account's last 7 days on the Claude API", () => {
  const B = "bbbbbbbbbbbb";
  const of = (row: LedgerRow, accountId: string) => ({ ...row, accountId }) as LedgerRow;

  test("the same rows grouped by the account that served them, 7 days back", () => {
    const prices = claudeApiPricesOf(PRICED);
    const rows = [
      // A: 1M input of opus at $4/M, and an older row that falls outside the week.
      harness(NOW - 2 * D, "claude-opus-5-5", { input: 1_000_000 }),
      harness(NOW - 8 * D, "claude-opus-5-5", { input: 5_000_000 }),
      // B: 1M output of sonnet at $10/M, and 1M of a model with no price.
      of(harness(NOW - D, "claude-sonnet-5-5", { output: 1_000_000 }), B),
      of(harness(NOW - D, "other", { input: 1_000_000 }), B),
    ];
    const byAccount = apiPriceByAccount(rows, prices, NOW);
    expect(byAccount?.get(A)?.usd).toBeCloseTo(4, 6);
    expect(byAccount?.get(A)).toMatchObject({ tokens: 1_000_000, unpricedTokens: 0 });
    expect(byAccount?.get(B)?.usd).toBeCloseTo(10, 6);
    expect(byAccount?.get(B)).toMatchObject({ tokens: 2_000_000, unpricedTokens: 1_000_000 });
    // The pool's week is the sum of its accounts' weeks.
    expect(apiPriceOfRows(rows, prices, NOW)?.lastWeek.usd).toBeCloseTo(14, 6);
  });

  test("an account with only unpriced use has no figure; one with no use in the week is absent", () => {
    const prices = claudeApiPricesOf(PRICED);
    const byAccount = apiPriceByAccount(
      [
        harness(NOW - D, "other", { input: 10 }),
        of(harness(NOW - 9 * D, "claude-opus-5-5", { input: 10 }), B),
      ],
      prices,
      NOW
    );
    expect(byAccount?.get(A)).toEqual({ usd: null, tokens: 10, unpricedTokens: 10 });
    expect(byAccount?.has(B)).toBe(false);
  });

  test("no prices at all: null", () => {
    expect(
      apiPriceByAccount([harness(NOW - D, "claude-opus-5-5", { input: 1 })], new Map(), NOW)
    ).toBeNull();
  });
});
