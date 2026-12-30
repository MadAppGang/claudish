> The SSE-replay format-translation harness, the shared resources a test must never reach, hermetic pane tests against a real magmux, and the opt-in live pane tests.
>
> Extracted from `CLAUDE.md` (v7.64.0). Indexed in [`README.md`](./README.md).

# Test Infrastructure

## Format Translation Test Harness
`packages/cli/src/format-translation.test.ts` — SSE replay tests for the full translation pipeline.

**Fixture-based**: Each `.sse` file in `test-fixtures/sse-responses/` is a captured SSE stream from a real provider response. Tests replay fixtures through the stream parser and assert correct Claude SSE output.

**Helpers**: `parseClaudeSseStream()`, `extractText()`, `extractToolNames()`, `extractStopReason()`, `fixtureToResponse()`

**Adding regression tests**: After extracting fixtures from a debug log, add a `describe("Regression: <model>")` block. Template is at the bottom of the test file.

## Which files make a local run slow

`packages/cli`'s `test` script is `scripts/ci-tests.ts --local junit-local.xml`: a `bun test`
of the essential tier (every group, this platform; `--tier full` or another tier name picks that
tier) that also writes a junit report to `packages/cli/junit-local.xml` (gitignored) and prints
the 25 slowest files with their seconds after the run. `bun run test` and `bun run test:safe`
both go through it, so a slow run names its slow files in its own log. The exit code is
`bun test`'s. A file given as `bun run test <file>` still runs alone. CI does not use this
script; its jobs write their own junit through `ci-tests.ts --run`.

## Test slots: at most two runs at once on the machine

Many sessions share one Mac, each in its own worktree, and each starts test runs on its own.
Five concurrent `bun test` runs took the load average to 74-134 and failed pane tests on time
alone. So `ci-tests.ts --local`, `ci-tests.ts --run` and `bun run test:macos` each take one
machine-wide test slot before they start any `bun test`, and a run that finds every slot taken
waits for one. It prints who holds the slots (pid, working directory), then a line a minute, then
the slot it took. It never fails for lack of a slot.

- `CLAUDISH_TEST_SLOTS` sets the number (default 2); anything but a whole number of 1 or more
  stops the run.
- The slots are `flock(2)` locks on `~/.claudish/test-slots/slot-<i>.lock`, from the passwd
  home, so a run under a throwaway `HOME` (`test:safe`, the gate's steps) shares them.
  `CLAUDISH_TEST_SLOT_DIR` moves them; tests always point it at a temp directory. The kernel
  frees a slot when its process exits, however it exits: a crashed run leaves no slot taken,
  and nothing is ever killed.
- A run that holds a slot sets `CLAUDISH_TEST_SLOT_HELD=1` for everything it starts. A run that
  sees it takes no slot, so the gate's one slot covers its `ci-tests.ts` children, and a test
  that starts `ci-tests.ts` cannot wait on its own parent.
- `--list`, `--plan`, `--update-times` and `test:macos --dry-run` take no slot.
- Code: `packages/cli/scripts/test-slots.ts`; tests: `test-slots.test.ts` beside it.

A slot does not limit what one run does inside itself: a plain `bun test` of a pane file starts 20
tests at once, each with a magmux and a child, and fails on time alone on a loaded Mac, so pass
`--max-concurrency 2` as the macOS gate does (measured on `pane-session.integration.test.ts`: at
load 328 the default passed 6 of 55; one test at a time, at load 191, passed 53 of 54).

## Test tiers: essential on every run, everything once a week

Every pull request and the pre-tag gate (`bun run test:macos`) run the **essential** tier. The
**full** tier (every file) runs in `bun run test:macos --full`. The **weekly** tier (full minus
essential) runs on the owner's second Mac, m1, one of 7 parts a night. The **github** tier runs on Linux
every Sunday (`weekly-tests.yml`) and on a manual dispatch of `test.yml`: the essential files
plus every weekly file measured under `githubMaxSeconds` (10 s) in `test-tiers.json`, or not
measured yet (a file `ci-test-times.json` lacks weighs 1 s and is kept). `bun run
test` and `test:safe` run the essential tier too; `bun run --cwd packages/cli test --tier full`
runs every file of the package.

**Why the github tier exists: the target is every Linux GitHub job well under 50 s.** The guard
in `scripts/test-tier-workflows.test.ts` checks planned slice weights (22 s of recorded test
time), not job time: setup, queueing behind other runs and load time recorded as 0 s are outside
it, so real times come from `gh run view <id> --json jobs`. Jack's rule
(2026-11-19): a GitHub workflow run takes under 1 minute, aim 50 s; long validation runs on the
Mac, which has no limit, and a timeout is never raised to make room. A slice cannot be lighter
than its heaviest file, and a job adds 10-20 s of setup, so a file such as
`recovery-ladder-blackbox` (67.1 s) or `claude-runner-exit-code` (62.5 s) cannot run in a GitHub
job at all. The github tier leaves out every weekly file at `githubMaxSeconds` or more. Such a
file is weekly by construction, so the nightly parts and `test:macos --full` still run it
(`ci-tests.test.ts` checks that). On the timing table of 2026-11-19 it leaves out 6 `idle` files
(254 s) and 6 `rest` files (138 s).

**The data file is `packages/cli/scripts/test-tiers.json`.** `ci-tests.ts` derives the tier of
every file it discovers from it and from `ci-test-times.json`:

- A file in a **slow category** is essential only when the data file lists it. The slow
  categories are `src/pane/`, `src/mcp-session/`, `src/mcp-blackbox/`, `src/team*` (files directly
  in `src/` whose names start with `team`; a prefix without a trailing `/` means that),
  `src/recovery-contract/` and `src/hooks/` (`hooks/session/` and `hooks/s1-probe/` included).
  Each lists at most **3** files. A new file there is weekly until someone lists it.
  **One exception:** test.yml's `hooks-loading` job runs `bun test packages/cli/src/hooks/s1-probe/`
  on every pull request and push (on both Linux architectures), outside the tiers.
  An unlisted S1 file is weekly in `ci-tests.ts` and in `bun run test:macos`, yet runs on every
  pull request there.
- **`src/hooks/blind/` is not in `ci-tests.ts` at all**: its discovery excludes that directory,
  which runs under its own Bun (`BLIND_BUN` in `scripts/test-macos.ts`) in `bun run test:macos
  --full` and the last nightly part, never on GitHub. A blind file therefore has no tier and cannot be listed in
  `test-tiers.json`: `validateTiers` reports it as not a test file.
- **A pinned file** (`pinned` in `test-tiers.json`, outside every slow category) is essential
  whatever its time. The list holds the tests of the CLAUDE.md "fails SILENTLY" invariants that
  the 2 s rule would move to weekly: the credential-file reload tests (credential-file,
  grok-oauth.reload, kimi-oauth.reload, devin-credentials.reload), the Codex pool request-path
  tests, which hold the `requireOAuth` latch and are three files over one child-process harness
  (`composed-handler-accounts-2a-sites`, 19 s; `-reauth`, 21 s; `-rotation`, 18 s), the
  metered-hop guard (`v14-merge-fixes`), and the endpoint host-and-key guard
  (`user-endpoint-route`). A file inside a slow category is refused there: its
  category's essential list decides it.
- **Any other file** is essential unless `ci-test-times.json` measures it at `heavySeconds`
  (**2 s**) or more. A file the table has not measured is essential. On the timing
  table of 2026-11-19 the rule moves 47 files, 330.8 of the 472.5 measured seconds outside the
  slow categories, among them `claude-runner-exit-code.test.ts` (62.5 s),
  `recovery/magmux-ui.test.ts` (25.5 s) and `providers/routing-setups.test.ts` (24.4 s). The
  measured files nearest to the threshold are at 2.0 s (weekly) and 1.6 s (essential).
- **A macOS-only file** (`macOnly` in `test-tiers.json`) takes its tier by the rules above, and
  `ci-tests.ts` drops it from every tier when it runs off darwin (`forPlatform`). The list holds
  the four Antigravity files that exercise the shared Antigravity token store, which refuses on
  Linux by design; the first Linux `rest` run failed 57 tests in exactly those files. It also
  holds `auth/claude-code-lock-waits.test.ts`: it tells claudish's own lock folder from one
  another writer made at the same path by device, inode and birth time, which holds on APFS and
  not on Linux, where a folder removed and made again within one millisecond keeps both (the
  Linux job failed it once in two runs); claudish takes Claude Code's locks only for the macOS
  Keychain item. On a Mac nothing is dropped.

On the timing table of 2026-11-19, on darwin, the essential tier is 640 files (idle 4, pane 16,
rest 620), the full tier 819 and the weekly tier 179; on Linux the four macOS-only files leave
616 essential rest files. The table times nearly all of them: 9 essential files have no entry, and
the planner (`--plan`, `--list` and the slicing of `--run`) weighs each such file 1 s. Its seconds
are weights that balance slices, not a wall-time estimate: `--list` shows the essential `rest` at
151 s, 9 of them those 1 s weights.

A local essential run (`bun run test:macos`, 2026-11-17, commit bfb5720f, load about 45 on an
18-core Mac, before the gate sliced `rest`) measured: the hermetic step 432 s wall; `rest`, 634
files and 8,707 tests in one process, 432 s; each pane slice 15–76 s; `idle` 66 s.

**Each essential file guards one failure class**, chosen by reading the files, and preferring the
silent invariants in `CLAUDE.md`. The data file carries a `guards` line for each:

| Category | Essential files | What breaks silently without them |
|---|---|---|
| pane | `pane-child-real-claudish.integration`, `view-socket`, `pane-launch.black-box` | a session that never settles or leaks a process; `CLAUDISH_PANE_CHILD` scrubbed (nested `create_session` returns); a view socket published with a missing or mismatched path or one that answers `readOnly: false`; `HERDR_*`/`HC_*` inherited |
| mcp-session | `host-pid.contract`, `session-create-options`, `home-dir` | the npm launcher path and spawn.json pids; a slot's token file or error log lost; records written into the account home |
| mcp-blackbox | `tool-surface`, `channel-sessions`, `run-prompt` | the 20-tool and nested 4-tool surfaces; the session tools end to end; `run_prompt`'s print child |
| team | `team-output-classification`, `team-multibyte-answer`, `team-start-failure` | an exit 0 read as an answer; an answer lost between transcript and response file; a failed start that keeps billing |
| recovery-contract | `recovery-chain`, `recovery-exhaustion`, `recovery-completes` | an outage that advances to a metered hop, or answers 401/429, or a retry that drops the credential |
| hooks | `seam`, `mcp-isolation`, `engine` | the response seam, MCP stdout corrupted by a hook, the hook chain |

**Promote a test to essential** by adding `{ "file", "guards" }` to its category in
`test-tiers.json`; when the category already lists three, replace the one whose failure class the
new file covers better. Write `guards` as the failure the file catches. A file outside the slow
categories needs no entry: it becomes essential once it measures under the threshold. Check with
`bun scripts/ci-tests.ts --plan pane@6 --tier essential` (and `--list`, which shows the full, essential and github tiers per
group). `ci-tests.test.ts` fails when the data file has no `slow` array, a category without a
non-empty string `category` or `prefix`, a prefix that matches no test file (a misspelt prefix
would leave its whole directory essential), a file that does not exist, a file
outside its category, the same file twice, more than three files in one category, the same
category twice, or a prefix twice or one sharing files with another category's prefix (a file
takes the first category it matches, so a second block would be ignored), and
`--plan`, `--run` and `--list` refuse such a file.

