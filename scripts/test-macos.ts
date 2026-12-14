#!/usr/bin/env bun
/**
 * The macOS test gate, run on a Mac before a release tag:
 *
 *   bun run test:macos             # the essential tier, then print a summary
 *   bun run test:macos --full      # every test, the full tier
 *   bun run test:macos --dry-run   # print what a run would fetch and run; fetch and run nothing
 *
 * The default is the essential tier (packages/cli/scripts/test-tiers.json): steps 0-2 with
 * `--tier essential`, and step 3's Antigravity HTTP client tests. A nightly part runs no step 2. The blind hook tests and the S1
 * hook loading tests are hook files outside the hooks category's essential list, so `--full` runs
 * them, and so does the last nightly part, `--part 7/7` (scripts/weekly-macos-tests.ts). Nightly part
 * `ADVISORY_PART` also boots npm's `latest` Claude Code (`LATEST_CANARY_STEP`), an advisory step:
 * a red result is reported and written to `--advisory-out <file>`, and never makes the run red.
 * Every nightly part also runs the black-box probe of npm's `latest` Claude Code: a switch through
 * claudish's code in a scratch HOME, then the real binary asked what it sees (`LATEST_FACTS_STEP`),
 * advisory the same way.
 * `--full` runs every test file, the slow and macOS-only ones no pull request runs included:
 *
 *  0. `bun run build:cli`, so the tests that start packages/cli/dist test this commit (a failed
 *     build stops the gate);
 *  1. every hermetic group, sliced (`ci-tests.ts --run idle@1/3,…,pane@1/6,…,rest@1/8,…
 *     --tier <tier>`, `GATE_RUNS`: test.yml's idle shards and pane slices, and `rest` in 8, in
 *     one call), under the Bun test.yml's `rest` job pins;
 *  2. the macos-bridge tests, `scripts/*.test.ts` and the Claude Code boot canary
 *     (scripts/boot-canary.ts: one boot per spawn shape, no credentials, no model call), under
 *     the same Bun. The canary boots the Claude Code .github/claude-code.version pins, fetched
 *     with `npm pack`. No GitHub workflow boots Claude Code: this step is the only boot check that
 *     gates;
 *  3. the blind hook tests and the Antigravity HTTP client tests, under `BLIND_BUN` (two blind
 *     tests fail on the pinned Bun because of bugs in Bun's test client);
 *  4. the S1 hook loading tests (`packages/cli/src/hooks/s1-probe/`, test.yml's hooks-loading
 *     macOS rows) under the Bun release.yml builds the binaries with (`latest`).
 *
 * The hermetic Bun is READ from test.yml's `rest` job and the release Bun from release.yml's
 * `build` job, never copied here: a gate on a different Bun than CI proves something else (pane
 * suites passed on 1.4.0 and failed 118 tests on 1.3.10). The blind Bun is the constant
 * `BLIND_BUN`, for the reason given there. Each pinned Bun comes from `bunx bun@<version>` and
 * is first on PATH for its steps. Everything a run fetches goes into one `mkdtemp` directory of
 * its own, removed when the run exits, so two runs (a `--dry-run` beside a real run included)
 * never touch each other's files. The boot canary writes to a new directory of the run's own
 * too (`canaryOutputDir`), which outlives the run so a red canary can be read.
 *
 * Every step runs under scripts/guard-real-config.ts, as `test:safe` does (a throwaway HOME, no
 * Keychain, no 1Password), with an environment built by allowlist: no provider key from the
 * developer's shell reaches it, so the credential-gated live tests skip as they do on a runner.
 * Every Bun the gate starts runs with `--no-env-file`, and every Bun a package script starts
 * below it inherits `BUN_OPTIONS=--no-env-file`, so a `.env` in a step's directory cannot put a
 * removed key back.
 * Each step is a process group of its own: SIGINT, SIGTERM or SIGHUP to the gate goes to that
 * group, and the gate stops once the step has exited.
 *
 * The pane suites run against the magmux the release ships: the gate downloads the release
 * pinned in .github/magmux.env with `gh` (signed in), checks the pinned SHA-256 and the version,
 * and puts it first on every step's PATH, where the pane suites' lookup (`findMagmuxCandidates`)
 * finds it. The Mac's own magmux is never used or changed. Anything it cannot read or verify
 * stops the gate.
 *
 * A run (not `--dry-run`) takes one machine-wide test slot (packages/cli/scripts/test-slots.ts)
 * before it fetches or builds anything, and holds it to the end; its steps carry the held-slot
 * marker, so the ci-tests.ts runs below it take none. A run that finds no free slot waits.
 *
 * Expect a long `--full` run: the hermetic step runs about half the core count of tests at once
 * (`gateTestBudget`), as a few slice processes at a time (`gateJobs`, `--jobs` to lower it), the
 * groups interleaved so the pane slices do not all run together. A red run on a loaded machine is
 * still red: rerun once the Mac is quiet.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { SLICE_LONGEST_MS } from "../packages/cli/scripts/ci-tests.ts";
import { TEST_SLOT_HELD_ENV, takeTestSlot } from "../packages/cli/scripts/test-slots.ts";
import { findMagmuxCandidates } from "../packages/cli/src/launcher/magmux-binary.ts";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "packages", "cli");
const WORKFLOW = join(ROOT, ".github", "workflows", "test.yml");
const RELEASE_WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");
const MAGMUX_ENV = join(ROOT, ".github", "magmux.env");
const PANE_LAUNCH = join(CLI, "src", "pane", "pane-launch.ts");
const CLAUDE_CODE_VERSION = join(ROOT, ".github", "claude-code.version");

/**
 * The Bun the blind hook tests run on, not the pinned one: two of them fail on 1.3.10 because of
 * bugs in Bun's test client, not in claudish, and pass 20 of 20 on 1.4.0 (reproduced on 1.3.10
 * with no claudish code in the loop): C-17, a fetch reader.cancel() that never closes the
 * connection, and X-12, a paused-then-resumed node:child_process reader that drops every byte.
 * The blind typecheck stays under the pinned Bun.
 */
export const BLIND_BUN = "1.4.0";

/**
 * How many slices the gate cuts each ci-tests.ts group into; every slice is one concurrent
 * `bun test` process.
 *
 * - `idle` runs on test.yml's Linux runners and not on its macOS ones, so without it here a
 *   weekly recovery-contract file would run in no gate a release owner starts. 3 slices, as
 *   test.yml's idle shards.
 * - `pane`: 6 slices.
 * - `rest`: 8 slices. A local essential run (2026-11-17, load about 45 on an 18-core Mac) took
 *   432 s for `rest` as one process, against 15-76 s for each pane slice; 8 slices put each near
 *   54 s, under the longest pane slice, and 3 + 6 + 8 = 17 processes still fit 18 cores.
 */
export const GATE_SLICES = { idle: 3, pane: 6, rest: 8 } as const;

/** How many concurrent `bun test` processes the hermetic step starts. */
export const GATE_SLICE_COUNT = Object.values(GATE_SLICES).reduce((a, b) => a + b, 0);

/**
 * How many tests the hermetic step runs at once: half the core count. A pane test also starts
 * magmux and a Claude Code child, so one test is more than one busy core. Twice the core count
 * (17 slices at once) left all 4 full runs of one commit red at a 1-minute load of 89 to 168 on
 * an 18-core Mac; one group at a time with 4 tests at once passed every hermetic test on a
 * 10-core Mac, at a peak load of 29.9.
 */
export function gateTestBudget(cores: number): number {
  return Math.max(1, Math.floor(cores / 2));
}

/** How many slice processes run at once (ci-tests.ts `--jobs`): a quarter of the cores. */
export function gateJobs(cores: number, slices: number = GATE_SLICE_COUNT): number {
  return Math.max(1, Math.min(slices, Math.floor(cores / 4)));
}

/**
 * The `--max-concurrency` each slice gets: the test budget shared by the processes that run
 * at once. A fixed 8 per slice let 17 slices run up to 136 tests at once on an 18-core Mac, and
 * time-bound tests failed: two 5000 ms timeouts, a 10 s timeout, a timing-ratio test and a
 * sandbox resource limit.
 */
