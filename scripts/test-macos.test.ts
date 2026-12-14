import { describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SLICE_DEADLINE_MS,
  SLICE_GRACE_MS,
  SLICE_INTERRUPT_GRACE_MS,
  SLICE_LONGEST_MS,
  SLICE_PIPE_WAIT_MS,
  discover,
  groupOf,
} from "../packages/cli/scripts/ci-tests.ts";
import { TEST_SLOT_HELD_ENV } from "../packages/cli/scripts/test-slots.ts";
import { SCENARIOS, removeCanaryOutput } from "./boot-canary.output.ts";
import {
  ADVISORY_PART,
  BLIND_BUN,
  CANARY_STEP,
  GATE_RUNS,
  GATE_SLICE_COUNT,
  LATEST_CANARY_STEP,
  LATEST_FACTS_STEP,
  NO_ENV_FILE,
  STEP_GRACE_MS,
  SURVIVOR_GRACE_MS,
  advisoryResults,
  assertUniqueStepNames,
  binaryKindOf,
  bunPinOf,
  bunVersionOf,
  bunxCacheDir,
  bunxCachePlaceholder,
  canaryOutputDir,
  compareVersions,
  fetchPinnedBun,
  finishStep,
  forwardSignal,
  gateJobs,
  gateRed,
  gateTestBudget,
  installPinnedClaudeCode,
  launchArgv,
  parseClaudeCodePin,
  parseGateArgs,
  parseMagmuxPin,
  planSteps,
  reportedClaudeCodeVersion,
  runSteps,
  runsCanary,
  runsPackageScript,
  sliceConcurrency,
  startStep,
  stepEnv,
  survivorGraceMs,
  verifySha256,
  waitWithDeadline,
  writeAdvisoryOut,
} from "./test-macos.ts";
import type { RunningStep, StepResult } from "./test-macos.ts";
import { failingTests } from "./weekly-macos-tests.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "test-macos-test-"));
}

const WORKFLOW = readFileSync(
  join(import.meta.dir, "..", ".github", "workflows", "test.yml"),
  "utf8"
);

const PLAN_INPUT = {
  root: "/repo",
  hermetic: { version: "1.3.10", exe: "/b/1.3.10/bun" },
  blind: { version: "1.4.0", exe: "/b/1.4.0/bun" },
  release: { version: "latest", exe: "/b/latest/bun" },
  scriptTests: ["./scripts/a.test.ts"],
  canary: { claude: "/cc/claude", out: "/out/canary" },
  factsReport: "/run/claude-facts-latest.json",
};
const STEPS = planSteps({ ...PLAN_INPUT, tier: "full" }).flatMap((g) => g.steps);
const ESSENTIAL = planSteps({ ...PLAN_INPUT, tier: "essential" });

describe("tiers", () => {
  const hermeticArgs = (steps: { args: string[] }[]) =>
    steps.find((s) => s.args.includes("scripts/ci-tests.ts"))?.args ?? [];

  test("the default gate runs the essential tier of the hermetic groups", () => {
    const args = hermeticArgs(ESSENTIAL.flatMap((g) => g.steps));
    expect(args.slice(args.indexOf("--tier"), args.indexOf("--tier") + 2)).toEqual([
      "--tier",
      "essential",
    ]);
    expect(args.indexOf("--tier")).toBeLessThan(args.indexOf("--"));
  });

  test("--full runs the full tier of the hermetic groups", () => {
    const args = hermeticArgs(STEPS);
    expect(args.slice(args.indexOf("--tier"), args.indexOf("--tier") + 2)).toEqual([
      "--tier",
      "full",
    ]);
  });

  test("both tiers run every group ci-tests.ts knows, idle included", () => {
    const groups = new Set(discover().map(groupOf));
    expect([...groups].sort()).toEqual(["idle", "pane", "rest"]);
    for (const plan of [STEPS, ESSENTIAL.flatMap((g) => g.steps)]) {
      const args = hermeticArgs(plan);
      const runs = args[args.indexOf("--run") + 1] ?? "";
      const planned = new Set(runs.split(",").map((spec) => spec.split("@")[0]));
      expect([...planned].sort()).toEqual([...groups].sort());
    }
  });

  test("the gate slices idle in 3, pane in 6 and rest in 8, each slice once, the groups interleaved", () => {
    expect(GATE_RUNS.split(",")).toEqual([
      "idle@1/3",
      "pane@1/6",
      "rest@1/8",
      "idle@2/3",
      "pane@2/6",
      "rest@2/8",
      "idle@3/3",
      "pane@3/6",
      "rest@3/8",
      "pane@4/6",
      "rest@4/8",
      "pane@5/6",
      "rest@5/8",
      "pane@6/6",
      "rest@6/8",
      "rest@7/8",
      "rest@8/8",
    ]);
    for (const plan of [STEPS, ESSENTIAL.flatMap((g) => g.steps)]) {
      const args = hermeticArgs(plan);
      expect(args[args.indexOf("--run") + 1]).toBe(GATE_RUNS);
    }
  });

  test("the hermetic step runs about half the core count of tests at once", () => {
    expect(GATE_SLICE_COUNT).toBe(17);
    const shapeOf = (cores: number, tier: "essential" | "full", jobs?: number) => {
      const args = hermeticArgs(
        planSteps({ ...PLAN_INPUT, tier, cores, jobs }).flatMap((g) => g.steps)
      );
      return [
        args[args.indexOf("--jobs") + 1],
        args.find((a) => a.startsWith("--max-concurrency")),
      ];
    };
    for (const tier of ["essential", "full"] as const) {
      expect(shapeOf(10, tier)).toEqual(["2", "--max-concurrency=2"]);
      expect(shapeOf(18, tier)).toEqual(["4", "--max-concurrency=2"]);
      expect(shapeOf(4, tier)).toEqual(["1", "--max-concurrency=2"]);
      expect(shapeOf(64, tier)).toEqual(["16", "--max-concurrency=2"]);
      expect(shapeOf(18, tier, 1)).toEqual(["1", "--max-concurrency=2"]);
    }
    for (let cores = 1; cores <= 128; cores++) {
      const jobs = gateJobs(cores);
      expect(jobs).toBeGreaterThanOrEqual(1);
      expect(jobs).toBeLessThanOrEqual(GATE_SLICE_COUNT);
      expect(jobs * sliceConcurrency(cores, jobs)).toBeLessThanOrEqual(gateTestBudget(cores));
    }
    expect(gateTestBudget(1)).toBe(1);
    expect(sliceConcurrency(1)).toBe(1);
  });

  test("--jobs is ci-tests.ts's own argument, before the bun test arguments", () => {
    const args = hermeticArgs(STEPS);
    expect(args.indexOf("--jobs")).toBeGreaterThan(-1);
    expect(args.indexOf("--jobs")).toBeLessThan(args.indexOf("--"));
  });

  test("the gate's idle slices are test.yml's idle shards", () => {
    const job = WORKFLOW.slice(WORKFLOW.indexOf("\n  idle:\n"));
    const shards = job
      .match(/slice: \[([\d, ]+)\]/)?.[1]
      ?.split(",")
      .map((s) => Number(s));
    const count = job.match(/--run idle@\$\{\{ matrix\.slice \}\}\/(\d+)/)?.[1];
    expect(shards).toBeDefined();
    expect(count).toBeDefined();
    const idle = GATE_RUNS.split(",").filter((spec) => spec.startsWith("idle"));
    expect(idle).toEqual((shards ?? []).map((i) => `idle@${i}/${count}`));
  });

  test("the blind hook tests and S1 hook loading are weekly; the rest runs in both tiers", () => {
    const names = ESSENTIAL.flatMap((g) => g.steps.map((s) => s.name));
    expect(names).toEqual([
      "build:cli",
      `hermetic ${GATE_RUNS}`,
      "macos-bridge tests",
      "script tests",
      CANARY_STEP,
      "Antigravity HTTP client tests",
    ]);
    expect(STEPS.map((s) => s.name)).toEqual([
      ...names.slice(0, 5),
      "blind hook tests",
      names[5],
      "S1 hook loading",
    ]);
  });

  test("both tiers boot the given Claude Code under the hermetic Bun, from the repo root", () => {
    for (const plan of [STEPS, ESSENTIAL.flatMap((g) => g.steps)]) {
      const canary = plan.find((s) => s.name === CANARY_STEP);
      expect(canary?.cwd).toBe("/repo");
      expect(canary?.args).toEqual([
        "/b/1.3.10/bun",
        NO_ENV_FILE,
        "scripts/boot-canary.ts",
        "--bin",
        "/cc/claude",
        "--out",
        "/out/canary",
      ]);
    }
  });

  test("the essential gate plans no step under the release Bun, so it fetches none", () => {
    expect(ESSENTIAL.map((g) => g.bun.version)).toEqual(["1.3.10", "1.4.0"]);
  });

  test("parseGateArgs reads --dry-run and --full, and refuses anything else", () => {
    expect(parseGateArgs([])).toEqual({ dryRun: false, tier: "essential" });
    expect(parseGateArgs(["--full", "--dry-run"])).toEqual({ dryRun: true, tier: "full" });
    expect(() => parseGateArgs(["--ful"])).toThrow(/--ful/);
  });

  test("parseGateArgs reads --part k/n and refuses a bad part or --part with --full", () => {
    expect(parseGateArgs(["--part", "3/7"])).toEqual({
      dryRun: false,
      tier: "weekly",
      part: { k: 3, n: 7 },
    });
    for (const bad of [[], ["0/7"], ["8/7"], ["3"], ["a/7"], ["--dry-run"]]) {
      expect(() => parseGateArgs(["--part", ...bad])).toThrow(/--part/);
    }
    expect(() => parseGateArgs(["--part", "1/7", "--full"])).toThrow(/--full/);
  });

  test("parseGateArgs reads --jobs n beside the other flags and refuses a bad n", () => {
    expect(parseGateArgs(["--full", "--jobs", "1"])).toEqual({
      dryRun: false,
      tier: "full",
      jobs: 1,
    });
    expect(parseGateArgs(["--part", "2/7", "--jobs", "2"])).toEqual({
      dryRun: false,
      tier: "weekly",
      part: { k: 2, n: 7 },
      jobs: 2,
    });
    for (const bad of [[], ["0"], ["x"], ["1.5"], ["--full"]])
      expect(() => parseGateArgs(["--jobs", ...bad])).toThrow(/--jobs/);
  });
});

