#!/usr/bin/env bun
/**
 * The nightly macOS test part, started by launchd on the owner's Mac every night
 * (scripts/install-weekly-macos-tests.ts installs the agent), and the release check that reads
 * the parts:
 *
 *   bun scripts/weekly-macos-tests.ts [--home <dir>] [--repo-url <url>] [--part <k>]
 *   bun scripts/weekly-macos-tests.ts --check [--home <dir>]
 *
 * Any other argument, or a flag with no value, is refused (exit 2) before anything runs. The
 * home is `--home`, else a non-empty HOME, else the account's home, and must be absolute; every
 * command runs with it as HOME.
 *
 * The weekly tier (every hermetic file the essential tier leaves out) is cut into
 * `NIGHTLY_PARTS` parts; each night runs one (`bun run test:macos --part <k>/7`): the part with
 * no result, else the one whose result is oldest (`nextPart`), so any 7 runs run every part once,
 * whatever time the Mac wakes. `--part <k>` runs part k now: the bootstrap runs the seven parts by
 * hand, one after another, never two at once.
 *
 * It works in a clone of its own, `<home>/Library/Caches/claudish-weekly-tests/repo`: cloned on
 * the first run, then `git fetch origin main` and `git reset --hard origin/main` inside that clone
 * only, so no developer checkout or worktree is ever touched. Untracked files are cleaned;
 * ignored ones (node_modules) are kept. In `<home>/Library/Logs/claudish-weekly-tests/`:
 *
 * - `<UTC date>-part<k>.log`: every command's output;
 * - `part<k>.json`: the latest result of part k (`PartResult`), green or red, with the results
 *   of the part's advisory steps (`advisory`), which never make it red;
 * - `RED-<UTC date>-part<k>.json`: written by a red run, with the date, the part, the commit,
 *   the failing tests and the log path. A later green run never deletes it: triage deletes it
 *   once the failures are filed. A red run also shows a macOS notification naming the marker.
 *   A run whose black-box probe of npm's latest Claude Code exits 1 (`factsAlertOf`) writes one
 *   too, with `"kind": "claude-code-facts"`, the version and the failed alerting checks' lines,
 *   green part or red; the part's result and `--check` do not change.
 *
 * `--check` is the release gate's half that the nightly runs feed: it exits 0 only when every
 * part has a green result dated within the last 7 days (`checkGate`), and lists each part.
 *
 * The agent runs this file from the clone, so each night runs main's own copy of it.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { LATEST_FACTS_STEP } from "./test-macos.ts";

export const REPO_URL = "https://github.com/MadAppGang/claudish.git";
const TITLE = "claudish nightly tests";

/** How many parts the weekly tier is cut into: one a night, every test once a week. */
export const NIGHTLY_PARTS = 7;

/** How old the newest green run of a part may be for the release gate. */
const GATE_DAYS = 7;
const DAY_MS = 86_400_000;

export interface WeeklyPaths {
  cacheDir: string;
  /** The dedicated clone. Nothing else is ever reset. */
  repoDir: string;
  logDir: string;
}

export function weeklyPaths(home: string): WeeklyPaths {
  const cacheDir = join(home, "Library", "Caches", "claudish-weekly-tests");
  return {
    cacheDir,
    repoDir: join(cacheDir, "repo"),
    logDir: join(home, "Library", "Logs", "claudish-weekly-tests"),
  };
}

const utcDate = (now: Date) => now.toISOString().slice(0, 10);

/** `<logDir>/<YYYY-MM-DD>-part<k>.log`, the date in UTC. */
export function logPathFor(logDir: string, now: Date, part: number): string {
  return join(logDir, `${utcDate(now)}-part${part}.log`);
}

/**
 * The part a run takes: the lowest part with no result of this part count, else the part whose
 * result is oldest (a tie takes the lowest part). It orders the results by their dates, not by
 * the day the run falls on, so a Mac that sleeps through a night, wakes late or changes time zone
 * still runs every part once in any 7 runs. A date after `now` or one that does not parse counts
 * as oldest: after the clock is set back, the parts that ran while it was ahead are run again
 * first instead of waiting for the clock to catch up. A red part is not run again sooner: its
 * RED marker goes to triage.
 */