export function sliceConcurrency(cores: number, jobs: number = gateJobs(cores)): number {
  return Math.max(1, Math.floor(gateTestBudget(cores) / jobs));
}

/**
 * The gate's `--run` list in both tiers: every slice of every group, interleaved (`idle@1/3`,
 * `pane@1/6`, `rest@1/8`, `idle@2/3`, ...), so the slices running at once mix the heavy pane
 * slices with lighter ones.
 */
export const GATE_RUNS = Array.from({ length: Math.max(...Object.values(GATE_SLICES)) }, (_, i) =>
  Object.entries(GATE_SLICES)
    .filter(([, n]) => i < n)
    .map(([group, n]) => `${group}@${i + 1}/${n}`)
)
  .flat()
  .join(",");

/** ci-tests.ts's tiers: `essential` by default, `full` with `--full`, `weekly` for a part. */
export type GateTier = "essential" | "full" | "weekly";

/** Part k of n of the weekly tier: the k-th of n slices of every hermetic group. */
export interface Part {
  k: number;
  n: number;
}

export interface GateArgs {
  dryRun: boolean;
  tier: GateTier;
  part?: Part;
  /** Where the advisory steps' results go as JSON (`advisoryResults`); the nightly part reads it. */
  advisoryOut?: string;
  /** Slice processes at once, instead of `gateJobs`. */
  jobs?: number;
}

const GATE_USAGE =
  "usage: test:macos [--full | --part <k>/<n>] [--dry-run] [--jobs <n>] [--advisory-out <file>]";

/** The gate's own flags. Anything else is refused, so a misspelt `--full` never runs less. */
export function parseGateArgs(argv: string[]): GateArgs {
  const jobsAt = argv.indexOf("--jobs");
  if (jobsAt !== -1) {
    const value = argv[jobsAt + 1] ?? "";
    if (!/^[1-9]\d*$/.test(value))
      throw new Error(`--jobs needs a whole number of 1 or more; ${GATE_USAGE}`);
    const args = parseGateArgs([...argv.slice(0, jobsAt), ...argv.slice(jobsAt + 2)]);
    return { ...args, jobs: Number(value) };
  }
  const outAt = argv.indexOf("--advisory-out");
  if (outAt === -1) return parseTierArgs(argv);
  const advisoryOut = argv[outAt + 1];
  if (!advisoryOut || advisoryOut.startsWith("-"))
    throw new Error(`--advisory-out needs a file; ${GATE_USAGE}`);
  const args = parseTierArgs([...argv.slice(0, outAt), ...argv.slice(outAt + 2)]);
  return { ...args, advisoryOut };
}

function parseTierArgs(argv: string[]): GateArgs {
  const at = argv.indexOf("--part");
  const own = at === -1 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
  const unknown = own.filter((a) => a !== "--dry-run" && a !== "--full");
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(" ")}; ${GATE_USAGE}`);
  const dryRun = own.includes("--dry-run");
  if (at === -1) return { dryRun, tier: own.includes("--full") ? "full" : "essential" };
  const m = (argv[at + 1] ?? "").match(/^(\d+)\/(\d+)$/);
  const k = Number(m?.[1]);
  const n = Number(m?.[2]);
  if (!m || k < 1 || k > n) throw new Error(`--part needs <k>/<n> with 1 <= k <= n; ${GATE_USAGE}`);
  if (own.includes("--full"))
    throw new Error(`--part and --full exclude each other; ${GATE_USAGE}`);
  return { dryRun, tier: "weekly", part: { k, n } };
}

/** A part's `--run` list: the k-th of n slices of each group. */
export function partRuns(part: Part): string {
  return Object.keys(GATE_SLICES)
    .map((group) => `${group}@${part.k}/${part.n}`)
    .join(",");
}

/** The first `bun-version:` of one job in a workflow (`latest`, `1.3.10`), or undefined. */
export function bunVersionOf(workflow: string, job: string): string | undefined {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start === -1) return undefined;
  for (const line of lines.slice(start + 1)) {
    // The next key at the jobs' indent ends the job; a comment at that indent does not.
    if (/^ {2}[^\s#]/.test(line)) break;
    const version = line.match(/^\s*bun-version:\s*("?)([^"\s#]+)\1\s*(#.*)?$/);
    if (version) return version[2];
  }
  return undefined;
}

/** The exact `bun-version: "x.y.z"` one job in test.yml pins, or undefined. */
export function bunPinOf(workflow: string, job: string): string | undefined {
  const version = bunVersionOf(workflow, job);
  return version && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
}

/** -1, 0 or 1 as `a` is older than, equal to or newer than `b` (dotted numbers). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * On every Bun the gate starts. Bun loads `.env` (and `.env.local`, `.env.<NODE_ENV>`) from its
 * working directory by default, which would put a key the allowlisted environment removed back
 * into a step. The flag reaches only the Bun it is given to: a `bun run <script>` starts a second
 * Bun that loads them again, so test steps start `bun test` directly, and a step that runs a
 * package script also gets `BUN_OPTIONS=--no-env-file` (`stepEnv`).
 */
export const NO_ENV_FILE = "--no-env-file";

const GUARD = join(ROOT, "scripts", "guard-real-config.ts");

/** How the gate starts a step: under the guard, which hands its own environment to the step. */
export function launchArgv(step: Step, guard: string = GUARD): string[] {
  return [process.execPath, NO_ENV_FILE, guard, "--", ...step.args];
}

export interface Step {
  name: string;
  cwd: string;
  args: string[];
  /** A failure here makes every later step meaningless, so the gate stops. */
  stopOnFailure?: boolean;
  /** Its result is reported (`advisoryResults`) and never makes the gate red (`gateRed`). */
  advisory?: true;
  /** A JSON file the step writes, carried into its advisory result (`advisoryResults`). */
  report?: string;
  /**
   * It depends on no earlier step, so it still runs after a `stopOnFailure` step failed
   * (`runSteps`). The gate stays red for that failure.
   */
  independent?: true;
  /**
   * A wall-clock limit: past it the step's process group is killed and the step counts as exit
   * `TIMED_OUT_CODE`, timed out (`waitWithDeadline`), and the run goes on.
   */
  deadlineMs?: number;
}

/** The exit code a step killed at its deadline counts as. */
export const TIMED_OUT_CODE = 2;

/**
 * Between SIGTERM and SIGKILL of a step's process group, at its deadline and when a signal to
 * the gate is forwarded to it. The guard restores the files it guards on SIGTERM; SIGKILL is
 * for a group that does not go.
 */
export const STEP_GRACE_MS = 10_000;

/**
 * Each step's wall-clock limit. The measured times are the slowest of 17 nightly runs on the
 * Mac that runs them, unless a line names another run.
 */
/** `build:cli`: 5 s there, 27 s on the 18-core Mac. */
export const BUILD_DEADLINE_MS = 120_000;
/**
 * What the hermetic step gets on top of its queue of slices: the start of the guard and of
 * ci-tests.ts before the first slice, and their end after the last. The slowest step and its
 * slowest slice both took 1068 s, so that is under a second; this is two minutes.
 */
export const HERMETIC_MARGIN_MS = 120_000;
/**
 * The hermetic step's limit, from its own plan. ci-tests.ts runs the step's `slices` at most
 * `jobs` at a time and starts the next when one ends, and a slice's clock starts with the slice,
 * not with the step. `jobs` at a time, each no longer than `SLICE_LONGEST_MS`, the last one ends
 * within ceil(slices / jobs) times that. So every slice can reach its own deadline and name its
 * file before the step is stopped, and a queue that is slow but moving is never stopped by the
 * step. The slowest step took 1068 s, with every slice of it started at once.
 */
export function hermeticDeadlineMs(slices: number, jobs: number): number {
  const atOnce = Math.max(1, Math.min(jobs, slices));
  return Math.ceil(slices / atOnce) * SLICE_LONGEST_MS + HERMETIC_MARGIN_MS;
}
/** The blind hook tests: 101 s. */
export const BLIND_DEADLINE_MS = 300_000;
/** S1 hook loading: 1 s. */
export const S1_DEADLINE_MS = 60_000;
/** A boot canary, the pinned Claude Code or npm's latest: 18 s on npm's latest, fetch included. */
export const CANARY_DEADLINE_MS = 300_000;
/** The macos-bridge tests: 1.6 s on the 18-core Mac. */
export const BRIDGE_DEADLINE_MS = 120_000;
/** `scripts/*.test.ts`: 32 s on the 18-core Mac. */
export const SCRIPT_TESTS_DEADLINE_MS = 600_000;
/** The Antigravity HTTP client tests: 0.5 s on the 18-core Mac. */
export const ANTIGRAVITY_DEADLINE_MS = 60_000;
/**
 * One fetch of a pinned Bun (`bunx`) or of the pinned magmux (`gh`), the limit `npm pack` of
 * the pinned Claude Code has. Both are synchronous calls, during which no signal handler of the
 * gate runs: without a limit a stalled fetch could not be stopped by a signal to the gate.
 */
