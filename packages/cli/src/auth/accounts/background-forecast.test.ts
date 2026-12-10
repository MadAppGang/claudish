import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { warnReport } from "../../allowance-panel/test-views.js";
import { VERSION } from "../../version.js";
import type { AllowanceReport } from "./allowance-report-schema.js";
import {
  BACKGROUND_FORECAST_MS,
  LATEST_FORECAST_MAX_AGE_MS,
  buildIdentity,
  readLatestForecast,
  runBackgroundForecast,
  writeLatestForecast,
} from "./background-forecast.js";
import { latestForecastPath } from "./paths.js";

/** Write the latest forecast file by hand, naming `build` (or no build at all). */
function writeRaw(
  env: NodeJS.ProcessEnv,
  computedAt: number,
  report: AllowanceReport,
  build?: string
): void {
  const path = latestForecastPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ v: 1, computedAt, report, ...(build === undefined ? {} : { build }) })
  );
}
import { StateStore } from "./state-store.js";
import { type ProcessIdentity, Switcher } from "./switcher.js";

const T = Date.parse("2026-12-06T10:00:00Z");
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "background-forecast-"));
  env = {
    NODE_ENV: "test",
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "home", ".claude"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the latest forecast file", () => {
  test("round-trips, 0600, and carries when it was built", () => {
    const report = warnReport();
    writeLatestForecast({ computedAt: T, report }, env);
    expect(statSync(latestForecastPath(env)).mode & 0o777).toBe(0o600);
    expect(readLatestForecast(env, T + 60_000)).toEqual({ computedAt: T, report });
  });

  test("older than the maximum age, from the future, or not a report: not shown", () => {
    writeLatestForecast({ computedAt: T, report: warnReport() }, env);
    expect(readLatestForecast(env, T + LATEST_FORECAST_MAX_AGE_MS + 1)).toBeNull();
    expect(readLatestForecast(env, T - 10 * 60_000)).toBeNull();
    writeFileSync(
      latestForecastPath(env),
      JSON.stringify({ v: 1, computedAt: T, report: { schema: "x" } })
    );
    expect(readLatestForecast(env, T)).toBeNull();
    writeFileSync(latestForecastPath(env), "{");
    expect(readLatestForecast(env, T)).toBeNull();
  });

  test("a file another build wrote, or one naming no build, is not shown", () => {
    const report = warnReport();
    writeRaw(env, T, report, `${buildIdentity()}-other`);
    expect(readLatestForecast(env, T)).toBeNull();
    writeRaw(env, T, report);
    expect(readLatestForecast(env, T)).toBeNull();
    writeRaw(env, T, report, buildIdentity());
    expect(readLatestForecast(env, T)).toEqual({ computedAt: T, report });
  });

  test("the build identity starts with this claudish's version and is stable", () => {
    expect(buildIdentity().startsWith(VERSION)).toBe(true);
    expect(buildIdentity()).toBe(buildIdentity());
  });

  test("a test with no pinned accounts directory neither writes nor reads the user's file", () => {
    const bare = { NODE_ENV: "test", HOME: join(root, "home") };
    writeLatestForecast({ computedAt: T, report: warnReport() }, bare);
    expect(existsSync(join(root, "home", ".claudish"))).toBe(false);
    expect(readLatestForecast(bare, T)).toBeNull();
  });
});

describe("one background run", () => {
  test("builds and writes the forecast", async () => {
    let built = 0;
    const out = await runBackgroundForecast({
      env,
      idle: () => true,
      report: async () => {
        built++;
        return warnReport();
      },
      now: () => T,
    });
    expect(out).toBe("written");
    expect(built).toBe(1);
    expect(readLatestForecast(env, T)?.computedAt).toBe(T);
  });

  test("skips while another process's forecast is still recent", async () => {
    writeLatestForecast({ computedAt: T, report: warnReport() }, env);
    const report = async () => {
      throw new Error("must not build");
    };
    expect(
      await runBackgroundForecast({ env, idle: () => true, report, now: () => T + 60_000 })
    ).toBe("fresh");
    expect(
      await runBackgroundForecast({
        env,
        idle: () => true,
        report: async () => warnReport(),
        now: () => T + BACKGROUND_FORECAST_MS,
      })
    ).toBe("written");
  });

  test("rewrites a recent forecast another build wrote", async () => {
    writeRaw(env, T, warnReport(), "0.0.0-older");
    let built = 0;
    const out = await runBackgroundForecast({
      env,
      idle: () => true,
      report: async () => {
        built++;
        return warnReport();
      },
      now: () => T + 60_000,
    });
    expect(out).toBe("written");
    expect(built).toBe(1);
    expect(readLatestForecast(env, T + 60_000)?.computedAt).toBe(T + 60_000);
  });

  test("skips while a request of this process is in flight", async () => {
    const out = await runBackgroundForecast({
      env,
      idle: () => false,
      report: async () => {
        throw new Error("must not build");
      },
      now: () => T,
    });
    expect(out).toBe("busy");
    expect(existsSync(latestForecastPath(env))).toBe(false);
  });

  test("a failed build writes nothing and says so", async () => {
    const out = await runBackgroundForecast({
      env,
      idle: () => true,
      report: async () => {
        throw new Error("no state");
      },
      now: () => T,
    });
    expect(out).toBe("failed");
    expect(existsSync(latestForecastPath(env))).toBe(false);
  });
});

describe("the switcher's background work", () => {
  const ident: ProcessIdentity = { alive: () => true, start: (pid) => `start-${pid}` };
  const switcher = (pid: number, run: () => Promise<void>) =>
    new Switcher({
      kind: "autoswitch",
      session: `pane ${pid}`,
      execute: async () => ({ outcome: "done" }),
      state: new StateStore({
        path: join(root, "state.json"),
        lockPath: join(root, "state.lock"),
      }),
      now: () => T,
      ident,
      pid,
      timers: false,
      background: { everyMs: BACKGROUND_FORECAST_MS, run },
    });

  test("runs only in the owner, never two at once", async () => {
    let runs = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const owner = switcher(101, async () => {
      runs++;
      await gate;
    });
    const other = switcher(102, async () => {
      runs += 100;
    });
    expect(await owner.claim()).toBe(true);
    expect(await other.claim()).toBe(false);
    expect(await other.runBackground()).toBe(false);
    const first = owner.runBackground();
    expect(await owner.runBackground()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(runs).toBe(1);
    await owner.stop();
    expect(await owner.runBackground()).toBe(false);
  });
});
