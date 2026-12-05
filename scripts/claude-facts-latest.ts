#!/usr/bin/env bun
/**
 * The Claude Code facts check (scripts/recheck-claude-facts.ts) on npm's `latest` Claude Code:
 *
 *   bun scripts/claude-facts-latest.ts [--out <file>]
 *
 * Reads the version npm's `latest` tag names for `@anthropic-ai/claude-code` and fetches its
 * darwin package the way the boot canary on npm's latest does (`npmLatestClaudeCodePin`,
 * `installPinnedClaudeCode`), then reads that binary as data with `checkClaudeCodeFacts`: it
 * starts no process of it beyond the fetch's `--version`, calls no server and touches no login.
 *
 * Prints the version first, then each mismatch as `MISMATCH <group>: <name> (expected <text>)`.
 * Exit 1 when a mismatch is in an alerting group (`ALERTING_GROUPS`: the groups `switch claude`
 * and the account commands refuse on), 0 otherwise, `usage` mismatches alone included, and 2 when
 * the version, the package or the binary cannot be read, a fetch runs past its time limit, or the
 * `--out` file cannot be removed before the scan or written after it. `--out` also writes the
 * result as JSON (`FactsReport`), the record a nightly part's RED marker is written from; with
 * `--out`, exit 1 always comes with a written report.
 *
 * It is an advisory step of every nightly part (`LATEST_FACTS_STEP` in scripts/test-macos.ts),
 * so a red run never fails the part. Everything it fetches goes into one `mkdtemp` directory,
 * removed when it exits or a signal ends it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudeCodeFactMismatch,
  checkClaudeCodeFacts,
} from "../packages/cli/src/auth/claude-code-facts-check.js";
import { npmLatestClaudeCodePin } from "./boot-canary-latest.ts";
import { removeWhenDone } from "./run-dir.ts";
import { installPinnedClaudeCode } from "./test-macos.ts";

/**
 * The groups whose mismatch alerts: the account commands refuse on login, and `switch claude` on
 * item, locks and account. `usage` is left out: every current Claude Code already mismatches it.
 */
export const ALERTING_GROUPS: readonly ClaudeCodeFactMismatch["group"][] = [
  "login",
  "item",
  "locks",
  "account",
];

export function alertingMismatches(
  mismatches: readonly ClaudeCodeFactMismatch[]
): ClaudeCodeFactMismatch[] {
  return mismatches.filter((m) => ALERTING_GROUPS.includes(m.group));
}

/** 1 when any mismatch alerts, else 0. A read failure is 2 and never reaches this. */
export function factsExitCode(mismatches: readonly ClaudeCodeFactMismatch[]): 0 | 1 {
  return alertingMismatches(mismatches).length > 0 ? 1 : 0;
}

export function mismatchLine(m: ClaudeCodeFactMismatch): string {
  return `MISMATCH ${m.group}: ${m.name} (expected ${m.expected})`;
}

/** What `--out` writes. */
export interface FactsReport {
  version: string;
  code: 0 | 1;
  mismatches: ClaudeCodeFactMismatch[];
  /** The alerting mismatches, each as its printed line. */
  alerting: string[];
}

export function factsReport(version: string, mismatches: ClaudeCodeFactMismatch[]): FactsReport {
  return {
    version,
    code: factsExitCode(mismatches),
    mismatches,
    alerting: alertingMismatches(mismatches).map(mismatchLine),
  };
}

const PREFIX = "[claude-facts-latest]";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function unreadable(message: string): never {
  console.error(`${PREFIX} ${message}`);
  process.exit(2);
}

function readOut(argv: string[]): string | undefined {
  if (argv.length === 0) return undefined;
  if (argv.length === 2 && argv[0] === "--out" && argv[1] && !argv[1].startsWith("-"))
    return argv[1];
  unreadable("usage: claude-facts-latest.ts [--out <file>]");
}

/**
 * The exit code of a finished scan, after its report is written to `out`. A report that cannot be
 * written is exit 2, never 1: the nightly part alerts only on a written report. Its alerting lines
 * go to `say` first, so the log keeps them.
 */
export function concludeFacts(
  report: FactsReport,
  out: string | undefined,
  deps: {
    write: (path: string, text: string) => void;
    say: (line: string) => void;
    warn: (line: string) => void;
  }
): 0 | 1 | 2 {
  if (!out) return report.code;
  try {
    deps.write(out, `${JSON.stringify(report, null, 2)}\n`);
    return report.code;
  } catch (error) {
    for (const line of report.alerting) deps.say(`${PREFIX} not in a report: ${line}`);
    deps.warn(`${PREFIX} could not write the report to ${out}: ${errorText(error)}`);
    return 2;
  }
}

if (import.meta.main) {
  const out = readOut(process.argv.slice(2));
  try {
    // An earlier run's report must not be read as this run's; one that cannot be removed would be.
    if (out) rmSync(out, { force: true });
  } catch (error) {
    unreadable(`could not remove the earlier report at ${out}: ${errorText(error)}`);
  }
  try {
    const pin = npmLatestClaudeCodePin(unreadable);
    console.log(`${PREFIX} Claude Code ${pin.version} (npm latest)`);

    const runDir = mkdtempSync(join(tmpdir(), "claudish-claude-facts-latest-"));
    removeWhenDone(runDir);
    const claude = installPinnedClaudeCode(pin, runDir, unreadable);
    console.log(`${PREFIX} binary: ${claude}`);

    const mismatches = checkClaudeCodeFacts(readFileSync(claude).toString("latin1"));
    for (const m of mismatches) console.log(mismatchLine(m));
    const report = factsReport(pin.version, mismatches);
    console.log(
      mismatches.length === 0
        ? `${PREFIX} every fact matches`
        : `${PREFIX} ${mismatches.length} mismatch(es), ${report.alerting.length} in ${ALERTING_GROUPS.join(", ")}`
    );
    process.exit(
      concludeFacts(report, out, {
        write: (path, text) => writeFileSync(path, text),
        say: (line) => console.log(line),
        warn: (line) => console.error(line),
      })
    );
  } catch (error) {
    unreadable(errorText(error));
  }
}