export function nextPart(results: PartResult[], now: Date, n: number = NIGHTLY_PARTS): number {
  let oldest = 1;
  let oldestTime = Number.POSITIVE_INFINITY;
  for (let k = 1; k <= n; k++) {
    const r = results.find((x) => x.part === k && x.n === n);
    if (!r) return k;
    const t = Date.parse(r.date);
    const time = Number.isNaN(t) || t > now.getTime() ? Number.NEGATIVE_INFINITY : t;
    if (time < oldestTime) {
      oldest = k;
      oldestTime = time;
    }
  }
  return oldest;
}

export interface Command {
  name: string;
  cwd: string;
  argv: string[];
}

/**
 * The clone (when there is none yet), or the update of the existing clone to origin's main, every
 * git command inside the dedicated clone only. The installer runs the same commands.
 */
export function cloneCommands(p: {
  paths: WeeklyPaths;
  repoUrl: string;
  cloned: boolean;
}): Command[] {
  const repo = p.paths.repoDir;
  return p.cloned
    ? [
        { name: "fetch", cwd: repo, argv: ["git", "fetch", "origin", "main"] },
        { name: "reset", cwd: repo, argv: ["git", "reset", "--hard", "origin/main"] },
        // -ffd: untracked files and directories, a nested repository included; not -x, so
        // node_modules and other ignored files survive between runs.
        { name: "clean", cwd: repo, argv: ["git", "clean", "-ffd"] },
      ]
    : [
        {
          name: "clone",
          cwd: p.paths.cacheDir,
          argv: ["git", "clone", "--branch", "main", p.repoUrl, repo],
        },
      ];
}

/**
 * Whether the dedicated clone exists. A clone directory with no `.git`, left by a clone that was
 * killed, is renamed to `repo.broken-<ms>` beside it: `git clone` refuses a non-empty directory,
 * so it would fail every later run. A rename deletes nothing. A cache directory whose real path
 * is outside the home's real path (a symlink out of it) throws before anything is renamed or
 * cloned. A throw here is a red run (`runWeekly`) or a refused install.
 */
export function cloneReady(paths: WeeklyPaths, home: string, nowMs: number = Date.now()): boolean {
  const realHome = realpathSync(home);
  const insideHome = (path: string) => {
    const real = realpathSync(path);
    if (real !== realHome && !real.startsWith(`${realHome}${sep}`)) {
      throw new Error(`${path} resolves to ${real}, outside the home ${realHome}`);
    }
  };
  insideHome(paths.cacheDir);
  let present = true;
  try {
    lstatSync(paths.repoDir);
  } catch {
    present = false;
  }
  if (!present) return false;
  // The clone itself may be a symlink: git reset and git clean must never run outside the home.
  insideHome(paths.repoDir);
  if (existsSync(join(paths.repoDir, ".git"))) return true;
  renameSync(paths.repoDir, `${paths.repoDir}.broken-${nowMs}`);
  return false;
}

/**
 * `<logDir>/part<k>.advisory.json`: the advisory steps' results `test:macos --advisory-out`
 * writes, copied into `part<k>.json` as `advisory`. `readPartResults` never reads it as a part.
 */
export function advisoryPathFor(logDir: string, part: number): string {
  return join(logDir, `part${part}.advisory.json`);
}

/** The clone (first run only), its update to origin's main, the install and one part. */
export function weeklyCommands(p: {
  paths: WeeklyPaths;
  repoUrl: string;
  cloned: boolean;
  bun: string;
  part: number;
}): Command[] {
  const repo = p.paths.repoDir;
  const part = `${p.part}/${NIGHTLY_PARTS}`;
  return [
    ...cloneCommands(p),
    {
      name: "install",
      cwd: repo,
      argv: [p.bun, "--no-env-file", "install", "--frozen-lockfile"],
    },
    {
      name: `test:macos --part ${part}`,
      cwd: repo,
      argv: [
        p.bun,
        "--no-env-file",
        "run",
        "test:macos",
        "--part",
        part,
        "--advisory-out",
        advisoryPathFor(p.paths.logDir, p.part),
      ],
    },
  ];
}

/** osascript argv for a notification. The text travels as argv, never as script. */
export function notificationArgv(text: string): string[] {
  return [
    "osascript",
    "-e",
    "on run argv",
    "-e",
    "display notification (item 1 of argv) with title (item 2 of argv)",
    "-e",
    "end run",
    text,
    TITLE,
  ];
}