describe("a nightly part", () => {
  const partSteps = (k: number) =>
    planSteps({ ...PLAN_INPUT, tier: "weekly", part: { k, n: 7 }, cores: 18 }).flatMap(
      (g) => g.steps
    );

  test("runs the k-th of n slices of every group on the weekly tier, after the build", () => {
    const steps = partSteps(3);
    expect(steps.map((s) => s.name)).toEqual([
      "build:cli",
      "hermetic idle@3/7,pane@3/7,rest@3/7",
      LATEST_FACTS_STEP,
    ]);
    const args = steps[1]?.args ?? [];
    expect(args[args.indexOf("--run") + 1]).toBe("idle@3/7,pane@3/7,rest@3/7");
    expect(args[args.indexOf("--tier") + 1]).toBe("weekly");
    expect(args.slice(args.indexOf("--jobs"), args.indexOf("--jobs") + 2)).toEqual(["--jobs", "3"]);
    expect(args).toContain("--max-concurrency=3");
    expect(gateJobs(18, 3) * sliceConcurrency(18, gateJobs(18, 3))).toBeLessThanOrEqual(
      gateTestBudget(18)
    );
  });

  test("exactly one part runs the advisory boot canary on npm's latest Claude Code", () => {
    const withIt = [1, 2, 3, 4, 5, 6, 7].filter((k) =>
      partSteps(k).some((s) => s.name === LATEST_CANARY_STEP)
    );
    expect(withIt).toEqual([ADVISORY_PART]);
    const step = partSteps(ADVISORY_PART).find((s) => s.name === LATEST_CANARY_STEP);
    expect(step?.advisory).toBe(true);
    expect(step?.args).toEqual([
      PLAN_INPUT.hermetic.exe,
      NO_ENV_FILE,
      "scripts/boot-canary-latest.ts",
      "--out",
      join(PLAN_INPUT.canary.out, "latest"),
    ]);
  });

  test("every part runs the advisory Claude Code facts check on npm's latest", () => {
    for (let k = 1; k <= 7; k++) {
      const facts = partSteps(k).filter((s) => s.name === LATEST_FACTS_STEP);
      expect(facts).toHaveLength(1);
      expect(facts[0]?.advisory).toBe(true);
      expect(facts[0]?.args).toEqual([
        PLAN_INPUT.hermetic.exe,
        NO_ENV_FILE,
        "scripts/claude-facts-latest.ts",
        "--out",
        PLAN_INPUT.factsReport,
      ]);
      expect(facts[0]?.report).toBe(PLAN_INPUT.factsReport);
    }
  });

  test("every tier and every nightly part names each step once", () => {
    const plans = [
      ...(["essential", "full"] as const).map((tier) => planSteps({ ...PLAN_INPUT, tier })),
      ...[1, 2, 3, 4, 5, 6, 7].map((k) =>
        planSteps({ ...PLAN_INPUT, tier: "weekly", part: { k, n: 7 } })
      ),
    ];
    for (const plan of plans) {
      const names = plan.flatMap((g) => g.steps.map((s) => s.name));
      expect(new Set(names).size).toBe(names.length);
    }
  });

  test("a plan that names two steps alike throws", () => {
    const step = { name: "script tests" };
    expect(() => assertUniqueStepNames([{ steps: [step] }, { steps: [step] }])).toThrow(
      /script tests/
    );
    expect(() => assertUniqueStepNames([{ steps: [step, { name: "b" }] }])).not.toThrow();
  });

  test("no tier outside a nightly part runs the facts check", () => {
    for (const tier of ["essential", "full"] as const) {
      const names = planSteps({ ...PLAN_INPUT, tier }).flatMap((g) => g.steps.map((s) => s.name));
      expect(names).not.toContain(LATEST_FACTS_STEP);
    }
  });

  test("an advisory step's report is carried into its result; one that cannot be read is left out", () => {
    const steps = [
      { name: "a", advisory: true as const, report: "/r/a.json" },
      { name: "b", advisory: true as const, report: "/r/missing.json" },
      { name: "c", advisory: true as const },
    ];
    const read = (path: string) => (path === "/r/a.json" ? { version: "2.1.400" } : undefined);
    expect(
      advisoryResults(
        steps,
        [
          { name: "a", code: 1 },
          { name: "b", code: 2 },
          { name: "c", code: 0 },
        ],
        read
      )
    ).toEqual([
      { name: "a", pass: false, code: 1, report: { version: "2.1.400" } },
      { name: "b", pass: false, code: 2, reportUnreadable: true },
      { name: "c", pass: true, code: 0 },
    ]);
  });

  test("the facts check runs after a failed build, under a deadline", () => {
    for (let k = 1; k <= 7; k++) {
      const facts = partSteps(k).find((s) => s.name === LATEST_FACTS_STEP);
      expect(facts?.independent).toBe(true);
      // npm view, npm pack and --version each have their own limit inside it
      expect(facts?.deadlineMs ?? 0).toBeGreaterThan(690_000);
    }
    expect(partSteps(1).find((s) => s.name === LATEST_CANARY_STEP)?.independent).toBeUndefined();
  });

  test("a failed build skips every step but an independent one, and the gate stays red", async () => {
    const ran: string[] = [];
    const steps = [
      { name: "build", stopOnFailure: true },
      { name: "tests" },
      { name: "canary", advisory: true as const },
      { name: "facts", advisory: true as const, independent: true as const },
      { name: "blind" },
    ];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return { code: step.name === "build" ? 1 : 0, signal: null };
    });
    expect(ran).toEqual(["build", "facts"]);
    expect(results).toEqual([
      { name: "build", code: 1 },
      { name: "facts", code: 0 },
    ]);
    expect(gateRed(steps, results)).toBe(true);
    expect(advisoryResults(steps, results)).toEqual([{ name: "facts", pass: true, code: 0 }]);
  });

  test("an independent advisory step after green required steps leaves the gate green", async () => {
    const steps = [
      { name: "build", stopOnFailure: true },
      { name: "facts", advisory: true as const, independent: true as const },
    ];
    const results = await runSteps(steps, async (step) => ({
      code: step.name === "facts" ? 2 : 0,
      signal: null,
    }));
    expect(gateRed(steps, results)).toBe(false);
  });

  test("a signal still ends the run before an independent step", async () => {
    const ran: string[] = [];
    const steps = [{ name: "tests" }, { name: "facts", independent: true as const }];
    await runSteps(steps, async (step) => {
      ran.push(step.name);
      return { code: null, signal: "SIGTERM" };
    });
    expect(ran).toEqual(["tests"]);
  });

  test("a signal that ends an advisory step's own process is recorded, and the run goes on", async () => {
    const ran: string[] = [];
    const steps = partSteps(7);
    const factsAt = steps.findIndex((s) => s.name === LATEST_FACTS_STEP);
    const after = steps.slice(factsAt + 1).map((s) => s.name);
    expect(after).toEqual(["blind hook tests", "S1 hook loading"]);
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return step.name === LATEST_FACTS_STEP
        ? { code: null, signal: "SIGKILL" as const }
        : { code: 0, signal: null };
    });
    expect(ran).toEqual(steps.map((s) => s.name));
    expect(results.find((r) => r.name === LATEST_FACTS_STEP)).toEqual({
      name: LATEST_FACTS_STEP,
      code: 137,
      signal: "SIGKILL",
    });
    expect(gateRed(steps, results)).toBe(false);
    expect(advisoryResults(steps, results, () => undefined)).toEqual([
      {
        name: LATEST_FACTS_STEP,
        pass: false,
        code: 137,
        signal: "SIGKILL",
        reportUnreadable: true,
      },
    ]);
  });

  test("a signal to the gate during an advisory step ends the run", async () => {
    const ran: string[] = [];
    const steps = [{ name: "facts", advisory: true as const }, { name: "blind" }];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return { code: null, signal: "SIGTERM" as const, interrupted: true as const };
    });
    expect(ran).toEqual(["facts"]);
    expect(gateRed(steps, results)).toBe(true);
  });

  test("a signal that ends a required step still ends the run", async () => {
    const ran: string[] = [];
    const steps = [
      { name: "tests" },
      { name: "facts", advisory: true as const },
      { name: "blind" },
    ];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return step.name === "tests"
        ? { code: null, signal: "SIGKILL" as const }
        : { code: 0, signal: null };
    });
    expect(ran).toEqual(["tests"]);
    expect(gateRed(steps, results)).toBe(true);
  });

  test("a step that timed out is recorded as exit 2 and timed out, and the run goes on", async () => {
    const ran: string[] = [];
    const steps = [
      { name: "facts", advisory: true as const },
      { name: "after", advisory: true as const },
    ];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return step.name === "facts"
        ? { code: 2, signal: null, timedOut: true as const }
        : { code: 0, signal: null };
    });
    expect(ran).toEqual(["facts", "after"]);
    expect(results[0]).toEqual({ name: "facts", code: 2, timedOut: true });
    expect(advisoryResults(steps, results)[0]).toEqual({
      name: "facts",
      pass: false,
      code: 2,
      timedOut: true,
    });
    expect(gateRed(steps, results)).toBe(false);
  });

  test("an --advisory-out file that cannot be written is logged and does not throw", () => {
    const warned: string[] = [];
    expect(() =>
      writeAdvisoryOut("/nonexistent-dir-of-test-macos/a.json", [], (l) => warned.push(l))
    ).not.toThrow();
    expect(warned.join("\n")).toContain("/nonexistent-dir-of-test-macos/a.json");
    const dir = tempDir();
    try {
      writeAdvisoryOut(join(dir, "a.json"), [{ name: "x" }], (l) => warned.push(l));
      expect(JSON.parse(readFileSync(join(dir, "a.json"), "utf8"))).toEqual([{ name: "x" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the advisory canary writes inside the canary directory the gate reserved and prints", () => {
    const step = partSteps(ADVISORY_PART).find((s) => s.name === LATEST_CANARY_STEP);
    const args = step?.args ?? [];
    const out = args[args.indexOf("--out") + 1] ?? "";
    expect(out.startsWith(`${PLAN_INPUT.canary.out}/`)).toBe(true);
  });

  test("a red advisory step does not make the gate red; any other red step does", () => {
    const steps = [{ name: "a" }, { name: "b", advisory: true as const }];
    expect(
      gateRed(steps, [
        { name: "a", code: 0 },
        { name: "b", code: 1 },
      ])
    ).toBe(false);
    expect(
      gateRed(steps, [
        { name: "a", code: 1 },
        { name: "b", code: 0 },
      ])
    ).toBe(true);
    // a step that never ran is red, advisory or not
    expect(gateRed(steps, [{ name: "a", code: 0 }])).toBe(true);
    expect(
      advisoryResults(steps, [
        { name: "a", code: 0 },
        { name: "b", code: 1 },
      ])
    ).toEqual([{ name: "b", pass: false, code: 1 }]);
  });

  test("--advisory-out names the file the advisory results go to", () => {
    expect(parseGateArgs(["--part", "1/7", "--advisory-out", "/l/a.json"])).toEqual({
      dryRun: false,
      tier: "weekly",
      part: { k: 1, n: 7 },
      advisoryOut: "/l/a.json",
    });
    expect(() => parseGateArgs(["--part", "1/7", "--advisory-out"])).toThrow(/--advisory-out/);
  });

  test("the last part also runs the blind hook tests and S1 hook loading", () => {
    expect(partSteps(7).map((s) => s.name)).toEqual([
      "build:cli",
      "hermetic idle@7/7,pane@7/7,rest@7/7",
      LATEST_FACTS_STEP,
      "blind hook tests",
      "S1 hook loading",
    ]);
  });
});

describe("the Claude Code boot canary", () => {
  test("no nightly part boots it", () => {
    for (let k = 1; k <= 7; k++) {
      const steps = planSteps({ ...PLAN_INPUT, tier: "weekly", part: { k, n: 7 } }).flatMap(
        (g) => g.steps
      );
      expect(steps.map((s) => s.name)).not.toContain(CANARY_STEP);
    }
  });

  test("the pin is the version file's one x.y.z line, as the darwin package of the arch", () => {
    expect(parseClaudeCodePin("2.1.296\n", "arm64")).toEqual({
      version: "2.1.296",
      pkg: "@anthropic-ai/claude-code-darwin-arm64",
    });
    expect(parseClaudeCodePin("2.1.296", "x64").pkg).toBe("@anthropic-ai/claude-code-darwin-x64");
  });

  test("a version file that is not one x.y.z line is refused", () => {
    for (const bad of ["", "latest", "2.1", "v2.1.296", "2.1.296\n2.1.297", "2.1.296 --tag x"]) {
      expect(() => parseClaudeCodePin(bad, "arm64")).toThrow(/claude-code\.version/);
    }
  });

  test("the fetched binary's version is the whole first token of --version", () => {
    expect(reportedClaudeCodeVersion("2.1.296 (Claude Code)\n")).toBe("2.1.296");
    // a prerelease of the pinned number is another version
    expect(reportedClaudeCodeVersion("2.1.296-beta.1 (Claude Code)\n")).toBe("2.1.296-beta.1");
    expect(reportedClaudeCodeVersion("")).toBe("");
  });
});

describe("the release Bun", () => {
  const RELEASE = readFileSync(
    join(import.meta.dir, "..", ".github", "workflows", "release.yml"),
    "utf8"
  );

  test("bunVersionOf reads an unquoted version such as latest", () => {
    expect(bunVersionOf("jobs:\n  a:\n    with:\n      bun-version: latest\n", "a")).toBe("latest");
    expect(bunVersionOf('jobs:\n  a:\n    with:\n      bun-version: "1.2.3"\n', "a")).toBe("1.2.3");
  });

  test("test.yml's hooks-loading runs the Bun release.yml builds the binaries with", () => {
    const release = bunVersionOf(RELEASE, "build");
    expect(release).toBeDefined();
    expect(bunVersionOf(WORKFLOW, "hooks-loading")).toBe(release as string);
  });

  test("the s1 hook loading tests run under the release Bun, from the repo root", () => {
    const s1 = STEPS.find((s) => s.args.includes("packages/cli/src/hooks/s1-probe/"));
    expect(s1?.cwd).toBe("/repo");
    expect(s1?.args).toEqual([
      "/b/latest/bun",
      NO_ENV_FILE,
      "test",
      "packages/cli/src/hooks/s1-probe/",
    ]);
  });
});

describe("the build", () => {
  test("build:cli runs first, under the hermetic Bun, and a failed build stops the gate", () => {
    const first = STEPS[0];
    expect(first?.cwd).toBe("/repo");
    expect(first?.args).toEqual(["/b/1.3.10/bun", NO_ENV_FILE, "run", "build:cli"]);
    expect(first?.stopOnFailure).toBe(true);
    const hermetic = STEPS.findIndex((s) => s.args.includes("scripts/ci-tests.ts"));
    expect(hermetic).toBe(1);
  });

  test("a failed stop-on-failure step runs no further step", async () => {
    const ran: string[] = [];
    const steps = [
      { name: "build", cwd: "/", args: ["build"], stopOnFailure: true },
      { name: "tests", cwd: "/", args: ["tests"] },
    ];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return { code: 1, signal: null };
    });
    expect(ran).toEqual(["build"]);
    expect(results).toEqual([{ name: "build", code: 1 }]);
  });
});

