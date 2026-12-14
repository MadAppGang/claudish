/**
 * The weekly macOS run and its launchd installer, against a temporary home: no real clone, no
 * real launchctl, no notification. Every command is recorded by an injected runner.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABEL, install, plistPathFor, plistXml, uninstall } from "./install-weekly-macos-tests.ts";
import {
  FETCH_TIMEOUT_MS,
  INTERRUPT_SURVIVOR_GRACE_MS,
  LATEST_FACTS_STEP,
  STEP_GRACE_MS,
  SURVIVOR_GRACE_MS,
  planSteps,
} from "./test-macos.ts";
import {
  COMMAND_GRACE_MS,
  type Command,
  NIGHTLY_PARTS,
  type PartResult,
  REPO_URL,
  checkGate,
  commandMostMs,
  execToLog,
  failingTests,
  gitHead,
  logPathFor,
  nextPart,
  notificationArgv,
  parseWeeklyArgs,
  readPartResults,
  reportFactsAlert,
  resolveHome,
  runWeekly,
  weeklyCommands,
  weeklyPaths,
} from "./weekly-macos-tests.ts";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "weekly-macos-home-"));
  homes.push(home);
  return home;
}

describe("weeklyPaths and logPathFor", () => {
  test("the clone, its cache and the logs live under the given home's Library", () => {
    expect(weeklyPaths("/h")).toEqual({
      cacheDir: "/h/Library/Caches/claudish-weekly-tests",
      repoDir: "/h/Library/Caches/claudish-weekly-tests/repo",
      logDir: "/h/Library/Logs/claudish-weekly-tests",
    });
  });

  test("the log is named by the UTC date of the run and its part", () => {
    // 23:30 on the 15th in Los Angeles is the 16th in UTC.
    const now = new Date("2026-11-15T23:30:00-08:00");
    expect(logPathFor("/logs", now, 4)).toBe("/logs/2026-11-16-part4.log");
  });
});

describe("nextPart", () => {
  const NOW = new Date("2026-11-30T00:00:00Z");
  const result = (part: number, date: string, n = 7): PartResult => ({
    part,
    n,
    date,
    commit: "abc",
    pass: true,
    log: "/l",
  });

  test("with no results, part 1 runs first", () => {
    expect(nextPart([], NOW)).toBe(1);
    expect(NIGHTLY_PARTS).toBe(7);
  });

  test("a part with no result runs before any part that has one", () => {
    const results = [1, 3, 4, 5, 6, 7].map((k) => result(k, "2026-11-01T00:00:00Z"));
    expect(nextPart(results, NOW)).toBe(2);
  });

  test("a result from another part count does not count as a run", () => {
    const results = [1, 2, 3, 4, 5, 6, 7].map((k) => result(k, `2026-11-1${k}T00:00:00Z`));
    results[4] = result(5, "2026-11-19T00:00:00Z", 8);
    expect(nextPart(results, NOW)).toBe(5);
  });

  test("when every part has a result, the oldest runs; a tie takes the lowest part", () => {
    const results = [1, 2, 3, 4, 5, 6, 7].map((k) => result(k, `2026-11-1${k}T00:00:00Z`));
    results[3] = result(4, "2026-11-01T00:00:00Z");
    expect(nextPart(results, NOW)).toBe(4);
    const tied = [1, 2, 3, 4, 5, 6, 7].map((k) => result(k, "2026-11-10T00:00:00Z"));
    expect(nextPart(tied, NOW)).toBe(1);
  });

  test("any 7 runs in a row run every part once, whatever the wall clock does", () => {
    // Runs at irregular times: two on one UTC day, a skipped day, a clock set back.
    const times = [
      "2026-11-16T16:00:00Z",
      "2026-11-17T00:15:00Z",
      "2026-11-17T16:00:00Z",
      "2026-11-19T16:00:00Z",
      "2026-11-19T15:00:00Z",
      "2026-11-20T16:00:00Z",
      "2026-11-21T16:00:00Z",
    ];
    const results: PartResult[] = [];
    const ran: number[] = [];
    for (const t of times) {
      const k = nextPart(results, new Date(t));
      ran.push(k);
      const i = results.findIndex((r) => r.part === k);
      if (i >= 0) results.splice(i, 1);
      results.push(result(k, t));
    }
    expect([...ran].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("after the clock is set back, results dated in the future count as oldest", () => {
    // Every part last ran while the clock was a month ahead.
    const results = [1, 2, 3, 4, 5, 6, 7].map((k) => result(k, `2026-12-2${k}T03:00:00Z`));
    const ran: number[] = [];
    for (let night = 0; night < 7; night++) {
      const t = new Date(Date.UTC(2026, 10, 30 + night, 3)).toISOString();
      const k = nextPart(results, new Date(t));
      ran.push(k);
      results.splice(
        results.findIndex((r) => r.part === k),
        1,
        result(k, t)
      );
    }
    expect([...ran].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("failingTests", () => {
  test("lists each failing test once, from Bun's (fail) lines", () => {
    const log = [
      "(pass) a > b",
      "(fail) suite > one [1.00ms]",
      "noise",
      "(fail) suite > two",
      "(fail) suite > one [1.00ms]",
    ].join("\n");
    expect(failingTests(log)).toEqual(["suite > one", "suite > two"]);
  });

  test("reads failures behind the [group-kofn] label ci-tests.ts puts on concurrent output", () => {
    const log = "[pane-3of7] (fail) pane > a slot settles [5000.00ms]\n[rest-3of7] (pass) x";
    expect(failingTests(log)).toEqual(["pane > a slot settles"]);
  });
});

describe("checkGate", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const green = (part: number, daysAgo: number): PartResult => ({
    part,
    n: 7,
    date: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(),
    commit: "abc",
    pass: true,
    log: `/logs/p${part}.log`,
  });
  const all = () => [1, 2, 3, 4, 5, 6, 7].map((p) => green(p, 1));

  test("passes when every part is green within the last 7 days", () => {
    expect(checkGate(all(), now).ok).toBe(true);
  });

  test("fails on a missing part, a red part or a green older than 7 days, naming each", () => {
    const results = all().filter((r) => r.part !== 2);
    results[0] = { ...green(1, 1), pass: false };
    results[1] = green(3, 8);
    const verdict = checkGate(results, now);
    expect(verdict.ok).toBe(false);
    const text = verdict.lines.join("\n");
    expect(text).toMatch(/part 1\/7.*RED/);
    expect(text).toMatch(/part 2\/7.*no run/);
    expect(text).toMatch(/part 3\/7.*older than 7 days/);
  });

  test("fails on a result dated in the future", () => {
    const results = all();
    results[3] = green(4, -30);
    const verdict = checkGate(results, now);
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toMatch(/part 4\/7.*in the future/);
  });

  test("fails on a result whose run did not finish, and says so", () => {
    const results = all();
    results[2] = { ...green(3, 1), pass: false, finished: false };
    const verdict = checkGate(results, now);
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toMatch(/part 3\/7.*did not finish/);
  });

  test("fails on a result from a different part count", () => {
    const results = all().map((r) => ({ ...r, n: 8 }));
    expect(checkGate(results, now).ok).toBe(false);
  });
});

describe("readPartResults", () => {
  const write = (dir: string, name: string, value: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(value));
  const result = (part: number, pass: boolean): PartResult => ({
    part,
    n: 7,
    date: "2026-11-23T03:00:00.000Z",
    commit: "abc",
    pass,
    log: "/l",
  });

  test("reads only part<k>.json whose part field is k; part01.json cannot stand in for part1", () => {
    const dir = tempHome();
    write(dir, "part1.json", result(1, false));
    write(dir, "part01.json", result(1, true));
    write(dir, "part2.json", result(3, true));
    expect(readPartResults(dir).map((r) => [r.part, r.pass])).toEqual([[1, false]]);
  });

  test("skips a record missing n, commit or log, or with a wrong type", () => {
    const dir = tempHome();
    const { n: _n, ...noN } = result(1, true);
    write(dir, "part1.json", noN);
    write(dir, "part2.json", { ...result(2, true), log: 7 });
    write(dir, "part3.json", { ...result(3, true), commit: 5 });
    write(dir, "part4.json", result(4, true));
    expect(readPartResults(dir).map((r) => r.part)).toEqual([4]);
  });
});

describe("weeklyCommands", () => {
  const paths = weeklyPaths("/h");

  test("a first run clones origin's main into the dedicated directory", () => {
    const cmds = weeklyCommands({
      paths,
      repoUrl: REPO_URL,
      cloned: false,
      bun: "/bin/bun",
      part: 2,
    });
    expect(cmds[0]).toEqual({
      name: "clone",
      cwd: paths.cacheDir,
      argv: ["git", "clone", "--branch", "main", REPO_URL, paths.repoDir],
      timeoutMs: 600_000,
    });
  });

  test("a later run fetches and hard-resets inside the clone only, then runs its part", () => {
    const cmds = weeklyCommands({
      paths,
      repoUrl: REPO_URL,
      cloned: true,
      bun: "/bin/bun",
      part: 2,
    });
    expect(cmds.map((c) => c.argv)).toEqual([
      ["git", "fetch", "origin", "main"],
      ["git", "reset", "--hard", "origin/main"],
      ["git", "clean", "-ffd"],
      ["/bin/bun", "--no-env-file", "install", "--frozen-lockfile"],
      [
        "/bin/bun",
        "--no-env-file",
        "run",
        "test:macos",
        "--part",
        "2/7",
        "--advisory-out",
        join(paths.logDir, "part2.advisory.json"),
      ],
    ]);
    for (const c of cmds) expect(c.cwd).toBe(paths.repoDir);
    // git never gets a path that could point it at another checkout
    for (const c of cmds.filter((c) => c.argv[0] === "git")) expect(c.argv).not.toContain("-C");
  });
});

describe("notificationArgv", () => {
  test("passes the log path as an argument, never inside the AppleScript text", () => {
    const argv = notificationArgv('/h/Library/Logs/x "quoted".log');
    expect(argv[0]).toBe("osascript");
    const script = argv.filter((_, i) => argv[i - 1] === "-e").join("\n");
    expect(script).not.toContain("/h/Library");
    expect(argv.some((a) => a.includes('/h/Library/Logs/x "quoted".log'))).toBe(true);
  });
});

describe("runWeekly", () => {
  const now = new Date("2026-11-22T11:00:00Z");
  const part = 3;
  const testStep = "test:macos --part 3/7";
  const logs = (home: string) => join(home, "Library/Logs/claudish-weekly-tests");

  function recorder(failAt?: string) {
    const ran: Command[] = [];
    const notified: string[][] = [];
    return {
      ran,
      notified,
      exec: (cmd: Command, logFd: number) => {
        ran.push(cmd);
        writeFileSync(logFd, `output of ${cmd.name}\n`);
        if (cmd.name === failAt && cmd.name === testStep) {
          writeFileSync(logFd, "(fail) pane > a slot settles [5000.00ms]\n");
        }
        return cmd.name === failAt ? 1 : 0;
      },
      notify: (argv: string[]) => {
        notified.push(argv);
      },
      revParse: () => "0123abc",
    };
  }
  const run = (home: string, r: ReturnType<typeof recorder>) =>
    runWeekly({ home, now, repoUrl: REPO_URL, bun: "/bin/bun", part, ...r });

  test("a green run writes the dated log and a green part result, and no notification", async () => {
    const home = tempHome();
    const r = recorder();
    expect(await run(home, r)).toBe(0);
    expect(r.ran[0]?.name).toBe("clone");
    expect(r.ran.at(-1)?.argv.slice(-5, -2)).toEqual(["test:macos", "--part", "3/7"]);
    expect(r.notified).toEqual([]);
    const logPath = join(logs(home), "2026-11-22-part3.log");
    expect(readFileSync(logPath, "utf8")).toContain(`output of ${testStep}`);
    const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
    expect(result).toEqual({
      part: 3,
      n: 7,
      date: now.toISOString(),
      commit: "0123abc",
      pass: true,
      log: logPath,
    });
    expect(readdirSync(logs(home)).filter((f) => f.startsWith("RED-"))).toEqual([]);
  });

  test("with no part given, the run takes the part nextPart picks from the part results", async () => {
    const home = tempHome();
    mkdirSync(logs(home), { recursive: true });
    for (const k of [1, 2, 4, 5, 6, 7]) {
      const r: PartResult = {
        part: k,
        n: 7,
        date: "2026-11-21T03:00:00.000Z",
        commit: "abc",
        pass: true,
        log: "/l",
      };
      writeFileSync(join(logs(home), `part${k}.json`), JSON.stringify(r));
    }
    const r = recorder();
    await runWeekly({ home, now, repoUrl: REPO_URL, bun: "/bin/bun", ...r });
    expect(r.ran.at(-1)?.argv.slice(-5, -2)).toEqual(["test:macos", "--part", "3/7"]);
  });

  test("a red advisory step is recorded in the part result, writes no RED marker and does not fail the part", async () => {
    const home = tempHome();
    const r = recorder();
    const advisory = [{ name: "Claude Code boot canary, npm latest", pass: false, code: 1 }];
    const exec = (cmd: Command, logFd: number) => {
      const code = r.exec(cmd, logFd);
      if (cmd.name === testStep) {
        const file = cmd.argv[cmd.argv.indexOf("--advisory-out") + 1] as string;
        writeFileSync(file, JSON.stringify(advisory));
      }
      return code;
    };
    expect(await run(home, { ...r, exec })).toBe(0);
    const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
    expect(result.pass).toBe(true);
    expect(result.advisory).toEqual(advisory);
    expect(readdirSync(logs(home)).filter((f) => f.startsWith("RED-"))).toEqual([]);
    expect(r.notified).toEqual([]);
  });

  test("an advisory file left by an earlier run is not recorded again", async () => {
    const home = tempHome();
    mkdirSync(logs(home), { recursive: true });
    writeFileSync(join(logs(home), "part3.advisory.json"), "[]");
    expect(await run(home, recorder())).toBe(0);
    const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
    expect(result.advisory).toBeUndefined();
  });

  describe("the Claude Code facts check on npm's latest", () => {
    const alerting = ["MISMATCH locks: lock window (expected 60000)"];
    const factsEntry = (code: number) => ({
      name: LATEST_FACTS_STEP,
      pass: code === 0,
      code,
      ...(code === 2
        ? {}
        : {
            report: {
              version: "2.1.400",
              code,
              mismatches: [],
              alerting: code === 1 ? alerting : [],
            },
          }),
    });
    const withAdvisory = (r: ReturnType<typeof recorder>, advisory: unknown[]) => ({
      ...r,
      exec: (cmd: Command, logFd: number) => {
        const code = r.exec(cmd, logFd);
        if (cmd.name === testStep) {
          const file = cmd.argv[cmd.argv.indexOf("--advisory-out") + 1] as string;
          writeFileSync(file, JSON.stringify(advisory));
        }
        return code;
      },
    });
    const markers = (home: string) =>
      readdirSync(logs(home))
        .filter((f) => f.startsWith("RED-"))
        .sort();

    test("an alerting mismatch writes a facts RED marker and a notification; the part stays green and --check passes", async () => {
      const home = tempHome();
      const r = recorder();
      expect(await run(home, withAdvisory(r, [factsEntry(1)]))).toBe(0);
      const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
      expect(result.pass).toBe(true);
      expect(markers(home)).toEqual(["RED-2026-11-22-part3.json"]);
      const marker = JSON.parse(
        readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8")
      );
      expect(marker).toEqual({
        kind: "claude-code-facts",
        date: now.toISOString(),
        part: "3/7",
        commit: "0123abc",
        claudeCode: "2.1.400",
        mismatches: alerting,
        report: join(logs(home), "2026-11-22-part3.log"),
      });
      expect(r.notified).toHaveLength(1);
      expect(r.notified[0]?.at(-2)).toContain("2.1.400");
      expect(r.notified[0]?.at(-2)).toContain(join(logs(home), "RED-2026-11-22-part3.json"));

      // every other part green and fresh: the facts marker does not touch the release gate
      for (const k of [1, 2, 4, 5, 6, 7]) {
        writeFileSync(
          join(logs(home), `part${k}.json`),
          JSON.stringify({
            part: k,
            n: 7,
            date: now.toISOString(),
            commit: "c",
            pass: true,
            log: "/l",
          })
        );
      }
      expect(checkGate(readPartResults(logs(home)), now).ok).toBe(true);
    });

    test("on a red part the part's own marker keeps the base name and the facts marker takes the suffix", async () => {
      const home = tempHome();
      const r = recorder(testStep);
      expect(await run(home, withAdvisory(r, [factsEntry(1)]))).toBe(1);
      expect(markers(home)).toEqual(["RED-2026-11-22-part3-2.json", "RED-2026-11-22-part3.json"]);
      const kindOf = (f: string) => JSON.parse(readFileSync(join(logs(home), f), "utf8")).kind;
      expect(kindOf("RED-2026-11-22-part3.json")).toBeUndefined();
      expect(kindOf("RED-2026-11-22-part3-2.json")).toBe("claude-code-facts");
      expect(r.notified).toHaveLength(2);
      expect(r.notified[0]?.at(-2)).toContain("Nightly claudish tests part 3/7 failed");
      expect(r.notified[1]?.at(-2)).toContain("2.1.400");
    });

    test("exit 1 with no report writes no marker and no notification, and is logged as unreadable", async () => {
      const home = tempHome();
      const r = recorder();
      const entry = { name: LATEST_FACTS_STEP, pass: false, code: 1, reportUnreadable: true };
      expect(await run(home, withAdvisory(r, [entry]))).toBe(0);
      expect(markers(home)).toEqual([]);
      expect(r.notified).toEqual([]);
      const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
      expect(result.pass).toBe(true);
      expect(result.advisory).toEqual([entry]);
      expect(readFileSync(join(logs(home), "2026-11-22-part3.log"), "utf8")).toContain(
        "no readable report"
      );
    });

    test("exit 1 with a report that says 0 (the guard's own exit 1) writes no marker", async () => {
      const home = tempHome();
      const r = recorder();
      const entry = {
        name: LATEST_FACTS_STEP,
        pass: false,
        code: 1,
        report: { version: "2.1.400", code: 0, mismatches: [], alerting: [] },
      };
      expect(await run(home, withAdvisory(r, [entry]))).toBe(0);
      expect(markers(home)).toEqual([]);
      expect(r.notified).toEqual([]);
    });

    for (const code of [0, 2]) {
      test(`exit ${code} writes no marker and is recorded in the part result`, async () => {
        const home = tempHome();
        const r = recorder();
        const advisory = [factsEntry(code)];
        expect(await run(home, withAdvisory(r, advisory))).toBe(0);
        expect(markers(home)).toEqual([]);
        expect(r.notified).toEqual([]);
        const result = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
        expect(result.pass).toBe(true);
        expect(result.advisory).toEqual(advisory);
      });
    }

    describe("exit 2 on consecutive nights", () => {
      const night = (day: number) => new Date(`2026-11-${String(day).padStart(2, "0")}T03:00:00Z`);
      const runOn = (home: string, r: ReturnType<typeof recorder>, day: number, code: number) =>
        runWeekly({
          home,
          now: night(day),
          repoUrl: REPO_URL,
          bun: "/bin/bun",
          part: (day % 7) + 1,
          ...r,
          exec: (cmd: Command, logFd: number) => {
            const exit = r.exec(cmd, logFd);
            if (cmd.name.startsWith("test:macos")) {
              const file = cmd.argv[cmd.argv.indexOf("--advisory-out") + 1] as string;
              writeFileSync(file, JSON.stringify([factsEntry(code)]));
            }
            return exit;
          },
        });
      const unreadableMarkers = (home: string) =>
        markers(home).filter(
          (f) =>
            JSON.parse(readFileSync(join(logs(home), f), "utf8")).kind ===
            "claude-code-facts-unreadable"
        );

      test("one night of exit 2 writes no marker", async () => {
        const home = tempHome();
        const r = recorder();
        expect(await runOn(home, r, 20, 2)).toBe(0);
        expect(markers(home)).toEqual([]);
        expect(r.notified).toEqual([]);
      });

      test("two nights in a row write one marker and one notification; the part stays green", async () => {
        const home = tempHome();
        const r = recorder();
        const scanLine = "[claude-facts-latest] could not fetch @anthropic-ai/claude-code: E404";
        const exec = (cmd: Command, logFd: number) => {
          if (cmd.name.startsWith("test:macos")) writeFileSync(logFd, `${scanLine}\n`);
          return r.exec(cmd, logFd);
        };
        expect(await runOn(home, { ...r, exec }, 20, 2)).toBe(0);
        expect(await runOn(home, { ...r, exec }, 21, 2)).toBe(0);
        const found = unreadableMarkers(home);
        expect(found).toEqual(["RED-2026-11-21-part1.json"]);
        const marker = JSON.parse(readFileSync(join(logs(home), found[0] as string), "utf8"));
        expect(marker).toEqual({
          kind: "claude-code-facts-unreadable",
          consecutive: 2,
          dates: [night(20).toISOString(), night(21).toISOString()],
          part: "1/7",
          commit: "0123abc",
          lastOutput: [scanLine],
          report: join(logs(home), "2026-11-21-part1.log"),
        });
        expect(r.notified).toHaveLength(1);
        expect(r.notified[0]?.at(-2)).toContain("2 nightly runs in a row");
        expect(r.notified[0]?.at(-2)).toContain(join(logs(home), found[0] as string));
        const result = JSON.parse(readFileSync(join(logs(home), "part1.json"), "utf8"));
        expect(result.pass).toBe(true);
      });

      test("a third night of the same streak writes no second marker", async () => {
        const home = tempHome();
        const r = recorder();
        for (const day of [20, 21, 22]) expect(await runOn(home, r, day, 2)).toBe(0);
        expect(unreadableMarkers(home)).toHaveLength(1);
        expect(r.notified).toHaveLength(1);
      });

      test("an exit 0 between two exit 2 nights resets the streak", async () => {
        const home = tempHome();
        const r = recorder();
        expect(await runOn(home, r, 20, 2)).toBe(0);
        expect(await runOn(home, r, 21, 0)).toBe(0);
        expect(await runOn(home, r, 22, 2)).toBe(0);
        expect(markers(home)).toEqual([]);
        expect(await runOn(home, r, 23, 2)).toBe(0);
        expect(unreadableMarkers(home)).toHaveLength(1);
      });

      test("an exit 1 with a report resets the streak", async () => {
        const home = tempHome();
        const r = recorder();
        expect(await runOn(home, r, 20, 2)).toBe(0);
        expect(await runOn(home, r, 21, 1)).toBe(0);
        expect(await runOn(home, r, 22, 2)).toBe(0);
        expect(unreadableMarkers(home)).toEqual([]);
      });

      test("a new streak after a reset alerts again", async () => {
        const home = tempHome();
        const r = recorder();
        for (const [day, code] of [
          [20, 2],
          [21, 2],
          [22, 0],
          [23, 2],
          [24, 2],
        ] as const)
          expect(await runOn(home, r, day, code)).toBe(0);
        expect(unreadableMarkers(home)).toHaveLength(2);
      });

      test("an unreadable streak file counts as no streak and never throws", async () => {
        const home = tempHome();
        mkdirSync(logs(home), { recursive: true });
        writeFileSync(join(logs(home), "facts-unreadable-streak.json"), "{ torn");
        const r = recorder();
        expect(await runOn(home, r, 20, 2)).toBe(0);
        expect(markers(home)).toEqual([]);
        expect(await runOn(home, r, 21, 2)).toBe(0);
        expect(unreadableMarkers(home)).toHaveLength(1);
      });

      test("a streak file that cannot be read at all (a directory) never throws or alerts", async () => {
        const home = tempHome();
        mkdirSync(join(logs(home), "facts-unreadable-streak.json"), { recursive: true });
        const r = recorder();
        expect(await runOn(home, r, 20, 2)).toBe(0);
        expect(await runOn(home, r, 21, 2)).toBe(0);
        expect(unreadableMarkers(home)).toEqual([]);
        expect(readFileSync(join(logs(home), "2026-11-21-part1.log"), "utf8")).toContain(
          "could not write"
        );
      });
    });

    test("a red boot canary on npm's latest still writes no marker", async () => {
      const home = tempHome();
      const r = recorder();
      const advisory = [{ name: "Claude Code boot canary, npm latest", pass: false, code: 1 }];
      expect(await run(home, withAdvisory(r, advisory))).toBe(0);
      expect(markers(home)).toEqual([]);
    });

    const alertInput = (
      logDir: string,
      notify: (argv: string[]) => void,
      warn: (l: string) => void
    ) => ({
      logDir,
      now,
      part,
      commit: "0123abc",
      logPath: "/l/2026-11-22-part3.log",
      advisory: [factsEntry(1)],
      notify,
      warn,
    });

    test("a facts marker that cannot be written still notifies, and says so", () => {
      const home = tempHome();
      // a file where the log directory should be: every marker write fails
      const logDir = join(home, "not-a-dir");
      writeFileSync(logDir, "x");
      const notified: string[][] = [];
      const warned: string[] = [];
      reportFactsAlert(
        alertInput(
          logDir,
          (a) => notified.push(a),
          (l) => warned.push(l)
        )
      );
      expect(notified).toHaveLength(1);
      expect(notified[0]?.at(-2)).toContain("2.1.400");
      expect(notified[0]?.at(-2)).toContain("marker could not be written");
      expect(warned.join("\n")).toContain("ENOTDIR");
    });

    test("a notification that fails is logged, and the marker stays", () => {
      const home = tempHome();
      const logDir = join(home, "logs");
      mkdirSync(logDir);
      const warned: string[] = [];
      expect(() =>
        reportFactsAlert(
          alertInput(
            logDir,
            () => {
              throw new Error("osascript exited 1");
            },
            (l) => warned.push(l)
          )
        )
      ).not.toThrow();
      expect(warned.join("\n")).toContain("osascript exited 1");
      expect(readdirSync(logDir)).toEqual(["RED-2026-11-22-part3.json"]);
    });
  });

  test("a clone directory with no .git, left by a killed clone, is moved aside and cloned again", async () => {
    const home = tempHome();
    const { repoDir, cacheDir } = weeklyPaths(home);
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "half-written"), "x");
    const r = recorder();
    await run(home, r);
    expect(r.ran[0]?.name).toBe("clone");
    expect(existsSync(repoDir)).toBe(false);
    const aside = readdirSync(cacheDir).filter((f) => f.startsWith("repo.broken-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(cacheDir, aside[0] as string, "half-written"), "utf8")).toBe("x");
  });

  test("a cache directory that resolves outside the home is a red run that touches nothing there", async () => {
    const home = tempHome();
    const outside = tempHome();
    mkdirSync(join(outside, "repo"), { recursive: true });
    writeFileSync(join(outside, "repo", "keep"), "k");
    const { cacheDir } = weeklyPaths(home);
    mkdirSync(join(cacheDir, ".."), { recursive: true });
    symlinkSync(outside, cacheDir);
    const r = recorder();
    expect(await run(home, r)).toBe(1);
    expect(r.ran).toEqual([]);
    expect(readdirSync(outside)).toEqual(["repo"]);
    expect(readFileSync(join(outside, "repo", "keep"), "utf8")).toBe("k");
    expect(existsSync(join(logs(home), "RED-2026-11-22-part3.json"))).toBe(true);
    expect(readFileSync(join(logs(home), "2026-11-22-part3.log"), "utf8")).toContain(
      "outside the home"
    );
  });

  test("while its commands run, the part's result is red and unfinished, so a killed run cannot leave the old green", async () => {
    const home = tempHome();
    await run(home, recorder());
    const r = recorder();
    let during: { pass?: boolean; finished?: boolean } = {};
    const peeking = {
      ...r,
      exec: (cmd: Command, fd: number) => {
        if (cmd.name === testStep) {
          during = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
        }
        return r.exec(cmd, fd);
      },
    };
    expect(await run(home, peeking)).toBe(0);
    expect(during).toMatchObject({ pass: false, finished: false });
    const after = JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8"));
    expect(after.pass).toBe(true);
    expect(after.finished).toBeUndefined();
  });

  test("a part result that cannot be written still gets a RED marker and a notification", async () => {
    const home = tempHome();
    mkdirSync(join(logs(home), "part3.json"), { recursive: true });
    const r = recorder(testStep);
    expect(await run(home, r)).toBe(1);
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.failing).toEqual(["pane > a slot settles"]);
    expect(marker.resultError).toContain("EISDIR");
    expect(r.notified).toHaveLength(1);
  });

  test("a clone that is a symlink out of the home is a red run that runs no git there", async () => {
    const home = tempHome();
    const outside = tempHome();
    mkdirSync(join(outside, ".git"), { recursive: true });
    writeFileSync(join(outside, "work-in-progress"), "w");
    const { cacheDir, repoDir } = weeklyPaths(home);
    mkdirSync(cacheDir, { recursive: true });
    symlinkSync(outside, repoDir);
    const r = recorder();
    expect(await run(home, r)).toBe(1);
    expect(r.ran).toEqual([]);
    expect(readFileSync(join(outside, "work-in-progress"), "utf8")).toBe("w");
    expect(readFileSync(join(logs(home), "2026-11-22-part3.log"), "utf8")).toContain(
      "outside the home"
    );
  });

  test("a second red run of a part on one day keeps the first RED marker and writes its own", async () => {
    const home = tempHome();
    const first = recorder(testStep);
    await run(home, { ...first, revParse: () => "first-commit" });
    const second = recorder("install");
    await run(home, { ...second, revParse: () => "second-commit" });
    const one = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    const two = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3-2.json"), "utf8"));
    expect(one.commit).toBe("first-commit");
    expect(one.failing).toEqual(["pane > a slot settles"]);
    expect(two.commit).toBe("second-commit");
    expect(second.notified[0]?.join(" ")).toContain(
      join(logs(home), "RED-2026-11-22-part3-2.json")
    );
  });

  test("a log that cannot be opened is a red run with a marker and a notification", async () => {
    const home = tempHome();
    await run(home, recorder());
    rmSync(join(logs(home), "2026-11-22-part3.log"));
    mkdirSync(join(logs(home), "2026-11-22-part3.log"));
    const r = recorder();
    expect(await run(home, r)).toBe(1);
    expect(r.ran).toEqual([]);
    expect(JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8")).pass).toBe(false);
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.logError).toContain("EISDIR");
    expect(r.notified).toHaveLength(1);
  });

  test("a preparation step that throws before any command still counts as red", async () => {
    const home = tempHome();
    await run(home, recorder());
    const { repoDir, cacheDir } = weeklyPaths(home);
    rmSync(join(repoDir, ".git"), { recursive: true, force: true });
    mkdirSync(repoDir, { recursive: true });
    chmodSync(cacheDir, 0o555);
    const r = recorder();
    try {
      expect(await run(home, r)).toBe(1);
    } finally {
      chmodSync(cacheDir, 0o755);
    }
    expect(r.ran).toEqual([]);
    expect(JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8")).pass).toBe(false);
    expect(existsSync(join(logs(home), "RED-2026-11-22-part3.json"))).toBe(true);
    expect(r.notified).toHaveLength(1);
  });

  test("a log truncated during the run is read from its start, and the marker says so", async () => {
    const home = tempHome();
    mkdirSync(logs(home), { recursive: true });
    writeFileSync(join(logs(home), "2026-11-22-part3.log"), `${"x".repeat(8192)}\n`);
    const r = recorder(testStep);
    const truncating = {
      ...r,
      exec: (cmd: Command, fd: number) => {
        if (cmd.name === testStep) ftruncateSync(fd, 0);
        return r.exec(cmd, fd);
      },
    };
    await run(home, truncating);
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.failing).toEqual(["pane > a slot settles"]);
    expect(marker.logError).toContain("shrank");
  });

  test("a log replaced during the run still yields this run's failures", async () => {
    const home = tempHome();
    const logPath = join(logs(home), "2026-11-22-part3.log");
    const r = recorder(testStep);
    const replacing = {
      ...r,
      exec: (cmd: Command, fd: number) => {
        if (cmd.name === testStep) {
          renameSync(logPath, `${logPath}.old`);
          writeFileSync(logPath, "(fail) someone else's failure [1.00ms]\n");
        }
        return r.exec(cmd, fd);
      },
    };
    await run(home, replacing);
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.failing).toEqual(["pane > a slot settles"]);
  });

  test("the RED marker names only this run's failures, not an earlier run's on the same day", async () => {
    const home = tempHome();
    mkdirSync(logs(home), { recursive: true });
    writeFileSync(
      join(logs(home), "2026-11-22-part3.log"),
      "(fail) an earlier run's failure [1.00ms]\n"
    );
    await run(home, recorder(testStep));
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.failing).toEqual(["pane > a slot settles"]);
  });

  test("an existing clone is updated, not cloned again", async () => {
    const home = tempHome();
    mkdirSync(join(weeklyPaths(home).repoDir, ".git"), { recursive: true });
    const r = recorder();
    await run(home, r);
    expect(r.ran.map((c) => c.name)).not.toContain("clone");
    expect(r.ran[0]?.argv).toEqual(["git", "fetch", "origin", "main"]);
  });

  test("a red part writes a RED marker with the failing tests and notifies with its path", async () => {
    const home = tempHome();
    const r = recorder(testStep);
    expect(await run(home, r)).toBe(1);
    const logPath = join(logs(home), "2026-11-22-part3.log");
    const markerPath = join(logs(home), "RED-2026-11-22-part3.json");
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      date: now.toISOString(),
      part: "3/7",
      commit: "0123abc",
      failing: ["pane > a slot settles"],
      report: logPath,
    });
    expect(JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8")).pass).toBe(false);
    expect(r.notified).toHaveLength(1);
    expect(r.notified[0]).toContain(
      `Nightly claudish tests part 3/7 failed. Marker: ${markerPath}`
    );
    expect(readFileSync(logPath, "utf8")).toContain(`FAIL ${testStep} (exit 1)`);
  });

  test("a later green run of the same part keeps an earlier RED marker", async () => {
    const home = tempHome();
    await run(home, recorder(testStep));
    await run(home, recorder());
    expect(existsSync(join(logs(home), "RED-2026-11-22-part3.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8")).pass).toBe(true);
  });

  test("a failed update runs no test, writes a red result and still notifies", async () => {
    const home = tempHome();
    const r = recorder("clone");
    expect(await run(home, r)).toBe(1);
    expect(r.ran.map((c) => c.name)).toEqual(["clone"]);
    expect(r.notified).toHaveLength(1);
    expect(existsSync(join(logs(home), "RED-2026-11-22-part3.json"))).toBe(true);
  });

  test("a command that throws counts as red: result, marker and notification, never the old green", async () => {
    const home = tempHome();
    await run(home, recorder());
    const r = recorder();
    const throwing = {
      ...r,
      exec: (cmd: Command, fd: number) => {
        if (cmd.name === testStep) throw new Error("exec crashed");
        return r.exec(cmd, fd);
      },
    };
    expect(await run(home, throwing)).toBe(1);
    expect(JSON.parse(readFileSync(join(logs(home), "part3.json"), "utf8")).pass).toBe(false);
    expect(existsSync(join(logs(home), "RED-2026-11-22-part3.json"))).toBe(true);
    expect(r.notified).toHaveLength(1);
    expect(readFileSync(join(logs(home), "2026-11-22-part3.log"), "utf8")).toContain(
      "exec crashed"
    );
  });

  test("a log whose path turns unreadable mid-run is still read through the run's descriptor", async () => {
    const home = tempHome();
    const r = recorder(testStep);
    const logPath = join(logs(home), "2026-11-22-part3.log");
    const unreadable = {
      ...r,
      exec: (cmd: Command, fd: number) => {
        const code = r.exec(cmd, fd);
        if (cmd.name === testStep) chmodSync(logPath, 0o000);
        return code;
      },
    };
    try {
      expect(await run(home, unreadable)).toBe(1);
    } finally {
      chmodSync(logPath, 0o644);
    }
    const marker = JSON.parse(readFileSync(join(logs(home), "RED-2026-11-22-part3.json"), "utf8"));
    expect(marker.failing).toEqual(["pane > a slot settles"]);
    expect(marker.logError).toBeUndefined();
    expect(r.notified).toHaveLength(1);
  });

  test("readPartResults reads every part<k>.json the runs wrote", async () => {
    const home = tempHome();
    await run(home, recorder());
    expect(readPartResults(logs(home)).map((p) => [p.part, p.pass])).toEqual([[3, true]]);
  });
});

describe("the launchd agent", () => {
  const xml = plistXml({ home: "/h", bun: "/opt/bun/bin/bun", path: "/opt/bun/bin:/usr/bin:/bin" });

  test("runs the clone's weekly script with the pinned home, every day at 03:00 local", () => {
    expect(xml).toContain(`<key>Label</key>\n  <string>${LABEL}</string>`);
    expect(xml).toContain(
      [
        "<key>ProgramArguments</key>",
        "  <array>",
        "    <string>/opt/bun/bin/bun</string>",
        "    <string>--no-env-file</string>",
        "    <string>/h/Library/Caches/claudish-weekly-tests/repo/scripts/weekly-macos-tests.ts</string>",
        "    <string>--home</string>",
        "    <string>/h</string>",
        "  </array>",
      ].join("\n")
    );
    expect(xml).toContain(
      [
        "<key>StartCalendarInterval</key>",
        "  <dict>",
        "    <key>Hour</key>",
        "    <integer>3</integer>",
        "    <key>Minute</key>",
        "    <integer>0</integer>",
        "  </dict>",
      ].join("\n")
    );
    expect(xml).toContain("<string>/opt/bun/bin:/usr/bin:/bin</string>");
    expect(xml).toContain("<string>/h/Library/Logs/claudish-weekly-tests/launchd.log</string>");
  });

  test("escapes XML in paths", () => {
    expect(plistXml({ home: "/a&b", bun: "/b<1>", path: "/p" })).toContain(
      "<string>/a&amp;b</string>"
    );
    expect(plistXml({ home: "/a&b", bun: "/b<1>", path: "/p" })).toContain(
      "<string>/b&lt;1&gt;</string>"
    );
  });

  test.skipIf(process.platform !== "darwin")("plutil accepts the plist", () => {
    const home = tempHome();
    const file = join(home, "agent.plist");
    writeFileSync(file, xml);
    const r = Bun.spawnSync(["plutil", "-lint", file], { env: { PATH: "/usr/bin:/bin" } });
    expect(r.exitCode).toBe(0);
  });
});

describe("install and uninstall", () => {
  function launchctl() {
    const ran: Command[] = [];
    return {
      ran,
      exec: (cmd: Command) => {
        ran.push(cmd);
        if (cmd.name === "clone") {
          // stands in for the clone: origin's main has the weekly script
          const repo = cmd.argv.at(-1) as string;
          mkdirSync(join(repo, ".git"), { recursive: true });
          mkdirSync(join(repo, "scripts"), { recursive: true });
          writeFileSync(join(repo, "scripts", "weekly-macos-tests.ts"), "");
        }
        return 0;
      },
    };
  }

  test("writes the plist into the given home and loads it into the user's GUI domain", () => {
    const home = tempHome();
    const l = launchctl();
    const result = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec: l.exec });
    expect(result).toEqual({ ok: true, plist: plistPathFor(home) });
    expect(plistPathFor(home)).toBe(join(home, "Library/LaunchAgents", `${LABEL}.plist`));
    expect(readFileSync(plistPathFor(home), "utf8")).toContain("<key>StartCalendarInterval</key>");
    expect(l.ran.map((c) => c.argv)).toEqual([
      ["git", "clone", "--branch", "main", REPO_URL, weeklyPaths(home).repoDir],
      ["launchctl", "bootout", `gui/501/${LABEL}`],
      ["launchctl", "bootstrap", "gui/501", plistPathFor(home)],
    ]);
    expect(existsSync(weeklyPaths(home).logDir)).toBe(true);
  });

  test("refuses a cache directory that resolves outside the home, and runs nothing", () => {
    const home = tempHome();
    const outside = tempHome();
    const { cacheDir } = weeklyPaths(home);
    mkdirSync(join(cacheDir, ".."), { recursive: true });
    symlinkSync(outside, cacheDir);
    const l = launchctl();
    const result = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec: l.exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("outside the home");
    expect(l.ran).toEqual([]);
    expect(existsSync(plistPathFor(home))).toBe(false);
  });

  test("refuses a clone that is a symlink out of the home, and runs nothing", () => {
    const home = tempHome();
    const outside = tempHome();
    mkdirSync(join(outside, ".git"), { recursive: true });
    const { cacheDir, repoDir } = weeklyPaths(home);
    mkdirSync(cacheDir, { recursive: true });
    symlinkSync(outside, repoDir);
    const l = launchctl();
    const result = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec: l.exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("outside the home");
    expect(l.ran).toEqual([]);
  });

  test("refuses when origin's main has no weekly script yet, and loads nothing", () => {
    const home = tempHome();
    const ran: Command[] = [];
    const exec = (cmd: Command) => {
      ran.push(cmd);
      mkdirSync(join(cmd.argv.at(-1) as string, ".git"), { recursive: true });
      return 0;
    };
    const result = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("scripts/weekly-macos-tests.ts");
    expect(ran.map((c) => c.argv[0])).toEqual(["git"]);
    expect(existsSync(plistPathFor(home))).toBe(false);
  });

  test("a run after a refusal updates the existing clone to origin's main, then installs", () => {
    const home = tempHome();
    const repo = weeklyPaths(home).repoDir;
    // origin's main gains the weekly script between the two runs
    let originHasScript = false;
    const ran: Command[] = [];
    const exec = (cmd: Command) => {
      ran.push(cmd);
      if (cmd.name === "clone") mkdirSync(join(repo, ".git"), { recursive: true });
      if ((cmd.name === "clone" || cmd.name === "reset") && originHasScript) {
        mkdirSync(join(repo, "scripts"), { recursive: true });
        writeFileSync(join(repo, "scripts", "weekly-macos-tests.ts"), "");
      }
      return 0;
    };

    const first = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec });
    expect(first.ok).toBe(false);
    expect(ran.map((c) => c.name)).toEqual(["clone"]);

    originHasScript = true;
    ran.length = 0;
    const second = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec });
    expect(second).toEqual({ ok: true, plist: plistPathFor(home) });
    expect(ran.map((c) => c.argv)).toEqual([
      ["git", "fetch", "origin", "main"],
      ["git", "reset", "--hard", "origin/main"],
      ["git", "clean", "-ffd"],
      ["launchctl", "bootout", `gui/501/${LABEL}`],
      ["launchctl", "bootstrap", "gui/501", plistPathFor(home)],
    ]);
    // the update runs inside the dedicated clone only
    for (const c of ran.filter((c) => c.argv[0] === "git")) {
      expect(c.cwd).toBe(repo);
      expect(c.argv).not.toContain("-C");
    }
  });

  test("a failed update of the existing clone refuses and loads nothing", () => {
    const home = tempHome();
    const repo = weeklyPaths(home).repoDir;
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "scripts", "weekly-macos-tests.ts"), "");
    const ran: Command[] = [];
    const exec = (cmd: Command) => {
      ran.push(cmd);
      return cmd.name === "fetch" ? 128 : 0;
    };
    const result = install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("fetch");
    expect(ran.map((c) => c.name)).toEqual(["fetch"]);
    expect(existsSync(plistPathFor(home))).toBe(false);
  });

  test("uninstall unloads the agent and removes the plist, keeping the clone and the logs", () => {
    const home = tempHome();
    const l = launchctl();
    install({ home, uid: 501, bun: "/bin/bun", repoUrl: REPO_URL, exec: l.exec });
    l.ran.length = 0;
    uninstall({ home, uid: 501, exec: l.exec });
    expect(l.ran.map((c) => c.argv)).toEqual([["launchctl", "bootout", `gui/501/${LABEL}`]]);
    expect(existsSync(plistPathFor(home))).toBe(false);
    expect(existsSync(weeklyPaths(home).repoDir)).toBe(true);
    expect(existsSync(weeklyPaths(home).logDir)).toBe(true);
  });
});

describe("arguments and home", () => {
  test("parseWeeklyArgs takes the known flags and their values", () => {
    expect(
      parseWeeklyArgs(["--home", "/h", "--repo-url", "https://x/y.git"], { uninstall: false })
    ).toEqual({ home: "/h", repoUrl: "https://x/y.git" });
    expect(parseWeeklyArgs(["--uninstall"], { uninstall: true })).toEqual({ uninstall: true });
    expect(parseWeeklyArgs(["--home", "/h"], { uninstall: true })).toEqual({
      home: "/h",
      uninstall: false,
    });
  });

  test("the nightly run takes --part <k> and --check; the installer takes neither", () => {
    expect(parseWeeklyArgs(["--part", "5"], { uninstall: false })).toEqual({ part: 5 });
    expect(parseWeeklyArgs(["--check"], { uninstall: false })).toEqual({ check: true });
    expect(() => parseWeeklyArgs(["--part", "3", "--check"], { uninstall: false })).toThrow(
      "--check and --part"
    );
    for (const bad of ["0", "8", "x", "2/7"]) {
      expect(() => parseWeeklyArgs(["--part", bad], { uninstall: false })).toThrow("--part");
    }
    expect(() => parseWeeklyArgs(["--part", "1"], { uninstall: true })).toThrow(
      "unknown argument --part"
    );
    expect(() => parseWeeklyArgs(["--check"], { uninstall: true })).toThrow(
      "unknown argument --check"
    );
  });

  test("parseWeeklyArgs refuses an unknown flag, a misspelt --uninstall included", () => {
    expect(() => parseWeeklyArgs(["--uninstal"], { uninstall: true })).toThrow(
      "unknown argument --uninstal"
    );
    expect(() => parseWeeklyArgs(["--uninstall"], { uninstall: false })).toThrow(
      "unknown argument --uninstall"
    );
    expect(() => parseWeeklyArgs(["extra"], { uninstall: false })).toThrow("unknown argument");
  });

  test("parseWeeklyArgs refuses a missing or flag-shaped option value", () => {
    expect(() => parseWeeklyArgs(["--home"], { uninstall: true })).toThrow("--home needs a value");
    expect(() => parseWeeklyArgs(["--home", "--uninstall"], { uninstall: true })).toThrow(
      "--home needs a value"
    );
    expect(() => parseWeeklyArgs(["--repo-url", ""], { uninstall: false })).toThrow(
      "--repo-url needs a value"
    );
  });

  const account = () => "/Users/someone";

  test("resolveHome takes --home, then a non-empty HOME, then the account's home", () => {
    expect(resolveHome({ flag: "/h", env: "/e", account })).toBe("/h");
    expect(resolveHome({ env: "/e", account })).toBe("/e");
    expect(resolveHome({ env: "", account })).toBe("/Users/someone");
    expect(resolveHome({ env: undefined, account })).toBe("/Users/someone");
  });

  test("resolveHome refuses a relative or empty home", () => {
    expect(() => resolveHome({ flag: "rel-home", account })).toThrow("absolute");
    expect(() => resolveHome({ flag: "./rel-home", account })).toThrow("absolute");
    expect(() => resolveHome({ env: "rel", account })).toThrow("absolute");
    expect(() => resolveHome({ env: "", account: () => "" })).toThrow("absolute");
  });

  test("execToLog gives the command the run's home as HOME", async () => {
    const home = tempHome();
    const log = join(home, "out.log");
    const fd = openSync(log, "a");
    try {
      const code = await execToLog(
        { name: "home", cwd: home, argv: ["/bin/sh", "-c", 'printf "%s" "$HOME"'] },
        fd,
        home
      );
      expect(code).toBe(0);
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(log, "utf8")).toBe(home);
  });

  test("runWeekly hands every command the run's home", async () => {
    const home = tempHome();
    const seen: string[] = [];
    await runWeekly({
      home,
      now: new Date("2026-11-22T11:00:00Z"),
      repoUrl: REPO_URL,
      bun: "/bin/bun",
      exec: (_cmd, _fd, runHome) => {
        seen.push(runHome);
        return 0;
      },
      notify: () => {},
      revParse: () => "abc",
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const h of seen) expect(h).toBe(home);
  });
});

/**
 * The scripts themselves, with fake git, launchctl and osascript first on PATH and a temporary
 * HOME: a refused argument runs no command and writes nothing.
 */
