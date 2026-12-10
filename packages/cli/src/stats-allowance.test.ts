/**
 * Allowance events ride the stats pipeline under the same consent as every request record:
 * consent off → nothing is buffered (the local forecast history is the ledger's, not this);
 * consent on → the event is buffered with its allowance fields and reaches the OTLP record with no
 * request fields. Runs in the preload's throwaway HOME; it refuses to run in a real one.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { clearBuffer, readBuffer } from "./stats-buffer.js";
import { eventToLogRecord } from "./stats-otlp.js";
import { __resetStatsForTests, initStats, recordStats } from "./stats.js";
import type { ClaudishConfig } from "./types.js";

const home = homedir();
const scratch = realpathSync(tmpdir());
const isScratchHome = realpathSync(home).startsWith(scratch) || home.includes("claudish-test");

function writeConsent(enabled: boolean): void {
  if (!isScratchHome) throw new Error(`refusing to write config under a real HOME: ${home}`);
  mkdirSync(join(home, ".claudish"), { recursive: true });
  writeFileSync(
    join(home, ".claudish", "config.json"),
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      // A send recorded just now: no flush, so no network call from this test.
      stats: { enabled, lastSentAt: new Date().toISOString() },
    })
  );
}

const forecast = {
  event_kind: "allowance.forecast" as const,
  allowance_provider: "native-anthropic" as const,
  allowance_pool_size: 8,
  allowance_next_position: 3,
  allowance_next_plan: "max",
  allowance_switch_usual_min: 600,
  allowance_changes: ["next-account"],
};

describe.skipIf(!isScratchHome)("allowance events and the stats consent", () => {
  beforeEach(() => {
    __resetStatsForTests();
    clearBuffer();
  });
  afterAll(() => {
    __resetStatsForTests();
    clearBuffer();
  });

  test("consent off: nothing is buffered", () => {
    writeConsent(false);
    initStats({} as ClaudishConfig);
    recordStats(forecast);
    expect(readBuffer()).toEqual([]);
  });

  test("consent on: buffered with every allowance field, sent with no request fields", () => {
    writeConsent(true);
    initStats({} as ClaudishConfig);
    recordStats(forecast);
    const [event] = readBuffer();
    expect(event).toMatchObject(forecast);
    const record = eventToLogRecord(event!);
    expect(record.body).toEqual({ stringValue: "allowance.forecast" });
    const keys = record.attributes.map((a) => a.key);
    expect(keys).toContain("allowance.next_position");
    expect(keys).toContain("allowance.changes");
    expect(keys.some((k) => k.startsWith("llm."))).toBe(false);
  });
});
