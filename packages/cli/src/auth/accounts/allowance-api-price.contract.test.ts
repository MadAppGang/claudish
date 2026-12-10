import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiskCacheV3 } from "../../providers/all-models-cache.js";
import { allowanceReportSchema } from "./allowance-report-schema.js";
import { AllowanceService, buildReport } from "./allowance-service.js";
import * as M from "./allowance/index.js";
import type { AllowanceConfig } from "./allowance/types.js";
import { usageRawPath } from "./paths.js";

// The report's `apiPrice`: what the Claude pool's last 7 and 30 days of use would cost on the
// metered Claude API, priced from the cloud models catalog. One place computes it (the service);
// the panel only draws it.

const H = 3_600_000;
const D = 24 * H;
const T = Date.parse("2026-12-06T12:00:00Z");
const A = "aaaaaaaaaaaa";
const cfg: AllowanceConfig = { ...M.DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic", seed: 7 };

function report(apiPrice?: Parameters<typeof buildReport>[0]["apiPrice"]) {
  return buildReport({
    provider: "native-anthropic",
    s: M.initialState(),
    now: T,
    horizonMs: 24 * H,
    cfg,
    cal: { offsets: [] },
    fc: null,
    labels: new Map(),
    alerts: { active: [], blockedNow: false, status: "insufficient-evidence" },
    ...(apiPrice !== undefined ? { apiPrice } : {}),
  });
}

describe("the report's apiPrice field", () => {
  test("carried as computed, dollars to the cent", () => {
    const r = report({
      lastWeek: { usd: 1234.5678, tokens: 9_000_000, unpricedTokens: 10 },
      lastMonth: { usd: null, tokens: 0, unpricedTokens: 0 },
    });
    expect(r.apiPrice).toEqual({
      lastWeek: { usd: 1234.57, tokens: 9_000_000, unpricedTokens: 10 },
      lastMonth: { usd: null, tokens: 0, unpricedTokens: 0 },
    });
  });

  test("every report carries the key: null when nothing could be priced or none was given", () => {
    expect(report(null).apiPrice).toBeNull();
    expect(report().apiPrice).toBeNull();
    // A report of an older claudish, without the key, still parses.
    const old = structuredClone(report()) as { apiPrice?: unknown };
    delete old.apiPrice;
    expect(allowanceReportSchema.safeParse(old).success).toBe(true);
  });

  test("the schema is closed: an unknown key or a negative figure is refused", () => {
    const r = report({
      lastWeek: { usd: 1, tokens: 1, unpricedTokens: 0 },
      lastMonth: { usd: 2, tokens: 2, unpricedTokens: 0 },
    });
    const extra = structuredClone(r) as unknown as { apiPrice: { lastWeek: object } };
    extra.apiPrice.lastWeek = { ...extra.apiPrice.lastWeek, guess: 1 };
    expect(allowanceReportSchema.safeParse(extra).success).toBe(false);
    const negative = structuredClone(r) as unknown as { apiPrice: { lastMonth: { usd: number } } };
    negative.apiPrice.lastMonth.usd = -1;
    expect(allowanceReportSchema.safeParse(negative).success).toBe(false);
  });
});

function catalog(): DiskCacheV3 {
  return {
    version: 3,
    lastUpdated: "2026-12-06T00:00:00Z",
    models: [],
    plans: [],
    catalogGenerationId: "g-test",
    entries: [
      {
        modelId: "claude-opus-5-5",
        aliases: [],
        aggregators: [
          {
            sourceProviderId: "x",
            sourceCollectorId: "x",
            confidence: "high",
            routeStatus: "mapped",
            route: { routeId: "anthropic", routeProfileId: "direct-api" },
            externalModelId: "claude-opus-5-5",
            pricing: { type: "flat", input: 4, output: 20, cachedRead: 0.2 },
          },
        ],
      },
    ],
  } as unknown as DiskCacheV3;
}

const B = "bbbbbbbbbbbb";

function accountsReport(
  apiPriceByAccount?: Parameters<typeof buildReport>[0]["apiPriceByAccount"]
) {
  const s = M.observeAll(
    M.initialState(),
    [
      {
        kind: "accounts",
        at: T - 20 * D,
        accounts: [A, B].map((id, order) => ({ id, order, enabled: true, planClass: null })),
      },
    ],
    cfg
  );
  return buildReport({
    provider: "native-anthropic",
    s,
    now: T,
    horizonMs: 24 * H,
    cfg,
    cal: { offsets: [] },
    fc: null,
    labels: new Map(),
    alerts: { active: [], blockedNow: false, status: "insufficient-evidence" },
    ...(apiPriceByAccount !== undefined ? { apiPriceByAccount } : {}),
  });
}

describe("each account's apiPriceWeek", () => {
  test("carried on its account row, dollars to the cent; an account with no use in the week has none priced", () => {
    const r = accountsReport(new Map([[A, { usd: 12.345, tokens: 3_000_000, unpricedTokens: 7 }]]));
    expect(r.accounts.map((a) => a.id)).toEqual([A, B]);
    expect(r.accounts[0]?.apiPriceWeek).toEqual({
      usd: 12.35,
      tokens: 3_000_000,
      unpricedTokens: 7,
    });
    expect(r.accounts[1]?.apiPriceWeek).toEqual({ usd: null, tokens: 0, unpricedTokens: 0 });
    expect(allowanceReportSchema.safeParse(r).success).toBe(true);
  });

  test("no per-account figures (nothing priced, a Codex pool): the field is absent", () => {
    expect(accountsReport(null).accounts.every((a) => a.apiPriceWeek === undefined)).toBe(true);
    expect(accountsReport().accounts.every((a) => a.apiPriceWeek === undefined)).toBe(true);
  });

  test("the schema is closed: an unknown key or a negative figure on an account is refused", () => {
    const r = accountsReport(new Map([[A, { usd: 1, tokens: 1, unpricedTokens: 0 }]]));
    const extra = structuredClone(r) as unknown as { accounts: { apiPriceWeek: object }[] };
    extra.accounts[0]!.apiPriceWeek = { ...extra.accounts[0]!.apiPriceWeek, guess: 1 };
    expect(allowanceReportSchema.safeParse(extra).success).toBe(false);
    const negative = structuredClone(r) as unknown as {
      accounts: { apiPriceWeek: { usd: number } }[];
    };
    negative.accounts[0]!.apiPriceWeek.usd = -1;
    expect(allowanceReportSchema.safeParse(negative).success).toBe(false);
  });
});

describe("the service computes it from the ledger", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claudish-api-price-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeHarness(env: NodeJS.ProcessEnv, at: number, input: number, accountId = A) {
    const day = new Date(at).toISOString().slice(0, 10);
    const path = usageRawPath(day, env);
    mkdirSync(join(path, ".."), { recursive: true });
    const row = {
      v: 1,
      kind: "harness-usage",
      at,
      provider: "native-anthropic",
      id: `h:req_${at}`,
      accountId,
      item: "0123456789abcdef",
      session: null,
      model: "claude-opus-5-5",
      tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
    };
    writeFileSync(path, `${JSON.stringify(row)}\n`, { flag: "a" });
  }

  test("the last 7 and 30 days of the Claude pool's rows, at the catalog's prices", async () => {
    const env = { NODE_ENV: "test", CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts"), HOME: dir };
    writeHarness(env, T - 2 * D, 1_000_000);
    writeHarness(env, T - 10 * D, 2_000_000);
    const service = new AllowanceService(env, () => T);
    const figures = await service.apiPriceNow("native-anthropic", catalog);
    expect(figures?.lastWeek.usd).toBeCloseTo(4, 6);
    expect(figures?.lastMonth.usd).toBeCloseTo(12, 6);
    // A Codex pool has no Claude API price.
    expect(await service.apiPriceNow("openai-codex", catalog)).toBeNull();
    // No catalog: nothing invented.
    expect(
      await new AllowanceService(env, () => T).apiPriceNow("native-anthropic", () => null)
    ).toBeNull();
  });

  test("each account's last 7 days, from the same read", async () => {
    const env = { NODE_ENV: "test", CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts"), HOME: dir };
    writeHarness(env, T - 2 * D, 1_000_000);
    writeHarness(env, T - D, 500_000, B);
    writeHarness(env, T - 10 * D, 2_000_000, B);
    const service = new AllowanceService(env, () => T);
    const byAccount = await service.apiPriceByAccountNow("native-anthropic", catalog);
    expect(byAccount?.get(A)?.usd).toBeCloseTo(4, 6);
    expect(byAccount?.get(B)?.usd).toBeCloseTo(2, 6);
    expect(await service.apiPriceByAccountNow("openai-codex", catalog)).toBeNull();
  });

  test("a test with no pinned accounts directory never reads the user's ledger", async () => {
    const service = new AllowanceService({ NODE_ENV: "test", HOME: dir }, () => T);
    expect(await service.apiPriceNow("native-anthropic", catalog)).toBeNull();
  });
});
