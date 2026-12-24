/**
 * One prediction: every graph and figure the panel draws comes from the one trajectory. view-of-report
 * builds the view from `report.trajectory` (the prediction) and `report.accounts` (the readings),
 * plus the report's measurements and state that predict nothing (the clock, the length in hours of
 * the one simulation run, status, evidence, unit, burn rates, the pool's size now, blockedNow, the
 * switcher, the refused switch, and `usage`, the ledger's tokens per past hour). It never reads a
 * second simulation: `paceForecast`, the alerts' own gap runs, the slower scenario or
 * `accountsNeeded` at the report's top level. This test reads the source and names any other source.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const ALLOWED_REPORT_FIELDS = new Set([
  "trajectory",
  "accounts",
  "generatedAt",
  "horizonHours",
  "status",
  "evidence",
  "unit",
  "burn",
  "combined",
  "blockedNow",
  "switcher",
  "switchBlocked",
  "usage",
]);

/** Trajectory fields that are a second run, not the one path. */
const FORBIDDEN_TRAJECTORY_FIELDS = new Set(["slower"]);

async function source(): Promise<string> {
  const text = await Bun.file(join(import.meta.dir, "view-of-report.ts")).text();
  // Comments may name what is not read; only code counts.
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

describe("view-of-report draws from one prediction", () => {
  test("it reads only the trajectory, the accounts and the report's measurements", async () => {
    const code = await source();
    const read = new Set<string>();
    for (const m of code.matchAll(/\breport\)?\.(\w+)/gu)) read.add(m[1]!);
    for (const m of code.matchAll(/\(report as [^)]*\)\.(\w+)/gu)) read.add(m[1]!);
    const other = [...read].filter((f) => !ALLOWED_REPORT_FIELDS.has(f)).sort();
    expect(other).toEqual([]);
  });

  test("no second simulation is named anywhere in its code", async () => {
    const code = await source();
    const named = [
      "paceForecast",
      "slowerGaps",
      "slowerFactor",
      "accountsNeeded\\?\\.",
      "\\.alerts\\b",
    ].filter((p) => new RegExp(p, "u").test(code));
    expect(named).toEqual([]);
    const trajectoryReads = [...code.matchAll(/\btrajectory\??\.(\w+)/gu)].map((m) => m[1]!);
    expect(trajectoryReads.filter((f) => FORBIDDEN_TRAJECTORY_FIELDS.has(f))).toEqual([]);
  });
});
