import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "./allowance-report-schema.js";

const H = 3_600_000;
const DAY_MS = 24 * H;
const NOW = Date.UTC(2026, 11, 26, 12);
const ITEM = "aaaabbbb";
const midnightOf = (date: string) => Date.parse(`${date}T00:00:00Z`);

/** One compacted day: the same tokens in each of its hours. */
interface Day {
  date: string;
  mark: boolean;
  tokensPerHour: number;
}

/**
 * An AllowanceService over a scratch home, in a child process: hourly files with and without the
 * mark of a full read, and a cursor file. It has no login item (no `USER`, no config directory), so
 * no transcript is looked for. Nothing here reads the user's home or the network.
 */
function runService(o: {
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
}): {
  report: AllowanceReport;
  later?: AllowanceReport;
  /** While a request was in flight, which no ledger read may run beside. */
  busy?: AllowanceReport;
  /** The model was there at every turn of the event loop while the day's new rows were loaded. */
  kept?: boolean;
} {
  const home = mkdtempSync(join(tmpdir(), "claudish-unknown-days-"));
  const url = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        const { appendFileSync, mkdirSync, writeFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { AllowanceService } = await import(${url("./allowance-service.ts")});
        const { AccountRegistry, setAccountRegistryForTests } = await import(${url("./registry.ts")});
        const { harnessCursorPath, usageHourlyPath, usageHourlyDir } =
          await import(${url("./paths.ts")});
        globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
        const o = ${JSON.stringify(o)};
        const env = process.env;
        const provider = "native-anthropic";
        const H = ${H};
        const now = ${NOW};
        const id = "aaaaaaaaaaaa";
        const midnight = (date) => Date.parse(date + "T00:00:00Z");
        const configPath = join(env.HOME, "test-config.json");
        writeFileSync(configPath, JSON.stringify({
          version: "1.0.0", defaultProfile: "default", profiles: {},
          subscriptionAccounts: { [provider]: { generation: 1, strategy: "sticky", accounts: [
            { id, label: id, store: "file", addedAt: new Date(now - 14 * 24 * H).toISOString() },
          ] } },
        }));
        setAccountRegistryForTests(new AccountRegistry({
          configPath: () => configPath, legacyCodexPath: () => join(env.HOME, "no-login"), env,
        }));
        mkdirSync(usageHourlyDir(env), { recursive: true });
        const mark = (date) => JSON.stringify({
          v: 1, kind: "harness-read", at: midnight(date), provider,
        }) + "\\n";
        const rollup = (date, i, input) => JSON.stringify({
          v: 1, kind: "harness-rollup", id: "harness:" + date + ":" + i, hour: midnight(date) + i * H,
          provider, accountId: id, session: null, model: "m", n: 1,
          tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
        }) + "\\n";
        const reading = JSON.stringify({
          v: 1, kind: "snapshot", at: midnight(o.days[0].date) + H, provider, accountId: id,
          windows: [{ key: "len:10080", slot: "7d", lengthMinutes: 10080, usedFraction: 0.2,
                      resetAt: now + 60 * H, rejected: false, quantum: 0.01 }],
        }) + "\\n";
        o.days.forEach(({ date, mark: marked, tokensPerHour }, k) => {
          const rows = Array.from({ length: 24 }, (_, i) => rollup(date, i, tokensPerHour));
          writeFileSync(usageHourlyPath(date, env),
            rows.join("") + (k === 0 ? reading : "") + (marked ? mark(date) : ""));
        });
        const cursor = (from) => writeFileSync(harnessCursorPath(env), JSON.stringify({
          version: 1, read: { ${ITEM}: { from, to: now } },
          files: { "0011223344556677": { dev: 1, ino: 1, size: 1, offset: 1, item: "${ITEM}" } },
        }));
        if (o.readFrom !== null) cursor(o.readFrom);
        const rereadDay = (date) => {
          const { tokensPerHour } = o.days.find((d) => d.date === date);
          writeFileSync(usageHourlyPath(date, env),
            Array.from({ length: 24 }, (_, i) => rollup(date, i, 2 * tokensPerHour)).join("") +
            mark(date).replace("}", ',"reread":true}'));
        };
        const service = new AllowanceService(env, () => now);
        const report = await service.report(provider, 7 * 24 * H);
        let later;
        if (o.markLater) {
          appendFileSync(usageHourlyPath(o.markLater, env), mark(o.markLater));
          later = await service.report(provider, 7 * 24 * H);
        }
        let busy, kept;
        if (o.rereadLater) {
          rereadDay(o.rereadLater);
          if (o.cursorLater !== undefined) cursor(o.cursorLater);
          const ended = service.requestStarted();
          busy = await service.report(provider, 7 * 24 * H);
          ended();
          kept = true;
          let watching = true;
          const look = () => {
            kept &&= service.models.get(provider).state !== null;
            if (watching) setImmediate(look);
          };
          look();
          later = await service.report(provider, 7 * 24 * H);
          watching = false;
        }
        if (o.rereadDuring) {
          // The model's logins are asked for each day, before the mark of its file.
          const { state } = service.models.get(provider);
          const runs = state.itemRuns;
          let done = false;
          Object.defineProperty(state, "itemRuns", { get() {
            if (!done) rereadDay(o.rereadDuring);
            done = true;
            return runs;
          } });
          const ended = service.requestStarted();
          busy = await service.report(provider, 7 * 24 * H);
          ended();
          if (!done) throw new Error("the day was not read again");
        }
        console.log(JSON.stringify({ report, later, busy, kept }));
        process.exit(0);
        `,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
          CLAUDISH_PANE_CHILD: "1",
          CLAUDISH_ALLOWANCE_LEDGER: "on",
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      }
    );
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const day = (date: string, mark = false): Day => ({ date, mark, tokensPerHour: 10e6 });

describe("the service names the hours whose transcripts were not read", () => {
  test("a day summary with no mark, outside the read interval, is unknown and in no rate", () => {
    const { report } = runService({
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

  test("with no cursor file nothing is unknown", () => {
    const { report } = runService({ days: [day("2026-12-22")], readFrom: null });
    expect(report.usage!.unknown).toBeUndefined();
  });

  test("a day another process read again stays unknown until its new rows are loaded", () => {
    const { report, busy, later, kept } = runService({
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

  test("so does one inside the read interval this process has", () => {
    const { report, busy, later } = runService({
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

  test("so does one read again before this process saw any cursor", () => {
    const { report, busy, later } = runService({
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
    test(`${date}, read again while the unknown hours are decided, stays unknown`, () => {
      const { report, busy } = runService({
        days: [day("2026-12-21"), day("2026-12-22"), day("2026-12-23", true)],
        readFrom: midnightOf("2026-12-24"),
        rereadDuring: date,
      });
      expect(report.usage!.unknown).toHaveLength(1);
      expect(busy!.usage!.unknown).toEqual(report.usage!.unknown!);
    });
  }

  test("a mark that appears while the service runs makes its day known", () => {
    const { report, later } = runService({
      days: [day("2026-12-22"), day("2026-12-23", true)],
      readFrom: midnightOf("2026-12-24"),
      markLater: "2026-12-22",
    });
    expect(report.usage!.unknown).toHaveLength(1);
    expect(later!.usage!.unknown).toBeUndefined();
  });
});
