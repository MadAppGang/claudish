import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "./allowance-report-schema.js";
import { AllowanceService } from "./allowance-service.js";
import type { AllowanceConfig, AllowanceState } from "./allowance/types.js";
import { _resetLedgerWriterForTests, flushUsageLedger } from "./ledger/ledger-writer.js";
import {
  harnessCursorPath,
  stateLockFilePath,
  statePath,
  usageHourlyDir,
  usageHourlyPath,
} from "./paths.js";
import { AccountRegistry, setAccountRegistryForTests } from "./registry.js";
import { StateStore, setStateStoreForTests } from "./state-store.js";
import { _closeUsageStoresForTests } from "./usage-store/usage-store.js";

const H = 3_600_000;
const DAY_MS = 24 * H;
const NOW = Date.UTC(2026, 11, 26, 12);
const ITEM = "aaaabbbb";
const PROVIDER = "native-anthropic";
const ACCOUNT = "aaaaaaaaaaaa";
const midnightOf = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** One compacted day: the same tokens in each of its hours. */
interface Day {
  date: string;
  mark: boolean;
  tokensPerHour: number;
}

/** What the cases reach inside the service: its configuration, and the model it keeps. */
interface ServiceInternals {
  configFor(provider: typeof PROVIDER): AllowanceConfig;
  models: Map<typeof PROVIDER, { state: AllowanceState | null }>;
}

const markRow = (date: string, reread = false) =>
  `${JSON.stringify({
    v: 1,
    kind: "harness-read",
    at: midnightOf(date),
    provider: PROVIDER,
    ...(reread ? { reread: true } : {}),
  })}\n`;

const hourRows = (date: string, input: number) =>
  Array.from(
    { length: 24 },
    (_, i) =>
      `${JSON.stringify({
        v: 1,
        kind: "harness-rollup",
        id: `harness:${date}:${i}`,
        hour: midnightOf(date) + i * H,
        provider: PROVIDER,
        accountId: ACCOUNT,
        session: null,
        model: "m",
        n: 1,
        tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
      })}\n`
  ).join("");

const readingRow = (at: number) =>
  `${JSON.stringify({
    v: 1,
    kind: "snapshot",
    at,
    provider: PROVIDER,
    accountId: ACCOUNT,
    windows: [
      {
        key: "len:10080",
        slot: "7d",
        lengthMinutes: 10080,
        usedFraction: 0.2,
        resetAt: NOW + 60 * H,
        rejected: false,
        quantum: 0.01,
      },
    ],
  })}\n`;

let home: string | undefined;