describe("no step loads a .env file", () => {
  test("every Bun a step starts, and the guard, run with --no-env-file", () => {
    for (const step of STEPS) {
      expect(step.args[1]).toBe(NO_ENV_FILE);
      // ci-tests.ts starts one `bun test` per slice; the flag reaches them through `--`.
      if (step.args.includes("scripts/ci-tests.ts")) {
        expect(step.args.slice(step.args.indexOf("--") + 1)).toContain(NO_ENV_FILE);
      }
    }
    // A package script (`bun run test`) starts a second Bun the flag does not reach.
    const bridge = STEPS.find((s) => s.name === "macos-bridge tests");
    expect(bridge?.cwd).toBe("/repo/packages/macos-bridge");
    expect(bridge?.args).toEqual(["/b/1.3.10/bun", NO_ENV_FILE, "test"]);
    const first = STEPS[0] as (typeof STEPS)[number];
    expect(launchArgv(first, "/guard.ts")).toEqual([
      process.execPath,
      NO_ENV_FILE,
      "/guard.ts",
      "--",
      ...first.args,
    ]);
  });

  test("a .env in the step's cwd does not reach the command", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, ".env"), "TEST_MACOS_SYNTHETIC_KEY=sk-synthetic\n");
      // Stands in for guard-real-config.ts, which hands its own environment to the command.
      const wrapper = join(dir, "wrapper.ts");
      writeFileSync(
        wrapper,
        // Bun drops the `--` from process.argv; argv[2] onward is the command.
        'const argv = process.argv.slice(process.argv[2] === "--" ? 3 : 2);\n' +
          "const r = Bun.spawnSync(argv, { env: process.env, stdout: 'inherit' });\n" +
          "process.exit(r.exitCode ?? 1);\n"
      );
      const out = join(dir, "seen.txt");
      const print = `require("fs").writeFileSync(${JSON.stringify(out)}, process.env.TEST_MACOS_SYNTHETIC_KEY ?? "absent")`;
      const step = { name: "probe", cwd: dir, args: [process.execPath, NO_ENV_FILE, "-e", print] };
      const run = startStep(launchArgv(step, wrapper), {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
      });
      expect((await run.exited).code).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("absent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a step that runs a package script turns env-file loading off in every Bun below it", () => {
    const build = STEPS.find((s) => s.name === "build:cli") as (typeof STEPS)[number];
    expect(runsPackageScript(build)).toBe(true);
    expect(stepEnv(build, "/b", "/m").BUN_OPTIONS).toBe(NO_ENV_FILE);
    // Test steps start `bun test` (or ci-tests.ts) directly; their tests own their children's env.
    for (const step of STEPS.filter((s) => s !== build)) {
      expect(runsPackageScript(step)).toBe(false);
      expect(stepEnv(step, "/b", "/m").BUN_OPTIONS).toBeUndefined();
    }
  });

  test("every step carries the held-slot marker: the gate's one test slot covers its ci-tests.ts runs", () => {
    for (const step of STEPS) expect(stepEnv(step, "/b", "/m")[TEST_SLOT_HELD_ENV]).toBe("1");
  });

  test("a .env does not reach a Bun that a package script starts, two levels down", async () => {
    const dir = tempDir();
    try {
      // The build step's shape: `bun run build:cli` → `cd packages/cli && bun run build` →
      // `bun run <file>`, each nested Bun found on PATH.
      const sub = join(dir, "sub");
      const bin = join(dir, "bin");
      mkdirSync(sub);
      mkdirSync(bin);
      symlinkSync(process.execPath, join(bin, "bun"));
      for (const d of [dir, sub]) {
        writeFileSync(join(d, ".env"), "TEST_MACOS_SYNTHETIC_KEY=sk-synthetic\n");
        writeFileSync(join(d, ".env.local"), "TEST_MACOS_SYNTHETIC_LOCAL=sk-synthetic\n");
      }
      const out = join(dir, "seen.txt");
      writeFileSync(
        join(dir, "print.ts"),
        `require("fs").writeFileSync(${JSON.stringify(out)}, ` +
          "`${process.env.TEST_MACOS_SYNTHETIC_KEY ?? 'absent'} " +
          "${process.env.TEST_MACOS_SYNTHETIC_LOCAL ?? 'absent'}`);\n"
      );
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          private: true,
          scripts: { outer: "bun run inner", inner: "cd sub && bun run ../print.ts" },
        })
      );
      const wrapper = join(dir, "wrapper.ts");
      writeFileSync(
        wrapper,
        'const argv = process.argv.slice(process.argv[2] === "--" ? 3 : 2);\n' +
          "const r = Bun.spawnSync(argv, { env: process.env, stdout: 'inherit' });\n" +
          "process.exit(r.exitCode ?? 1);\n"
      );
      const step = { name: "probe", cwd: dir, args: ["bun", NO_ENV_FILE, "run", "outer"] };
      const run = startStep(launchArgv(step, wrapper), {
        cwd: dir,
        env: { ...stepEnv(step, bin, bin), HOME: dir },
      });
      expect((await run.exited).code).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("absent absent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("test:macos reads its Buns from test.yml", () => {
  test("the rest job pins an exact Bun, and the blind Bun is an exact version", () => {
    expect(bunPinOf(WORKFLOW, "rest")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(BLIND_BUN).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("no Bun is read from a macOS job of test.yml", () => {
    const source = readFileSync(join(import.meta.dir, "test-macos.ts"), "utf8");
    expect(source).not.toContain('bunPinOf(workflow, "hermetic")');
    expect(source).not.toContain('bunPinOf(workflow, "blind-hooks")');
    expect(source).toContain('bunPinOf(workflow, "rest")');
  });

  test("a pin is read from its own job, not the next one", () => {
    const yml = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - uses: oven-sh/setup-bun@v2",
      "        with:",
      "          bun-version: latest",
      "  b:",
      "    steps:",
      "      - uses: oven-sh/setup-bun@v2",
      "        with:",
      '          bun-version: "1.2.3"',
    ].join("\n");
    expect(bunPinOf(yml, "a")).toBeUndefined();
    expect(bunPinOf(yml, "b")).toBe("1.2.3");
    expect(bunPinOf(yml, "missing")).toBeUndefined();
  });

  test("a two-space comment inside a job does not end the job", () => {
    const yml = [
      "jobs:",
      "  a:",
      "    runs-on: macos-latest",
      "  # a comment at the job key's indent",
      "    steps:",
      "      - uses: oven-sh/setup-bun@v2",
      "        with:",
      '          bun-version: "1.2.3"',
      "  b:",
      "    steps: []",
    ].join("\n");
    expect(bunPinOf(yml, "a")).toBe("1.2.3");
  });
});

describe("signals", () => {
  test("a forwarded signal reaches the step's whole process group", async () => {
    const dir = tempDir();
    try {
      const pidFile = join(dir, "grandchild.pid");
      const script =
        `const g = require("child_process").spawn("sleep", ["30"], { stdio: "ignore" });\n` +
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));\n` +
        "setInterval(() => {}, 1000);\n";
      const run = startStep([process.execPath, "-e", script], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(25);
      const grandchild = Number(readFileSync(pidFile, "utf8"));
      run.signal("SIGTERM");
      const result = await run.exited;
      expect(result.signal).toBe("SIGTERM");
      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        try {
          process.kill(grandchild, 0);
          await Bun.sleep(25);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the gate stops after a signaled step and reports it red", async () => {
    const ran: string[] = [];
    const steps = ["a", "b", "c"].map((name) => ({ name, cwd: "/", args: [name] }));
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return step.name === "b" ? { code: null, signal: "SIGINT" } : { code: 0, signal: null };
    });
    expect(ran).toEqual(["a", "b"]);
    expect(results.map((r) => r.code)).toEqual([0, 130]);
  });
});

describe("an advisory step that ends by a signal or its deadline", () => {
  const env = (dir: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir });
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const killQuietly = (pid: number | undefined) => {
    if (pid === undefined) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
  /** A wrapper that starts a `sleep` in its own group, writes its pid, then runs `then`. */
  const wrapper = (pidFile: string, then: string) =>
    `const g = require("child_process").spawn("sleep", ["30"], { stdio: "ignore" });\n` +
    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));\n` +
    `${then}\n`;
  const waitForPid = async (pidFile: string) => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await Bun.sleep(25);
    return Number(readFileSync(pidFile, "utf8"));
  };

  test("a killed wrapper's surviving child is stopped before the next step starts, and the run goes on", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "scan.pid");
    let scan: number | undefined;
    try {
      const steps = [
        { name: "facts", advisory: true as const, independent: true as const },
        { name: "hook suites" },
      ];
      let scanAliveWhenNextStarted: boolean | undefined;
      const results = await runSteps(steps, async (step) => {
        if (step.name === "hook suites") {
          scanAliveWhenNextStarted = scan !== undefined && isAlive(scan);
          return { code: 0, signal: null };
        }
        // The wrapper kills itself once its child runs: the child is left in the group.
        const running = startStep(
          [
            process.execPath,
            "-e",
            wrapper(pidFile, 'setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);'),
          ],
          { cwd: dir, env: env(dir) }
        );
        const settled = finishStep(step, running, { interrupted: () => null, cleanupGraceMs: 500 });
        scan = await waitForPid(pidFile);
        return settled;
      });
      expect(results.map((r) => r.name)).toEqual(["facts", "hook suites"]);
      expect(results[0]).toEqual({ name: "facts", code: 137, signal: "SIGKILL" });
      expect(scanAliveWhenNextStarted).toBe(false);
      expect(gateRed(steps, results)).toBe(false);
    } finally {
      killQuietly(scan);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a surviving child that ignores SIGTERM is killed after the cleanup grace", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "scan.pid");
    let scan: number | undefined;
    try {
      const script =
        `const g = require("child_process").spawn("sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], { stdio: "ignore" });\n` +
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));\n` +
        'setTimeout(() => process.kill(process.pid, "SIGKILL"), 100);\n';
      const running = startStep([process.execPath, "-e", script], { cwd: dir, env: env(dir) });
      const started = Date.now();
      const settled = finishStep({ advisory: true }, running, {
        interrupted: () => null,
        cleanupGraceMs: 300,
      });
      scan = await waitForPid(pidFile);
      const result = await settled;
      expect(result.signal).toBe("SIGKILL");
      expect(isAlive(scan)).toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      killQuietly(scan);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an advisory step past its deadline leaves no process of its group behind", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "scan.pid");
    let scan: number | undefined;
    try {
      const running = startStep(
        [process.execPath, "-e", wrapper(pidFile, "setInterval(() => {}, 1000);")],
        { cwd: dir, env: env(dir) }
      );
      const settled = finishStep({ advisory: true, deadlineMs: 300 }, running, {
        interrupted: () => null,
        deadlineGraceMs: 300,
        cleanupGraceMs: 300,
      });
      scan = await waitForPid(pidFile);
      expect(await settled).toEqual({ code: 2, signal: null, timedOut: true });
      expect(isAlive(scan)).toBe(false);
    } finally {
      killQuietly(scan);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a signal to the gate during the last advisory step keeps the wrapper's own result, marked interrupted", async () => {
    const dir = tempDir();
    const readyFile = join(dir, "ready");
    try {
      // The wrapper handles SIGTERM the way the guard does: it restores, then exits 1.
      const script =
        'process.on("SIGTERM", () => process.exit(1));\n' +
        `require("fs").writeFileSync(${JSON.stringify(readyFile)}, "1");\n` +
        "setInterval(() => {}, 1000);\n";
      const steps = [
        { name: "hook suites" },
        { name: "facts", advisory: true as const, independent: true as const },
      ];
      let gateSignal: NodeJS.Signals | null = null;
      const results = await runSteps(steps, async (step) => {
        if (step.name !== "facts") return { code: 0, signal: null };
        const running = startStep([process.execPath, "-e", script], { cwd: dir, env: env(dir) });
        const settled = finishStep(step, running, {
          interrupted: () => gateSignal,
          cleanupGraceMs: 300,
        });
        const deadline = Date.now() + 10_000;
        while (!existsSync(readyFile) && Date.now() < deadline) await Bun.sleep(25);
        // What the gate's own handler does: note the signal, forward it to the step's group.
        gateSignal = "SIGTERM";
        running.signal("SIGTERM");
        return settled;
      });
      expect(results.at(-1)).toEqual({ name: "facts", code: 1, interrupted: true });
      expect(advisoryResults(steps, results)).toEqual([
        { name: "facts", pass: false, code: 1, interrupted: true },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a signal to the gate after the deadline fired keeps timedOut", async () => {
    const dir = tempDir();
    try {
      const running = startStep(
        [process.execPath, "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { cwd: dir, env: env(dir) }
      );
      const result = await finishStep({ advisory: true, deadlineMs: 200 }, running, {
        interrupted: () => "SIGTERM",
        deadlineGraceMs: 200,
        cleanupGraceMs: 200,
      });
      expect(result).toEqual({ code: 2, signal: null, timedOut: true, interrupted: true });
      const steps = [{ name: "facts", advisory: true as const }];
      const results = await runSteps(steps, async () => result);
      expect(advisoryResults(steps, results)).toEqual([
        { name: "facts", pass: false, code: 2, timedOut: true, interrupted: true },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an interrupted required step still ends the run", async () => {
    const ran: string[] = [];
    const steps = [{ name: "tests" }, { name: "facts", advisory: true as const }];
    const results = await runSteps(steps, async (step) => {
      ran.push(step.name);
      return { code: 1, signal: null, interrupted: true as const };
    });
    expect(ran).toEqual(["tests"]);
    expect(gateRed(steps, results)).toBe(true);
  });
});

describe("the pinned magmux", () => {
  const ROOT = join(import.meta.dir, "..");
  const MAGMUX_ENV = readFileSync(join(ROOT, ".github", "magmux.env"), "utf8");
  const PANE_LAUNCH = readFileSync(
    join(ROOT, "packages", "cli", "src", "pane", "pane-launch.ts"),
    "utf8"
  );

  test("reads the tag, the version, this arch's asset and its pinned sum", () => {
    const pin = parseMagmuxPin(MAGMUX_ENV, PANE_LAUNCH, "arm64");
    const tag = MAGMUX_ENV.match(/^MAGMUX_TAG=(\S+)$/m)?.[1] as string;
    expect(pin.tag).toBe(tag);
    expect(pin.version).toBe(tag.replace(/^v/, ""));
    expect(pin.asset).toBe("magmux_darwin_arm64.tar.gz");
    expect(pin.sha256).toBe(MAGMUX_ENV.match(/^MAGMUX_SHA256_darwin_arm64=(\S+)$/m)?.[1] as string);
    expect(parseMagmuxPin(MAGMUX_ENV, PANE_LAUNCH, "amd64").asset).toBe(
      "magmux_darwin_amd64.tar.gz"
    );
  });

  const env = (tag: string, sum = "a".repeat(64)) =>
    `MAGMUX_TAG=${tag}\nMAGMUX_SHA256_darwin_arm64=${sum}\n`;
  const min = (v: string) => `export const MIN_MAGMUX_VERSION = "${v}";\n`;

  test("fails closed on a value it cannot read, or a pin panes cannot use", () => {
    expect(() => parseMagmuxPin(env("v0.19.0"), "no constant here", "arm64")).toThrow(
      /MIN_MAGMUX_VERSION/
    );
    expect(() =>
      parseMagmuxPin(`MAGMUX_SHA256_darwin_arm64=${"a".repeat(64)}\n`, min("0.19.0"), "arm64")
    ).toThrow(/MAGMUX_TAG/);
    expect(() => parseMagmuxPin(env("latest"), min("0.19.0"), "arm64")).toThrow(/MAGMUX_TAG/);
    expect(() => parseMagmuxPin(env("v0.19.0"), min("0.19.0"), "amd64")).toThrow(
      /MAGMUX_SHA256_darwin_amd64/
    );
    expect(() => parseMagmuxPin(env("v0.19.0", "short"), min("0.19.0"), "arm64")).toThrow(
      /MAGMUX_SHA256_darwin_arm64/
    );
    expect(() => parseMagmuxPin(env("v0.18.0"), min("0.19.0"), "arm64")).toThrow(/older than/);
    expect(() => parseMagmuxPin(env("v3.4.2"), min("0.19.0"), "arm64")).toThrow(/0\.x/);
    expect(parseMagmuxPin(env("v0.19.0"), min("0.19.0"), "arm64").version).toBe("0.19.0");
  });

  test("verifySha256 accepts the pinned sum and rejects any other", () => {
    const dir = tempDir();
    try {
      const file = join(dir, "asset");
      writeFileSync(file, "magmux");
      const sum = new Bun.CryptoHasher("sha256").update("magmux").digest("hex");
      expect(() => verifySha256(file, sum)).not.toThrow();
      expect(() => verifySha256(file, "0".repeat(64))).toThrow(/sha256/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("--dry-run", () => {
  test.skipIf(process.platform !== "darwin")(
    "prints the plan with no bunx on PATH, so it fetches nothing",
    () => {
      const dir = tempDir();
      try {
        const r = Bun.spawnSync(
          [process.execPath, join(import.meta.dir, "test-macos.ts"), "--dry-run"],
          { cwd: dir, env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir } }
        );
        const out = r.stdout.toString();
        expect(r.stderr.toString()).toBe("");
        expect(r.exitCode).toBe(0);
        expect(out).toContain("would fetch bun@");
        expect(out).toMatch(/would download magmux v\d+\.\d+\.\d+ \(magmux_darwin_(arm64|amd64)/);
        expect(out).toContain("scripts/ci-tests.ts");
        expect(out).toContain("--tier essential");
        expect(out).not.toContain("src/hooks/blind");

        const full = Bun.spawnSync(
          [process.execPath, join(import.meta.dir, "test-macos.ts"), "--full", "--dry-run"],
          { cwd: dir, env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir } }
        );
        expect(full.exitCode).toBe(0);
        expect(full.stdout.toString()).toContain("--tier full");
        expect(full.stdout.toString()).toContain("src/hooks/blind");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(process.platform !== "darwin")(
    "names a nightly part's facts check as advisory",
    () => {
      const dir = tempDir();
      try {
        const r = Bun.spawnSync(
          [process.execPath, join(import.meta.dir, "test-macos.ts"), "--part", "4/7", "--dry-run"],
          { cwd: dir, env: { PATH: "/nonexistent", HOME: dir, TMPDIR: dir } }
        );
        expect(r.exitCode).toBe(0);
        const line = r.stdout
          .toString()
          .split("\n")
          .find((l) => l.includes("scripts/claude-facts-latest.ts"));
        expect(line).toMatch(/would run advisory \(/);
        expect(line).toMatch(/--out \S+claude-facts-latest\.json$/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe("removeCanaryOutput", () => {
  test("removes the report and the screens, and keeps every other file", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "results.json"), "{}\n");
      for (const s of SCENARIOS) writeFileSync(join(dir, `${s}.screen.txt`), "screen\n");
      writeFileSync(join(dir, "comparison.screen.txt"), "mine\n");
      writeFileSync(join(dir, "notes.txt"), "mine\n");
      mkdirSync(join(dir, "kept"));
      removeCanaryOutput(dir);
      expect(existsSync(join(dir, "results.json"))).toBe(false);
      for (const s of SCENARIOS) expect(existsSync(join(dir, `${s}.screen.txt`))).toBe(false);
      expect(readFileSync(join(dir, "comparison.screen.txt"), "utf8")).toBe("mine\n");
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine\n");
      expect(existsSync(join(dir, "kept"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does nothing when the directory does not exist", () => {
    const dir = tempDir();
    rmSync(dir, { recursive: true, force: true });
    removeCanaryOutput(dir);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("canaryOutputDir", () => {
  test("each run gets a new empty directory of its own", () => {
    const root = tempDir();
    try {
      const a = canaryOutputDir(root, false);
      const b = canaryOutputDir(root, false);
      expect(a).not.toBe(b);
      for (const dir of [a, b]) {
        expect(dir.startsWith(join(root, "claudish-boot-canary-"))).toBe(true);
        expect(existsSync(dir)).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a dry run names a directory and makes nothing", () => {
    const root = tempDir();
    try {
      const dir = canaryOutputDir(root, true);
      expect(dir.startsWith(join(root, "claudish-boot-canary-"))).toBe(true);
      expect(existsSync(dir)).toBe(false);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("only a plan with a canary step needs the directory", () => {
    const part = (k: number) => planSteps({ ...PLAN_INPUT, tier: "weekly", part: { k, n: 7 } });
    expect(runsCanary(ESSENTIAL)).toBe(true);
    expect(runsCanary(planSteps({ ...PLAN_INPUT, tier: "full" }))).toBe(true);
    expect(runsCanary(part(ADVISORY_PART))).toBe(true);
    for (const k of [2, 3, 4, 5, 6, 7]) expect(runsCanary(part(k))).toBe(false);
  });
});

describe("compareVersions", () => {
  test("orders dotted numbers numerically", () => {
    expect(compareVersions("0.19.0", "0.19.0")).toBe(0);
    expect(compareVersions("0.9.0", "0.19.0")).toBe(-1);
    expect(compareVersions("0.20.0", "0.19.0")).toBe(1);
  });
});

describe("the pinned Bun from bunx", () => {
  // The first bytes of a 64-bit arm64 Mach-O, the way the real 60 MB bun.exe starts.
  const MACH_O = {
    head: Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]),
    size: 60_953_744,
  };
  // The npm package's bun.exe before its postinstall replaces it: a 450-byte shell script.
  const SCRIPT = {
    head: new TextEncoder().encode('echo "Error: Bun\'s postinstall script was not run." >&2\n'),
    size: 450,
  };
  const SHEBANG = { head: new TextEncoder().encode("#!/bin/sh\n"), size: 450 };

  test("a Mach-O header is a real binary", () => {
    expect(binaryKindOf(MACH_O)).toBe("mach-o");
    // A universal (fat) binary and the big-endian magic are Mach-O too.
    expect(binaryKindOf({ head: Uint8Array.from([0xca, 0xfe, 0xba, 0xbe]), size: 1 << 26 })).toBe(
      "mach-o"
    );
    expect(binaryKindOf({ head: Uint8Array.from([0xfe, 0xed, 0xfa, 0xcf]), size: 1 << 26 })).toBe(
      "mach-o"
    );
  });

  test("the 450-byte script, a #! script or a far too small file is a placeholder", () => {
    expect(binaryKindOf(SCRIPT)).toBe("placeholder");
    expect(binaryKindOf(SHEBANG)).toBe("placeholder");
    expect(binaryKindOf({ head: MACH_O.head, size: 450 })).toBe("placeholder");
    expect(binaryKindOf({ head: new Uint8Array(0), size: 0 })).toBe("placeholder");
  });

  test("a missing file is not a real binary", () => {
    expect(binaryKindOf(null)).toBe("missing");
  });

  test("the cache folder is bunx-<uid>-bun@<version> under the temp directory", () => {
    expect(bunxCacheDir("/var/folders/x/T", 501, "1.3.10")).toBe(
      "/var/folders/x/T/bunx-501-bun@1.3.10"
    );
    expect(bunxCacheDir("/tmp", 0, "latest")).toBe("/tmp/bunx-0-bun@latest");
  });

  const CACHE = "/T/bunx-501-bun@1.3.10";
  const BIN = `${CACHE}/node_modules/bun/bin`;

  test("bunxCachePlaceholder names a placeholder bun.exe or bunx.exe, and nothing else", () => {
    const files =
      (f: Record<string, typeof MACH_O>) =>
      (path: string): typeof MACH_O | null =>
        f[path] ?? null;
    expect(bunxCachePlaceholder(CACHE, files({}))).toBeNull();
    expect(
      bunxCachePlaceholder(
        CACHE,
        files({ [`${BIN}/bun.exe`]: MACH_O, [`${BIN}/bunx.exe`]: MACH_O })
      )
    ).toBeNull();
    expect(bunxCachePlaceholder(CACHE, files({ [`${BIN}/bun.exe`]: SCRIPT }))).toBe(
      `${BIN}/bun.exe`
    );
    expect(
      bunxCachePlaceholder(
        CACHE,
        files({ [`${BIN}/bun.exe`]: MACH_O, [`${BIN}/bunx.exe`]: SCRIPT })
      )
    ).toBe(`${BIN}/bunx.exe`);
  });

  /**
   * A bunx whose cache holds the placeholder for its first `placeholderRuns` runs. On a
   * placeholder run it exits 1 like the script does, or, with `reportsSuccess`, exits 0 and
   * reports the placeholder as its executable.
   */
  function fakeBunx(placeholderRuns: number, reportsSuccess = false) {
    const exe = `${BIN}/bun.exe`;
    let runs = 0;
    const removed: string[] = [];
    const logged: string[] = [];
    const placeholder = () => runs <= placeholderRuns;
    const io = {
      cacheDir: CACHE,
      runBunx: () => {
        runs++;
        if (!placeholder() || reportsSuccess) {
          return { status: 0, stdout: `1.3.10\t${exe}\n`, stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "Error: Bun's postinstall script was not run.\n" };
      },
      readHead: (path: string) =>
        path === exe || path === `${BIN}/bunx.exe` ? (placeholder() ? SCRIPT : MACH_O) : null,
      removeDir: (path: string) => {
        removed.push(path);
      },
      log: (line: string) => {
        logged.push(line);
      },
    };
    return { io, exe, removed, logged, runs: () => runs };
  }

  test("a real Bun on the first run is returned with no removal", () => {
    const f = fakeBunx(0);
    expect(fetchPinnedBun("1.3.10", f.io)).toEqual({ exe: f.exe, resolved: "1.3.10" });
    expect(f.removed).toEqual([]);
    expect(f.logged).toEqual([]);
    expect(f.runs()).toBe(1);
  });

  test("a placeholder on the first run removes the cache folder and fetches once more", () => {
    const f = fakeBunx(1);
    expect(fetchPinnedBun("1.3.10", f.io)).toEqual({ exe: f.exe, resolved: "1.3.10" });
    expect(f.removed).toEqual([CACHE]);
    expect(f.runs()).toBe(2);
    expect(f.logged).toHaveLength(1);
    expect(f.logged[0]).toContain(CACHE);
    expect(f.logged[0]).toContain("placeholder bun.exe");
    expect(f.logged[0]).toContain("postinstall never ran");
    expect(f.logged[0]).toContain("bun@1.3.10");
  });

  test("a placeholder behind a run that exits 0 is caught before its exe is trusted", () => {
    const f = fakeBunx(1, true);
    expect(fetchPinnedBun("1.3.10", f.io)).toEqual({ exe: f.exe, resolved: "1.3.10" });
    expect(f.removed).toEqual([CACHE]);
    expect(f.runs()).toBe(2);
  });

  test("a placeholder on both runs stops with the cause and the folder, after one retry", () => {
    const f = fakeBunx(99);
    let message = "";
    try {
      fetchPinnedBun("1.3.10", f.io);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("placeholder bun.exe");
    expect(message).toContain("postinstall never ran");
    expect(message).toContain(CACHE);
    expect(message).not.toContain("could not get Bun");
    expect(f.runs()).toBe(2);
    expect(f.removed).toEqual([CACHE]);
  });

  test("a failure that is not a placeholder keeps the bunx error and does not retry", () => {
    const f = fakeBunx(0);
    let runs = 0;
    const io = {
      ...f.io,
      runBunx: () => {
        runs++;
        return { status: 1, stdout: "", stderr: "error: no such version\n" };
      },
      readHead: () => null,
    };
    expect(() => fetchPinnedBun("9.9.9", io)).toThrow(
      "could not get Bun 9.9.9 with bunx:\nerror: no such version"
    );
    expect(runs).toBe(1);
    expect(f.removed).toEqual([]);
  });
});

describe("the step deadline", () => {
  const start = (dir: string, script: string) =>
    startStep([process.execPath, "-e", script], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    });

  test("a step past its deadline is killed and recorded as exit 2, timed out", async () => {
    const dir = tempDir();
    try {
      const started = Date.now();
      const result = await waitWithDeadline(start(dir, "setInterval(() => {}, 1000);"), 300, 300);
      expect(result).toEqual({ code: 2, signal: null, timedOut: true });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a step that ignores SIGTERM is killed after the grace period", async () => {
    const dir = tempDir();
    try {
      const script = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
      const result = await waitWithDeadline(start(dir, script), 300, 300);
      expect(result).toEqual({ code: 2, signal: null, timedOut: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a step that ends in time keeps its own result", async () => {
    const dir = tempDir();
    try {
      const result = await waitWithDeadline(start(dir, "process.exit(3)"), 10_000, 300);
      expect(result).toEqual({ code: 3, signal: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fetching Claude Code has time limits", () => {
  /** Runs `fn` with a fake `npm` first on PATH; returns the message `fn`'s onFail threw. */
  function withFakeNpm(npmScript: string, fn: () => void): string {
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), `#!/bin/sh\n${npmScript}\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? "/usr/bin:/bin"}`;
    try {
      fn();
      return "";
    } catch (err) {
      return (err as Error).message;
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const thrower = (message: string): never => {
    throw new Error(message);
  };
  const pin = { version: "9.9.9", pkg: "@anthropic-ai/claude-code-darwin-arm64" };

  test("an npm pack that hangs fails after its limit", () => {
    const runDir = tempDir();
    try {
      const started = Date.now();
      const message = withFakeNpm("exec sleep 30", () =>
        installPinnedClaudeCode(pin, runDir, thrower, { packMs: 300, versionMs: 300 })
      );
      expect(message).toContain("npm pack");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test("a --version that hangs fails after its limit", () => {
    const runDir = tempDir();
    const pkgDir = tempDir();
    try {
      mkdirSync(join(pkgDir, "package"));
      writeFileSync(join(pkgDir, "package", "claude"), "#!/bin/sh\nexec sleep 30\n", {
        mode: 0o755,
      });
      const tgz = join(pkgDir, "claude.tgz");
      const tar = Bun.spawnSync(["tar", "czf", tgz, "-C", pkgDir, "package"], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: pkgDir },
      });
      expect(tar.exitCode).toBe(0);
      const started = Date.now();
      const message = withFakeNpm(`cp '${tgz}' . && echo claude.tgz`, () =>
        installPinnedClaudeCode(pin, runDir, thrower, { packMs: 10_000, versionMs: 300 })
      );
      expect(message).toContain("--version");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  test("an npm view that hangs fails after its limit", async () => {
    const { npmLatestClaudeCodePin } = await import("./boot-canary-latest.ts");
    const started = Date.now();
    const message = withFakeNpm("exec sleep 30", () => npmLatestClaudeCodePin(thrower, 300));
    expect(message).toContain("npm view");
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("every step has a deadline", () => {
  type Plan = [string, ReturnType<typeof planSteps>];
  /**
   * Every tier and every nightly part, as planned on 8, 10 and 18 cores (8 and 10 are what the
   * Mac that runs the parts reports, 18 the other), and with `--jobs 1`, the longest queue.
   */
  const plans: Plan[] = [8, 10, 18].flatMap((cores) =>
    [undefined, 1].flatMap((jobs) => {
      const on = `${cores} cores${jobs ? `, --jobs ${jobs}` : ""}`;
      const input = { ...PLAN_INPUT, cores, ...(jobs ? { jobs } : {}) };
      return [
        ...(["essential", "full"] as const).map(
          (tier) => [`tier ${tier}, ${on}`, planSteps({ ...input, tier })] as Plan
        ),
        ...[1, 2, 3, 4, 5, 6, 7].map(
          (k) =>
            [
              `part ${k}/7, ${on}`,
              planSteps({ ...input, tier: "weekly", part: { k, n: 7 } }),
            ] as Plan
        ),
      ];
    })
  );
  const hermeticOf = (groups: ReturnType<typeof planSteps>) =>
    groups.flatMap((g) => g.steps).filter((s) => s.name.startsWith("hermetic "));
  const valueAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1] ?? "";

  /**
   * The longest one slice can keep ci-tests.ts's `runSlice`: its deadline, the grace of that
   * stop, the wait for its output, and the grace of stopping what still holds the output.
   */
  const SLICE_MOST_MS = SLICE_DEADLINE_MS + SLICE_GRACE_MS + SLICE_PIPE_WAIT_MS + SLICE_GRACE_MS;

  /**
   * When the last of `slices` ends, each taking `SLICE_MOST_MS`, run as ci-tests.ts's `runPool`
   * runs them: `jobs` at a time, the next one started when one ends.
   */
  function queueEndMs(slices: number, jobs: number): number {
    const free = new Array<number>(Math.min(jobs, slices)).fill(0);
    let end = 0;
    for (let i = 0; i < slices; i++) {
      const worker = free.indexOf(Math.min(...free));
      free[worker] = (free[worker] ?? 0) + SLICE_MOST_MS;
      end = Math.max(end, free[worker] ?? 0);
    }
    return end;
  }

  test("no tier and no nightly part plans a step without a deadlineMs", () => {
    const without = plans.flatMap(([plan, groups]) =>
      groups
        .flatMap((g) => g.steps)
        .filter((s) => !(typeof s.deadlineMs === "number" && s.deadlineMs > 0))
        .map((s) => `${plan}: ${s.name}`)
    );
    expect(without).toEqual([]);
  });

  test("the longest a slice can take counts its deadline, both graces and the wait for its output", () => {
    expect(SLICE_LONGEST_MS).toBe(SLICE_MOST_MS);
  });

  test("a signalled slice runner kills its slices before the gate kills the runner's own group", () => {
    expect(SLICE_INTERRUPT_GRACE_MS).toBeLessThan(STEP_GRACE_MS);
  });

  test("after a signal to the gate, what is left of a step's group gets longer than the slice runner needs to kill its slices", () => {
    // The slice runner is in the step's group and may be what is left of it.
    expect(survivorGraceMs(true)).toBeGreaterThan(SLICE_INTERRUPT_GRACE_MS);
    expect(survivorGraceMs(false)).toBe(SURVIVOR_GRACE_MS);
  });

  test("the queue the plans model: 17 slices in a tier and 3 in a part, a quarter of the cores at a time", () => {
    const queueOf = (plan: string) => {
      const args = hermeticOf(plans.find(([name]) => name === plan)?.[1] ?? [])[0]?.args ?? [];
      return {
        slices: valueAfter(args, "--run").split(",").length,
        jobs: Number(valueAfter(args, "--jobs")),
      };
    };
    expect(queueOf("tier essential, 18 cores")).toEqual({ slices: 17, jobs: 4 });
    expect(queueOf("tier essential, 10 cores")).toEqual({ slices: 17, jobs: 2 });
    expect(queueOf("tier full, 8 cores")).toEqual({ slices: 17, jobs: 2 });
    expect(queueOf("part 6/7, 18 cores")).toEqual({ slices: 3, jobs: 3 });
    expect(queueOf("part 6/7, 10 cores")).toEqual({ slices: 3, jobs: 2 });
    expect(queueOf("part 6/7, 8 cores")).toEqual({ slices: 3, jobs: 2 });
    expect(queueOf("tier essential, 18 cores, --jobs 1")).toEqual({ slices: 17, jobs: 1 });
  });

  test("the hermetic step's deadline covers its whole queue of slices, so every slice reaches its own deadline and names its file first", () => {
    for (const [plan, groups] of plans) {
      const hermetic = hermeticOf(groups);
      expect({ plan, steps: hermetic.length }).toEqual({ plan, steps: 1 });
      const step = hermetic[0];
      const slices = valueAfter(step?.args ?? [], "--run").split(",").length;
      const jobs = Number(valueAfter(step?.args ?? [], "--jobs"));
      const queueEnd = queueEndMs(slices, jobs);
      const deadline = step?.deadlineMs ?? 0;
      expect({ plan, slices, jobs, covers: deadline > queueEnd }).toEqual({
        plan,
        slices,
        jobs,
        covers: true,
      });
      // The margin above the queue is the stated one: the deadline follows the plan.
      expect({ plan, marginMs: deadline - queueEnd }).toEqual({ plan, marginMs: 120_000 });
    }
  });

  test("every deadline is a whole number of seconds that ends within a day", () => {
    for (const [, groups] of plans)
      for (const s of groups.flatMap((g) => g.steps)) {
        if (s.deadlineMs === undefined) continue;
        expect(s.deadlineMs % 1000).toBe(0);
        expect(s.deadlineMs).toBeLessThan(86_400_000);
      }
  });
});

describe("a required step past its deadline", () => {
  /**
   * A step whose leader exits on SIGTERM and whose group is still there for `lingerMs` after the
   * first SIGKILL, as a killed group is until its last process has gone.
   */
  function lingeringStep(lingerMs: number) {
    const signals: NodeJS.Signals[] = [];
    let goneAt = Number.POSITIVE_INFINITY;
    let end: (result: StepResult) => void = () => {};
    const exited = new Promise<StepResult>((resolve) => {
      end = resolve;
    });
    const running: RunningStep = {
      exited,
      signal(sig) {
        signals.push(sig);
        if (sig === "SIGTERM") end({ code: null, signal: "SIGTERM" });
        if (sig === "SIGKILL" && goneAt === Number.POSITIVE_INFINITY)
          goneAt = Date.now() + lingerMs;
      },
      groupAlive: () => Date.now() < goneAt,
    };
    return { running, signals };
  }

  /** Runs `work` and returns what it printed through console.log and console.error. */
  async function printedBy(work: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const keep = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    const log = spyOn(console, "log").mockImplementation(keep);
    const error = spyOn(console, "error").mockImplementation(keep);
    try {
      await work();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    return lines.join("\n");
  }

  test("what is left of its group is stopped before finishStep returns", async () => {
    const { running } = lingeringStep(200);
    const step = { name: "hermetic idle@6/7,pane@6/7,rest@6/7", deadlineMs: 200 };
    let aliveAtReturn: boolean | undefined;
    let result: StepResult | undefined;
    await printedBy(async () => {
      result = await finishStep(step, running, {
        interrupted: () => null,
        deadlineGraceMs: 200,
        cleanupGraceMs: 1_000,
      });
      aliveAtReturn = running.groupAlive();
    });
    expect(result).toEqual({ code: 2, signal: null, timedOut: true });
    expect(aliveAtReturn).toBe(false);
  });

  test("it prints a (fail) line naming the step, which the nightly runner reads as a failing test", async () => {
    const { running } = lingeringStep(0);
    const step = { name: "hermetic idle@6/7,pane@6/7,rest@6/7", deadlineMs: 200 };
    const printed = await printedBy(async () => {
      await finishStep(step, running, {
        interrupted: () => null,
        deadlineGraceMs: 200,
        cleanupGraceMs: 200,
      });
    });
    expect(failingTests(printed)).toEqual([
      "hermetic idle@6/7,pane@6/7,rest@6/7: timed out after 0.2 s, killed",
    ]);
  });

  test("a required step that ends in time prints no (fail) line of its own", async () => {
    const running: RunningStep = {
      exited: Promise.resolve({ code: 1, signal: null }),
      signal() {},
      groupAlive: () => false,
    };
    const step = { name: "blind hook tests", deadlineMs: 10_000 };
    let result: StepResult | undefined;
    const printed = await printedBy(async () => {
      result = await finishStep(step, running, { interrupted: () => null });
    });
    expect(result).toEqual({ code: 1, signal: null });
    expect(failingTests(printed)).toEqual([]);
  });
});

describe("a signal to the gate while a step runs", () => {
  test("a leader that exits on the signal while a process of its group ignores it: that process is stopped before finishStep returns", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "member.pid");
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // The shell ends on SIGTERM; the `sleep` it started ignores it and stays in the group.
    const running = startStep(
      ["/bin/sh", "-c", `(trap '' TERM; exec sleep 30) & echo $! > "$0"; wait`, pidFile],
      { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } }
    );
    let member: number | undefined;
    try {
      const until = Date.now() + 10_000;
      while (Date.now() < until) {
        if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "") break;
        await Bun.sleep(25);
      }
      member = Number(readFileSync(pidFile, "utf8"));
      expect(isAlive(member)).toBe(true);
      let interrupted: NodeJS.Signals | null = null;
      const finished = finishStep({ name: "hermetic idle@6/7,pane@6/7,rest@6/7" }, running, {
        interrupted: () => interrupted,
        cleanupGraceMs: 300,
      });
      interrupted = "SIGTERM";
      // A grace far longer than the test: the leader's exit, not this timer, must end the wait.
      forwardSignal(running, "SIGTERM", 20_000);
      const outcome = await Promise.race([
        finished,
        Bun.sleep(5_000).then(() => "finishStep still waiting 5 s after the signal" as const),
      ]);
      expect(outcome).toMatchObject({ signal: "SIGTERM", interrupted: true });
      expect({ groupAlive: running.groupAlive(), memberAlive: isAlive(member) }).toEqual({
        groupAlive: false,
        memberAlive: false,
      });
    } finally {
      try {
        running.signal("SIGKILL");
        // The member can end between the check and the signal.
        if (member !== undefined && isAlive(member)) process.kill(member, "SIGKILL");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);

  test("a step whose whole group ignores SIGTERM is killed after the grace", async () => {
    const dir = tempDir();
    const ready = join(dir, "ready");
    // The shell and every `sleep` it starts ignore SIGTERM: an ignored signal stays ignored.
    const running = startStep(
      ["/bin/sh", "-c", `trap '' TERM; : > "$0"; while :; do sleep 1; done`, ready],
      { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } }
    );
    try {
      const until = Date.now() + 10_000;
      while (!existsSync(ready) && Date.now() < until) await Bun.sleep(25);
      expect(existsSync(ready)).toBe(true);
      const started = Date.now();
      forwardSignal(running, "SIGTERM", 300);
      const outcome = await Promise.race([
        running.exited,
        Bun.sleep(4_000).then(() => "still running 4 s after the signal" as const),
      ]);
      expect(outcome).toEqual({ code: null, signal: "SIGKILL" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      const gone = Date.now() + 2_000;
      while (running.groupAlive() && Date.now() < gone) await Bun.sleep(25);
      expect(running.groupAlive()).toBe(false);
    } finally {
      running.signal("SIGKILL");
      await running.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a step that exits on the signal gets it once and no SIGKILL", async () => {
    const signals: NodeJS.Signals[] = [];
    let alive = true;
    const running: RunningStep = {
      exited: new Promise(() => {}),
      signal(sig) {
        signals.push(sig);
        alive = false;
      },
      groupAlive: () => alive,
    };
    forwardSignal(running, "SIGINT", 100);
    await Bun.sleep(300);
    expect(signals).toEqual(["SIGINT"]);
  });
});