**Refreshing `ci-test-times.json` can move a file between tiers**, because it also decides what is
heavy. Refresh it from a github-tier junit (`weekly-tests.yml` uploads one per idle and rest
job), and read `--list` before and after. That junit holds no file the github tier leaves out,
and `--update-times` keeps an entry no report names, so such a file keeps its last figure. The
Mac's nightly parts upload no junit, so a left-out file that got faster, and every pane file,
take a local junit (`bun test <file> --reporter=junit --reporter-outfile=<path>`).

**A divided or new heavy file needs a two-step refresh**, because the latest junit does
not hold it yet: pass that junit first, then a local junit of each such file, since a later
report wins. Until its entry exists the file weighs 1 s and its slice runs long. The next
github-tier junit replaces the local figure.

**The `rest` job is 8 jobs of up to 3 slices each, 22 slices in all** (`test.yml`, and
`weekly-tests.yml` with the same matrix). Each job runs its 3 slices as concurrent `bun test`
processes. A test file runs in one process, on one core, and the public repository's
`ubuntu-latest` runner has 4 vCPUs, so 3 slices take about as long as 1. More jobs were the
other way, and a worse one: the org's free plan runs 20 Linux jobs at once across every repo,
and a pull request started 16 with 6 rest jobs (18 with 8), so jobs past 20 queue and the run
gets longer. Job k runs slices k, k+8 and k+16; jobs 7 and 8 run two. 18 slices became 22 on
2026-12-06: 155 new files not yet in the timing table, each weighed at 1 s, put every
github-tier slice at 26.5 s; 22 slices weigh 21.7 s. The planner gives slices 1-3 the heaviest files first (the pinned
`composed-handler-accounts-2a-*` tests, 17.7-20.6 s), so no job holds two of them.

On the timing table of 2026-11-19 the essential `rest` files weigh 151 s and the github-tier ones
324 s, about 18 s a slice. `scripts/test-tier-workflows.test.ts` fails when any slice of a GitHub
job, essential or github tier, weighs more than 22 s (`SLICE_BUDGET_SECONDS`). When it fails,
add jobs or slices, keeping the matrix of both workflows equal (the same test compares them),
or lower `githubMaxSeconds`. A slice cannot be lighter than its heaviest file, so an essential
file above the budget is made faster or divided instead.

**Where the tiers run:**

