import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "./allowance-report-schema.js";
import {
  _resetForecastHistoryForTests,
  recordForecast,
  recordSwitchOutcome,
} from "./forecast-history-record.js";
import { readLedger } from "./ledger/ledger-reader.js";
import { _resetLedgerWriterForTests, flushUsageLedger } from "./ledger/ledger-writer.js";
import { AccountRegistry, setAccountRegistryForTests } from "./registry.js";

const H = 3_600_000;
const NOW = Date.parse("2026-12-05T10:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
let dir = "";
let env: NodeJS.ProcessEnv = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forecast-history-record-"));
  env = { CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts"), NODE_ENV: "test" };
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          accounts: [A, B].map((id) => ({
            id,
            label: id,
            identity: { accountUuid: `${id}-u` },
            store: "file",
            addedAt: "2026-12-01T00:00:00.000Z",
          })),
        },
      },
    })
  );
  setAccountRegistryForTests(
    new AccountRegistry({ configPath: () => config, env: { CLAUDISH_DISABLE_KEYCHAIN: "1" } })
  );
  _resetForecastHistoryForTests();
});
afterEach(async () => {
  await flushUsageLedger();
  _resetLedgerWriterForTests();
  setAccountRegistryForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

/** A report whose forecast switches from A to B at `usualAt`. */
function report(usualAt: number): AllowanceReport {
  const iso = (t: number) => new Date(t).toISOString();
  return {
    status: "ok",
    generatedAt: iso(NOW),
    strategy: "sticky",
    accounts: [{ id: A, active: true }],
    trajectory: {
      startAccountId: A,
      switches: [
        { accountId: B, soonest: iso(usualAt - H), usual: iso(usualAt), latest: iso(usualAt + H) },
      ],
    },
  } as unknown as AllowanceReport;
}

async function rows(kind: string) {
  await flushUsageLedger();
  const read = await readLedger({ sinceMs: 0, source: "raw", env });
  return read.rows.filter((r) => r.kind === kind);
}

describe("the forecast history in the ledger", () => {
  test("a forecast row is written once, and again only when the forecast changes materially", async () => {
    await recordForecast(report(NOW + 10 * H), { now: NOW, paths: 200, env, key: dir });
    await recordForecast(report(NOW + 10 * H + 60_000), {
      now: NOW + 60_000,
      paths: 200,
      env,
      key: dir,
    });
    expect(await rows("forecast")).toHaveLength(1);
    await recordForecast(report(NOW + 20 * H), { now: NOW + 120_000, paths: 200, env, key: dir });
    const written = await rows("forecast");
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({ kind: "forecast", provider: "native-anthropic", next: B });
  });

  test("two processes drawing the same forecast write it once", async () => {
    await recordForecast(report(NOW + 10 * H), { now: NOW, paths: 200, env, key: "screen-1" });
    await recordForecast(report(NOW + 10 * H), {
      now: NOW + 1_000,
      paths: 200,
      env,
      key: "screen-2",
    });
    expect(await rows("forecast")).toHaveLength(1);
  });

  test("a switch's outcome row is measured against the forecast current before it", async () => {
    await recordForecast(report(NOW + 10 * H), { now: NOW - 2 * H, paths: 200, env, key: dir });
    await flushUsageLedger();
    await recordSwitchOutcome({ at: NOW + 10 * H, from: A, to: B, kind: "auto", expected: B, env });
    const [out] = await rows("outcome");
    expect(out).toMatchObject({
      kind: "outcome",
      from: A,
      to: B,
      switchKind: "auto",
      expectedMatched: true,
      before1h: { errorMinutes: 0, matched: true },
    });
  });
});