export const FETCH_TIMEOUT_MS = 600_000;

/** One Bun the gate runs steps under: the version asked of bunx, and its executable. */
export interface PlannedBun {
  version: string;
  exe: string;
}

export interface StepGroup {
  bun: PlannedBun;
  steps: Step[];
}

export const CANARY_STEP = "Claude Code boot canary";

/**
 * The boot canary on npm's `latest` Claude Code (scripts/boot-canary-latest.ts), an advisory step
 * of one nightly part, `ADVISORY_PART`: it warns of a Claude Code release that breaks a spawn
 * shape before the pin moves to it, and a red result never fails the part.
 */
export const LATEST_CANARY_STEP = "Claude Code boot canary, npm latest";
export const ADVISORY_PART = 1;

/**
 * The black-box probe of npm's `latest` Claude Code (scripts/claude-facts-latest.ts), an advisory
 * step of every nightly part: claudish switches a scratch login with made-up tokens, then the
 * newest published Claude Code is run and asked which account it shows and which lock folders it
 * creates. Its binary is never read. Its exit 1 makes scripts/weekly-macos-tests.ts write a RED
 * marker for triage; it never makes the part red, so it never holds back the release gate's
 * `--check`.
 */
export const LATEST_FACTS_STEP = "Claude Code facts check, npm latest";
const FACTS_REPORT = "claude-facts-latest.json";
/**
 * The probe step's wall-clock limit: above the sum of its fetch limits (`npm view` 60 s,
 * `CLAUDE_CODE_FETCH_TIMEOUTS`) and its two Claude Code runs (60 s and 45 s), so a fetch that
 * times out still reports its own failure.
 */
export const FACTS_DEADLINE_MS = 15 * 60_000;

/** True when the plan has a step that writes boot canary output (`CANARY_STEP`, `LATEST_CANARY_STEP`). */
export function runsCanary(groups: readonly StepGroup[]): boolean {
  return groups.some((g) =>
    g.steps.some((s) => s.name === CANARY_STEP || s.name === LATEST_CANARY_STEP)
  );
}

/**
 * A boot canary output directory of this run's own, made under `root` with `mkdtemp`, so it is
 * new and empty and no other run writes there. A `dryRun` names a placeholder and makes nothing.
 */
export function canaryOutputDir(root: string, dryRun: boolean): string {
  if (dryRun) return join(root, "claudish-boot-canary-<run>");
  return mkdtempSync(join(root, "claudish-boot-canary-"));
}

/**
 * Throws when two steps of a plan share a name. `gateRed` and `advisoryResults` match results to
 * steps by name, so a second step of the same name could stand in for a failed one.
 */
export function assertUniqueStepNames(
  groups: readonly { steps: readonly { name: string }[] }[]
): void {
  const seen = new Set<string>();
  for (const { steps } of groups)
    for (const { name } of steps) {
      if (seen.has(name)) throw new Error(`two steps of the plan are named "${name}"`);
      seen.add(name);
    }
}

/**
 * Every step of one tier, grouped by the Bun it runs under; a Bun with no step in the tier is
 * left out, so it is never fetched. Pure, so `--dry-run` prints the steps a run runs, with
 * placeholders for the executables it has not fetched.
 */
export function planSteps(p: {
  root: string;
  hermetic: PlannedBun;
  blind: PlannedBun;
  release: PlannedBun;
  scriptTests: string[];
  /** The pinned Claude Code binary the boot canary boots, and where it writes what it read. */
  canary: { claude: string; out: string };
  /** Where a nightly part's `LATEST_FACTS_STEP` writes its report. */
  factsReport: string;
  tier: GateTier;
  /** A nightly part of the weekly tier; see `partSteps`. */
  part?: Part;
  /** The machine's core count; `os.availableParallelism()` unless given. */
  cores?: number;
  /** Slice processes at once; `gateJobs` unless given. */
  jobs?: number;
}): StepGroup[] {
  if (p.part) return checked(partSteps({ ...p, part: p.part }));
  const cli = join(p.root, "packages", "cli");
  const cores = p.cores ?? availableParallelism();
  const maxConcurrency = sliceConcurrency(cores);
  const jobs = p.jobs ?? gateJobs(cores);
  const full = p.tier === "full";
  const groups: StepGroup[] = [
    {
      bun: p.hermetic,
      steps: [
        {
          // Tests that start dist/ (host-pid.contract.test.ts runs `node bin/claudish.cjs`)
          // build it only when it is missing, so a Mac's dist/ from an older commit would be
          // what they test.
          name: "build:cli",
          cwd: p.root,
          args: [p.hermetic.exe, NO_ENV_FILE, "run", "build:cli"],
          stopOnFailure: true,
          deadlineMs: BUILD_DEADLINE_MS,
        },
        {
          name: `hermetic ${GATE_RUNS}`,
          cwd: cli,
          args: [
            p.hermetic.exe,
            NO_ENV_FILE,
            "scripts/ci-tests.ts",
            "--run",
            GATE_RUNS,
            "--tier",
            p.tier,
            "--jobs",
            String(jobs),
            "--",
            NO_ENV_FILE,
            `--max-concurrency=${maxConcurrency}`,
          ],
          deadlineMs: hermeticDeadlineMs(GATE_SLICE_COUNT, jobs),
        },
        {
          // The package's `test` script is `bun test`, started here directly.
          name: "macos-bridge tests",
          cwd: join(p.root, "packages", "macos-bridge"),
          args: [p.hermetic.exe, NO_ENV_FILE, "test"],
          deadlineMs: BRIDGE_DEADLINE_MS,
        },
        {
          name: "script tests",
          cwd: p.root,
          args: [p.hermetic.exe, NO_ENV_FILE, "test", ...p.scriptTests],
          deadlineMs: SCRIPT_TESTS_DEADLINE_MS,
        },
        {
          // Starts `magmux` by name: the pinned one, first on the step's PATH.
          name: CANARY_STEP,
          cwd: p.root,
          args: [
            p.hermetic.exe,
            NO_ENV_FILE,
            "scripts/boot-canary.ts",
            "--bin",
            p.canary.claude,
            "--out",
            p.canary.out,
          ],
          deadlineMs: CANARY_DEADLINE_MS,
        },
      ],
    },
    {
      bun: p.blind,
      steps: [
        ...(full
          ? [
              {
                name: "blind hook tests",
                cwd: cli,
                args: [p.blind.exe, NO_ENV_FILE, "test", "src/hooks/blind"],
                deadlineMs: BLIND_DEADLINE_MS,
              },
            ]
          : []),
        {
          name: "Antigravity HTTP client tests",
          cwd: cli,
          args: [
            p.blind.exe,
            NO_ENV_FILE,
            "test",
            "src/providers/transport/antigravity-fetch.test.ts",
          ],
          deadlineMs: ANTIGRAVITY_DEADLINE_MS,
        },
      ],
    },
    {
      bun: p.release,
      steps: full
        ? [
            {
              // test.yml's hooks-loading macOS rows: a user hook module loads from a dist bundle
              // and a compiled binary built by the Bun release.yml builds with.
              name: "S1 hook loading",
              cwd: p.root,
              args: [p.release.exe, NO_ENV_FILE, "test", "packages/cli/src/hooks/s1-probe/"],
              deadlineMs: S1_DEADLINE_MS,
            },
          ]
        : [],
    },
  ];
  return checked(groups.filter((g) => g.steps.length > 0));
}