describe("the scripts refuse bad arguments before they act", () => {
  function fakes(): { bin: string; log: string; home: string } {
    const home = tempHome();
    const bin = join(home, "fake-bin");
    const log = join(home, "fake-commands.log");
    mkdirSync(bin);
    for (const name of ["git", "launchctl", "osascript"]) {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit 1\n`);
      chmodSync(file, 0o755);
    }
    return { bin, log, home };
  }

  function runScript(script: string, args: string[], f: { bin: string; home: string }) {
    const cwd = join(f.home, "cwd");
    mkdirSync(cwd);
    mkdirSync(join(f.home, "env-home"));
    const r = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, script), ...args],
      {
        cwd,
        env: { PATH: `${f.bin}:/usr/bin:/bin`, HOME: join(f.home, "env-home") },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    return { code: r.exitCode, err: r.stderr.toString(), cwd };
  }

  const cases: { script: string; args: (home: string) => string[]; message: string }[] = [
    {
      script: "install-weekly-macos-tests.ts",
      args: (h) => ["--home", h, "--uninstal"],
      message: "unknown argument --uninstal",
    },
    {
      script: "install-weekly-macos-tests.ts",
      args: () => ["--home", "--uninstall"],
      message: "--home needs a value",
    },
    {
      script: "install-weekly-macos-tests.ts",
      args: () => ["--home", "rel-home"],
      message: "absolute",
    },
    {
      script: "weekly-macos-tests.ts",
      args: (h) => ["--home", h, "--hme", h],
      message: "unknown argument --hme",
    },
    { script: "weekly-macos-tests.ts", args: () => ["--home"], message: "--home needs a value" },
    {
      script: "weekly-macos-tests.ts",
      args: (h) => ["--home", h, "--part", "9"],
      message: "--part",
    },
    {
      script: "weekly-macos-tests.ts",
      args: () => ["--home", "./rel-home"],
      message: "absolute",
    },
  ];

  for (const c of cases) {
    test.skipIf(process.platform !== "darwin")(
      `${c.script} ${c.args("<home>").join(" ")} exits non-zero and runs nothing`,
      () => {
        const f = fakes();
        const r = runScript(c.script, c.args(f.home), f);
        expect(r.code).not.toBe(0);
        expect(r.err).toContain(c.message);
        expect(existsSync(f.log)).toBe(false);
        // Bun's own transpiler cache may appear under HOME; the weekly directories may not.
        for (const home of [f.home, join(f.home, "env-home")]) {
          const paths = weeklyPaths(home);
          expect(existsSync(paths.cacheDir)).toBe(false);
          expect(existsSync(paths.logDir)).toBe(false);
          expect(existsSync(plistPathFor(home))).toBe(false);
        }
        expect(readdirSync(r.cwd)).toEqual([]);
      }
    );
  }
});

describe("every command of a nightly run has a time limit", () => {
  const paths = weeklyPaths("/h");
  const commands = (cloned: boolean, part: number) =>
    weeklyCommands({ paths, repoUrl: REPO_URL, cloned, bun: "/bin/bun", part });

  test("the clone, the update, the install and the part each carry a timeoutMs", () => {
    const without = [true, false].flatMap((cloned) =>
      commands(cloned, 2)
        .filter((c) => !(typeof c.timeoutMs === "number" && c.timeoutMs > 0))
        .map((c) => `${cloned ? "update" : "first run"}: ${c.name}`)
    );
    expect(without).toEqual([]);
  });

  const plan = {
    root: "/repo",
    hermetic: { version: "1.3.10", exe: "/b/1.3.10/bun" },
    blind: { version: "1.4.0", exe: "/b/1.4.0/bun" },
    release: { version: "latest", exe: "/b/latest/bun" },
    scriptTests: [],
    canary: { claude: "", out: "/out/canary" },
    factsReport: "/run/claude-facts-latest.json",
  };
  /** The core counts modelled: 8 and 10 are what the Mac that runs the parts reports, 18 the other. */
  const CORES = [8, 10, 18];
  const partCommandOf = (k: number, cores: number) =>
    weeklyCommands({ paths, repoUrl: REPO_URL, cloned: true, bun: "/bin/bun", part: k, cores }).at(
      -1
    );

  /**
   * The most `test:macos --part k/7` can spend once it holds its test slot, summed from the
   * part's own plan: the fetches before the first step (magmux once, each Bun at most twice),
   * then for every step its deadline, the grace between SIGTERM and SIGKILL, and the bounded
   * stop of what its group left (twice the survivor grace).
   */
  function planMostMs(k: number, cores: number): number {
    const groups = planSteps({ ...plan, tier: "weekly", part: { k, n: NIGHTLY_PARTS }, cores });
    const steps = groups.flatMap((g) => g.steps);
    const stepsMs = steps.reduce(
      (sum, s) =>
        sum + (s.deadlineMs ?? Number.POSITIVE_INFINITY) + STEP_GRACE_MS + 2 * SURVIVOR_GRACE_MS,
      0
    );
    // One fetch of magmux, and two tries for each Bun the plan names, however many groups share one.
    const buns = new Set(groups.map((g) => g.bun.version)).size;
    return FETCH_TIMEOUT_MS * (1 + 2 * buns) + stepsMs;
  }

  test("each part's limit is above everything its own plan can spend, on 8, 10 and 18 cores", () => {
    for (const cores of CORES)
      for (let k = 1; k <= NIGHTLY_PARTS; k++) {
        const most = planMostMs(k, cores);
        const partCommand = partCommandOf(k, cores);
        expect(partCommand?.name).toBe(`test:macos --part ${k}/${NIGHTLY_PARTS}`);
        expect(Number.isFinite(most)).toBe(true);
        const limit = partCommand?.timeoutMs ?? 0;
        expect({ cores, k, above: limit > most }).toEqual({ cores, k, above: true });
        // The margin is stated and small: the limit follows the plan, it is not one large constant.
        expect({ cores, k, marginMs: limit - most }).toEqual({ cores, k, marginMs: 300_000 });
      }
  });

  test("a stopped part command gets longer than test:macos needs to stop its own step", () => {
    // test:macos kills its step's group STEP_GRACE_MS after the signal, then stops what is left.
    expect(COMMAND_GRACE_MS).toBeGreaterThan(STEP_GRACE_MS + 2 * INTERRUPT_SURVIVOR_GRACE_MS);
  });

  test("the longest night, every command at its limit and its stop, ends within 6 hours of 03:00", () => {
    for (const cores of CORES)
      for (let k = 1; k <= NIGHTLY_PARTS; k++) {
        const night = weeklyCommands({
          paths,
          repoUrl: REPO_URL,
          cloned: true,
          bun: "/bin/bun",
          part: k,
          cores,
        }).reduce((sum, c) => sum + commandMostMs(c), 0);
        expect({ cores, k, within: night < 6 * 3_600_000 }).toEqual({ cores, k, within: true });
      }
  });
});

describe("a command that does not end", () => {
  const now = new Date("2026-11-30T03:00:00Z");
  const logs = (home: string) => join(home, "Library/Logs/claudish-weekly-tests");
  const partStep = "test:macos --part 6/7";
  const sliceLine =
    "[pane-6of7] (fail) src/pane/pane-resize.integration.test.ts: the slice did not finish in 2400 s, killed";
  /**
   * How long the stand-in command runs when nothing stops it: five times its limit, and short
   * enough that a run with no limit at all still ends.
   */
  const STAND_IN_SECONDS = 5;
  const LIMIT_MS = 1_000;

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** The pids of `pidFile` still alive `waitMs` from now; each of them is killed before this returns. */
  async function leftAlive(pidFile: string, waitMs = 1_000): Promise<number[]> {
    const pids = existsSync(pidFile)
      ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number)
      : [];
    const until = Date.now() + waitMs;
    while (pids.some(isAlive) && Date.now() < until) await Bun.sleep(25);
    const alive = pids.filter(isAlive);
    for (const pid of alive) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone meanwhile */
      }
    }
    return alive;
  }
  /** Runs one stand-in shell command through `execToLog` under `limits`; `$0` is `pidFile`. */
  async function stopped(script: string, limits: { timeoutMs: number; graceMs: number }) {
    const home = tempHome();
    const pidFile = join(home, "pids");
    const log = join(home, "out.log");
    const fd = openSync(log, "a");
    const started = Date.now();
    let code: number;
    try {
      code = await execToLog(
        { name: partStep, cwd: home, argv: ["/bin/sh", "-c", script, pidFile], ...limits },
        fd,
        home
      );
    } finally {
      closeSync(fd);
    }
    const elapsed = Date.now() - started;
    return { home, code, elapsed, alive: await leftAlive(pidFile), log: readFileSync(log, "utf8") };
  }

  test("a command whose whole group ignores SIGTERM ends at its limit plus the grace, and none of it is left", async () => {
    // The shell and the `sleep` it starts both ignore SIGTERM: an ignored signal stays ignored.
    const r = await stopped(
      `trap '' TERM; echo $$ > "$0"; sleep ${STAND_IN_SECONDS} & echo $! >> "$0"; wait`,
      { timeoutMs: 300, graceMs: 300 }
    );
    expect({ code: r.code !== 0, alive: r.alive }).toEqual({ code: true, alive: [] });
    expect(r.elapsed).toBeGreaterThanOrEqual(550);
    expect(r.elapsed).toBeLessThan(2_000);
    expect(failingTests(r.log)).toHaveLength(1);
  }, 30_000);

  test("a command gets SIGTERM first: one that ends on it is not waited for through the grace", async () => {
    const r = await stopped(
      `trap 'echo restored > "$0.restored"; exit 0' TERM; echo $$ > "$0"; sleep ${STAND_IN_SECONDS} & echo $! >> "$0"; wait`,
      { timeoutMs: 300, graceMs: 10_000 }
    );
    expect(existsSync(join(r.home, "pids.restored"))).toBe(true);
    expect({ code: r.code !== 0, alive: r.alive }).toEqual({ code: true, alive: [] });
    expect(r.elapsed).toBeLessThan(3_000);
  }, 30_000);

  test("a command that exits on SIGTERM while a process of its group ignores it leaves none of the group", async () => {
    const r = await stopped(
      `(trap '' TERM; exec sleep ${STAND_IN_SECONDS * 4}) & echo $! > "$0"; wait`,
      { timeoutMs: 300, graceMs: 300 }
    );
    expect({ code: r.code !== 0, alive: r.alive }).toEqual({ code: true, alive: [] });
    expect(r.elapsed).toBeLessThan(2_000);
  }, 30_000);

  test("the commit read gives up at its time limit and reads as no commit", () => {
    const home = tempHome();
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const git = join(home, "git");
    writeFileSync(git, `#!/bin/sh\nexec sleep ${STAND_IN_SECONDS}\n`, { mode: 0o755 });
    const started = Date.now();
    expect(gitHead(repo, home, { git, timeoutMs: 300 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 30_000);

  test("a commit read that throws still leaves the result, the RED marker and the notification", async () => {
    const home = tempHome();
    const notified: string[][] = [];
    const code = await runWeekly({
      home,
      now,
      repoUrl: REPO_URL,
      bun: "/bin/bun",
      part: 6,
      exec: (cmd) => (cmd.name === partStep ? 1 : 0),
      notify: (argv) => {
        notified.push(argv);
      },
      revParse: () => {
        throw new Error("git did not answer");
      },
    });
    expect(code).toBe(1);
    const result = JSON.parse(readFileSync(join(logs(home), "part6.json"), "utf8"));
    expect(result).toMatchObject({ pass: false, commit: null });
    expect(result.finished).toBeUndefined();
    expect(readdirSync(logs(home)).filter((f) => f.startsWith("RED-"))).toEqual([
      "RED-2026-11-30-part6.json",
    ]);
    expect(notified).toHaveLength(1);
    expect(readFileSync(join(logs(home), "2026-11-30-part6.log"), "utf8")).toContain(
      "git did not answer"
    );
  });

  test("execToLog stops a command at its timeoutMs, returns non-zero and writes a (fail) line naming it", async () => {
    const home = tempHome();
    const log = join(home, "out.log");
    const fd = openSync(log, "a");
    const started = Date.now();
    let code: number;
    try {
      code = await execToLog(
        {
          name: partStep,
          cwd: home,
          argv: ["/bin/sh", "-c", `exec sleep ${STAND_IN_SECONDS}`],
          timeoutMs: LIMIT_MS,
        },
        fd,
        home
      );
    } finally {
      closeSync(fd);
    }
    const elapsed = Date.now() - started;
    expect({ code, stoppedEarly: elapsed < 3_000 }).toEqual({
      code: expect.any(Number),
      stoppedEarly: true,
    });
    expect(code).not.toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 100);
    const failing = failingTests(readFileSync(log, "utf8"));
    expect(failing).toHaveLength(1);
    expect(failing[0]).toStartWith(`${partStep}: `);
  }, 30_000);

  test("a part stopped at its limit is a red result, one RED marker naming the file, and one notification", async () => {
    const home = tempHome();
    const notified: string[][] = [];
    const started = Date.now();
    const code = await runWeekly({
      home,
      now,
      repoUrl: REPO_URL,
      bun: "/bin/bun",
      part: 6,
      // Every command but the part itself is a no-op; the part is a stand-in that prints what a
      // stopped slice leaves in the log and then does not end by itself within its limit.
      exec: async (cmd, logFd, runHome) =>
        cmd.name === partStep
          ? await execToLog(
              {
                name: cmd.name,
                cwd: home,
                argv: ["/bin/sh", "-c", `echo "$0"; exec sleep ${STAND_IN_SECONDS}`, sliceLine],
                timeoutMs: LIMIT_MS,
              },
              logFd,
              runHome
            )
          : 0,
      notify: (argv) => {
        notified.push(argv);
      },
      revParse: () => "0123abc",
    });
    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(3_000);
    const result = JSON.parse(readFileSync(join(logs(home), "part6.json"), "utf8"));
    expect(result.pass).toBe(false);
    expect(result.finished).toBeUndefined();
    const markers = readdirSync(logs(home)).filter((f) => f.startsWith("RED-"));
    expect(markers).toEqual(["RED-2026-11-30-part6.json"]);
    const marker = JSON.parse(readFileSync(join(logs(home), markers[0] as string), "utf8"));
    expect(marker.failing).toContain(sliceLine.replace("[pane-6of7] (fail) ", ""));
    expect(marker.failing.some((f: string) => f.startsWith(`${partStep}: `))).toBe(true);
    expect(notified).toHaveLength(1);
  }, 30_000);
});

describe("a signal to the nightly runner while a command runs", () => {
  const logs = (home: string) => join(home, "Library/Logs/claudish-weekly-tests");
  const partStep = "test:macos --part 6/7";
  /** How long the stand-in command runs when nothing stops it. */
  const STAND_IN_SECONDS = 5;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidsIn = (pidFile: string) =>
    existsSync(pidFile)
      ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number)
      : [];

  /**
   * Starts a real runner process (`runNightly`) in a scratch home whose part command is the
   * stand-in shell `script` (`$0` is the file it writes its pids to), sends the runner `sig`
   * once the stand-in runs, and returns how the runner ended and what it left. Every other
   * command of the run is a no-op, and the notification goes to a file.
   */
  async function signalled(script: string, sig: NodeJS.Signals, graceMs: number) {
    const home = tempHome();
    const pidFile = join(home, "pids");
    const driver = join(home, "driver.ts");
    writeFileSync(
      driver,
      `import { appendFileSync } from "node:fs";
import { execToLog, runNightly } from ${JSON.stringify(join(import.meta.dir, "weekly-macos-tests.ts"))};
const [home, script, pidFile, graceMs] = process.argv.slice(2) as [string, string, string, string];
const code = await runNightly({
  home,
  now: new Date("2026-11-30T03:00:00Z"),
  repoUrl: "",
  bun: "/bin/bun",
  part: 6,
  exec: (cmd, logFd, runHome) =>
    cmd.name === ${JSON.stringify(partStep)}
      ? execToLog(
          { name: cmd.name, cwd: home, argv: ["/bin/sh", "-c", script, pidFile], timeoutMs: 60_000, graceMs: Number(graceMs) },
          logFd,
          runHome
        )
      : 0,
  notify: (argv) => appendFileSync(\`\${home}/notified\`, \`\${argv.join(" ")}\\n\`),
  revParse: () => "0123abc",
});
process.exit(code);
`
    );
    const runner = Bun.spawn([process.execPath, driver, home, script, pidFile, String(graceMs)], {
      env: { ...process.env, HOME: home },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const until = Date.now() + 10_000;
      while (pidsIn(pidFile).length < 2 && Date.now() < until) await Bun.sleep(10);
      const pids = pidsIn(pidFile);
      const sent = Date.now();
      runner.kill(sig);
      const ended = await Promise.race([
        runner.exited.then(() => true),
        Bun.sleep(8_000).then(() => false),
      ]);
      const elapsed = Date.now() - sent;
      // What the runner left the moment it ended: nothing may still be stopping after it.
      const alive = pids.filter(isAlive);
      const read = (name: string) => {
        try {
          return JSON.parse(readFileSync(join(logs(home), name), "utf8"));
        } catch {
          return undefined;
        }
      };
      const markers = existsSync(logs(home))
        ? readdirSync(logs(home)).filter((f) => f.startsWith("RED-"))
        : [];
      return {
        started: pids.length,
        ended,
        exitCode: runner.exitCode,
        elapsed,
        alive,
        result: read("part6.json"),
        marker: markers[0] === undefined ? undefined : read(markers[0]),
        notified: existsSync(join(home, "notified")),
      };
    } finally {
      runner.kill("SIGKILL");
      for (const pid of pidsIn(pidFile)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
  }

  test("SIGTERM to the runner stops the command's whole group, writes a red finished result and exits 143", async () => {
    const r = await signalled(
      `echo $$ > "$0"; sleep ${STAND_IN_SECONDS} & echo $! >> "$0"; wait`,
      "SIGTERM",
      10_000
    );
    expect({ started: r.started, ended: r.ended, exitCode: r.exitCode, alive: r.alive }).toEqual({
      started: 2,
      ended: true,
      exitCode: 143,
      alive: [],
    });
    // The command ended on the signal: the grace was not waited through.
    expect(r.elapsed).toBeLessThan(3_000);
    expect(r.result).toMatchObject({ part: 6, pass: false });
    expect(r.result.finished).toBeUndefined();
    expect(r.marker.failing).toEqual([`${partStep}: stopped by SIGTERM to the runner`]);
    expect(r.notified).toBe(true);
  }, 30_000);

  test("a command whose whole group ignores the signal is killed after the grace, before the runner exits", async () => {
    const r = await signalled(
      `trap '' HUP; echo $$ > "$0"; sleep ${STAND_IN_SECONDS} & echo $! >> "$0"; wait`,
      "SIGHUP",
      300
    );
    expect({ started: r.started, ended: r.ended, exitCode: r.exitCode, alive: r.alive }).toEqual({
      started: 2,
      ended: true,
      exitCode: 129,
      alive: [],
    });
    expect(r.elapsed).toBeGreaterThanOrEqual(250);
    expect(r.elapsed).toBeLessThan(3_000);
    expect(r.result).toMatchObject({ part: 6, pass: false });
    expect(r.result.finished).toBeUndefined();
    expect(r.marker.failing).toEqual([`${partStep}: stopped by SIGHUP to the runner`]);
  }, 30_000);
});

describe("a part that started and never wrote a result", () => {
  const logs = (home: string) => join(home, "Library/Logs/claudish-weekly-tests");
  const unfinishedDate = "2026-11-30T03:00:00.000Z";
  const failingFile = "src/pane/pane-resize.integration.test.ts: the slice did not finish";

  /** A home whose part 6 started on 2026-11-30 and was killed with its runner. */
  function homeWithUnfinishedPart(): string {
    const home = tempHome();
    mkdirSync(logs(home), { recursive: true });
    const log = join(logs(home), "2026-11-30-part6.log");
    writeFileSync(
      log,
      "[nightly] start 2026-11-30T03:00:00.000Z part 6/7 in /repo\n" +
        "[pane-6of7] src/pane/pane-resize.integration.test.ts:\n" +
        `[pane-6of7] (fail) ${failingFile}\n`
    );
    const unfinished: PartResult = {
      part: 6,
      n: 7,
      date: unfinishedDate,
      commit: null,
      pass: false,
      log,
      finished: false,
    };
    writeFileSync(join(logs(home), "part6.json"), `${JSON.stringify(unfinished, null, 2)}\n`);
    return home;
  }

  function greenRun(home: string, now: string, part: number) {
    const notified: string[] = [];
    const ran: string[] = [];
    const done = runWeekly({
      home,
      now: new Date(now),
      repoUrl: REPO_URL,
      bun: "/bin/bun",
      part,
      exec: (cmd) => {
        ran.push(cmd.name);
        return 0;
      },
      notify: (argv) => {
        notified.push(argv.join(" "));
      },
      revParse: () => "0123abc",
    });
    return { done, notified, ran };
  }

  const markersOfPart6 = (home: string) =>
    readdirSync(logs(home)).filter((f) => /^RED-.*-part6(-\d+)?\.json$/.test(f));

  test("the next run writes its RED marker and one notification, before its own part, and only once", async () => {
    const home = homeWithUnfinishedPart();
    const first = greenRun(home, "2026-12-01T03:00:00Z", 7);
    await first.done;
    expect(first.ran.at(-1)).toBe("test:macos --part 7/7");
    expect(JSON.parse(readFileSync(join(logs(home), "part7.json"), "utf8")).pass).toBe(true);

    const markers = markersOfPart6(home);
    expect(markers).toHaveLength(1);
    const text = readFileSync(join(logs(home), markers[0] as string), "utf8");
    const marker = JSON.parse(text);
    expect(marker.date).toBe(unfinishedDate);
    expect(marker.part).toBe("6/7");
    expect(marker.failing).toEqual([failingFile]);
    expect(text).toContain("did not finish");
    expect(first.notified.filter((n) => n.includes("part 6/7"))).toHaveLength(1);
    expect(first.notified).toHaveLength(1);

    const second = greenRun(home, "2026-12-02T03:00:00Z", 1);
    await second.done;
    expect(markersOfPart6(home)).toEqual(markers);
    expect(second.notified).toEqual([]);
  });

  test("an unfinished record younger than a run can last is left alone: its run may still be going", async () => {
    const home = homeWithUnfinishedPart();
    const beside = greenRun(home, "2026-11-30T03:30:00Z", 7);
    await beside.done;
    expect(markersOfPart6(home)).toEqual([]);
    expect(beside.notified).toEqual([]);

    const nextNight = greenRun(home, "2026-12-01T03:00:00Z", 1);
    await nextNight.done;
    expect(markersOfPart6(home)).toHaveLength(1);
    expect(nextNight.notified).toHaveLength(1);
  });

  test("a new run of that same part reports the unfinished one before it replaces its record", async () => {
    const home = homeWithUnfinishedPart();
    const again = greenRun(home, "2026-12-01T03:00:00Z", 6);
    expect(await again.done).toBe(0);
    const markers = markersOfPart6(home);
    expect(markers).toHaveLength(1);
    const marker = JSON.parse(readFileSync(join(logs(home), markers[0] as string), "utf8"));
    expect(marker.date).toBe(unfinishedDate);
    expect(marker.failing).toEqual([failingFile]);
    expect(again.notified).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(logs(home), "part6.json"), "utf8"))).toMatchObject({
      pass: true,
      date: "2026-12-01T03:00:00.000Z",
    });
  });

  test("the failing tests come only from the unfinished run's own part of the log, not from an earlier run of that part and day", async () => {
    const home = tempHome();
    const partStep = "test:macos --part 6/7";
    const record = join(logs(home), "part6.json");
    const earlierFailure = "src/earlier.test.ts > failed in the first run of the day";
    /** A red run of part 6 whose part command writes one `(fail)` line; `atPart` runs first. */
    const redRun = (at: string, failure: string, atPart: () => void = () => {}) =>
      runWeekly({
        home,
        now: new Date(at),
        repoUrl: REPO_URL,
        bun: "/bin/bun",
        part: 6,
        exec: (cmd, logFd) => {
          if (cmd.name !== partStep) return 0;
          atPart();
          appendFileSync(logFd, `[pane-6of7] (fail) ${failure}\n`);
          return 1;
        },
        notify: () => {},
        revParse: () => "0123abc",
      });
    await redRun("2026-11-30T03:00:00Z", earlierFailure);
    // The second run of that day is killed with its runner: what stays is the record it wrote at
    // its start, and its lines after the first run's in the same log.
    let atStart = "";
    await redRun("2026-11-30T09:00:00Z", failingFile, () => {
      atStart = readFileSync(record, "utf8");
    });
    expect(JSON.parse(atStart).finished).toBe(false);
    writeFileSync(record, atStart);
    for (const f of readdirSync(logs(home)).filter((f) => f.startsWith("RED-")))
      rmSync(join(logs(home), f));

    await greenRun(home, "2026-12-01T03:00:00Z", 7).done;
    const markers = markersOfPart6(home);
    expect(markers).toHaveLength(1);
    const marker = JSON.parse(readFileSync(join(logs(home), markers[0] as string), "utf8"));
    expect(marker.failing).toEqual([failingFile]);
  });

  test("a run with no unfinished part before it writes no marker and sends no notification", async () => {
    const home = tempHome();
    await greenRun(home, "2026-11-30T03:00:00Z", 6).done;
    const next = greenRun(home, "2026-12-01T03:00:00Z", 7);
    expect(await next.done).toBe(0);
    expect(readdirSync(logs(home)).filter((f) => f.startsWith("RED-"))).toEqual([]);
    expect(next.notified).toEqual([]);
  });
});