| Run | Tier | Where its result shows |
|---|---|---|
| `test.yml` on pull_request and push | essential (3 Linux idle jobs, 6 Linux rest jobs of 3 slices) | the PR checks |
| `test.yml` on workflow_dispatch | github (the same Linux jobs; no job runs on macOS) | the run |
| `bun run test:macos` | essential: `ci-tests.ts --tier essential` over every group (idle, pane, rest), sliced, plus macos-bridge, `scripts/*.test.ts`, the Claude Code boot canary (`scripts/boot-canary.ts` on the pinned Claude Code) and the Antigravity client tests | its summary |
| `bun run test:macos --full` | full: `ci-tests.ts --tier full` over every group, sliced, and adds the blind hook tests and S1 hook loading | its summary |
| `weekly-tests.yml`, Sunday 11:00 UTC (03:00 PST) | github: the scripts, the idle and rest slices (the same slices as test.yml's Linux jobs; a test keeps the two in step) and the Linux S1 rows | GitHub mails the owner on a failed scheduled run; the run opens (or comments on) one issue titled "Weekly full test run failed" with its URL |
| `scripts/weekly-macos-tests.ts` under launchd, every day 03:00 local | `test:macos --part <k>/7` on origin's main: the k-th of 7 slices of every group on the weekly tier (full minus essential); part 7 adds the blind hook tests and S1 hook loading | `~/Library/Logs/claudish-weekly-tests/<UTC date>-part<k>.log` and `part<k>.json`; a red part writes `RED-<UTC date>-part<k>.json` and a notification naming it; so does a facts check on npm's latest Claude Code that exits 1, with the part left green |
| `bun scripts/weekly-macos-tests.ts --check` | none: reads the `part<k>.json` files | exit 0 only when all 7 parts are green within 7 days (the release gate's nightly half) |
| `bun run review:routing` | none: the routing rulebook review of the release commit, a local `claude -p` on the user's own login over a `git archive` export | its exit code (0 only on PASS) and the `result.json` and `claude-output.json` paths it prints |

Both local gates run the idle group too, although `test.yml` runs it on Linux: without it a weekly
`src/recovery-contract/` file would run in no gate a release owner starts. The gate cuts each
group into slices, one concurrent `bun test` process each (`GATE_SLICES` in
`scripts/test-macos.ts`): idle in 3 (test.yml's idle shards), pane in 6 and rest in 8, 17 slices. In the local run above, `rest` as one
process was the whole 432 s of the hermetic step, against at most 76 s for a pane slice; in 8
slices each is near 54 s.
The hermetic step runs about half the core count of tests at once (`gateTestBudget`): at most
`gateJobs` slice processes at a time (a quarter of the cores, ci-tests.ts `--jobs`), each at
`--max-concurrency` = the budget divided by the jobs (`sliceConcurrency`), cores from
`os.availableParallelism()`. On an 18-core Mac that is 4 slices of 2 tests; on a 10-core Mac, 2
of 2. `GATE_RUNS` interleaves the groups (`idle@1/3,pane@1/6,rest@1/8,idle@2/3,...`), so the
slices that run together mix pane with lighter ones. `bun run test:macos --jobs <n>` lowers the
number of slices at once further; the per-slice concurrency stays.

Why half, not twice: a pane test also runs magmux and a Claude Code child, so one test keeps more
than one core busy. With all 17 slices at once and twice the core count of tests, all 4 full runs
of commit 9e5f088c were red on an 18-core Mac, at a 1-minute load of 89 to 168, and every one of
the 29 failed tests passed in another run. The same commit's idle, pane and rest groups, run one
group at a time with 4 tests at once on a 10-core Mac (2026-11-30), passed every test at a peak
load of 29.9; summed CPU went over 900% in 4 of 103 samples of the pane group, and free memory
stayed at 87% or more. The pane group took 52 minutes that way: a lower budget buys a longer run.
Earlier, a fixed 8 per slice (up to 136 concurrent tests on 18 cores) failed five time-bound tests
(two 5000 ms timeouts, a 10 s timeout, a timing-ratio test and a sandbox resource limit).

The weekly run is installed on m1, not on the Mac sessions work on: a nightly part that hangs
holds about 8 cores until it is stopped (part 6 of 2026-11-30 hung for 14 hours in a pane test
file at 800% CPU, before any layer had a deadline; see *Deadlines* below), and that load fails
the sessions' own `test:macos` runs. Its results, RED markers
and `--check` are read on m1 over `ssh m1`. The macOS weekly run works in a clone of its own, `~/Library/Caches/claudish-weekly-tests/repo`:
cloned once, then fetched and hard-reset to `origin/main` inside that clone only, so no checkout
or worktree is touched. `bun scripts/install-weekly-macos-tests.ts` writes and loads the agent
(`~/Library/LaunchAgents/com.madappgang.claudish.weekly-macos-tests.plist`), and `--uninstall`
removes it. The agent runs the clone's copy of the script, so the installer refuses until main
carries it; like the weekly run, it updates an existing clone to `origin/main` first, so an install
refused before the merge succeeds when run again after it. A Mac asleep at 03:00 runs the job when it wakes. A clone directory with no `.git` (a clone killed partway) is renamed to `repo.broken-<ms>` beside it, kept for inspection and never deleted, and the repository is cloned again; remove old `repo.broken-*` directories by hand. A cache directory whose real path is outside the home (a symlink out of it) makes the run red and the install refuse, before anything is renamed or cloned. A second red run of one part on one day keeps the first RED marker and writes `RED-<UTC date>-part<k>-2.json`, then `-3`, and on. Before its first command a run writes `part<k>.json` as red with `"finished": false` and replaces it when it ends, so a run killed partway (SIGTERM, a reboot) leaves a red part that `--check` reports as "did not finish", never the previous green. The clone itself must also resolve inside the home: a `repo` symlink to a checkout elsewhere makes the run red before any `git reset` or `git clean`.

### Deadlines: no layer of a run waits without limit

Bun's timeouts cover a test body and a hook. They do not cover a file's load: a test file with a
top-level `await` that never settles prints its header and then nothing, for as long as the
process lives (observed on Bun 1.3.10 and 1.4.0). Part 6 of 2026-11-30 did that in
`src/pane/pane-resize.integration.test.ts` (the capability probe awaited at load) for 50,976 s,
and nothing above the test process had a limit either, so no result, RED marker or notification
was written. Each layer now has a wall-clock limit, the inner ones shorter, so the layer that
can name the file reports before the layer above it stops the run. The measured times are the
slowest of 17 nightly runs on m1 (2026-12-01 to 2026-12-14) unless a row says otherwise. The
limits apply to `bun run test:macos` and `--full` as well as to the nightly parts.

| Layer | Limit | Measured | At the limit |
|---|---|---|---|
| a probe at a pane test file's load (`probeWithin`, `pane/test-helpers/probe-limit.ts`) | 60 s in `pane-resize.integration.test.ts` | under 1 s | the probe's signal is aborted (its magmux and pane child are killed) and the file registers one test, `pane-resize.integration.test.ts: magmux capability probe answers while the file loads`, that fails with the `ProbeTimeoutError` (`probeAtLoad`); the tests that need the answer are skipped, and the other files of the slice run |
| one slice, a `bun test` process that leads a process group of its own (`runSlice`, ci-tests.ts) | `SLICE_DEADLINE_MS`, 2400 s | 1068 s (pane-5of7, 2026-12-14); 2097 s on the 18-core Mac in a red run under load (2026-11-18) | SIGTERM to the slice's process group, SIGKILL to the group after `SLICE_GRACE_MS` (10 s); the line `[<label>] (fail) <file>: the slice did not finish in 2400 s, killed`; the slice exits non-zero |
| a slice whose runner was killed, or has not finished it (`watchSlice`, the slice's watcher process) | at once when ci-tests.ts is gone; else `SLICE_LONGEST_MS`, 2480 s | a stand-in slice's group was gone within 1 s of a SIGKILL of its runner, at a 0.2 s grace | SIGTERM to the slice's process group, SIGKILL to the group after `SLICE_GRACE_MS`; no line is written, the runner that would write it being gone |
| a slice's output after its process exited | `SLICE_PIPE_WAIT_MS`, 60 s | a child left on the slice's stdout kept `runSlice` waiting for as long as it lived | SIGTERM to the slice's process group, SIGKILL to the group after `SLICE_GRACE_MS`, so the process that held the output is gone; `(fail) <file>: a process the slice left behind held its output open 60 s after it exited, stopped`; non-zero |
| `build:cli` | `BUILD_DEADLINE_MS`, 120 s | 5 s; 27 s on the 18-core Mac | as every step, below |
| `hermetic ...` | `hermeticDeadlineMs(slices, jobs)`: ceil(slices / jobs) x `SLICE_LONGEST_MS` (2480 s) + `HERMETIC_MARGIN_MS` (120 s). A part (3 slices): 2600 s on 18 cores, 5080 s on 8 or 10. The essential and full tiers (17 slices): 12,520 s on 18 cores, 22,440 s on 8 or 10 | 1068 s, equal to its slowest slice | |
| blind hook tests | `BLIND_DEADLINE_MS`, 300 s | 101 s | |
| S1 hook loading | `S1_DEADLINE_MS`, 60 s | 1 s | |
| a boot canary (pinned, or npm's latest) | `CANARY_DEADLINE_MS`, 300 s | 18 s on npm's latest, its fetch included | |
| macos-bridge tests | `BRIDGE_DEADLINE_MS`, 120 s | 1.6 s on the 18-core Mac | |
| script tests | `SCRIPT_TESTS_DEADLINE_MS`, 600 s | 32 s on the 18-core Mac | |
| Antigravity HTTP client tests | `ANTIGRAVITY_DEADLINE_MS`, 60 s | 0.5 s on the 18-core Mac | |
| facts check (advisory) | `FACTS_DEADLINE_MS`, 900 s | 117 s | |
| one fetch of a pinned Bun (`bunx`) or of magmux (`gh`) | `FETCH_TIMEOUT_MS`, 600 s, as `npm pack` of Claude Code has | not measured | SIGKILL of the fetch; the gate exits 1 with the fetch's error |
| clone, fetch, reset, clean, install (weekly-macos-tests.ts) | `SETUP_TIMEOUT_MS`, 600 s each | install 2.4 s | as the part command, below |
| `test:macos --part <k>/7` | `partTimeoutMs(part, cores)`: the part's own plan (`planLimitMs`) + `PART_MARGIN_MS` (300 s). On m1 (10 cores): 8242 s for parts 2 to 6, 8556 s for part 1, 11,030 s for part 7; on 18 cores 5762, 6076 and 8550 s | 1127 s (part 5, 2026-12-14) | SIGTERM to the command's process group, SIGKILL to the group after `COMMAND_GRACE_MS` (30 s) if any of it is left; `(fail) test:macos --part <k>/7: no result in <N> s, stopped` in the log; the runner writes the red `part<k>.json`, the RED marker and the notification. SIGINT, SIGTERM or SIGHUP to the runner itself stops the command the same way, that signal first, with `(fail) test:macos --part <k>/7: stopped by <signal> to the runner`; the runner then exits 128 + n |
| reading the clone's commit for the result (`git rev-parse HEAD`) | `REV_PARSE_TIMEOUT_MS`, 30 s | 6 ms | SIGKILL of git; the result, the RED marker and the notification are written with `"commit": null` |

A step at its deadline (`waitWithDeadline`): SIGTERM to the step's process group, SIGKILL after
`STEP_GRACE_MS` (10 s). It counts as exit 2, `TIMED OUT` in the summary, which is red for a
required step, and the run goes on to the next step. A required step also prints
`[test:macos] (fail) <step>: timed out after <N> s, killed`, and what is left of its group is
stopped (`stopSurvivors`, SIGKILL after `SURVIVOR_GRACE_MS`, 2 s) before the next step starts.
The same stop runs when the gate itself was signalled and the step's leader exited: the gate
exits next, and a member of the group that ignored the forwarded signal would outlive it. That
stop waits `INTERRUPT_SURVIVOR_GRACE_MS` (7 s) before its SIGKILL, longer than the 5 s after
which the slice runner, which is in the step's group, kills its slices' groups. The guard, the
step's leader, exits only once its child, the slice runner, has (read in
`guard-real-config.ts`: `finish` runs on the child's exit), so the slice runner is what is
left only when the guard itself was killed; a test compares the two graces. A test (the plan guard in
`scripts/test-macos.test.ts`) fails when any tier or part plans a step with no `deadlineMs`.

What a deadline leaves in the RED marker: the runner collects `failing` from the log's `(fail)`
lines (`failingTests`), and each layer's line has that form, so the marker names the file a
slice hung in, the step, or the part command. An error thrown while a test file loads has no
such line: Bun prints `# Unhandled error between tests` and counts one failure with no name
(Bun 1.3.10 and 1.4.0), so `failing` would be empty. A probe at load therefore never throws
there: `probeAtLoad` registers a test that fails with the probe's error, and its `(fail)` line
carries the file's name. `probe-limit.test.ts` runs a stand-in file under `bun test` (a probe
that never answers, a 200 ms limit) and reads its output through `failingTests`. The file is the one whose header Bun printed last;
Bun prints a header before it loads the file. Bun prints no header (and no `(pass)` line) when
`CLAUDECODE`, `REPL_ID` or `AGENT` is set, and a slice run alone is not read line by line: in
both cases the line names the slice's label instead of a file.

The slice limits are tested in `packages/cli/scripts/ci-tests.slice.test.ts`, on stand-in test
files run by a real `bun test` with a 1 s deadline. `bun test` prints a file's header 5 to 6 ms
after its start (8 runs, Bun 1.4.0, the 18-core Mac), so the one test that needs the header has
more than 150 times that. Its stand-ins start together and the file takes about 1.3 s. It is
a file of its own so that `ci-tests.test.ts` keeps its measured 0.5 s: both are in the `rest`
group and in the essential tier, which a pull request runs, and a file measured at
`heavySeconds` or more moves to the weekly tier at the next timing refresh.

Why these orders and signals:

- A slice's clock starts when the slice starts, not when its step does, and ci-tests.ts runs a
  step's slices `jobs` at a time (`gateJobs`: a quarter of the cores, at most one per slice),
  starting the next when one ends. m1 reports 10 cores (8 performance cores), so a part's 3
  slices run 2 at a time there and the third waits; the 17 slices of the essential tier run 4
  at a time on 18 cores and 2 at a time on 8 or 10. With every slice at most `SLICE_LONGEST_MS`
  (2480 s: the deadline, its grace, the 60 s output wait and the grace of the stop after it),
  the last slice ends within ceil(slices / jobs) times that. The hermetic step's deadline is
  that product and 120 s, so every queued slice reaches its own deadline and names its file
  before the step is stopped, and a queue that is slow but moving is never stopped by the step.
- The part's limit is summed from its plan (`planLimitMs`): one magmux fetch and two tries of
  each Bun at `FETCH_TIMEOUT_MS`, then every step's deadline, its `STEP_GRACE_MS` and the
  bounded stop of what its group left (twice `SURVIVOR_GRACE_MS`), and 300 s on top. The part
  limit therefore ends only a run stuck outside any step or fetch: waiting for a test slot.
  Tests compute both sums again, independently, for 8, 10 and 18 cores and every tier and part.
- The part command leads a process group of its own and is stopped as a group, SIGTERM first:
  `bun run` and test-macos both get it. `bun run` exits 143; SIGKILL of `bun run` alone leaves
  test-macos running with no parent (both measured). test-macos sends the signal to the running
  step's group, where the guard restores the real config files it guards, kills that group
  after `STEP_GRACE_MS` if any of it is still there (`forwardSignal`), and stops what is left
  of it before it exits (`finishStep`, twice `INTERRUPT_SURVIVOR_GRACE_MS`), 24 s at most.
  `COMMAND_GRACE_MS` is 30 s, 6 s above that; whatever of the command's group is still there
  then gets SIGKILL, so a command that ignores SIGTERM ends 30 s after its limit, not when it
  chooses to.
- Because the part command is a group of its own, a signal to the nightly runner does not reach
  it: not a Ctrl-C on a run by hand, not the SIGTERM launchd sends when the job is stopped. The
  runner hands SIGINT, SIGTERM and SIGHUP on to the command's group (`forwardSignalsToCommand`),
  kills the group after the same `COMMAND_GRACE_MS`, starts no further command, and ends as a
  red run does: the result with no `"finished": false`, the RED marker, the notification, then
  exit 128 + n. It never exits from the handler, so a second signal cannot end it while the
  group is still being stopped.
- A slice at its deadline stops its own process group, the `bun test` process and what the
  tests left in that group; the guard above it is not signalled and restores as on any red run.
  Because a slice is a group of its own, a signal to its step's group does not reach it:
  ci-tests.ts hands SIGINT, SIGTERM and SIGHUP on to every running slice's group, starts no
  further slice, kills the groups after `SLICE_INTERRUPT_GRACE_MS` (5 s, half the 10 s after
  which the gate kills the step's group) and exits 128 + n. Only the first signal does this. A
  hermetic step's slice runner gets two (one sent to the step's group, one from the guard to
  its child); when each started a stop of its own, the second found a slice whose leader had
  exited already gone from the running set and exited at once, while a member of that group
  that had ignored the signal was still waiting for the first stop's SIGKILL.
- A slice's deadline is a timer in ci-tests.ts and dies with that process. Each slice therefore
  has a watcher: a second `ci-tests.ts` process (`--watch-slice`) that reads a pipe from the
  runner. The pipe ending is the kernel's report that the runner is gone, whatever ended it, so
  nothing is polled and no pid is looked up that another process could have taken; the watcher
  then stops the slice's group, SIGTERM and SIGKILL after `SLICE_GRACE_MS`. It does the same
  when `SLICE_LONGEST_MS` pass with the runner still there, and exits at once when the runner
  writes `done` at the slice's end. It leads a process group of its own: a SIGKILL of the
  step's group does not take it along, and it is never a member of the slice's group, so that
  group ends when the slice's own processes do. Its output goes nowhere, so it holds none of
  the slice's.

A run that died with no result (its runner killed by hand, as on 2026-12-01, or a reboot) is
reported by the next run, whatever part that one runs: before it writes its own record,
`reportUnfinished` writes a RED marker for each `part<j>.json` still at `"finished": false`,
dated by the run that died, with the `failing` that run's own lines name and an `unfinished` line, shows one
notification, and marks the record `"reported": true` so it is reported once. The log of one
part and day is appended to by every run of it that day, so the record written at a run's start
holds `logStart`, the log's size in bytes then, and the failing tests are read from there on: an
earlier red run of the same part and day adds none. `--check` keeps reading that part as "did
not finish" until it runs again.

With every command bounded, the longest possible night on m1 is part 7 with every command at
its limit: fetch, reset, clean and install at 600 s each, the part at 11,030 s, and 32 s to
stop each of the five (the 30 s grace and 2 s after SIGKILL), 13,590 s in all. Started at 03:00
it ends by 06:47; parts 2 to 6 end by 06:01 and part 1 by 06:06. The next 03:00 run is more
than 20 hours later and finds the job not running; no launchd key is needed. A test holds the
longest night under 6 hours on 8, 10 and 18 cores. The 11,030 s of part 7 are mostly limits no
run has come near: 4200 s of fetches (the fetches of a night take seconds) and 5080 s for a
queue of three slices whose slowest took 1068 s.

Accepted limits of the deadlines:

- A process that left the step's process group (a pane child under magmux's pty, the detached
  pane watcher) survives the group kill. Nothing sweeps it.
- When the grace ends in SIGKILL, the guard does not run its restore, and the run home can be
  left behind.
- The wait for a test slot has no limit of its own. A part that waits behind two other runs is
  stopped red at its limit although no test hung.
- SIGKILL of ci-tests.ts (by hand, or the gate's kill of a step's group `STEP_GRACE_MS` after
  a signal): each running slice's watcher stops that slice's group, within `SLICE_GRACE_MS`.
  No `(fail)` line names a file, because the process that writes it is gone; the guard reports
  its child killed and the step is red. A slice whose watcher was also killed, or could not
  start, has no limit left.
- SIGKILL of test-macos: the step it was running is a group of its own and runs on with nobody
  holding its deadline. A hermetic step still ends, each slice at its own deadline in
  ci-tests.ts; any other step (the build, the blind tests, a canary, the script tests) has no
  limit left. No later step starts. The nightly runner sees the part command end and writes a
  red result while that step may still be running.
- SIGKILL of the nightly runner: the part command is a group of its own and runs on with no
  parent, to the end of its plan at the latest (`planLimitMs`: every fetch and step keeps its
  own limit). No result is written; the next run reports the part as unfinished. launchd sends
  SIGKILL when a stopped job has not exited within its `ExitTimeOut` (20 s by default, not
  measured here), which is shorter than `COMMAND_GRACE_MS`: a part command that ignores the
  runner's forwarded SIGTERM for longer than that is left this way.
- `--jobs 1` on the essential tier plans a hermetic deadline of 42,280 s (17 slices one after
  another); the deadline follows the queue it is given.
- The gate's fetches are synchronous calls, and its signal handlers do not run during one
  (measured: a SIGTERM sent during a `spawnSync` was handled when the chain of them returned).
  A SIGTERM that arrives during the fetches is acted on once they return, each within its own
  limit.
- An unfinished record younger than the longest possible run on that Mac (13,590 s on m1: four
  setup commands and part 7 at their limits, with their stops) is not reported yet, because its run may still be going; a run of
  the same part inside that window replaces it unreported. The runner has no lock: a part
  started by hand beside a live run still resets the clone under it.

Every nightly part also runs the advisory step `Claude Code facts check, npm latest`
(`scripts/claude-facts-latest.ts`), the black-box probe: it fetches the Claude Code npm's
`latest` tag names, the way the boot canary on npm's latest does, and RUNS it, never reads it. In
a scratch HOME with a throwaway keychain file it switches two made-up accounts through claudish's
own switch, asks the real binary which account it shows and which item it read, and watches
which of claudish's lock folders it creates while it refreshes (`accounts.md`, *Claude Code as a
black box*). Exit 1 means an alerting check failed (the switch, the account shown, the item read,
the refresh lock); the older refresh lock and the write lock are reported only; a fetch or setup
failure exits 2. When the step's report says `"code": 1` the run writes a RED
marker with `"kind": "claude-code-facts"`, the Claude Code version and the failed alerting
checks' lines, and shows a notification, the same night, whether the part is green or red. The report is
the evidence, never the exit code: the step's exit 1 alone is also the guard's (a signal, a
tripwire) or Bun's, and with no report it alerts nothing; a report with `"code": 1` alerts even
when the wrapper then times out or is killed after writing it. The part's result and
`--check` stay as they were: a red part would hold back every release until that part is rerun
by hand, and what a new Claude Code release needs is triage, not a blocked tag. One exit 2 (a timed-out step
included) writes no marker and is recorded only in the part's `advisory` results; exit 2 on
`FACTS_UNREADABLE_STREAK` (2) nightly runs in a row, of any parts, writes one RED marker of
`"kind": "claude-code-facts-unreadable"` (the count, the dates, part, commit, the scan's last
log lines, the log path) and one notification, once per streak, so a changed npm package layout
cannot fail the probe silently every night; an exit 0, or an exit 1 with a report, ends the
streak (`facts-unreadable-streak.json` in the log directory; unreadable, it counts as none). Claude Code 2.1.336 and 2.1.337
both broke `switch claude` before anyone saw it; this step reports such a release the morning
after it is published.

The step's accepted limits:

- It runs under a 15 min deadline (`FACTS_DEADLINE_MS`), plus the 10 s grace between SIGTERM and
  SIGKILL. While a stalled scan runs, `--check` shows the part red and unfinished (the record
  written before the first command) until the deadline ends the step, even when every required
  step has passed; the step's own result never turns the part red.
- A signal that ends the step's own process (exit 128 + n, the `signal` field of its advisory
  result) is recorded and the run goes on to the steps after it, the two hook suites of part 7
  among them. Before the next step starts, whatever is left of the step's process group (the
  scan under a killed guard, an `npm pack`) gets SIGTERM, then SIGKILL after
  `SURVIVOR_GRACE_MS` (2 s) (`finishStep`); a timed-out step is stopped the same way.