function checked(groups: StepGroup[]): StepGroup[] {
  assertUniqueStepNames(groups);
  return groups;
}

/**
 * One nightly part: the build, then the k-th of n slices of every group on the weekly tier (the
 * files the essential tier leaves out), as three concurrent processes. The essential gate on the
 * release commit runs the rest of the full tier: the essential files, macos-bridge, the script
 * tests and the Antigravity HTTP client tests. The last part also runs the two suites only
 * `--full` runs otherwise: the blind hook tests and S1 hook loading. Part `ADVISORY_PART` also
 * runs the advisory `LATEST_CANARY_STEP`, and every part the advisory `LATEST_FACTS_STEP`.
 */
function partSteps(p: {
  root: string;
  hermetic: PlannedBun;
  blind: PlannedBun;
  release: PlannedBun;
  canary: { out: string };
  factsReport: string;
  part: Part;
  cores?: number;
  jobs?: number;
}): StepGroup[] {
  const cli = join(p.root, "packages", "cli");
  const runs = partRuns(p.part);
  const cores = p.cores ?? availableParallelism();
  // One slice of each group.
  const groupSlices = Object.keys(GATE_SLICES).length;
  const groupJobs = gateJobs(cores, groupSlices);
  const maxConcurrency = sliceConcurrency(cores, groupJobs);
  const jobs = p.jobs ?? groupJobs;
  const last = p.part.k === p.part.n;
  const groups: StepGroup[] = [
    {
      bun: p.hermetic,
      steps: [
        {
          name: "build:cli",
          cwd: p.root,
          args: [p.hermetic.exe, NO_ENV_FILE, "run", "build:cli"],
          stopOnFailure: true,
          deadlineMs: BUILD_DEADLINE_MS,
        },
        {
          name: `hermetic ${runs}`,
          cwd: cli,
          args: [
            p.hermetic.exe,
            NO_ENV_FILE,
            "scripts/ci-tests.ts",
            "--run",
            runs,
            "--tier",
            "weekly",
            "--jobs",
            String(jobs),
            "--",
            NO_ENV_FILE,
            `--max-concurrency=${maxConcurrency}`,
          ],
          deadlineMs: hermeticDeadlineMs(groupSlices, jobs),
        },
        ...(p.part.k === ADVISORY_PART
          ? [
              {
                // Starts `magmux` by name: the pinned one, first on the step's PATH.
                name: LATEST_CANARY_STEP,
                cwd: p.root,
                args: [
                  p.hermetic.exe,
                  NO_ENV_FILE,
                  "scripts/boot-canary-latest.ts",
                  "--out",
                  join(p.canary.out, "latest"),
                ],
                advisory: true as const,
                deadlineMs: CANARY_DEADLINE_MS,
              },
            ]
          : []),
        {
          name: LATEST_FACTS_STEP,
          cwd: p.root,
          args: [
            p.hermetic.exe,
            NO_ENV_FILE,
            "scripts/claude-facts-latest.ts",
            "--out",
            p.factsReport,
          ],
          advisory: true as const,
          report: p.factsReport,
          // It fetches its own Claude Code and reads no build output.
          independent: true as const,
          deadlineMs: FACTS_DEADLINE_MS,
        },
      ],
    },
    {
      bun: p.blind,
      steps: last
        ? [
            {
              name: "blind hook tests",
              cwd: cli,
              args: [p.blind.exe, NO_ENV_FILE, "test", "src/hooks/blind"],
              deadlineMs: BLIND_DEADLINE_MS,
            },
          ]
        : [],
    },
    {
      bun: p.release,
      steps: last
        ? [
            {
              name: "S1 hook loading",
              cwd: p.root,
              args: [p.release.exe, NO_ENV_FILE, "test", "packages/cli/src/hooks/s1-probe/"],
              deadlineMs: S1_DEADLINE_MS,
            },
          ]
        : [],
    },
  ];
  return groups.filter((g) => g.steps.length > 0);
}

function fail(message: string): never {
  console.error(`[test:macos] ${message}`);
  process.exit(1);
}

/** The first bytes of a file and its size in bytes; `null` when the file cannot be read. */
export type FileHead = { head: Uint8Array; size: number } | null;

/**
 * What a cached Bun executable is: a Mach-O binary, a stand-in for one (the npm `bun` package
 * ships `bin/bun.exe` as a 450-byte shell script that its postinstall overwrites with the real
 * ~60 MB binary), or no file at all.
 */
export type BinaryKind = "mach-o" | "placeholder" | "missing";

/** Below this size no Bun executable is real: the binary is tens of megabytes. */
const MIN_BUN_BINARY_BYTES = 1024 * 1024;

/** The Mach-O magic numbers: 32- and 64-bit in either byte order, and the universal (fat) header. */
const MACH_O_MAGICS = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
];

/** Classifies a cached Bun executable from its first bytes and its size, never from its output. */
export function binaryKindOf(file: FileHead): BinaryKind {
  if (file === null) return "missing";
  if (file.size < MIN_BUN_BINARY_BYTES) return "placeholder";
  const isMachO = MACH_O_MAGICS.some((magic) => magic.every((b, i) => file.head[i] === b));
  return isMachO ? "mach-o" : "placeholder";
}

/** The folder bunx installs `bun@<version>` into: `<tmpdir>/bunx-<uid>-bun@<version>`. */
export function bunxCacheDir(tmp: string, uid: number, version: string): string {
  return join(tmp, `bunx-${uid}-bun@${version}`);
}

/** The first of the cache's `bun.exe` and `bunx.exe` that is a placeholder, or `null`. */
export function bunxCachePlaceholder(
  cacheDir: string,
  readHead: (path: string) => FileHead
): string | null {
  const bin = join(cacheDir, "node_modules", "bun", "bin");
  for (const name of ["bun.exe", "bunx.exe"]) {
    const path = join(bin, name);
    if (binaryKindOf(readHead(path)) === "placeholder") return path;
  }
  return null;
}

/** What `fetchPinnedBun` runs, reads and removes, injected so its retry runs without a network. */
export interface PinnedBunIO {
  /** bunx's cache folder for this exact version (`bunxCacheDir`). */
  cacheDir: string;
  /** One `bunx bun@<version>` run that prints `Bun.version` and `process.execPath`, tab-separated. */
  runBunx: () => { status: number | null; stdout: string; stderr: string };
  readHead: (path: string) => FileHead;
  removeDir: (path: string) => void;
  log: (line: string) => void;
}

/**
 * `bun@<version>`'s executable and the version it reports. A cache holding the package's
 * placeholder (bunx exits 1 through the script, or reports the script as its executable) is
 * removed and bunx runs once more; a placeholder after that throws with the cause and the folder.
 * Any other failure throws bunx's own stderr. bunx runs at most twice.
 */
export function fetchPinnedBun(
  version: string,
  io: PinnedBunIO
): { exe: string; resolved: string } {
  const cause = `bunx's cache ${io.cacheDir} holds the bun package's placeholder bun.exe (its postinstall never ran)`;
  for (let run = 1; ; run++) {
    const r = io.runBunx();
    const [resolved = "", exe = ""] = (r.stdout.trim().split("\n").pop() ?? "").split("\t");
    const exeKind = binaryKindOf(exe ? io.readHead(exe) : null);
    const placeholder =
      bunxCachePlaceholder(io.cacheDir, io.readHead) !== null ||
      (r.status === 0 && exeKind === "placeholder");
    if (placeholder) {
      if (run >= BUNX_RUNS) {
        throw new Error(`${cause}, again after removing it and fetching bun@${version} once more`);
      }
      io.log(`[test:macos] ${cause}; removing it and fetching bun@${version} again`);
      io.removeDir(io.cacheDir);
      continue;
    }
    if (r.status !== 0 || exeKind !== "mach-o") {
      throw new Error(`could not get Bun ${version} with bunx:\n${r.stderr}`);
    }
    return { exe, resolved };
  }
}

