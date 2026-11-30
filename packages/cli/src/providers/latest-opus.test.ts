import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SlimModelEntry } from "./all-models-cache.js";
import {
  _resetCatalogClient,
  _setCatalogEntriesForTest,
  getCatalogEntries,
  implicitAnthropicTierEntry,
  latestAnthropicTierModelId,
} from "./catalog-client.js";

function catalogEntry(modelId: string, releaseDate?: string): SlimModelEntry {
  return {
    modelId,
    aliases: [],

    ...(releaseDate === undefined ? {} : { releaseDate }),
  };
}

beforeEach(() => {
  _resetCatalogClient();
});

afterEach(() => {
  _resetCatalogClient();
});

describe('latestAnthropicTierModelId("opus")', () => {
  test("newest releaseDate wins regardless of catalog order", () => {
    const older = catalogEntry("claude-opus-4-8", "2025-11-24");
    const newest = catalogEntry("claude-opus-5", "2026-08-01");

    for (const entries of [
      [older, newest],
      [newest, older],
    ]) {
      _setCatalogEntriesForTest(entries);
      expect(latestAnthropicTierModelId("opus")).toBe("claude-opus-5");
    }
  });

  test("same releaseDate prefers the id without the -fast suffix", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-5-fast", "2026-08-01"),
      catalogEntry("claude-opus-5", "2026-08-01"),
    ]);

    expect(latestAnthropicTierModelId("opus")).toBe("claude-opus-5");
  });

  test("ignores non-Opus entries", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-sonnet-5", "2027-01-01"),
      catalogEntry("gpt-5.6-luna", "2027-01-02"),
      catalogEntry("claude-opus-4-8", "2025-11-24"),
    ]);

    expect(latestAnthropicTierModelId("opus")).toBe("claude-opus-4-8");

    _setCatalogEntriesForTest([
      catalogEntry("claude-sonnet-5", "2027-01-01"),
      catalogEntry("gpt-5.6-luna", "2027-01-02"),
    ]);
    expect(latestAnthropicTierModelId("opus")).toBeNull();
  });

  test("undated entries do not crash or outrank a dated entry", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-99"),
      catalogEntry("claude-opus-5", "2026-08-01"),
    ]);

    expect(latestAnthropicTierModelId("opus")).toBe("claude-opus-5");
  });

  test("a cold catalog returns null", () => {
    _setCatalogEntriesForTest(null);

    expect(getCatalogEntries()).toBeNull();
    expect(latestAnthropicTierModelId("opus")).toBeNull();
    expect(latestAnthropicTierModelId("opus") ?? "claude-opus-5").toBe("claude-opus-5");
  });

  test("never resurrects the dead hardcoded claude-opus-4-1 default", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-4-5", "2025-08-05"),
      catalogEntry("claude-opus-4-8", "2025-11-24"),
      catalogEntry("claude-opus-5", "2026-08-01"),
    ]);

    // `claude-opus-4-1` is 404 on the live API and was the hardcoded default
    // that broke the native probe. It must not appear when the catalog omits it.
    const selected = latestAnthropicTierModelId("opus");
    expect(selected).toBe("claude-opus-5");
    expect(selected).not.toBe("claude-opus-4-1");
  });
});

describe("latestAnthropicTierModelId", () => {
  test("sonnet returns the newest Sonnet model and never an Opus model", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-5", "2027-01-01"),
      catalogEntry("claude-sonnet-4-5", "2025-09-29"),
      catalogEntry("claude-sonnet-5", "2026-08-01"),
    ]);

    const selected = latestAnthropicTierModelId("sonnet");
    expect(selected).toBe("claude-sonnet-5");
    expect(selected).not.toMatch(/^claude-opus-/i);
  });

  test("haiku returns the newest Haiku model and never an Opus model", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-5", "2027-01-01"),
      catalogEntry("claude-haiku-4-5", "2025-10-15"),
      catalogEntry("claude-haiku-5", "2026-08-01"),
    ]);

    const selected = latestAnthropicTierModelId("haiku");
    expect(selected).toBe("claude-haiku-5");
    expect(selected).not.toMatch(/^claude-opus-/i);
  });

  test("returns null when the requested tier has no rows", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-opus-5", "2026-08-01"),
      catalogEntry("claude-sonnet-5", "2026-08-01"),
    ]);

    expect(latestAnthropicTierModelId("haiku")).toBeNull();
    expect(latestAnthropicTierModelId("haiku") ?? "claude-haiku-fallback").toBe(
      "claude-haiku-fallback"
    );
  });

  test("accept sees the catalog entry as well as the id", () => {
    _setCatalogEntriesForTest([
      { ...catalogEntry("claude-sonnet-6", "2027-01-01"), supportsVision: false },
      { ...catalogEntry("claude-sonnet-5-5", "2026-09-28"), supportsVision: true },
      { ...catalogEntry("claude-sonnet-5", "2026-06-30"), supportsVision: true },
    ]);

    expect(
      latestAnthropicTierModelId("sonnet", (_id, entry) => entry.supportsVision === true)
    ).toBe("claude-sonnet-5-5");
    expect(latestAnthropicTierModelId("sonnet", (id) => id !== "claude-sonnet-6")).toBe(
      "claude-sonnet-5-5"
    );
  });
});

describe("implicitAnthropicTierEntry", () => {
  test("is the newest entry of the tier that is not a content-use opt-in id", () => {
    _setCatalogEntriesForTest([
      catalogEntry("claude-sonnet-6-contributor", "2027-03-01"),
      catalogEntry("claude-sonnet-6-contributor-free", "2027-04-01"),
      catalogEntry("claude-sonnet-5-5", "2026-09-28"),
      catalogEntry("claude-sonnet-5", "2026-06-30"),
      catalogEntry("openrouter-router-claude-sonnet-latest"),
    ]);

    expect(implicitAnthropicTierEntry("sonnet")?.modelId).toBe("claude-sonnet-5-5");
    expect(
      implicitAnthropicTierEntry("sonnet", (entry) => entry.modelId !== "claude-sonnet-5-5")
        ?.modelId
    ).toBe("claude-sonnet-5");
  });

  test("is null without a disk catalog, the bundled recommended list included", () => {
    _setCatalogEntriesForTest(null);
    expect(implicitAnthropicTierEntry("sonnet")).toBeNull();

    _setCatalogEntriesForTest([catalogEntry("claude-sonnet-5-5", "2026-09-28")], {
      origin: "bundled",
    });
    expect(implicitAnthropicTierEntry("sonnet")).toBeNull();
  });
});