/**
 * Each failing test of a Bun log, once, from its `(fail) <name> [<ms>]` lines. ci-tests.ts puts
 * a `[<group>-<k>of<n>] ` label in front of each line of a group run beside others.
 */
export function failingTests(log: string): string[] {
  const names: string[] = [];
  for (const line of log.split(/\r?\n/)) {
    const m = /^(?:\[[^\]]+\] )?\(fail\) (.*)$/.exec(line);
    if (m) names.push((m[1] as string).replace(/\s*\[[\d.]+m?s\]\s*$/, ""));
  }
  return [...new Set(names)];
}

/** `part<k>.json`: the latest result of one part. */
export interface PartResult {
  part: number;
  n: number;
  /** ISO time the run started. */
  date: string;
  /** The clone's commit, or null when it could not be read. */
  commit: string | null;
  pass: boolean;
  log: string;
  /**
   * `false` on the record written before the first command runs, replaced when the run ends. A
   * run killed meanwhile (SIGTERM, a reboot) leaves it: a red part that did not finish.
   */
  finished?: false;
  /**
   * The part's advisory steps, as `test:macos --advisory-out` wrote them. A red one changes
   * neither `pass` nor the RED marker. Absent when the run wrote no advisory results.
   */
  advisory?: unknown;
}

function isPartResult(r: unknown, part: number): r is PartResult {
  if (typeof r !== "object" || r === null) return false;
  const x = r as Record<string, unknown>;
  return (
    x.part === part &&
    Number.isInteger(x.n) &&
    typeof x.date === "string" &&
    (typeof x.commit === "string" || x.commit === null) &&
    typeof x.pass === "boolean" &&
    typeof x.log === "string"
  );
}

/**
 * Every `part<k>.json` in the log directory, the name spelt as `runWeekly` writes it and its
 * `part` field equal to k. Unreadable, malformed or misnamed files are skipped.
 */
export function readPartResults(logDir: string): PartResult[] {
  if (!existsSync(logDir)) return [];
  const results: PartResult[] = [];
  for (const name of readdirSync(logDir).sort()) {
    const m = /^part([1-9]\d*)\.json$/.exec(name);
    if (!m) continue;
    try {
      const r: unknown = JSON.parse(readFileSync(join(logDir, name), "utf8"));
      if (isPartResult(r, Number(m[1]))) results.push(r);
    } catch {
      // A torn or foreign file proves nothing; the part reads as having no run.
    }
  }
  return results;
}

/**
 * The release gate's nightly half: every part 1..n has a green result no older than 7 days. A
 * missing part, a red part and an old green each fail it, and each is named.
 */
export function checkGate(
  results: PartResult[],
  now: Date,
  n: number = NIGHTLY_PARTS
): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  for (let k = 1; k <= n; k++) {
    const r = results.find((x) => x.part === k && x.n === n);
    const label = `part ${k}/${n}`;
    if (!r) {
      ok = false;
      lines.push(`${label}: no run`);
      continue;
    }
    const age = now.getTime() - Date.parse(r.date);
    const where = `${r.date} ${r.commit ?? "unknown commit"} (${r.log})`;
    if (r.finished === false) {
      ok = false;
      lines.push(`${label}: RED, the run started and did not finish, ${where}`);
    } else if (!r.pass) {
      ok = false;
      lines.push(`${label}: RED ${where}`);
    } else if (age < 0) {
      ok = false;
      lines.push(`${label}: green but dated in the future, ${where}`);
    } else if (!(age <= GATE_DAYS * DAY_MS)) {
      ok = false;
      lines.push(`${label}: green but older than ${GATE_DAYS} days, ${where}`);
    } else {
      lines.push(`${label}: green ${where}`);
    }
  }
  return { ok, lines };
}

/**
 * Runs one command with its output appended to the log; returns its exit code. The command's
 * HOME is the run's home, so a run started by hand with `--home <dir>` keeps every child there.
 */
