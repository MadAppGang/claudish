import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AggregatorEntry } from "../model-loader.js";
import type { SlimModelEntry } from "../providers/all-models-cache.js";
import type { Baseline } from "./baseline-pricing.js";

type Pricing = AggregatorEntry["pricing"];

function connection(
  routeId: string,
  routeProfileId: string,
  externalModelId: string,
  pricing: Pricing
): AggregatorEntry {
  return {
    sourceProviderId: routeId,
    sourceCollectorId: "test",
    confidence: "api_official",
    routeStatus: "mapped",
    route: { routeId, routeProfileId },
    externalModelId,
    pricing,
  };
}

const flat = (input: number, output: number): Pricing => ({ type: "flat", input, output });

/** A Claude model with a first-party price, plus the rows whose price must never be read. */
function claude(modelId: string, releaseDate: string, firstParty: Pricing): SlimModelEntry {
  return {
    modelId,
    aliases: [`anthropic/${modelId}`],
    releaseDate,
    supportsVision: true,
    aggregators: [
      connection("anthropic", "claude-code-subscription", modelId, flat(1, 2)),
      connection("openrouter", "gateway", `anthropic/${modelId}`, flat(10, 50)),
      connection("anthropic", "direct-api", modelId, firstParty),
    ],
  };
}

/** OpenRouter's "latest" router entry: it owns the alias and has only OpenRouter's price. */
function routerLatest(tier: "sonnet" | "opus"): SlimModelEntry {
  const alias = `~anthropic/claude-${tier}-latest`;
  return {
    modelId: `openrouter-router-claude-${tier}-latest`,
    aliases: [alias],
    supportsVision: true,
    aggregators: [connection("openrouter", "gateway", alias, flat(2, 10))],
  };
}

/** `getBaselines()` in a child whose disk catalog holds `entries` (no catalog when null). */
function baselinesOf(entries: SlimModelEntry[] | null): Baseline[] {
  const home = mkdtempSync(join(tmpdir(), "claudish-baselines-"));
  try {
    mkdirSync(join(home, ".claudish"), { recursive: true });
    if (entries) {
      writeFileSync(
        join(home, ".claudish", "cloud-models-catalog-v3.json"),
        JSON.stringify({
          version: 3,
          catalogGenerationId: "test-generation",
          lastUpdated: "2026-11-16T00:00:00.000Z",
          entries,
          models: [],
          plans: [],
        })
      );
    }
    const moduleUrl = new URL("./baseline-pricing.ts", import.meta.url).href;
    const script = `
      const { getBaselines } = await import(${JSON.stringify(moduleUrl)});
      process.stdout.write(JSON.stringify(getBaselines()));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: home,
      env: { ...process.env, HOME: home, CLAUDISH_DISABLE_CATALOG_WARM: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = result.stdout.toString();
    expect(result.exitCode, result.stderr.toString() || stdout).toBe(0);
    return JSON.parse(stdout) as Baseline[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("baseline pricing", () => {
  test("prices the newest Sonnet and Opus when a router entry owns the latest aliases", () => {
    const baselines = baselinesOf([
      routerLatest("sonnet"),
      routerLatest("opus"),
      claude("claude-opus-5", "2026-07-24", flat(5, 25)),
      claude("claude-sonnet-5", "2026-06-30", flat(3, 15)),
      claude("claude-sonnet-5-5", "2026-09-28", flat(2, 10)),
      claude("claude-opus-5-5", "2026-09-22", flat(4, 20)),
    ]);

    expect(baselines).toEqual([
      { modelId: "claude-sonnet-5-5", label: "Sonnet", inputPerM: 2, outputPerM: 10 },
      { modelId: "claude-opus-5-5", label: "Opus", inputPerM: 4, outputPerM: 20 },
    ]);
  });

  test("omits a tier whose newest model has no first-party price", () => {
    const baselines = baselinesOf([
      routerLatest("sonnet"),
      claude("claude-sonnet-5", "2026-06-30", flat(3, 15)),
      claude("claude-sonnet-5-5", "2026-09-28", { type: "unavailable" }),
      claude("claude-opus-5-5", "2026-09-22", flat(4, 20)),
    ]);

    expect(baselines).toEqual([
      { modelId: "claude-opus-5-5", label: "Opus", inputPerM: 4, outputPerM: 20 },
    ]);
  });

  test("never compares against a content-use opt-in model id", () => {
    const baselines = baselinesOf([
      claude("claude-sonnet-6-contributor", "2027-01-01", flat(1, 5)),
      claude("claude-sonnet-5-5", "2026-09-28", flat(2, 10)),
    ]);

    expect(baselines).toEqual([
      { modelId: "claude-sonnet-5-5", label: "Sonnet", inputPerM: 2, outputPerM: 10 },
    ]);
  });

  test("has no baseline without a catalog", () => {
    const baselines = baselinesOf(null);

    expect(baselines).toEqual([]);
  });
});