/** The first bytes and the size of `path`, following symlinks; `null` when it cannot be read. */
function readFileHead(path: string): FileHead {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = new Uint8Array(8);
    const n = readSync(fd, head, 0, head.length, 0);
    return { head: head.subarray(0, n), size: fstatSync(fd).size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The executable of `bun@<version>`, fetched by bunx, linked as `bun` into `bun-<version>` under
 * this run's own directory.
 */
function pinnedBun(
  version: string,
  runDir: string
): { exe: string; dir: string; resolved: string } {
  let fetched: { exe: string; resolved: string };
  try {
    fetched = fetchPinnedBun(version, {
      cacheDir: bunxCacheDir(tmpdir(), process.getuid?.() ?? 0, version),
      runBunx: () => {
        const r = spawnSync(
          "bunx",
          [
            `bun@${version}`,
            NO_ENV_FILE,
            "-e",
            'console.log(Bun.version + "\\t" + process.execPath)',
          ],
          {
            cwd: runDir,
            encoding: "utf8",
            env: { ...process.env },
            timeout: FETCH_TIMEOUT_MS,
            killSignal: "SIGKILL",
          }
        );
        return {
          status: r.status,
          stdout: r.stdout ?? "",
          stderr: r.error ? `${r.error.message}\n${r.stderr ?? ""}` : (r.stderr ?? ""),
        };
      },
      readHead: readFileHead,
      removeDir: (path) => rmSync(path, { recursive: true, force: true }),
      log: (line) => console.error(line),
    });
  } catch (e) {
    fail((e as Error).message);
  }
  const { exe, resolved } = fetched;
  if (/^\d+\.\d+\.\d+$/.test(version) && resolved !== version) {
    fail(`bunx bun@${version} ran Bun ${resolved}`);
  }
  const dir = join(runDir, `bun-${version}`);
  mkdirSync(dir);
  symlinkSync(exe, join(dir, "bun"));
  return { exe, dir, resolved };
}

/** The magmux release .github/magmux.env pins, for one darwin arch. */
export interface MagmuxPin {
  tag: string;
  version: string;
  asset: string;
  sha256: string;
}

/**
 * The pinned magmux, read the way release.yml reads it, failing closed: a value that cannot be
 * read, a release off the 0.x line or one below `MIN_MAGMUX_VERSION` throws, never passes.
 */
export function parseMagmuxPin(
  magmuxEnv: string,
  paneLaunch: string,
  arch: "arm64" | "amd64"
): MagmuxPin {
  const min = paneLaunch.match(/^export const MIN_MAGMUX_VERSION = "(\d+\.\d+\.\d+)";$/m)?.[1];
  if (!min) throw new Error('no MIN_MAGMUX_VERSION = "x.y.z" in pane-launch.ts');
  const tag = magmuxEnv.match(/^MAGMUX_TAG=(v\d+\.\d+\.\d+)$/m)?.[1];
  if (!tag) throw new Error("no MAGMUX_TAG=v<x.y.z> in .github/magmux.env");
  const key = `MAGMUX_SHA256_darwin_${arch}`;
  const sha256 = magmuxEnv.match(new RegExp(`^${key}=([0-9a-f]{64})$`, "m"))?.[1];
  if (!sha256) throw new Error(`no 64-hex-digit ${key} in .github/magmux.env`);
  const version = tag.slice(1);
  if (!/^0\./.test(version)) throw new Error(`pinned magmux ${tag} is not a 0.x release`);
  if (compareVersions(version, min) < 0) {
    throw new Error(`pinned magmux ${tag} is older than MIN_MAGMUX_VERSION ${min}`);
  }
  return { tag, version, asset: `magmux_darwin_${arch}.tar.gz`, sha256 };
}

/** Throws unless `file`'s SHA-256 is `want`: the PINNED sum, never the release's checksums.txt. */
export function verifySha256(file: string, want: string): void {
  const have = new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
  if (have !== want) {
    throw new Error(`sha256 of ${file} is ${have}; .github/magmux.env pins ${want}`);
  }
}

export function magmuxPinOfThisMac(): MagmuxPin {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : undefined;
  if (!arch) fail(`no magmux darwin asset for arch ${process.arch}`);
  try {
    return parseMagmuxPin(
      readFileSync(MAGMUX_ENV, "utf8"),
      readFileSync(PANE_LAUNCH, "utf8"),
      arch
    );
  } catch (err) {
    fail((err as Error).message);
  }
}

/**
 * Installs the pinned magmux into `magmux/` under this run's directory: `gh release download`
 * of the pinned tag's asset, the pinned SHA-256, untar, and `--version` must print the pinned
 * version. The
 * directory goes first on every step's PATH. The Mac's own magmux (Homebrew) is never used
 * or changed. Needs `gh` signed in.
 */
export function installPinnedMagmux(pin: MagmuxPin, runDir: string): string {
  const download = join(runDir, "magmux-download");
  const binDir = join(runDir, "magmux");
  mkdirSync(download);
  mkdirSync(binDir);
  const gh = spawnSync(
    "gh",
    [
      "release",
      "download",
      pin.tag,
      "--repo",
      "MadAppGang/magmux",
      "--pattern",
      pin.asset,
      "--dir",
      download,
    ],
    {
      cwd: runDir,
      encoding: "utf8",
      env: { ...process.env },
      timeout: FETCH_TIMEOUT_MS,
      killSignal: "SIGKILL",
    }
  );
  if (gh.status !== 0) {
    fail(
      `gh release download ${pin.tag} ${pin.asset} from MadAppGang/magmux failed (is gh signed in? gh auth login):\n${gh.error?.message ?? gh.stderr ?? ""}`
    );
  }
  const archive = join(download, pin.asset);
  try {
    verifySha256(archive, pin.sha256);
  } catch (err) {
    fail((err as Error).message);
  }
  const tar = spawnSync("tar", ["xzf", archive, "-C", binDir], {
    encoding: "utf8",
    env: { ...process.env },
  });
  const exe = join(binDir, "magmux");
  if (tar.status !== 0 || !existsSync(exe)) {
    fail(`could not unpack magmux from ${archive}:\n${tar.stderr ?? ""}`);
  }
  chmodSync(exe, 0o755);
  const version = spawnSync(exe, ["--version"], { encoding: "utf8", env: { ...process.env } });
  const have = version.stdout?.match(/(\d+\.\d+\.\d+)/)?.[1];
  if (version.status !== 0 || have !== pin.version) {
    fail(
      `${exe} --version printed ${JSON.stringify(version.stdout?.trim() ?? "")}, not ${pin.tag}`
    );
  }
  // The pane suites take the first candidate (bundled, npm package, then PATH); with the pinned
  // directory first on PATH that must be it, or they would test another magmux.
  const first = findMagmuxCandidates({ PATH: `${binDir}:${process.env.PATH ?? ""}` }).paths[0];
  if (first !== exe) {
    fail(`the pane suites would use ${first}, not the pinned ${exe}: remove ${first}`);
  }
  return binDir;
}

/** The Claude Code release .github/claude-code.version pins, as its package for one darwin arch. */
export interface ClaudeCodePin {
  version: string;
  pkg: string;
}

/** Fails closed: a file that is not exactly one `x.y.z` line throws. */
export function parseClaudeCodePin(versionFile: string, arch: "arm64" | "x64"): ClaudeCodePin {
  const version = versionFile.trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("no x.y.z version in .github/claude-code.version");
  }
  return { version, pkg: `@anthropic-ai/claude-code-darwin-${arch}` };
}

export function claudeCodePinOfThisMac(): ClaudeCodePin {
  if (process.arch !== "arm64" && process.arch !== "x64") {
    fail(`no Claude Code darwin package for arch ${process.arch}`);
  }
  try {
    return parseClaudeCodePin(readFileSync(CLAUDE_CODE_VERSION, "utf8"), process.arch);
  } catch (err) {
    fail((err as Error).message);
  }
}

/** The version `claude --version` printed: its whole first token, so `2.1.296-beta.1` is not `2.1.296`. */
export function reportedClaudeCodeVersion(stdout: string): string {
  return stdout.trim().split(/\s+/)[0] ?? "";
}

/** How long `installPinnedClaudeCode` lets `npm pack` and the fetched binary's `--version` run. */
export interface ClaudeCodeFetchTimeouts {
  packMs: number;
  versionMs: number;
}

export const CLAUDE_CODE_FETCH_TIMEOUTS: ClaudeCodeFetchTimeouts = {
  packMs: 600_000,
  versionMs: 30_000,
};

/**
 * Fetches the pinned Claude Code into `claude-code/` under this run's directory: `npm pack` of
 * the per-platform package (the binary alone, never the installer, never signed in), untar, and
 * `--version` must print the pinned version.
 * The Mac's own Claude Code is never used or changed. Returns the binary's path. A failure,
 * a fetch or `--version` past its limit in `timeouts` included, goes to `onFail`, which exits 1
 * unless the caller gives its own.
 */
export function installPinnedClaudeCode(
  pin: ClaudeCodePin,
  runDir: string,
  onFail: (message: string) => never = fail,
  timeouts: ClaudeCodeFetchTimeouts = CLAUDE_CODE_FETCH_TIMEOUTS
): string {
  const fail = onFail;
  const dir = join(runDir, "claude-code");
  mkdirSync(dir);
  const spec = `${pin.pkg}@${pin.version}`;
  const pack = spawnSync("npm", ["pack", spec, "--silent"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env },
    timeout: timeouts.packMs,
    killSignal: "SIGKILL",
  });
  const archive = pack.stdout?.trim().split("\n").pop() ?? "";
  if (pack.status !== 0 || !archive.endsWith(".tgz") || !existsSync(join(dir, archive))) {
    fail(`npm pack ${spec} failed:\n${pack.error?.message ?? pack.stderr ?? ""}`);
  }
  const tar = spawnSync("tar", ["xzf", join(dir, archive), "-C", dir], {
    encoding: "utf8",
    env: { ...process.env },
  });
  const exe = join(dir, "package", "claude");
  if (tar.status !== 0 || !existsSync(exe)) {
    fail(`could not unpack ${exe} from ${spec}:\n${tar.stderr ?? ""}`);
  }
  chmodSync(exe, 0o755);
  const version = spawnSync(exe, ["--version"], {
    encoding: "utf8",
    env: { ...process.env },
    timeout: timeouts.versionMs,
    killSignal: "SIGKILL",
  });
  if (version.error) fail(`${exe} --version failed: ${version.error.message}`);
  if (version.status !== 0 || reportedClaudeCodeVersion(version.stdout ?? "") !== pin.version) {
    fail(
      `${exe} --version printed ${JSON.stringify(version.stdout?.trim() ?? "")}, not ${pin.version}`
    );
  }
  return exe;
}

