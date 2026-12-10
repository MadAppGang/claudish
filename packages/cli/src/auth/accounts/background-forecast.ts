/**
 * The background forecast: the process holding the switcher lease builds the
 * Claude pool's report every {@link BACKGROUND_FORECAST_MS} and writes it to
 * `usage/latest-forecast.json`, where the auto-switch screen reads it at once
 * instead of building its own. Any process that builds the panel's report
 * fresh (the screen's on-demand update) writes it there too: the file is the
 * latest result, whoever built it. See `ai-docs/architecture/allowance.md`
 * § The background forecast.
 */

import { readFileSync, statSync } from "node:fs";
import { log } from "../../logger.js";
import { VERSION } from "../../version.js";
import { type AllowanceReport, allowanceReportSchema } from "./allowance-report-schema.js";
import { atomicWriteFileSync } from "./atomic-write.js";
import { latestForecastPath } from "./paths.js";

/** How often the lease holder builds the forecast. */
export const BACKGROUND_FORECAST_MS = 300_000;
/** A latest forecast older than this is not shown; the reader builds its own. Two missed runs. */
export const LATEST_FORECAST_MAX_AGE_MS = 2 * BACKGROUND_FORECAST_MS + 60_000;
/** The horizon of the forecast the screen and the mod's panel draw: six days. */
export const FORECAST_HORIZON_MS = 144 * 3_600_000;

const FILE_VERSION = 1;

let cachedBuildIdentity: string | undefined;

/**
 * Which build of claudish this process runs: the version, plus the entry file's size and
 * mtime so two builds of one version differ. The version alone when the entry file cannot
 * be read (a compiled binary's virtual entry). Read once per process.
 */
export function buildIdentity(): string {
  if (cachedBuildIdentity !== undefined) return cachedBuildIdentity;
  let identity = VERSION;
  try {
    const main = typeof Bun !== "undefined" ? Bun.main : process.argv[1];
    if (main) {
      const st = statSync(main);
      identity = `${VERSION}+${st.size}.${Math.trunc(st.mtimeMs)}`;
    }
  } catch {
    // The version alone.
  }
  cachedBuildIdentity = identity;
  return identity;
}

export interface LatestForecast {
  /** When the report was built, epoch ms. */
  computedAt: number;
  report: AllowanceReport;
}

/** A test with no pinned accounts directory never writes or reads the user's own file. */
function realFileInTest(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "test" && !env.CLAUDISH_ACCOUNTS_DIR;
}

/** Write `latest` atomically (0600). Never throws. */
export function writeLatestForecast(latest: LatestForecast, env: NodeJS.ProcessEnv): void {
  if (realFileInTest(env)) return;
  try {
    atomicWriteFileSync(
      latestForecastPath(env),
      `${JSON.stringify({
        v: FILE_VERSION,
        computedAt: latest.computedAt,
        build: buildIdentity(),
        report: latest.report,
      })}\n`,
      { mode: 0o600, dirMode: 0o700 }
    );
  } catch (err) {
    log(`[allowance] the latest forecast was not written: ${String(err).slice(0, 120)}`);
  }
}

/**
 * The latest forecast when this build wrote it ({@link buildIdentity}), it is at most
 * {@link LATEST_FORECAST_MAX_AGE_MS} old at `now` and its report still passes the report
 * schema; null otherwise. A file another build wrote may hold an older calculation, so the
 * caller builds its own. Never throws.
 */
export function readLatestForecast(env: NodeJS.ProcessEnv, now: number): LatestForecast | null {
  if (realFileInTest(env)) return null;
  try {
    const raw = JSON.parse(readFileSync(latestForecastPath(env), "utf8")) as {
      v?: unknown;
      computedAt?: unknown;
      build?: unknown;
      report?: unknown;
    };
    if (raw.v !== FILE_VERSION || typeof raw.computedAt !== "number") return null;
    if (raw.build !== buildIdentity()) return null;
    if (!Number.isFinite(raw.computedAt) || raw.computedAt > now + 60_000) return null;
    if (now - raw.computedAt > LATEST_FORECAST_MAX_AGE_MS) return null;
    const report = allowanceReportSchema.safeParse(raw.report);
    return report.success ? { computedAt: raw.computedAt, report: report.data } : null;
  } catch {
    return null;
  }
}

export type BackgroundOutcome = "written" | "fresh" | "busy" | "failed";

/**
 * One background run: skipped while a request of this process is in flight (`busy`; the
 * report holds the event loop for its build) or while a forecast this build wrote is
 * younger than most of a period (`fresh`); else the report is built and written.
 */
export async function runBackgroundForecast(o: {
  env: NodeJS.ProcessEnv;
  idle: () => boolean;
  report: () => Promise<AllowanceReport>;
  now?: () => number;
}): Promise<BackgroundOutcome> {
  const now = o.now ?? Date.now;
  const latest = readLatestForecast(o.env, now());
  if (latest && now() - latest.computedAt < BACKGROUND_FORECAST_MS * 0.9) return "fresh";
  if (!o.idle()) return "busy";
  try {
    const computedAt = now();
    const report = await o.report();
    writeLatestForecast({ computedAt, report }, o.env);
    return "written";
  } catch (err) {
    log(`[allowance] the background forecast failed: ${String(err).slice(0, 120)}`);
    return "failed";
  }
}

/** The background run of this process's allowance service, for a switcher to schedule. */
export function serviceBackgroundForecast(
  env: NodeJS.ProcessEnv = process.env
): () => Promise<void> {
  return async () => {
    const { getAllowanceService } = await import("./allowance-service.js");
    const service = getAllowanceService();
    await runBackgroundForecast({
      env,
      idle: () => service.idle(),
      report: () => service.report("native-anthropic", FORECAST_HORIZON_MS),
    });
  };
}
