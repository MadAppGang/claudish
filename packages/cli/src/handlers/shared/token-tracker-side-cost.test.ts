/**
 * The cost of claudish's own metered calls inside a session (`addSideCost`):
 * it stays in the token file whatever strategy counts the main model's turns.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionStats } from "../../session/session-stats.js";
import { TokenTracker, clearTokenFileTotals } from "./token-tracker.js";

const PORT = 61_594;
let directory: string;
let tokenFile: string;
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.CLAUDISH_TOKEN_FILE;
  directory = mkdtempSync(join(tmpdir(), "claudish-side-cost-"));
  tokenFile = join(directory, "tokens.json");
  process.env.CLAUDISH_TOKEN_FILE = tokenFile;
});
afterEach(() => {
  clearTokenFileTotals(tokenFile);
  if (previous === undefined) delete process.env.CLAUDISH_TOKEN_FILE;
  else process.env.CLAUDISH_TOKEN_FILE = previous;
  rmSync(directory, { recursive: true, force: true });
});

const tracker = (over: Partial<ConstructorParameters<typeof TokenTracker>[1]> = {}) =>
  new TokenTracker(PORT, {
    contextWindow: 100_000,
    providerName: "openai",
    modelName: "test-model",
    ...over,
  });
const written = () => JSON.parse(readFileSync(tokenFile, "utf8"));

const strategies: Array<[string, (t: TokenTracker) => void]> = [
  ["update", (t) => t.update(1000, 100)],
  ["accumulateBoth", (t) => t.accumulateBoth(1000, 100)],
  ["updateWithDelta", (t) => t.updateWithDelta(1000, 100)],
  ["updateWithActualCost", (t) => t.updateWithActualCost(1000, 100, 0.001)],
  ["updateLocal", (t) => t.updateLocal(1000, 100)],
];

describe("TokenTracker.addSideCost", () => {
  test.each(strategies)("%s keeps the side cost beside the main model's own", (_name, turn) => {
    const t = tracker();
    turn(t);
    t.addSideCost(0.05);
    turn(t);
    turn(t);
    expect(written().total_cost).toBeCloseTo(t.getTotalCost() + 0.05, 10);
    expect(written().is_free).toBe(false);
  });

  test("a free main model's session is no longer free", () => {
    const t = tracker({ providerName: "ollama" });
    t.updateLocal(1000, 100);
    expect(written().is_free).toBe(true);
    t.addSideCost(0.05);
    expect(written()).toMatchObject({ is_free: false, total_cost: 0.05 });
  });

  test("another tracker of the same session keeps it", () => {
    tracker().addSideCost(0.05);
    const other = tracker({ modelName: "other-model" });
    other.update(1000, 100);
    expect(written().total_cost).toBeCloseTo(other.getTotalCost() + 0.05, 10);
  });

  test("the session summary keeps a session whose only spend is a side cost", () => {
    tracker().addSideCost(0.05);
    expect(readSessionStats(PORT)).toMatchObject({ costUsd: 0.05, isFree: false });
  });

  test("a tracker that never writes the token file adds nothing", () => {
    tracker({ writesTokenFile: false }).addSideCost(0.05);
    expect(existsSync(tokenFile)).toBe(false);
    const main = tracker();
    main.update(1000, 100);
    expect(written().total_cost).toBeCloseTo(main.getTotalCost(), 10);
  });

  test("a session without a side cost has no side_cost field", () => {
    tracker().update(1000, 100);
    expect(written()).not.toHaveProperty("side_cost");
  });

  test("a cost of zero writes nothing", () => {
    tracker().addSideCost(0);
    expect(existsSync(tokenFile)).toBe(false);
  });
});