/** The ledger writer, the usage stores, the registry and the state store are one per process. */
afterEach(async () => {
  await flushUsageLedger();
  _resetLedgerWriterForTests();
  _closeUsageStoresForTests();
  setAccountRegistryForTests(null);
  setStateStoreForTests(null);
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

/**
 * An AllowanceService over a scratch home: hourly files with and without the mark of a full read,
 * and a cursor file. Its environment is a pane child's with no login item (no `USER`), so no
 * transcript is looked for, and the registry and state store it shares with the process point at
 * the same home. It simulates one path: the unknown hours and the rates come from the ledger.
 */
async function runService(o: {
  days: Day[];
  /** Where the login item's read interval begins, up to now; null: no cursor file. */
  readFrom: number | null;
  /** This day's hourly file gets the mark after the first report. */
  markLater?: string;
  /** Another process reads this day again after the first report, and finds twice its tokens. */
  rereadLater?: string;
  /** With `rereadLater`: the first cursor file comes with that day, its interval from here on. */
  cursorLater?: number;
  /** Another process reads this day again while the second report decides which hours are unknown. */
  rereadDuring?: string;
}): Promise<{
  report: AllowanceReport;
  later?: AllowanceReport;
  /** While a request was in flight, which no ledger read may run beside. */
  busy?: AllowanceReport;
  /** The model was there at every turn of the event loop while the day's new rows were loaded. */
  kept?: boolean;
}> {
  const root = mkdtempSync(join(tmpdir(), "claudish-unknown-days-"));
  home = root;
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
    CLAUDISH_PANE_CHILD: "1",
    CLAUDISH_ALLOWANCE_LEDGER: "on",
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
  };
  const configPath = join(root, "test-config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: {
        [PROVIDER]: {
          generation: 1,
          strategy: "sticky",
          accounts: [
            {
              id: ACCOUNT,
              label: ACCOUNT,
              store: "file",
              addedAt: new Date(NOW - 14 * DAY_MS).toISOString(),
            },
          ],
        },
      },
    })
  );
  setAccountRegistryForTests(
    new AccountRegistry({
      configPath: () => configPath,
      legacyCodexPath: () => join(root, "no-login"),
      env,
    })
  );
  setStateStoreForTests(
    new StateStore({ path: statePath(env), lockPath: stateLockFilePath(env), now: () => NOW })
  );

  mkdirSync(usageHourlyDir(env), { recursive: true });
  o.days.forEach(({ date, mark, tokensPerHour }, k) => {
    writeFileSync(
      usageHourlyPath(date, env),
      hourRows(date, tokensPerHour) +
        (k === 0 ? readingRow(midnightOf(date) + H) : "") +
        (mark ? markRow(date) : "")
    );
  });
  const writeCursor = (from: number) =>
    writeFileSync(
      harnessCursorPath(env),
      JSON.stringify({
        version: 1,
        read: { [ITEM]: { from, to: NOW } },
        files: { "0011223344556677": { dev: 1, ino: 1, size: 1, offset: 1, item: ITEM } },
      })
    );
  if (o.readFrom !== null) writeCursor(o.readFrom);
  const rereadDay = (date: string) => {
    const read = o.days.find((d) => d.date === date);
    if (!read) throw new Error(`no day ${date}`);
    writeFileSync(
      usageHourlyPath(date, env),
      hourRows(date, 2 * read.tokensPerHour) + markRow(date, true)
    );
  };

  const service = new AllowanceService(env, () => NOW);
  const internals = service as unknown as ServiceInternals;
  const configFor = internals.configFor.bind(service);
  internals.configFor = (provider) => ({
    ...configFor(provider),
    FORECAST_PATHS: 1,
    TRAJ_PATHS: 1,
  });
  const modelState = (): AllowanceState | null => {
    const model = internals.models.get(PROVIDER);
    if (!model) throw new Error("the service has no model");
    return model.state;
  };
  const reportNow = () => service.report(PROVIDER, 7 * DAY_MS);
  const reportWhileBusy = async () => {
    const ended = service.requestStarted();
    try {
      return await reportNow();
    } finally {
      ended();
    }
  };

  const report = await reportNow();
  let later: AllowanceReport | undefined;
  if (o.markLater) {
    appendFileSync(usageHourlyPath(o.markLater, env), markRow(o.markLater));
    later = await reportNow();
  }
  let busy: AllowanceReport | undefined;
  let kept: boolean | undefined;
  if (o.rereadLater) {
    rereadDay(o.rereadLater);
    if (o.cursorLater !== undefined) writeCursor(o.cursorLater);
    busy = await reportWhileBusy();
    kept = true;
    let watching = true;
    const look = () => {
      kept &&= modelState() !== null;
      if (watching) setImmediate(look);
    };
    look();
    try {
      later = await reportNow();
    } finally {
      watching = false;
    }
  }
  if (o.rereadDuring) {
    const date = o.rereadDuring;
    // The model's logins are asked for each day, before the mark of its file.
    const state = modelState();
    if (!state) throw new Error("the model has no state");
    const runs = state.itemRuns;
    let done = false;
    Object.defineProperty(state, "itemRuns", {
      get() {
        if (!done) rereadDay(date);
        done = true;
        return runs;
      },
    });
    busy = await reportWhileBusy();
    if (!done) throw new Error("the day was not read again");
  }
  return { report, later, busy, kept };
}

const day = (date: string, mark = false): Day => ({ date, mark, tokensPerHour: 10e6 });

