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
 * the version, the package or the binary cannot be read. `--out` also writes the result as JSON
 * (`FactsReport`), the record a nightly part's RED marker is written from.
 *
 * It is an advisory step of every nightly part (`LATEST_FACTS_STEP` in scripts/test-macos.ts),
 * so a red run never fails the part. Everything it fetches goes into one `mkdtemp` directory,
 * removed when it exits.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClaudeCodeFactMismatch,
  checkClaudeCodeFacts,
} from "../packages/cli/src/auth/claude-code-facts-check.js";
import { npmLatestClaudeCodePin } from "./boot-canary-latest.ts";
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

if (import.meta.main) {
  const out = readOut(process.argv.slice(2));
  // An earlier run's report must not be read as this run's.
  if (out) rmSync(out, { force: true });
  try {
    const pin = npmLatestClaudeCodePin(unreadable);
    console.log(`${PREFIX} Claude Code ${pin.version} (npm latest)`);

    const runDir = mkdtempSync(join(tmpdir(), "claudish-claude-facts-latest-"));
    process.on("exit", () => rmSync(runDir, { recursive: true, force: true }));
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
    if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.code);
  } catch (error) {
    unreadable(error instanceof Error ? error.message : String(error));
  }
}