export function execToLog(cmd: Command, logFd: number, home: string): number {
  const r = spawnSync(cmd.argv[0] as string, cmd.argv.slice(1), {
    cwd: cmd.cwd,
    env: { ...process.env, HOME: home },
    stdio: ["ignore", logFd, logFd],
  });
  if (r.error) writeSync(logFd, `could not start ${cmd.argv[0]}: ${r.error.message}\n`);
  return r.status ?? 1;
}

/** Shows a macOS notification; throws when `osascript` cannot start or exits non-zero. */
function notifyMac(argv: string[]): void {
  const r = spawnSync(argv[0] as string, argv.slice(1), {
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: 30_000,
  });
  if (r.error) throw r.error;
  if (r.status !== 0)
    throw new Error(`${argv[0]} exited ${r.status ?? r.signal}: ${r.stderr?.trim() ?? ""}`);
}

/** The clone's HEAD, or null when there is no clone or git fails. */
function gitHead(repoDir: string, home: string): string | null {
  if (!existsSync(join(repoDir, ".git"))) return null;
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Runs the steps in order and stops at the first failure. A step that exits non-zero and a
 * step whose runner throws both fail the run; neither ends it before its result is written.
 */
function runSteps(
  commands: Command[],
  exec: (cmd: Command) => number,
  say: (line: string) => void
): boolean {
  for (const cmd of commands) {
    say(`▶ ${cmd.name}: ${cmd.argv.join(" ")} (${cmd.cwd})`);
    let code: number;
    try {
      code = exec(cmd);
    } catch (e) {
      say(`FAIL ${cmd.name} threw: ${errorText(e)}`);
      return false;
    }
    if (code !== 0) {
      say(`FAIL ${cmd.name} (exit ${code})`);
      return false;
    }
    say(`PASS ${cmd.name}`);
  }
  say("PASS: every step");
  return true;
}

/**
 * The failing tests this run wrote: the bytes of the open log from `from` on. The log of one part
 * and day is appended to by every run of it that day, so `from` is its size when this run opened
 * it. It reads through `fd`, the file this run wrote to, so a log renamed or replaced meanwhile
 * changes nothing. A log that shrank below `from` is read from its start, and `logError` says so.
 * A read that fails gives no names and its error.
 */
function readFailing(fd: number, from: number): { failing: string[]; logError?: string } {
  try {
    const size = fstatSync(fd).size;
    const start = size < from ? 0 : from;
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    const failing = failingTests(buf.subarray(0, got).toString("utf8"));
    if (start === from) return { failing };
    return { failing, logError: `the log shrank during the run (${from} → ${size} bytes)` };
  } catch (e) {
    return { failing: [], logError: errorText(e) };
  }
}

/**
 * Prepares the clone and runs the part's steps. Anything that throws, the preparation included,
 * is a red run, so the result, the RED marker and the notification are still written.
 */
function runPart(p: {
  paths: WeeklyPaths;
  part: number;
  opts: { home: string; now: Date; repoUrl: string; bun: string };
  say: (line: string) => void;
  exec: (cmd: Command) => number;
}): boolean {
  try {
    mkdirSync(p.paths.cacheDir, { recursive: true });
    const cloned = cloneReady(p.paths, p.opts.home, p.opts.now.getTime());
    const commands = weeklyCommands({
      paths: p.paths,
      repoUrl: p.opts.repoUrl,
      cloned,
      bun: p.opts.bun,
      part: p.part,
    });
    p.say(
      `start ${p.opts.now.toISOString()} part ${p.part}/${NIGHTLY_PARTS} in ${p.paths.repoDir}`
    );
    return runSteps(commands, p.exec, p.say);
  } catch (e) {
    try {
      p.say(`FAIL preparing the run: ${errorText(e)}`);
    } catch {
      // The log itself failed; the result and the marker still record the red run.
    }
    return false;
  }
}

/** The advisory results a run wrote, or undefined when it wrote none or they do not parse. */
function readAdvisory(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes `part<k>.json`; returns the error text when it cannot, so the caller still reports. */
function writePartResult(logDir: string, result: PartResult): string | undefined {
  try {
    writeFileSync(join(logDir, `part${result.part}.json`), `${JSON.stringify(result, null, 2)}\n`);
    return undefined;
  } catch (e) {
    return errorText(e);
  }
}

/**
 * Writes a red run's marker and returns its path: `RED-<UTC date>-part<k>.json`, or, when an
 * earlier red run of that part and day already wrote one triage has not deleted,
 * `RED-<UTC date>-part<k>-2.json`, `-3`, and on. Each file is created exclusively, so no red run
 * ever replaces another's record.
 */
function writeRedMarker(logDir: string, now: Date, part: number, body: string): string {
  const base = `RED-${utcDate(now)}-part${part}`;
  for (let i = 1; ; i++) {
    const path = join(logDir, i === 1 ? `${base}.json` : `${base}-${i}.json`);
    try {
      writeFileSync(path, body, { flag: "wx" });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/** The facts check's entry in the advisory results, or undefined when it has none. */
function factsEntryOf(advisory: unknown): { code?: unknown; report?: unknown } | undefined {
  if (!Array.isArray(advisory)) return undefined;
  const entry: unknown = advisory.find(
    (a) =>
      typeof a === "object" && a !== null && (a as { name?: unknown }).name === LATEST_FACTS_STEP
  );
  return typeof entry === "object" && entry !== null ? entry : undefined;
}

/**
 * The alert of the black-box probe of npm's latest Claude Code (`LATEST_FACTS_STEP`): the version
 * and the failed alerting checks' lines, only when the step's report exists and its own `code` is
 * 1. The report is the evidence: the step's exit 1 alone is also the guard's (a signal, a
 * tripwire) and Bun's (a module that fails to load), so with no report it is no alert. Exit 0 and
 * exit 2 (a fetch or setup failure) are no alert.
 */
export function factsAlertOf(
  advisory: unknown
): { claudeCode: string | null; mismatches: string[] } | undefined {
  const report = factsEntryOf(advisory)?.report;
  if (typeof report !== "object" || report === null) return undefined;
  const r = report as { code?: unknown; version?: unknown; alerting?: unknown };
  if (r.code !== 1) return undefined;
  return {
    claudeCode: typeof r.version === "string" ? r.version : null,
    mismatches: Array.isArray(r.alerting)
      ? r.alerting.filter((l): l is string => typeof l === "string")
      : [],
  };
}

/** Sends one notification; a failure goes to `warn`, never up. */
function deliver(
  notify: (argv: string[]) => void,
  text: string,
  warn: (line: string) => void
): void {
  try {
    notify(notificationArgv(text));
  } catch (e) {
    warn(`could not send the notification "${text}": ${errorText(e)}`);
  }
}

/**
 * Writes the facts RED marker and its notification when the advisory results hold a facts alert.
 * The notification goes out even when the marker cannot be written, and says so; each failure
 * goes to `warn`. Neither changes the part's result, already written. An exit 1 with no readable
 * report is logged through `warn` and alerts nothing (`factsAlertOf`).
 */
export function reportFactsAlert(p: {
  logDir: string;
  now: Date;
  part: number;
  commit: string | null;
  logPath: string;
  advisory: unknown;
  notify: (argv: string[]) => void;
  warn: (line: string) => void;
}): void {
  const facts = factsAlertOf(p.advisory);
  if (!facts) {
    const entry = factsEntryOf(p.advisory);
    if (entry?.code === 1 && (typeof entry.report !== "object" || entry.report === null))
      p.warn(
        `${LATEST_FACTS_STEP} exited 1 with no readable report: recorded as unreadable, no alert`
      );
    return;
  }
  const body = {
    kind: "claude-code-facts",
    date: p.now.toISOString(),
    part: `${p.part}/${NIGHTLY_PARTS}`,
    commit: p.commit,
    ...facts,
    report: p.logPath,
  };
  let where: string;
  try {
    where = `Marker: ${writeRedMarker(p.logDir, p.now, p.part, `${JSON.stringify(body, null, 2)}\n`)}`;
  } catch (e) {
    p.warn(`could not write the facts RED marker in ${p.logDir}: ${errorText(e)}`);
    where = `The RED marker could not be written; see ${p.logPath}`;
  }
  deliver(
    p.notify,
    `Claude Code ${facts.claudeCode ?? "(unknown version)"} on npm latest breaks facts claudish relies on. ${where}`,
    p.warn
  );
}

/** Nightly runs in a row whose facts check exited 2 before one facts marker is written. */
export const FACTS_UNREADABLE_STREAK = 2;

/** The file in the log directory that counts the facts check's exit 2 runs in a row. */
export function factsStreakPathFor(logDir: string): string {
  return join(logDir, "facts-unreadable-streak.json");
}

interface FactsStreak {
  /** The run time of each exit 2 run of the streak, oldest first. */
  dates: string[];
  /** The streak's marker has been written (or tried); no further run of it writes another. */
  alerted: boolean;
}

/** The streak on disk; a missing, torn or unreadable file is no streak. Never throws. */
function readFactsStreak(path: string): FactsStreak {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const r = raw as { dates?: unknown; alerted?: unknown };
    if (
      typeof raw === "object" &&
      raw !== null &&
      Array.isArray(r.dates) &&
      r.dates.every((d) => typeof d === "string")
    )
      return { dates: r.dates as string[], alerted: r.alerted === true };
  } catch {
    // no streak
  }
  return { dates: [], alerted: false };
}

/** The scan's own lines (`[claude-facts-latest] …`) in the part's log, the last `max`. */
function factsOutputTail(logPath: string, max = 10): string[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("[claude-facts-latest]"))
      .slice(-max);
  } catch {
    return [];
  }
}

/**
 * Counts the facts check's exit 2 runs (a fetch or read failure, a timed-out step included) in a
 * row, across parts, in `factsStreakPathFor(logDir)`. An exit 0, or an exit 1 with a report,
 * ends the streak; any other outcome (no facts entry, a signal, exit 1 with no report) leaves it
 * as it is. The `FACTS_UNREADABLE_STREAK`th run in a row writes one RED marker of kind
 * `claude-code-facts-unreadable` and sends one notification; later runs of the same streak write
 * none. A state file that cannot be read counts as no streak, and one that cannot be written is
 * logged through `warn`. Nothing here changes the part's result or its exit code.
 */
export function reportFactsUnreadable(p: {
  logDir: string;
  now: Date;
  part: number;
  commit: string | null;
  logPath: string;
  advisory: unknown;
  notify: (argv: string[]) => void;
  warn: (line: string) => void;
}): void {
  const entry = factsEntryOf(p.advisory);
  if (!entry) return;
  const statePath = factsStreakPathFor(p.logDir);
  const hasReport = typeof entry.report === "object" && entry.report !== null;
  let next: FactsStreak;
  if (entry.code === 0 || (entry.code === 1 && hasReport)) next = { dates: [], alerted: false };
  else if (entry.code === 2) {
    const streak = readFactsStreak(statePath);
    next = { dates: [...streak.dates, p.now.toISOString()], alerted: streak.alerted };
  } else return;
  const alertNow = next.dates.length >= FACTS_UNREADABLE_STREAK && !next.alerted;
  if (alertNow) next.alerted = true;
  try {
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`);
  } catch (e) {
    p.warn(`could not write the facts streak file ${statePath}: ${errorText(e)}`);
    // Unrecorded, the next run cannot tell a streak from its first night: no alert from here.
    return;
  }
  if (!alertNow) return;
  const body = {
    kind: "claude-code-facts-unreadable",
    consecutive: next.dates.length,
    dates: next.dates,
    part: `${p.part}/${NIGHTLY_PARTS}`,
    commit: p.commit,
    lastOutput: factsOutputTail(p.logPath),
    report: p.logPath,
  };
  let where: string;
  try {
    where = `Marker: ${writeRedMarker(p.logDir, p.now, p.part, `${JSON.stringify(body, null, 2)}\n`)}`;
  } catch (e) {
    p.warn(`could not write the facts RED marker in ${p.logDir}: ${errorText(e)}`);
    where = `The RED marker could not be written; see ${p.logPath}`;
  }
  deliver(
    p.notify,
    `${LATEST_FACTS_STEP} could not fetch or read Claude Code on ${next.dates.length} nightly runs in a row. ${where}`,
    p.warn
  );
}

/** A warning of the nightly run: to stderr and, when it can be, appended to the part's log. */
function warnTo(logPath: string): (line: string) => void {
  return (line) => {
    console.error(`[nightly] ${line}`);
    try {
      appendFileSync(logPath, `[nightly] ${line}\n`);
    } catch {
      // stderr already has it
    }
  };
}

/** One nightly part. Returns the exit code: 0 when every step passed. */
export async function runWeekly(opts: {
  home: string;
  now: Date;
  repoUrl: string;
  bun: string;
  part?: number;
  exec?: (cmd: Command, logFd: number, home: string) => number;
  notify?: (argv: string[]) => void;
  revParse?: (repoDir: string) => string | null;
}): Promise<number> {
  const exec = opts.exec ?? execToLog;
  const notify = opts.notify ?? notifyMac;
  const revParse = opts.revParse ?? ((dir: string) => gitHead(dir, opts.home));
  const part = opts.part ?? nextPart(readPartResults(weeklyPaths(opts.home).logDir), opts.now);
  const paths = weeklyPaths(opts.home);
  // Without the log directory no result can be written at all, so this one may throw.
  mkdirSync(paths.logDir, { recursive: true });
  const logPath = logPathFor(paths.logDir, opts.now, part);
  const resultOf = (pass: boolean, commit: string | null): PartResult => ({
    part,
    n: NIGHTLY_PARTS,
    date: opts.now.toISOString(),
    commit,
    pass,
    log: logPath,
  });
  // Before any command: a run killed from here on leaves a red, unfinished result, never the
  // previous green. A failure to write it is not fatal; the final write reports its own.
  writePartResult(paths.logDir, { ...resultOf(false, null), finished: false });
  // An earlier run's advisory results must not be recorded as this run's.
  const advisoryPath = advisoryPathFor(paths.logDir, part);
  rmSync(advisoryPath, { force: true });
  let pass = false;
  let failed: { failing: string[]; logError?: string } = { failing: [] };
  let fd: number | undefined;
  try {
    // a+: appended to like any log, and read back through this descriptor for the RED marker.
    fd = openSync(logPath, "a+");
    const logFd = fd;
    const logStart = fstatSync(logFd).size;
    const say = (line: string) => writeSync(logFd, `[nightly] ${line}\n`);
    pass = runPart({ paths, part, opts, say, exec: (cmd) => exec(cmd, logFd, opts.home) });
    if (!pass) failed = readFailing(logFd, logStart);
  } catch (e) {
    // The log could not be opened or read: the run is red and the marker says why.
    pass = false;
    failed = { failing: [], logError: errorText(e) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const commit = revParse(paths.repoDir);
  const advisory = readAdvisory(advisoryPath);
  const result =
    advisory === undefined ? resultOf(pass, commit) : { ...resultOf(pass, commit), advisory };
  const resultError = writePartResult(paths.logDir, result);
  const warn = warnTo(logPath);
  // A Claude Code release that breaks the account commands' facts is reported the same night,
  // and a facts check that cannot fetch or read Claude Code on consecutive runs is reported too,
  // both after the part's own marker, which keeps the base name; neither changes the part's
  // result nor its exit code.
  const reportFacts = () => {
    const input = {
      logDir: paths.logDir,
      now: opts.now,
      part,
      commit,
      logPath,
      advisory,
      notify,
      warn,
    };
    reportFactsAlert(input);
    reportFactsUnreadable(input);
  };
  if (pass && resultError === undefined) {
    reportFacts();
    return 0;
  }
  // A green run whose result could not be written is reported too: the gate still reads the
  // unfinished record written before the commands, and only the marker says why.
  const red = {
    date: result.date,
    part: `${part}/${NIGHTLY_PARTS}`,
    commit,
    ...failed,
    ...(resultError === undefined ? {} : { resultError }),
    report: logPath,
  };
  try {
    const marker = writeRedMarker(
      paths.logDir,
      opts.now,
      part,
      `${JSON.stringify(red, null, 2)}\n`
    );
    deliver(
      notify,
      `Nightly claudish tests part ${part}/${NIGHTLY_PARTS} failed. Marker: ${marker}`,
      warn
    );
  } finally {
    reportFacts();
  }
  return 1;
}

export interface WeeklyArgs {
  home?: string;
  repoUrl?: string;
  uninstall?: boolean;
  part?: number;
  check?: boolean;
}

const VALUE_FLAGS = { "--home": "home", "--repo-url": "repoUrl" } as const;

/**
 * The scripts' flags: `--home <dir>` and `--repo-url <url>` for both; `--uninstall` where
 * `o.uninstall` allows it (the installer); `--part <k>` and `--check` where it does not (the
 * nightly run). Anything else, and a missing, empty or flag-shaped value, throws, so a misspelt
 * `--uninstall` never installs and `--home --uninstall` never reads a flag as a path.
 */
export function parseWeeklyArgs(argv: string[], o: { uninstall: boolean }): WeeklyArgs {
  const out: WeeklyArgs = o.uninstall ? { uninstall: false } : {};
  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] as string;
    const taken = takeFlag(out, arg, argv[i + 1], o.uninstall);
    if (taken === 0) {
      const usage = o.uninstall
        ? "[--uninstall] [--home <dir>] [--repo-url <url>]"
        : "[--home <dir>] [--repo-url <url>] [--part <k> | --check]";
      throw new Error(`unknown argument ${arg}; usage: ${usage}`);
    }
    i += taken;
  }
  if (out.check && out.part !== undefined) {
    throw new Error("--check and --part cannot be used together: --check reads every part");
  }
  return out;
}

/** Applies one flag to `out`; returns how many arguments it took, 0 for an unknown flag. */
function takeFlag(
  out: WeeklyArgs,
  arg: string,
  next: string | undefined,
  installer: boolean
): number {
  if (installer && arg === "--uninstall") {
    out.uninstall = true;
    return 1;
  }
  if (!installer && arg === "--check") {
    out.check = true;
    return 1;
  }
  if (!installer && arg === "--part") {
    out.part = partNumber(next);
    return 2;
  }
  if (!(arg in VALUE_FLAGS)) return 0;
  if (!next || next.startsWith("-")) throw new Error(`${arg} needs a value`);
  out[VALUE_FLAGS[arg as keyof typeof VALUE_FLAGS]] = next;
  return 2;
}

/** `--part`'s value: a whole number from 1 to NIGHTLY_PARTS. */
function partNumber(value: string | undefined): number {
  const k = Number(value);
  if (!value || !/^\d+$/.test(value) || k < 1 || k > NIGHTLY_PARTS) {
    throw new Error(`--part needs a part number from 1 to ${NIGHTLY_PARTS}`);
  }
  return k;
}

/** The account's home from the user database, which an empty or unset HOME does not change. */
function accountHome(): string {
  return homedir() || userInfo().homedir;
}

/**
 * The home the nightly run works under: `--home`, else a non-empty HOME, else the account's home.
 * A relative or empty path is refused, not resolved: the plist and every command's cwd would
 * otherwise depend on the directory the script was started from.
 */
export function resolveHome(p: {
  flag?: string;
  env?: string;
  account?: () => string;
}): string {
  const home = p.flag ?? (p.env || (p.account ?? accountHome)());
  if (!home || !isAbsolute(home)) {
    throw new Error(`the home must be an absolute path, not "${home}"`);
  }
  return home;
}

if (import.meta.main) {
  if (process.platform !== "darwin") {
    console.error(`[nightly] runs on macOS only, not ${process.platform}`);
    process.exit(1);
  }
  let args: WeeklyArgs;
  let home: string;
  try {
    args = parseWeeklyArgs(process.argv.slice(2), { uninstall: false });
    home = resolveHome({ flag: args.home, env: process.env.HOME });
  } catch (err) {
    console.error(`[nightly] ${(err as Error).message}`);
    process.exit(2);
  }
  const now = new Date();
  const { logDir } = weeklyPaths(home);
  if (args.check) {
    const verdict = checkGate(readPartResults(logDir), now);
    for (const line of verdict.lines) console.log(`[nightly] ${line}`);
    console.log(
      `[nightly] ${verdict.ok ? "PASS" : "FAIL"}: every part green within the last ${GATE_DAYS} days`
    );
    process.exit(verdict.ok ? 0 : 1);
  }
  const part = args.part ?? nextPart(readPartResults(logDir), now);
  const code = await runWeekly({
    home,
    now,
    repoUrl: args.repoUrl ?? REPO_URL,
    bun: process.execPath,
    part,
  });
  console.log(
    `[nightly] part ${part}/${NIGHTLY_PARTS} ${code === 0 ? "PASS" : "FAIL"}: ${logPathFor(logDir, now, part)}`
  );
  process.exit(code);
}