/** True when the step's Bun runs a package script (`bun --no-env-file run build:cli`). */
export function runsPackageScript(step: Pick<Step, "args">): boolean {
  return step.args.slice(1).find((arg) => !arg.startsWith("-")) === "run";
}

/**
 * The environment a step starts with, built by allowlist.
 *
 * A package script's Buns (`bun run build:cli` → `bun run build` → `bun build`) get no
 * `--no-env-file` from the step's argv, so such a step also gets `BUN_OPTIONS=--no-env-file`:
 * Bun prepends it to its own argv, and every Bun below inherits it. A test step does not: it
 * starts `bun test` directly, and its tests decide their children's environment. One of them
 * (meta-muse-code.test.ts T2) asserts that a child Bun loads the `.env` the test wrote, which
 * an inherited `BUN_OPTIONS` would turn red here and leave green on CI.
 */
export function stepEnv(
  step: Pick<Step, "args">,
  binDir: string,
  magmuxDir: string
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: `${binDir}:${magmuxDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    USER: process.env.USER ?? "test",
    LOGNAME: process.env.LOGNAME ?? process.env.USER ?? "test",
    HOME: process.env.HOME ?? tmpdir(),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    SHELL: process.env.SHELL ?? "/bin/zsh",
    TERM: process.env.TERM ?? "xterm-256color",
    CLAUDISH_SKIP_LIVE_E2E: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    // The gate holds one machine-wide test slot for its whole run; its ci-tests.ts take none.
    [TEST_SLOT_HELD_ENV]: "1",
  };
  if (runsPackageScript(step)) env.BUN_OPTIONS = NO_ENV_FILE;
  return env;
}

/**
 * How a step's process ended: an exit code, or the signal that ended it. `timedOut` marks a step
 * killed at its deadline (`waitWithDeadline`), which counts as `TIMED_OUT_CODE` and no signal.
 */
export interface StepResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut?: true;
  /**
   * A signal reached the gate itself while the step ran; the run ends after it. `code`, `signal`
   * and `timedOut` stay the step's own.
   */
  interrupted?: true;
}

export interface RunningStep {
  exited: Promise<StepResult>;
  /** Sends `sig` to the step's whole process group: the guard, every Bun under it, their children. */
  signal(sig: NodeJS.Signals): void;
  /** Some process of the step's group is still there, the leader's children after it exited too. */
  groupAlive(): boolean;
}

/**
 * Starts `argv` as the leader of a process group of its own (`detached`), so a signal the gate
 * forwards reaches every process of the step and not only the first. The terminal's Ctrl-C goes
 * to the gate alone, which forwards it. Stdin is closed: no step reads it.
 */
export function startStep(
  argv: string[],
  opts: { cwd: string; env: Record<string, string> }
): RunningStep {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error("startStep: empty argv");
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "inherit", "inherit"],
    detached: true,
  });
  const exited = new Promise<StepResult>((resolve) => {
    child.on("error", (err) => {
      console.error(`[test:macos] could not start ${cmd}: ${err.message}`);
      resolve({ code: 127, signal: null });
    });
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    exited,
    signal(sig) {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* the group has already exited */
      }
    },
    groupAlive() {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        // EPERM: a member is there, owned by someone else; ESRCH: the group is gone.
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  };
}

/**
 * Waits for a step, killing its process group at `deadlineMs`: SIGTERM, then SIGKILL after
 * `graceMs`. A step killed that way counts as `TIMED_OUT_CODE`, timed out, with no signal, so
 * `runSteps` goes on to the next step instead of ending the run.
 */
export async function waitWithDeadline(
  step: RunningStep,
  deadlineMs: number,
  graceMs = STEP_GRACE_MS
): Promise<StepResult> {
  let timedOut = false;
  let kill: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    step.signal("SIGTERM");
    kill = setTimeout(() => step.signal("SIGKILL"), graceMs);
  }, deadlineMs);
  const result = await step.exited;
  clearTimeout(timer);
  clearTimeout(kill);
  if (!timedOut) return result;
  // The leader has exited; whatever of its group is left goes too.
  step.signal("SIGKILL");
  return { code: TIMED_OUT_CODE, signal: null, timedOut: true };
}

/**
 * Sends the gate's own signal on to the running step's process group, and SIGKILL after
 * `graceMs` when the group is still there, so a step that ignores the signal cannot keep the
 * gate, and whoever waits for it, from ending.
 */
export function forwardSignal(
  running: RunningStep,
  sig: NodeJS.Signals,
  graceMs = STEP_GRACE_MS
): void {
  running.signal(sig);
  const kill = setTimeout(() => {
    if (running.groupAlive()) running.signal("SIGKILL");
  }, graceMs);
  kill.unref();
}

/** How long a step's surviving processes get between SIGTERM and SIGKILL (`stopSurvivors`). */
export const SURVIVOR_GRACE_MS = 2_000;
/**
 * The same grace after a signal to the gate. What is left of a hermetic step's group can then be
 * the slice runner (the guard above it killed, or gone first), which kills its slices' process
 * groups `SLICE_INTERRUPT_GRACE_MS` (5 s) after the signal: a SIGKILL sooner than that would
 * take away the process that stops them. Seven seconds.
 */
export const INTERRUPT_SURVIVOR_GRACE_MS = 7_000;

/** The grace `finishStep` stops a step's survivors with: longer once the gate was signalled. */
export function survivorGraceMs(interrupted: boolean): number {
  return interrupted ? INTERRUPT_SURVIVOR_GRACE_MS : SURVIVOR_GRACE_MS;
}

/** How many times `fetchPinnedBun` runs bunx at most for one Bun. */
const BUNX_RUNS = 2;

/**
 * The longest a run of `groups` can take once it holds its test slot, summed from the plan
 * itself: the fetches before the first step (magmux once; each Bun of the plan, bunx at most
 * `BUNX_RUNS` times; the pinned Claude Code when the plan boots it), then for every step its
 * deadline, the grace between SIGTERM and SIGKILL (`STEP_GRACE_MS`) and the bounded stop of what
 * its group left (`stopSurvivors`, twice `SURVIVOR_GRACE_MS`). The wait for a test slot has no
 * limit and is not in it, and neither are the local commands of under a second (`tar`, a
 * `--version`).
 */
export function planLimitMs(groups: readonly StepGroup[]): number {
  const steps = groups.flatMap((g) => g.steps);
  const buns = new Set(groups.map((g) => g.bun.version)).size;
  const fetchMs =
    FETCH_TIMEOUT_MS +
    buns * BUNX_RUNS * FETCH_TIMEOUT_MS +
    (steps.some((s) => s.name === CANARY_STEP)
      ? CLAUDE_CODE_FETCH_TIMEOUTS.packMs + CLAUDE_CODE_FETCH_TIMEOUTS.versionMs
      : 0);
  const stepsMs = steps.reduce(
    (sum, s) =>
      sum + (s.deadlineMs ?? Number.POSITIVE_INFINITY) + STEP_GRACE_MS + 2 * SURVIVOR_GRACE_MS,
    0
  );
  return fetchMs + stepsMs;
}

/**
 * Stops what is left of a step's process group after its leader exited: SIGTERM, then SIGKILL
 * once `graceMs` has passed with the group still there, then up to `graceMs` more for it to go.
 * Returns whether the group is gone. Bounded: it never waits longer than twice `graceMs`.
 */
export async function stopSurvivors(
  step: RunningStep,
  graceMs = SURVIVOR_GRACE_MS,
  pollMs = 25
): Promise<boolean> {
  const goneWithin = async (ms: number) => {
    const until = Date.now() + ms;
    while (step.groupAlive()) {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return true;
  };
  if (!step.groupAlive()) return true;
  step.signal("SIGTERM");
  if (await goneWithin(graceMs)) return true;
  step.signal("SIGKILL");
  return goneWithin(graceMs);
}

/**
 * Waits for a started step, under its deadline when it has one. A step that ended at its
 * deadline, and an advisory step that ended by a signal, can leave processes of its group
 * running (a killed guard's scan, an `npm pack`, a slice's test process), and the run goes on
 * past it: they are stopped (`stopSurvivors`) before this returns, so the next step never
 * starts beside them. So are those of a step whose leader exited after a signal to the gate
 * (`interrupted()`): the gate exits next, and a process that ignored the forwarded signal
 * would outlive it; they get `INTERRUPT_SURVIVOR_GRACE_MS` unless `cleanupGraceMs` is given.
 * A required step killed at its deadline also prints a `(fail)` line
 * naming it, the form the nightly runner collects failing tests in, so a part that is red for
 * that alone still names what failed. When the gate itself was signalled (`interrupted()`),
 * the step's own result is kept and marked `interrupted`.
 */
export async function finishStep(
  step: { name?: string; advisory?: true; deadlineMs?: number },
  running: RunningStep,
  opts: {
    interrupted: () => NodeJS.Signals | null;
    deadlineGraceMs?: number;
    cleanupGraceMs?: number;
  }
): Promise<StepResult> {
  const result = step.deadlineMs
    ? await waitWithDeadline(running, step.deadlineMs, opts.deadlineGraceMs)
    : await running.exited;
  if (result.timedOut && !step.advisory && step.name !== undefined)
    console.log(
      `[test:macos] (fail) ${step.name}: timed out after ${(step.deadlineMs ?? 0) / 1000} s, killed`
    );
  if (result.timedOut || (step.advisory && result.signal) || opts.interrupted()) {
    const graceMs = opts.cleanupGraceMs ?? survivorGraceMs(opts.interrupted() !== null);
    if (!(await stopSurvivors(running, graceMs)))
      console.error("[test:macos] processes of the step outlived SIGKILL");
  }
  return opts.interrupted() ? { ...result, interrupted: true } : result;
}

/** The exit code a step counts as: its own, or 128 + the number of the signal that ended it. */
function codeOf(result: StepResult): number {
  if (result.signal) return 128 + (osConstants.signals[result.signal] ?? 0);
  return result.code ?? 1;
}

type Ran = {
  name: string;
  code: number;
  timedOut?: true;
  signal?: NodeJS.Signals;
  interrupted?: true;
};

/** A step's record: its counted exit code, and only the marks its result carries. */
function ranOf(name: string, result: StepResult): Ran {
  const ran: Ran = { name, code: codeOf(result) };
  if (result.timedOut) ran.timedOut = true;
  if (result.signal) ran.signal = result.signal;
  if (result.interrupted) ran.interrupted = true;
  return ran;
}

/**
 * Runs the steps in order. A signal to the gate (`interrupted`) ends the run, and so does a
 * signal that ends a required step's process: every later step would be red for the same reason
 * or tell nothing. A signal that ends an advisory step's own process is recorded in its result,
 * and the run goes on, so the required steps after it still decide the gate. A failed
 * `stopOnFailure` step skips every later step but an `independent` one.
 */
export async function runSteps<
  S extends { name: string; stopOnFailure?: boolean; independent?: true; advisory?: true },
>(steps: readonly S[], run: (step: S) => Promise<StepResult>): Promise<Ran[]> {
  const results: Ran[] = [];
  let stopped = false;
  for (const step of steps) {
    if (stopped && !step.independent) continue;
    const result = await run(step);
    const ran = ranOf(step.name, result);
    const code = ran.code;
    results.push(ran);
    if (result.interrupted || (result.signal && !step.advisory)) break;
    if (code !== 0 && step.stopOnFailure) stopped = true;
  }
  return results;
}

type Planned = { name: string; advisory?: true; report?: string };

/** Red when a step did not run, or a step that is not advisory ended non-zero. */
export function gateRed(steps: readonly Planned[], results: readonly Ran[]): boolean {
  const codes = new Map(results.map((r) => [r.name, r.code] as const));
  return steps.some((s) => {
    const code = codes.get(s.name);
    return code === undefined || (code !== 0 && !s.advisory);
  });
}

/** A step's JSON report, or undefined when it wrote none or it does not parse. */
function readJsonReport(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** One advisory step's result, as `--advisory-out` writes it. */
export interface AdvisoryResult {
  name: string;
  pass: boolean;
  code: number;
  /** Killed at its deadline (`waitWithDeadline`). */
  timedOut?: true;
  /** The signal that ended the step's own process; `code` is 128 + its number. */
  signal?: NodeJS.Signals;
  /** A signal reached the gate while the step ran; `code` and `signal` are still the step's. */
  interrupted?: true;
  report?: unknown;
  /** The step names a report and it is missing or does not parse. */
  reportUnreadable?: true;
}

/**
 * The result of every advisory step that ran, as `--advisory-out` writes it, with the step's
 * `report` when it has one that reads, and `reportUnreadable` when it names one that does not.
 */
export function advisoryResults(
  steps: readonly Planned[],
  results: readonly Ran[],
  readReport: (path: string) => unknown = readJsonReport
): AdvisoryResult[] {
  return results.flatMap((r) => {
    const step = steps.find((s) => s.name === r.name);
    if (!step?.advisory) return [];
    const result: AdvisoryResult = { name: r.name, pass: r.code === 0, code: r.code };
    if (r.timedOut) result.timedOut = true;
    if (r.signal) result.signal = r.signal;
    if (r.interrupted) result.interrupted = true;
    if (!step.report) return [result];
    const report = readReport(step.report);
    if (report === undefined) result.reportUnreadable = true;
    else result.report = report;
    return [result];
  });
}

/**
 * Writes the advisory results to `--advisory-out`. A failure is logged through `warn` and never
 * thrown: the advisory results never change the gate's exit code.
 */
export function writeAdvisoryOut(
  path: string,
  results: unknown,
  warn: (line: string) => void = (line) => console.error(line)
): void {
  try {
    writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
  } catch (err) {
    warn(`[test:macos] could not write the advisory results to ${path}: ${(err as Error).message}`);
  }
}

if (import.meta.main) {
  let args: GateArgs;
  try {
    args = parseGateArgs(process.argv.slice(2));
  } catch (err) {
    fail((err as Error).message);
  }
  const { dryRun, tier, part, jobs } = args;
  if (process.platform !== "darwin") fail(`runs on macOS only, not ${process.platform}`);

  const workflow = readFileSync(WORKFLOW, "utf8");
  const hermeticPin = bunPinOf(workflow, "rest");
  if (!hermeticPin) fail(`no bun-version pin for the rest job in ${WORKFLOW}`);
  const blindPin = BLIND_BUN;
  // The Bun the release binaries are built with (`latest`), as test.yml's hooks-loading uses.
  const releaseBunVersion = bunVersionOf(readFileSync(RELEASE_WORKFLOW, "utf8"), "build");
  if (!releaseBunVersion) fail(`no bun-version in the build job of ${RELEASE_WORKFLOW}`);
  const scriptTests = [...new Bun.Glob("scripts/*.test.ts").scanSync({ cwd: ROOT })]
    .sort()
    .map((f) => `./${f}`);
  const planFor = (
    exeOf: (version: string) => string,
    claude = "",
    canaryOut = "",
    factsReport = ""
  ) =>
    planSteps({
      root: ROOT,
      hermetic: { version: hermeticPin, exe: exeOf(hermeticPin) },
      blind: { version: blindPin, exe: exeOf(blindPin) },
      release: { version: releaseBunVersion, exe: exeOf(releaseBunVersion) },
      scriptTests,
      canary: { claude, out: canaryOut },
      factsReport,
      tier,
      part,
      jobs,
    });
  // Only the Buns this tier runs a step under are fetched, and Claude Code only for the canary.
  const unfetched = planFor(() => "");
  const versions = [...new Set(unfetched.map((g) => g.bun.version))];
  const bootsClaudeCode = unfetched.some((g) => g.steps.some((s) => s.name === CANARY_STEP));
  const magmuxPin = magmuxPinOfThisMac();
  const claudePin = bootsClaudeCode ? claudeCodePinOfThisMac() : undefined;

  if (dryRun) {
    // Fetches nothing: the executables are placeholders for what a run would fetch.
    for (const version of versions)
      console.log(`[test:macos] would fetch bun@${version} with bunx into a new temp directory`);
    console.log(
      `[test:macos] would download magmux ${magmuxPin.tag} (${magmuxPin.asset}, sha256 ${magmuxPin.sha256}) with gh into a new temp directory, first on PATH`
    );
    if (claudePin)
      console.log(
        `[test:macos] would fetch Claude Code ${claudePin.version} (${claudePin.pkg}) with npm pack into a new temp directory`
      );
    console.log(`[test:macos] tier ${tier}`);
    const plan = planFor(
      (version) => `<bun@${version}>`,
      claudePin ? `<claude@${claudePin.version}>` : "",
      canaryOutputDir(tmpdir(), true),
      join(tmpdir(), "claudish-test-macos-<run>", FACTS_REPORT)
    );
    for (const { steps } of plan)
      for (const s of steps) {
        const env = runsPackageScript(s) ? `BUN_OPTIONS=${NO_ENV_FILE} ` : "";
        const how = s.advisory ? "would run advisory" : "would run";
        const limit = s.deadlineMs ? `, deadline ${s.deadlineMs / 1000} s` : "";
        console.log(`[test:macos] ${how} (${s.cwd}${limit}): ${env}${s.args.join(" ")}`);
      }
    console.log(
      `[test:macos] every fetch and step at its limit, the run ends within ${planLimitMs(plan) / 1000} s of taking its test slot`
    );
    process.exit(0);
  }

  // One machine-wide test slot for the whole gate, taken before anything builds or tests; a run
  // that finds none free waits for one. Every step inherits the held-slot marker (`stepEnv`).
  try {
    await takeTestSlot();
  } catch (err) {
    fail((err as Error).message);
  }

  // Everything this run fetches lives under one directory of its own, removed when it exits.
  const runDir = mkdtempSync(join(tmpdir(), "claudish-test-macos-"));
  process.on("exit", () => rmSync(runDir, { recursive: true, force: true }));

  // A signal to the gate goes to the running step's process group; the gate waits for that
  // step to exit (the guard restores what it guards), stops what is left of the group
  // (`finishStep`), then stops with no further step. A group any of which is still there
  // `STEP_GRACE_MS` later is killed. Between steps the gate exits at once.
  let interrupted: NodeJS.Signals | null = null;
  let running: RunningStep | null = null;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      interrupted ??= sig;
      if (running) forwardSignal(running, sig);
      else process.exit(128 + (osConstants.signals[sig] ?? 0));
    });
  }

  const magmuxDir = installPinnedMagmux(magmuxPin, runDir);
  const buns = new Map(versions.map((v) => [v, pinnedBun(v, runDir)] as const));
  const claude = claudePin ? installPinnedClaudeCode(claudePin, runDir) : "";
  // What the canary reads (one screen per spawn shape, results.json) goes to a new directory of
  // this run's own, made only when the plan has a canary step. It outlives the run directory, so
  // a red canary can be read after the gate exits; old ones are left to macOS's $TMPDIR purge.
  const canaryOut = runsCanary(unfetched) ? canaryOutputDir(tmpdir(), false) : "";
  // Read back into the advisory results before the run directory is removed at exit.
  const groups = planFor(
    (version) => buns.get(version)?.exe ?? "",
    claude,
    canaryOut,
    join(runDir, FACTS_REPORT)
  );
  const binDirOf = new Map([...buns].map(([v, bun]) => [v, bun.dir] as const));

  console.log(`[test:macos] tier ${tier}`);
  console.log(`[test:macos] magmux ${magmuxPin.tag}: ${join(magmuxDir, "magmux")}`);
  for (const [version, bun] of buns)
    console.log(`[test:macos] bun@${version}: Bun ${bun.resolved}, ${bun.exe}`);
  if (claudePin) console.log(`[test:macos] Claude Code ${claudePin.version}: ${claude}`);
  if (canaryOut) console.log(`[test:macos] canary output: ${canaryOut}`);

  const steps = groups.flatMap(({ bun, steps }) => steps.map((step) => ({ ...step, bun })));
  const results = await runSteps(steps, async (step) => {
    console.log(`\n[test:macos] ▶ ${step.name}  (bun ${step.bun.version}, ${step.cwd})`);
    const started = performance.now();
    running = startStep(launchArgv(step), {
      cwd: step.cwd,
      env: stepEnv(step, binDirOf.get(step.bun.version) ?? "", magmuxDir),
    });
    const result = await finishStep(step, running, { interrupted: () => interrupted });
    running = null;
    const secs = ((performance.now() - started) / 1000).toFixed(0);
    const how = result.timedOut
      ? `timed out after ${(step.deadlineMs ?? 0) / 1000} s, killed, counted as exit ${result.code}`
      : result.signal
        ? `signal ${result.signal}`
        : `exit ${result.code}`;
    console.log(`[test:macos] ◀ ${step.name}: ${how}, ${secs} s`);
    return result;
  });

  console.log("\n[test:macos] summary");
  for (const s of steps) {
    const r = results.find((x) => x.name === s.name);
    if (!r) {
      console.log(`  SKIP  ${s.name}`);
      continue;
    }
    const verdict = r.code === 0 ? "PASS" : r.timedOut ? "TIMED OUT" : "FAIL";
    console.log(`  ${s.advisory ? `ADVISORY ${verdict}` : verdict}  ${r.name}`);
  }
  if (args.advisoryOut) writeAdvisoryOut(args.advisoryOut, advisoryResults(steps, results));
  if (interrupted) {
    console.log(`[test:macos] stopped by ${interrupted}: do not tag.`);
    process.exit(128 + (osConstants.signals[interrupted] ?? 0));
  }
  const red = gateRed(steps, results);
  if (red)
    console.log("[test:macos] RED: do not tag. Rerun once the Mac is quiet if it was loaded.");
  process.exit(red ? 1 : 0);
}