- Only a signal to the gate itself, or one that ends a required step, stops the run. When the
  gate is signalled during the step, its advisory result keeps the step's own `code`, `signal`
  and `timedOut` and adds `"interrupted": true`; the gate still exits 128 + n.
- An exit 1 always comes with a report when the probe is given `--out`, which the nightly run
  always passes. Run by hand without `--out`, it prints its checks and writes nothing.
- Its tokens are made up, so it cannot see a refresh that succeeds: the write lock Claude Code
  takes around the item write after one, and a real refresh of a switched item, are not observed.
  It creates a keychain file under its run directory and never runs on a Mac a test must not
  touch: it is a nightly step on m1 only.
- When the deadline escalates to SIGKILL, neither the scan nor the guard runs its cleanup: the
  scan's temporary download directory in `$TMPDIR` (the npm tarball and the extracted binary)
  and the guard's restore and run home can be left behind.
- A signal that arrives during one of the scan's synchronous child calls (`npm view`,
  `npm pack`, `claude --version`), or an error in its cleanup, can change the exit status the
  scan reports, so a run ended that way may read as exit 2 or exit 1 with no report.
- An advisory output path that cannot be written (`part<k>.advisory.json` being a directory)
  stops the nightly runner before any command runs (`rmSync` in `runWeekly` throws). This
  predates the facts step.
- Results are matched to steps by name, so `planSteps` throws on a plan that names two steps
  alike.

The part a run takes is `nextPart`: the lowest part with no result, else the part whose result is
oldest. It reads the `part<k>.json` files, never the clock. An earlier rule took the UTC day
number modulo 7, and launchd fires at 03:00 LOCAL time: at UTC+11, UTC midnight is 11:00 local, so
a Mac that slept through 03:00 and woke after 11:00 ran the next day's part, and the next night's
03:00 run, still on that UTC day, ran it again. With `nextPart`, any 7 runs run every part once,
and a night the Mac was off only delays the rotation by one run. The parts come from ci-tests.ts's
time-balanced `slices`, so a change to `ci-test-times.json` or to the file list can move a file
between parts; the part that took it then runs it within the next 7 runs. Each part runs its three groups under the same budget: `gateJobs(cores, 3)` processes at
once (3 on an 18-core Mac), each at `sliceConcurrency(cores, gateJobs(cores, 3))` (3 there). The measured weekly tier
(2026-11-17) is about 226-301 s of pane, 41-63 s of rest and up to 67 s of idle per part.
Bootstrapping the gate (no part results yet) means running the 7 parts by hand, one after
another: about 35-45 minutes. Never run two parts, or a part and the gate, at once.

## Three shared resources a test must never reach, and why prevention beats restore