describe("the service names the hours whose transcripts were not read", () => {
  test("a day summary with no mark, outside the read interval, is unknown and in no rate", async () => {
    const { report } = await runService({
      days: [day("2026-12-21", true), day("2026-12-22"), day("2026-12-23", true)],
      readFrom: midnightOf("2026-12-24"),
    });
    const start = Date.parse(report.usage!.start);
    const cell = (at: number) => (at - start) / H;
    expect(report.usage!.unknown).toEqual([[cell(midnightOf("2026-12-22")), 24]]);
    // Recorded since 21 Dec, 00:00: five days and a half, less the unknown day.
    const known = (NOW - midnightOf("2026-12-21") - DAY_MS) / H;
    expect(report.burn.weekHours).toBeCloseTo(known, 5);
    expect(report.burn.week).toBeCloseTo((48 * 10e6) / known, -2);
  });

  test("with no cursor file nothing is unknown", async () => {
    const { report } = await runService({ days: [day("2026-12-22")], readFrom: null });
    expect(report.usage!.unknown).toBeUndefined();
  });

  test("a day another process read again stays unknown until its new rows are loaded", async () => {
    const { report, busy, later, kept } = await runService({
      days: [day("2026-12-21", true), day("2026-12-22"), day("2026-12-23", true)],
      readFrom: midnightOf("2026-12-24"),
      rereadLater: "2026-12-22",
    });
    expect(busy!.usage!.unknown).toEqual(report.usage!.unknown!);
    expect(busy!.burn.week).toBe(report.burn.week!);
    expect(later!.usage!.unknown).toBeUndefined();
    const known = (NOW - midnightOf("2026-12-21")) / H;
    expect(later!.burn.week).toBeCloseTo((96 * 10e6) / known, -2);
    expect(kept).toBe(true);
  });

  test("so does one inside the read interval this process has", async () => {
    const { report, busy, later } = await runService({
      days: [day("2026-12-21", true), day("2026-12-22"), day("2026-12-23")],
      readFrom: midnightOf("2026-12-21"),
      rereadLater: "2026-12-22",
    });
    expect(report.usage!.unknown).toBeUndefined();
    const start = Date.parse(report.usage!.start);
    expect(busy!.usage!.unknown).toEqual([[(midnightOf("2026-12-22") - start) / H, 24]]);
    expect(later!.usage!.unknown).toBeUndefined();
    expect(later!.burn.week).toBeCloseTo((96 * 10e6) / ((NOW - midnightOf("2026-12-21")) / H), -2);
  });

  test("so does one read again before this process saw any cursor", async () => {
    const { report, busy, later } = await runService({
      days: [day("2026-12-21", true), day("2026-12-22"), day("2026-12-23", true)],
      readFrom: null,
      rereadLater: "2026-12-22",
      cursorLater: midnightOf("2026-12-24"),
    });
    expect(report.usage!.unknown).toBeUndefined();
    const start = Date.parse(report.usage!.start);
    expect(busy!.usage!.unknown).toEqual([[(midnightOf("2026-12-22") - start) / H, 24]]);
    // The day's 24 hours, and their old use, are in no rate.
    const known = (NOW - midnightOf("2026-12-21") - DAY_MS) / H;
    expect(busy!.burn.week).toBeCloseTo((48 * 10e6) / known, -2);
    expect(later!.usage!.unknown).toBeUndefined();
  });

  for (const date of ["2026-12-21", "2026-12-22"]) {
    test(`${date}, read again while the unknown hours are decided, stays unknown`, async () => {
      const { report, busy } = await runService({
        days: [day("2026-12-21"), day("2026-12-22"), day("2026-12-23", true)],
        readFrom: midnightOf("2026-12-24"),
        rereadDuring: date,
      });
      expect(report.usage!.unknown).toHaveLength(1);
      expect(busy!.usage!.unknown).toEqual(report.usage!.unknown!);
    });
  }

  test("a mark that appears while the service runs makes its day known", async () => {
    const { report, later } = await runService({
      days: [day("2026-12-22"), day("2026-12-23", true)],
      readFrom: midnightOf("2026-12-24"),
      markLater: "2026-12-22",
    });
    expect(report.usage!.unknown).toHaveLength(1);
    expect(later!.usage!.unknown).toBeUndefined();
  });
});