`scripts/guard-real-config.ts` — the thing `bun run test:safe` runs the suite
under — does two separate jobs, and conflating them is how each keeps decaying.

**Live sessions write these files during a run, so the guard repairs only damage.** A full
`test:safe` takes 31-43 minutes, and on a working machine about 40 live claudish sessions write
the guarded files in that window: `config.json` on every stats or telemetry save, the TUI and
account management; the catalog caches on refresh; `accounts/allowance-alerts.json`. The guard
used to write the pre-run bytes back over every changed file and fail the run, which threw those
writes away and turned a green suite red. Now a test write cannot reach the real files at all
(the run home, below), so a change that leaves a file VALID is kept, reported as a warning, and
the exit code is the tests' own.

**It SNAPSHOTS files.** `GUARDED` lists the config, the catalog caches and sentinel, and
the credential stores below. Each is read before the run and compared after, and each carries one
closed `validity` kind that says what "valid" means for it:

| `validity` | Entries | Valid when |
|---|---|---|
| `json-object` | every non-secret file | parses to a non-null, non-array object |
| `refresh-token` | the login stores | a non-empty string `refresh_token` |
| `parseable` | `accounts/state.json` | any parseable JSON, `null` included |
| `hex-key` | `dynamic-models-catalog.key` | 64 hex characters (surrounding whitespace ignored, as the store's reader does) |

| Post-run state | Action | Exit |
|---|---|---|
| unchanged | none, silent | child |
| valid, changed or created | kept: `WARNING — kept <path>`, the key delta, the `.guard-backup` path; a secret is forced to 0600 | child |
| `config.json` valid but lost top-level keys | kept, and the pre-run bytes written to `config.json.guard-kept-<UTC stamp>` (created exclusively, 0600) | child |
| existed, now deleted, empty, unparseable, the wrong shape or unreadable | `MUTATED`, restored from the snapshot through a same-directory temp file renamed over it; a non-secret file gets its pre-run mode, a secret 0600 | 1 |
| created and invalid, non-secret | `MUTATED`, RENAMED to `<path>.guard-created`, never deleted | 1 |
| created and invalid, secret | `MUTATED`, deleted (test data, not a login) | 1 |
| unreadable before, invalid or absent after | `CANNOT RESTORE`, left alone | 1 |
| a restore threw | `RESTORE FAILED`, left alone | 1 |

`.guard-backup` is rewritten at the start of every run, so the run after a bad one would copy test
data over the only good copy; that is why a kept `config.json` that lost keys gets its own
timestamped `.guard-kept-*` copy. The original incident removed `onepasswordAccount`, which is
exactly that signature. Present but unreadable → it refuses and says so, which is why `snapshot()`
establishes presence with `statSync` and an explicit `ENOENT` test, separately from reading the
bytes: `existsSync` answers `false` on every stat error, and folding "unreadable" into "absent"
would send the file down the created-file branch.

Every repair overwrites, deletes or moves the file, so `settle()` reads it again just before one
and classifies that newer state if it differs from the post-run snapshot. With the run home in
place, damage on a real file most likely comes from a live session (a logout, then a login), and
that session's next write can land between the post-run snapshot and the repair. The file is read
again once, so a file rewritten without pause still gets a decision. This narrows the window to
the repair itself; it cannot close it, and no lock exists that every writer honours.

The sentinel directory and the run home are both removed in `finish()`, each in its own `try`. A
failed removal is reported (`could not remove ...`) and never changes the exit code: both hold
only test data, and a leftover temp directory is not a reason to fail a green run.

**The real directories (`GUARDED_DIRS`) are reported, never restored, never failed on.** The usage
ledger and the stored dynamic models catalogs are compared by file set and sizes;
a delta prints `<label> changed during the run`, each file with its byte sizes, and `Not restored`.
Truncating a ledger segment would delete rows a live session appended, and live sessions append to
both all the time. A size comparison cannot say who wrote, so the report takes the writer from the
run-home tripwire below. With a clean run home it says that it is not a failure: no process of
this run wrote a usage ledger (or a dynamic models catalog) in the run home, so the writer is most
likely another claudish process on this machine, for example a live session. That is a likelihood,
and the report says so: a process of this run that writes the real directory by its absolute path
leaves the run home clean too and looks the same. With a hit in the run home it names no likely
writer: it prints `If a test wrote it, tests must <remedy>`, and the tripwire report after it
fails the run.

**Credential files are SECRET entries.** `codex-oauth.json`, `grok-oauth.json`,
`gemini-oauth.json`, `kimi-oauth.json`, the Muse stores, `accounts/state.json` and the dynamic
models catalog key get no `.guard-backup` sidecar (a second plaintext copy of a real login that
`claudish remove` never removes); the in-memory snapshot is the only restore path, and a restored
or kept secret is always 0600. A secret the run left VALID but different is KEPT, because Codex
and Grok rotate refresh tokens: a concurrent claudish process may have refreshed during the run,
and writing the old document back reinstates a consumed refresh token (`refresh_token_reused`,
which can revoke the grant). A valid login created during the run is kept at 0600 too. Identical
bytes with a new mode are only chmodded back to 0600 (`Repaired secret file permissions to
0600.`). Only a mode change the run made counts; a login that was already 0644 before the run is
the developer's state. SIGINT, SIGTERM and SIGHUP are forwarded to the child so Ctrl-C, a kill
or a closed terminal still repairs; unhandled, SIGHUP ended the guard before any repair and left
its run home in the temp dir.
Credential files were added 2026-10-21 after a full run deleted the real `codex-oauth.json`: a
test-only singleton reset replaced `CodexOAuth`'s instance, the credential authority kept the old
one, and a test's `credentials.logout()` reached it. Reset singletons IN PLACE.

**Exit rule:** damage, a run-home tripwire hit or a termination signal → 1; otherwise the
child's exit code.

**It PREVENTS things outright,** via the child's environment:

| Variable | Stops | Why prevention, not restore |
|---|---|---|
| `CLAUDISH_DISABLE_KEYCHAIN=1` | `security` against the login keychain | A keychain mutation cannot be snapshotted the way JSON bytes can |
| `CLAUDISH_DISABLE_OP=1` | 1Password handshakes | Denials suppress authorization machine-wide for 15s, for every process |
| `CLAUDISH_DISABLE_CATALOG_WARM=1` | the live hosted-catalog fetch | The restore returns the bytes; it cannot return the hermeticity |
| `HOME` = the run home (`claudish-guard-home-*` under the temp dir, also named in `CLAUDISH_GUARD_RUN_HOME`); `CLAUDISH_ACCOUNTS_DIR`, `CLAUDISH_CONFIG`, `CLAUDISH_DYNAMIC_CATALOG_DIR`, `CLAUDISH_DYNAMIC_CATALOG_KEY` removed | any write to the real `~/.claudish`, including by production code a test spawns with no `env` option | A live session's write and a test's write look the same in a real file; only keeping tests out of it tells them apart |
| every provider credential and base-URL variable removed (`scripts/provider-credential-vars.ts`), unless the run asked for the live tests (`CLAUDISH_TEST_LIVE=1` without `CLAUDISH_SKIP_LIVE_E2E=1`) | a child spawned with no `env` option signing with the developer's key | A request that was sent cannot be taken back |

**The run home and its tripwire.** The bun test preload replaces a `HOME` equal to
`CLAUDISH_GUARD_RUN_HOME` with a fresh `claudish-test-home-*` per `bun test` process, so the three
sequential processes of `bun run test` do not share one. A process still on the run home after
that is one that skipped the preload, and no live session knows the path. After the run the guard
maps every `GUARDED` and `GUARDED_DIRS` path onto the run home; a name present there is reported
as `<label> WRITTEN IN THE RUN HOME`, naming a child spawned with no `env` option as the likely
cause, and the run exits 1. The run home is removed afterwards.

**`CLAUDISH_DISABLE_KEYCHAIN=1` also keeps the legacy Codex file move off** (MTL-372) for the
whole suite. The move copies `~/.claudish/codex-oauth.json` into the Keychain and deletes the
file. It runs on the first Codex sign of any process whose config is the default one, so an
in-process test that installs a darwin keychain fake without the flag reaches it with the real
`HOME`, where `activeConfigFile()` was built from `os.homedir()` at module load. A hand-run `bun
test` does not go through this guard, and that is how the move once reached a developer's real login
(2026-11-03): the test preload now sets the flag and a temporary `HOME` for EVERY `bun test` run (see
"The home guard" below). A test that wants the move installs the fake `security`
(`auth/accounts/fake-security.test-helper.ts`, see `keychain.md`) in a child process with a temp
`HOME`, and deletes the flag only inside that child, after the fake is installed. The parent keeps
the flag.

The catalog flag was added 2026-09-15 and is gated inside `refreshCatalog()` rather than
`warmCatalog()`, because `ensureCatalogReady()` refreshes through the same
function — a gate on one of two entry points is how a gate stops being true. It
returns `reason: "disabled"`, never `"network"`: a caller that logs "the catalog
could not be reached" when nothing tried to reach it sends the reader to debug a
working connection.

**What it caught, and how the leak hid.** `createProxyServer` fires
`warmCatalog().catch(() => {})` unconditionally (`proxy-server.ts:1193`), so
`handlers/explicit-spec-no-credential.test.ts` live-fetched the hosted catalog
and rewrote the real `all-models.json` with a fresh `lastUpdated` — even though
that file's own header says "no network call happens", which was true of the
upstream model call and wrong about the proxy.

It hid itself by RACING. A sibling file cleaned up with
`_setCatalogEntriesForTest(null)`, and `null` is not a reset: the read path
short-circuits on `!== undefined`, so it is a sticky process-wide "catalog is
empty" override. Every later lookup returned instantly, the process exited
before the ~2s fetch resolved, and the write never landed. Whether the leak was
visible depended on which files ran alongside it. `_resetCatalogClient()` is the
real teardown; `_setCatalogEntriesForTest(null)` belongs only inside a test body
that wants the cold-catalog state.

Evidence: that file tripped the guard 3/3 times alone at ~2.0s, ran clean at 55ms
against a dead catalog host, and runs at 66ms with the kill switch. This is the
same non-hermeticity that turned two DeepSeek tests red mid-release when the
hosted catalog changed its answer.

## A gate must not also gate its own diagnostic

`e2e-sessions.test.ts` Group 2 spawns a real `claude -p`, so it needs a working credential.
It gates on a genuine probe — one tiny headless prompt, treating a login/credential error as
"not usable" — which is the right design. But the probe itself lived inside
`if (!SKIP_LIVE_E2E) { … }`.

So running with `CLAUDISH_SKIP_LIVE_E2E=1` — which is the normal, recommended way to run this
suite at the time — meant the probe never executed, `claudeUsable` stayed `false`, and Group 2
reported:

```
[e2e-sessions] Group 2 SKIPPED — `claude -p` is unavailable or not authenticated
```

**That message is a claim about the environment that the environment was never asked.** It is
indistinguishable from the same message on a machine with genuinely no credential, and it was
repeated in status reports for hours as "environment-gated" when the real answer was "not
asked". Removing the flag ran the probe and recovered the tests; with a credential present,
all 15 in the file pass with zero skips.

**The general form: a mechanism that reports state must not be disabled by the same switch
that disables the work.** Where a skip is conditional, its REASON must be computed
unconditionally, or the skip message must say "not checked" rather than naming a cause. A
diagnostic that is silenced along with the feature cannot tell you why the feature is off —
it can only repeat its default.

The probe is a paid request, so it runs only with `CLAUDISH_TEST_LIVE=1` (see "Live tests: one
switch" below); without it the message says `claude -p` was not checked.

Same shape as `team`'s exit 0 (`team-capture.md`): a status whose failure mode is to look
like a confident answer. Prefer "unknown" to a plausible guess in any automated report.

## A fixture must live where the test lives, never in scratch space

`channel/test-helpers/captured-stream-json.ts` (the directory is now `mcp-session/`) read real
captured stream-json frames at MODULE LOAD, via an IIFE. Its `PROBE_DIR` originally pointed at
`ai-docs/sessions/dev-arch-*/probes/` — where the probe that recorded them happened to write.

`.gitignore:56` excludes `ai-docs/sessions/`. So the files existed on exactly one machine and
in no clone. In CI the `readFileSync` threw during module init, the exported consts were never
assigned, and every test in the file died with:

```
ReferenceError: Cannot access 'CAPTURED_ASSISTANT_FRAME' before initialization.
```

which names a symbol, not a missing file — the real cause is two frames up the stack.

Fixed by copying both captures VERBATIM into `packages/cli/src/channel/test-helpers/captures/`
and pointing `PROBE_DIR` at `resolve(import.meta.dir, "captures")`. Byte-identical: fixtures
come from real logs and must never be regenerated or reformatted in a move. (That helper and its
captures were later deleted with the stream-json child transport; the rule stands, and the pane
fixtures under `pane/test-fixtures/` follow it.)

**The rule, stated generally:** a fixture is BY DEFINITION something meant to outlive the
session that produced it, so a session directory is never its home — however convenient that
is at capture time. CLAUDE.md already warns that `ai-docs/sessions/` "does not survive a fresh
clone or `git worktree remove`" and that "three write-ups already died this way". This was the
fourth, and the first to take a test gate down rather than a document.

The trap is that it is invisible locally in the only direction that matters: the suite is
green on the machine that recorded the captures and red everywhere else, so local green is not
weaker evidence than CI red — it is ACTIVELY MISLEADING. Same family as the gated diagnostic
above: a signal that reports success because the question could only be asked where the answer
was already yes.

Cheap check before trusting any new fixture: `git ls-files <path>` must list it, and
`git check-ignore -v <path>` must say nothing.

## A red local suite may just be a newer bun than CI pins

`.github/workflows/test.yml` pins `bun-version: "1.3.10"`. A developer machine on a
newer bun runs different bundled Unicode tables, and `tui/viz/color.test.ts` measures
claudish's `displayWidth` fallback against a RUNTIME oracle. So the oracle moves with
the runtime while the fallback table does not.

Measured 2026-09-04 on bun 1.4.0: two `displayWidth` tests fail locally on
U+2630–U+2637 and U+268A–U+268F (Yijing trigram and monogram symbols), whose East
Asian Width classification differs between the two bun releases. The same commit's
`Tests` run on main is GREEN on the pinned 1.3.10.

**Do not "fix" the width table to match the newer bun** — that inverts the failure and
breaks the pinned CI. Before treating any hermetic red as a regression, check the local
runtime against the pinned one and look at whether CI is green on the same SHA. A test
that compares against a runtime-provided oracle is only as stable as the runtime.

Distinct from the credential-gated live tests, which skip in CI and are documented as
non-blocking; this one is hermetic and still environmental.

**The reverse holds too: a GREEN local suite on a newer bun can hide a red CI.** Measured
2026-10-06: the pane suites passed 4964/36/0 on bun 1.4.0 and failed 118 tests under the pinned
1.3.10. On 1.3.10, `net.connect(path)` to a unix socket that does not exist yet emits ENOENT
synchronously inside `connect()`, before any listener can be attached, and `bun test` reports it as
an unhandled error; 1.4.0 defers the event. `MagmuxClient`'s dial now attaches its listeners to a
`new Socket()` before calling `connect`. Run `bunx bun@<pinned> test` before calling a change that
touches sockets, timers or child processes green.

**Since 2026-09-15 the two budgeted sweeps enforce this themselves.** They read
`bun-version` out of `test.yml` at test time and `test.skipIf` when `Bun.version`
differs, naming both versions in the skip. Three details are load-bearing:

- The pin is PARSED, never copied. A second hardcoded `"1.3.10"` in the test file
  would drift from the workflow, which is the failure being fixed.
- A parse failure FAILS OPEN and runs the tests. A gate that silently disables
  coverage when it cannot find its input is worse than no gate.
- Only the two oracle-calibrated sweeps are gated. The first test in the block
  asserts five literal widths, is not oracle-dependent, and runs everywhere.

The 2026-09-04 measurement above named `U+2630–U+2637` and `U+268A–U+268F`. The
full sweep on bun 1.4.0 is wider: `total 3017`, of which the `other` bucket —
budgeted at 17 — is 576, almost all `U+1160..U+11FF`, conjoining Hangul Jamo that
1.4.0 measures as zero-width. Same cause, larger blast radius than first recorded.

When the pin is bumped, RE-BASELINE the budgets against the new oracle. Never
widen them to clear a red run: the budget is the entire assertion.

## A green local suite can be reading the developer's own `~/.claudish`

The guard snapshots and prevents writes. It does nothing about READS. A production
fallback that asks "what is on disk under `homedir()`" answers from the developer's
real state, and Bun keeps `homedir()` on the real home even when a test assigns
`process.env.HOME`. The test is then green on every developer machine that has the
file and red on the clean runner, which has none.

Measured 2026-10-20 on PR #301, two cases, both green locally under `test:safe` and
red on CI; each reproduced locally by making the read return what a clean runner
returns:

| Test | Real file it read | Local | CI |
|---|---|---|---|
| `openai-codex-refresh-outage.test.ts` C2/E2 "unknown refresh" | `~/.claudish/codex-oauth.json`, through the billing probe's `CodexOAuth.hasCredentials()` fallback (`billing-probe.ts`) | subscription, 503 | metered, 401 |
| `model-selector.muse-code.test.ts` N3 | `~/.claudish/cloud-models-catalog-v3.json`, through `isChatCapable` → `classifyChatCapability` with no `cachePath` | `muse-spark-1.3` is chat | `unknown`, row dropped |

The injected dependency was right in both. The read happened several layers below
it, in code the test never named. Two seams now exist for this:
`registerSubscriptionCredentialProbe` makes the billing probe agree with a fake
credential, and `_setChatCapabilityCachePathForTest` points the chat filter at a
test-owned catalog.

Before calling a test that reaches routing, billing or the picker green, ask what it
would read with an empty `~/.claudish`. CI is the only place that state is empty.

The same CI run showed a third red that was not this class:
`team-cli-signal.test.ts` exited 0 instead of 130 on SIGINT in 5 of 6 local runs,
on `main`'s code as well. `shutdown()` in `pane/pane-registry.ts` awaited a reap
whose last waits (the pane watcher, `waitForExit`'s timer) are unref'd, so Bun
drained the event loop and exited 0 before `process.exit(code)`. The shutdown now
holds the loop with an interval until the reap ends. A test of an exit code under
signals needs `--rerun-each`: one run hides a race that loses more often than it wins.

## A test run never writes into a real session's records (the preload)

A suite run inside a claudish pane (a `create_session` runner, a `team` slot) inherits the pane's
session variables, and `captureUpstreamError` appended the suite's test doubles (`stub`,
`fixture-upstream-error`) to `~/.claudish/sessions/<id>/upstream-errors.jsonl`, so that session's
`get_diagnostics` listed them as upstream failures (`model-failures-2026-10-21.md`, D5).

`scripts/test-preload.ts` deletes `SESSION_ENV_VARS` from `process.env` before the first test file
loads. The six names live in the import-free `scripts/session-env-vars.ts`, each the literal of the
production constant whose writer follows it: `CLAUDISH_UPSTREAM_ERROR_LOG`, `CLAUDISH_HOOK_INBOX`,
`CLAUDISH_HOOK_SESSION`, `CLAUDISH_TOKEN_FILE`, `CLAUDISH_PUBLISHED_TOKEN_FILE`,
`CLAUDISH_PANE_CHILD`. Neither file imports production code: that would load `hooks/`, `config.ts`
and the token tracker ahead of the module-scope snapshots tests rely on. A new session-record
writer means a new name in that list.

**Three bunfig.toml files** register the preload: the repo root, `packages/cli` and
`packages/macos-bridge`. bun reads `bunfig.toml` from the working directory only and never walks
up (measured on 1.3.10 and 1.4.0), and the suite runs from all three.

**The trap: a child spawned with no `env` option gets the ORIGINAL environment back.** Measured
2026-10-22: `Bun.spawn`/`Bun.spawnSync` on 1.3.10 and 1.4.0, and `node:child_process` on 1.3.10 (the
CI pin; 1.4.0's `child_process` sees the deletion). So the preload covers in-process writers (D5's
observed records) and children given `env: { ...process.env }`, and two more layers close the rest:

- `scripts/guard-real-config.ts` deletes the same names from the OS environment of a `test:safe`
  run, so no descendant can inherit them.
- `scripts/spawn-env.test.ts` fails on any `Bun.spawn`, `Bun.spawnSync` or `node:child_process`
  spawn/exec/fork in test code (`*.test.ts(x)` and anything under a `test-helpers/` directory)
  whose options are not an object literal with an `env` key. It parses with the TypeScript
  compiler API, so a comment cannot satisfy it. A site whose options cannot be read statically goes
  in its allowlist with the file, the line text and the reason. 42 sites lacked `env` when it
  landed; each got `env: { ...process.env }`.

Two pane tests "fail inside a pane by design" (`launcher/magmux-wrapper.test.ts`,
`team-grid.e2e.test.ts`). With `CLAUDISH_PANE_CHILD`, `CLAUDISH_PANE_CWD` and `MAGMUX_SOCK` set,
magmux-wrapper measured 16 pass / 9 fail both before and after the preload: the 9 come from
`MAGMUX_SOCK` (the ambient-multiplexer branch), which is not a session-record variable and stays
inherited. team-grid.e2e was 7 / 0 both times in that simulation.

## The home guard: every `bun test` runs on a temporary HOME with the Keychain off

**What happened (2026-11-03, MTL-372 review round 4).** A plain `bun test` ran the legacy Codex
file move against the developer's REAL `~/.claudish` and Keychain. `CodexPoolHalf.getRequestAuth`
starts the move on every Codex sign, and its only test-side guard was `CLAUDISH_DISABLE_KEYCHAIN=1`,
which `test:safe` sets and a plain `bun test` did not.

**What the preload does now** (`scripts/test-preload.ts`, before any test file loads):

- The three prevention flags `test:safe` sets: `CLAUDISH_DISABLE_KEYCHAIN=1`,
  `CLAUDISH_DISABLE_OP=1` and `CLAUDISH_DISABLE_CATALOG_WARM=1`, each unless the environment already
  states a value. The catalog flag became necessary with the empty `HOME`: without it
  `handlers/explicit-spec-no-credential.test.ts` and `unregistered-credential-name.test.ts` (3
  tests) live-fetch the hosted catalog past their 5 s timeout; under the real `HOME` they had been
  reading the developer's cached catalog, the class described above.
- `HOME` becomes a fresh `claudish-test-home-*` directory under the system temp dir, removed at
  exit, unless the inherited `HOME` is already under a temp directory (a parent test that spawned
  this `bun test` with its own throwaway home keeps it). The one temp `HOME` that is always
  replaced is the guard's run home, the value of `CLAUDISH_GUARD_RUN_HOME`: every `bun test`
  process of a `test:safe` run inherits it, so keeping it would let them read each other's files.
- `os.homedir()` follows `process.env.HOME`. **Assigning `HOME` is not enough under Bun.** Measured
  on 1.4.0: `os.homedir()` and `os.userInfo().homedir` return the HOME the process STARTED with,
  whatever `process.env.HOME` says later, and a named `import { homedir } from "node:os"` is not
  reached by patching the `os` object (`require("os")` is). `profile-config.ts` builds its config
  path from `homedir()` at module load, so an env-only preload would have left the default config,
  and the move's "default config" check, on the real home. The preload therefore patches the CJS
  object and `mock.module`s both `node:os` and `os`.

`scripts/test-preload-home.test.ts` proves it from all three bunfig directories: a check file run
under `bun test` with a non-temporary stand-in `HOME` sees a temp home from `process.env.HOME`, a
named import, a module-load constant, the namespace, `require("os")` and `userInfo()`, plus the flag.
It fails 4/5 with the previous preload and 3/5 with an env-only one.

**Which files reached the move.** A static import scan found 247 of 620 test files that can load
`legacy-move.ts`. Each ran alone under the PREVIOUS preload with a throwaway stand-in `HOME` holding a
fake `codex-oauth.json`, a recorder in place of `startLegacyCodexMove` (it asks the real
`legacyMoveApplies`, never moves), every `Bun.spawn`/`spawnSync` of `security` intercepted, and a
fake `security` first on `PATH`. A fake on `PATH` alone is NOT a safe harness: `keychain.ts` spawns
the absolute `/usr/bin/security`. One file started the move: `auth/credentials/codex-pool-legacy-2a.test.ts`
(5 signs, each due). `billing-probe.test.ts` reached the trigger 5 times, never due. Two e2e files
(`mcp-session/e2e-sessions.test.ts`, `team-grid.e2e.test.ts`) ran a bare `security
find-generic-password` (existence only, no `-w`) through `claude-runner.ts`'s Claude Code login check:
a read of the login keychain, not the move. Under the new preload the same harness records zero due
moves.

**Not covered by the preload:** a child spawned with no `env` option gets the original
environment, real `HOME` included (the trap above); `spawn-env.test.ts` forbids that in test
code, but production code a test calls (`claude-runner.ts` spawning `security`) is outside its
reach. Under `test:safe` that gap is closed: the original environment is the guard's, whose `HOME`
is the run home, so such a child writes there, never to the real `~/.claudish`, and the guard's
tripwire fails the run naming the file. A hand-run `bun test` still has the gap.

## The network guard: a request that leaves the machine fails its test

Seven tests of `providers/routing-rules.test.ts` set a dummy key and so made `route()` ask five
vendor hosts for their model lists on every run. Model discovery catches a failed request and
answers an empty list, so the tests stayed green.

`scripts/test-preload-network.ts` wraps `globalThis.fetch` before any test file loads. A fetch or
a `fetch.preconnect` to any host but the ones below is refused, and a global hook in the preload
then fails the test, because the refusal alone would be caught like the 401 was. The failure names
the address (origin and path only, never the user, query, headers or body), the first claudish stack
frame and the test file when the stack reaches it.

`fetch`'s `proxy` option is held to the same rule, since a loopback address behind a remote proxy
leaves the machine too. A proxy with no readable host (`host:3128`, with no scheme) is refused
without quoting it, because a password can stand anywhere in it.

**Let through:** loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`, `0.0.0.0`), `data:`,
`file:`, `blob:` and unix-socket requests, and two reserved ranges no host can hold: names under
`.invalid` (RFC 2606) and 192.0.2.0/24 (RFC 5737, TEST-NET-1). The recovery tests and
`transient-retry-slow-net.test.ts` need the operating system's real DNS failure and a connection
that really hangs, which no loopback server gives. `.test` and `.example` are refused.

**Which test turns red** (measured on Bun 1.3.10 and 1.5.0): a throw in a preload's `afterEach`
fails the test that just ended, inside `describe.concurrent` too. A request made after its test
ended fails the next test to end, or the preload's `afterAll`, which runs once per process after
the last file. So the run is always red, but in a concurrent group, or for work a test did not
wait for, the reported test can be a neighbour: read the stack frame, not only the name. Nothing
runs after that last `afterAll`, which waits 50 ms for such work; a request that would start later
dies with the process.

**To fix a red one,** stub the request in the test that causes it: replace `globalThis.fetch` for
that address only and restore it, or register a discovery fetcher
(`registerModelDiscoveryFetcher`). Never silence the guard for a file.

**NOT covered:** `Bun.fetch` and `import { fetch } from "bun"` (a read-only property on both
versions; `scripts/test-preload-network.test.ts` fails on either in the source instead),
the untyped `fetch({ url })` form, a proxy named by an environment variable (`HTTP_PROXY`),
`node:http`, `undici`, WebSocket and raw sockets, a redirect from a loopback server to another
host, a child process that is not itself `bun test` (a claudish CLI or MCP server a test starts),
and a `bun test` child started with a `cwd` that has no `bunfig.toml` (a temporary home): it loads
no preload at all.

## Live tests: one switch, `CLAUDISH_TEST_LIVE=1`

Some tests call a real provider or a real Claude Code: `model-catalog.test.ts` group 3,
`handlers/fallback-handler.test.ts` groups 2 to 4, `handlers/default-provider-e2e.test.ts` groups
B to E, `zai-glm.e2e.test.ts`, `team-grid.e2e.test.ts`, `mcp-session/e2e-sessions.test.ts`,
`pane/pane-live-claude.integration.test.ts` and the full-fidelity case of
`transient-retry-slow-net.test.ts`. They run only with `CLAUDISH_TEST_LIVE=1` and the key they
need in the environment. The switch leaves the credentials and the network alone
(`liveTestsRequested` in the preload and the guard, `LIVE_TESTS` in
`test-helpers/live-tests.ts`); `hasCredential` answers false without it, because a key in the
shell is not consent to spend. A person sets it for one run and names one file; no script or
workflow sets it.

**With `CLAUDISH_SKIP_LIVE_E2E=1` set as well, skip wins everywhere:** the live tests skip, the
credentials are removed and the network guard is on. `liveTestsRequested`
(`scripts/provider-credential-vars.ts`) is the only place that decides it; `LIVE_TESTS` calls it.

The home guard still applies to a live run, so a key kept only in `~/.claudish/config.json`, the
Keychain or 1Password is not found: export it.

## Clearing provider keys: derive the list, never hand-write it

**The preload deletes them for every `bun test`** (`scripts/provider-credential-vars.ts`): every
provider credential and base-URL variable, `CLAUDE_CODE_OAUTH_TOKEN`, and any
`CUSTOM_<NAME>_KEY`. The preload may not load production code, so that file is a literal list;
`scripts/test-preload-credentials.test.ts` compares it with the derivation below and names a
missing or an extra one, so a new provider adds its names there. `guard-real-config.ts` deletes
the same names from the environment of a `test:safe` run, for a child spawned with no `env`
option. A test that sets keys of its own still clears them itself. **A test that starts a `bun test`
child and needs a key there sets it inside the child, after the preload ran:** one handed over in the
spawn's `env` is deleted, and an assertion that the key is not used then passes for no reason.

`routing-rules.test.ts` cleared a hand list of 24 key names that missed `POE_API_KEY` and every
bundled vendor's key (D4). `test-helpers/provider-credential-env.ts` derives the list:
`providerCredentialEnvVars()` is every `apiKeyEnvVar`/`apiKeyAliases` in `BUILTIN_PROVIDERS` and
`PREDEFINED_ENDPOINTS` (`providerKeyEnvVars()`), the credential names no definition declares
(taken from the reader's constant where one exists: `DEVIN_API_KEY_ENV`,
`VERTEX_PROJECT_ENV_VARS`), and every `CUSTOM_<NAME>_KEY` present; `providerBaseUrlEnvVars()` is
every declared `baseUrlEnvVars`. `clearProviderCredentialEnv()` deletes both and returns the
restore function. A test that needs "no provider key" uses it, so a new provider cannot reopen the
hole.

## Credential files: seams and a redirected HOME

`GrokOAuth`, `KimiOAuth` and the Devin reader re-read their credential files when they change
(`credential-files.md`), so a test that reaches one without its path seam reads, and through a
refresh may write, the developer's real login. Use `setGrokOAuthPathForTesting`,
`setKimiOAuthPathForTesting`, `setKimiDeviceIdPathForTesting`, `KimiOAuth._resetForTests()` and
`setDevinCredentialsPathForTesting`. A test file that imports `auth/credentials/authority.ts` or
`auth/kimi-oauth.ts` should also run in a child spawned with `HOME` set to a temp directory in the
child's environment (Bun resolves `homedir()` from the environment a process starts with, never
from an in-process assignment), so a missed seam lands there.

## Claude Code's login item: `FakeClaudeCodeItem`, never a keychain

`auth/claude-code-item.test-helper.ts` gives `claude-code-credentials.ts` its deps over a real
temporary directory and spawns nothing. The item lives in memory (on the `credentials-file`
backend, in the directory's `.credentials.json`); every `security` call is checked against the
binding and recorded in `calls` (`op`, service, account, keychain file, `-U`, the line's bytes, the
outcome) instead of being run. A write arrives as the `security -i` line it would send, split by
`securityWords` with `security`'s quoting rules, and must be `add-generic-password -U` on the
binding's own service and account. `grant(mode)` returns a real grant over the fake's deps;
`claudeCodeItemFor(tokens, extra)` builds an item of the shape Claude Code writes.

- **Backends.** `backend: "keychain-file"` (the default) sets `CLAUDE_CONFIG_DIR` and
  `CLAUDISH_KEYCHAIN_FILE`; `credentials-file` sets `CLAUDE_CONFIG_DIR`; `login-keychain` uses
  `<home>/.claude` with the fake's own home as the account database's home. All but
  `login-keychain` also set `CLAUDISH_DISABLE_KEYCHAIN=1`, so claudish's own token store built from
  `fake.env` is a file store. On `login-keychain` that variable would select the credentials-file
  backend, so inject the token store instead.
- **Knobs.** `writeExit`, `writerHangs`, `abandonHangs`, `readExit` (44 is "no such item"),
  `readHangs`, `delayMs` (on the fake clock), `truncateStored`, `dropOtherKeys`, `wrongAccess`,
  `hexReads` (reads print hex, as `security -w` does for non-ASCII data), `targetGone`, and
  `beforeRead(n, fake)` to change the item between steps as a Claude Code refresh or `/login`
  would. Arm a step-specific change on observable state (the first read made while the first lock
  directory exists), not on a read count: the count moves whenever a step adds a read.
- **Processes.** Writer pids start at 70000 in a fake process table; `endProcess(pid)`,
  `reusePid(pid)` (same pid, another start time) and `psFails` drive `writerRunning`.
- **The clock** is `fake.clock`; `sleep` advances it, so a step cap is crossed without waiting.

`switch claude` is crashed at its four points with `CLAUDISH_ACCOUNTS_FAULT` set to
`handoff-exit-after-save`, `handoff-exit-before-send`, `handoff-exit-after-item-write` or
`handoff-exit-before-finish` (`HANDOFF_FAULTS`, `test-upstream.ts`), armed only with a valid
loopback `CLAUDISH_TEST_UPSTREAM`; the process exits 70. Recovery is then driven with
`switch claude --resume` (rows V12b and V12c in `accounts-validation.md`).

A scratch or smoke script follows the rule in `keychain.md`, *Claude Code's login item*: a throwing
`setKeychainTestDeps` before any import, then the scratch environment.

## Pane tests: a real magmux, a fake child, nothing left behind

MCP `team` slots and `create_session` run as interactive Claude Code in headless magmux panes
(`pane-session.md`), so every suite that starts one — `pane/*.integration.test.ts`,
`pane/pane-registry.test.ts`, the MCP session and team suites, `mcp-contract.e2e.test.ts`,
`mcp-shutdown.e2e.test.ts` — runs a REAL `magmux --headless`. The transport's behaviour (frames,
`exit` events, `close_pane`, slow-subscriber drops, socket paths) is magmux's, and a simulated
magmux would test our model of it instead.

**The child is the fake, never Claude Code.** `pane/test-helpers/fake-interactive-child.ts` is
started through `CLAUDISH_BIN` (a `*.ts` value becomes `bun --no-env-file run <file>`). It draws
the REPL with lines copied from the phase-2 screen fixtures, reads raw keystrokes with the key semantics measured
from the real REPL, and writes its transcript by TEMPLATING real records — never hand-written ones.
A scenario is chosen by `--model fake-<scenario>`, or, in the contract suites' marker mode
(`contract-fake-model`), by markers in the prompt: `@@TOOL@@`, `@@HANG@@` (accepted, never
answered), `@@LINGER@@` (answers, holds the end-of-turn record), `@@LATE@@` (a re-wake after the
answer). A file-delivered prompt is answered `ANSWER <model> <sha1 prefix of the reconstructed
file>`, so a test can prove nothing was lost in delivery. `pane-child-real-claudish.integration.test.ts`
is the one place the REAL child claudish runs: this tree's `src/index.ts` launches the fake in
"claude" mode as Claude Code (via `CLAUDE_PATH`) with a native model, so no proxy request is made,
and the fake dumps the argv, env, cwd and `--settings` it was given.

**The environment is built by ALLOWLIST** (`makePaneTestEnv()`, and `serverEnv(layout)` for a
real MCP server), never by deleting from `process.env`: no `ANTHROPIC_*` or provider key survives
because none is listed, and `HOME`, `CLAUDE_CONFIG_DIR`, `ZDOTDIR` and `XDG_CONFIG_HOME` all point
into a temp directory. `CLAUDISH_PANE_ROOT` is a fresh `/tmp/cpt-<8 hex>` per test or layout,
never the user's `/tmp/claudish-mux-<uid>`, whose startup sweep and 48-pane limit belong to the user's own
sessions.

**Drop `CLAUDISH_PANE_CHILD` from any env spread from `process.env`.** The flag reaches everything a
claudish-started session runs ([`pane-session.md`](pane-session.md) § One level of nesting), so a
suite launched from inside one (a runner in a `create_session` pane) inherits it. A claudish child
spawned with `...process.env` then refuses to run a model (exit 64, `nested session refused`), and
an MCP server spawned that way lists 4 tools instead of 14. Build the env by allowlist, or set
`CLAUDISH_PANE_CHILD: undefined` explicitly. `scripts/guard-real-config.ts` deletes the flag for
`bun run test:safe` as a second layer; a hand-run `bun test <file>` from such a session gets no
such help.

**Every test asserts that nothing outlived it** (`assertNoOrphans`, `paneOrphans(layout)`): no
process whose argv contains the test's root or a session uuid, no process left in any pane
process group, and no socket, pane record or launcher directory in the root. That assertion is
what proves the reap; a green suite without it would hide a REPL left billing.

**A missing magmux is "not checked", never a cause.** Without magmux these suites skip with
`magmux not installed — not checked` (the gated-diagnostic rule above). No GitHub workflow runs
a pane suite. Before a release tag their essential files run on a Mac, against the release
pinned in `.github/magmux.env` (sha-256 checked), with
`bun run test:macos` (`scripts/test-macos.ts`; `--full` and the weekly macOS run take every pane
file, see "Test tiers" above), which fails rather than skips when it finds no magmux, because a
pane suite that skipped everything is green on nothing.

**Time is a seam, and a budget measures a code path, not wall-clock under contention.**
`PaneSessionOptions.timings` scales the quiet windows, the degraded-mode entry and the resend delay
for tests (production never passes it), and the integration suite runs its groups with
`describe.concurrent` (43 tests in ~50 s instead of ~250 s), each test owning its env and root. Two
measured traps:

- At a load average of 85–88 from another session, one full run produced 14 timing failures across
  the pane, registry and session-manager suites — and also exposed a real defect (`shutdownAll`
  skipped starts still in flight), so a red run under load still needs reading before it is
  dismissed.
- REQ-18 asserted the team record's `meta.json` within 1 s of `team(mode:"run")` returning. With
  panes, `run` returns once each prompt is accepted, so that interval also held the fake's turn and
  the 500 ms settle corroboration, and it failed at 1,013–1,014 ms under load while the record path
  took milliseconds. It now measures from the run's settle (the last slot's `completedAt`) to the
  record's `completedAt`, and still fails (1,505 ms) when the end is delayed onto a later poll.
  Measure the thing the requirement is about; never just raise the number.

**Fixtures are real captures, and a test greps them.** `pane/test-fixtures/` holds screens,
transcripts, frames, token files and a `ps` table from Claude Code 2.1.290 in a headless pane
(`reports/mcp-magmux-panes/phase2-captures.md`); the two corpus slices were redacted with
`scripts/redact-transcript-fixture.ts`. `fixtures-redaction.test.ts` fails on a home path, a
credential or an e-mail address in any of them.

**Live pane tests are opt-in.** `pane-live-claude.integration.test.ts` drives the REAL Claude Code
(native haiku) through `PaneSession` and spends money, so it runs only when asked:

```bash
CLAUDISH_TEST_LIVE=1 CLAUDE_CODE_OAUTH_TOKEN=<token> \
  bun test packages/cli/src/pane/pane-live-claude.integration.test.ts
```

The config directory is hermetic, and a hermetic config directory is "Not logged in": Claude Code
keys its keychain item by config directory, so redirecting `HOME` or `CLAUDE_CONFIG_DIR` loses the
login. The token therefore comes from the operator's environment; the test never reads the
keychain or `~/.claude`. Likewise `bun run test:mcp` (`mcp-e2e/`) needs live 1Password and the real
config and is not part of `test:safe`. To drive one session by hand, use `scripts/pane-drive.ts`
(`--fake <scenario>` for the hermetic fake).
