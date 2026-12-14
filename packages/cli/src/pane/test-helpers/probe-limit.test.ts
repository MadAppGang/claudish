import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProbeTimeoutError, probeAtLoad, probeWithin } from "./probe-limit.js";

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("probeWithin", () => {
  test("a probe whose stand-in never answers ends at its limit with a ProbeTimeoutError naming it", async () => {
    // What a stalled capability probe waits on: a process that ignores SIGTERM and keeps its
    // stderr open, read to its end.
    const standIn = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; exec sleep 600"], {
      env: { PATH: "/usr/bin:/bin" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      const started = Date.now();
      const settled = probeWithin("magmux capability probe", 300, (signal) => {
        signal.addEventListener("abort", () => standIn.kill("SIGKILL"));
        standIn.kill("SIGTERM");
        return new Response(standIn.stderr).text().then(() => new Promise<boolean>(() => {}));
      }).then(
        (value) => ({ how: "answered" as const, value }),
        (error: unknown) => ({ how: "threw" as const, error })
      );
      const outcome = await Promise.race([
        settled,
        Bun.sleep(3_000).then(() => ({ how: "still waiting after 3 s" as const })),
      ]);
      expect(outcome.how).toBe("threw");
      if (outcome.how !== "threw") return;
      expect(outcome.error).toBeInstanceOf(ProbeTimeoutError);
      const error = outcome.error as ProbeTimeoutError;
      expect(error.name).toBe("ProbeTimeoutError");
      expect(error.message).toContain("magmux capability probe");
      expect(error.message).toContain("300 ms");
      expect(Date.now() - started).toBeLessThan(2_000);
      // The abort reached the probe, so what it started is gone.
      await Promise.race([standIn.exited, Bun.sleep(2_000)]);
      expect(isAlive(standIn.pid)).toBe(false);
    } finally {
      standIn.kill("SIGKILL");
      await standIn.exited;
    }
  }, 15_000);

  test("a probe that answers in time keeps its answer", async () => {
    expect(await probeWithin("fast probe", 5_000, async () => true)).toBe(true);
    expect(await probeWithin("fast probe", 5_000, async () => false)).toBe(false);
  });

  test("a probe that fails in time keeps its own error", async () => {
    const own = new Error("listen unix /tmp/x.sock: bind: operation not permitted");
    const caught = await probeWithin("failing probe", 5_000, async () => {
      throw own;
    }).catch((error: unknown) => error);
    expect(caught).toBe(own);
  });
});

describe("probeAtLoad", () => {
  const registered = () => {
    const tests: { name: string; body: () => void }[] = [];
    return { tests, register: (name: string, body: () => void) => void tests.push({ name, body }) };
  };

  test("a probe that answers gives its answer and registers no test", async () => {
    const r = registered();
    expect(await probeAtLoad("fast probe", 5_000, async () => true, r.register)).toBe(true);
    expect(await probeAtLoad("fast probe", 5_000, async () => false, r.register)).toBe(false);
    expect(r.tests).toEqual([]);
  });

  test("a probe that gives no answer registers one test, named after it, that fails with the limit's error", async () => {
    const r = registered();
    const answer = await probeAtLoad(
      "slow probe",
      50,
      () => new Promise<boolean>(() => {}),
      r.register
    );
    expect(answer).toBeUndefined();
    expect(r.tests.map((t) => t.name)).toEqual(["slow probe answers while the file loads"]);
    expect(r.tests[0]?.body).toThrow(new ProbeTimeoutError("slow probe", 50));
  });

  test("a probe that fails registers one test that fails with the probe's own error", async () => {
    const r = registered();
    const own = new Error("magmux capability probe exited before its socket appeared");
    const answer = await probeAtLoad(
      "failing probe",
      5_000,
      async () => {
        throw own;
      },
      r.register
    );
    expect(answer).toBeUndefined();
    expect(r.tests).toHaveLength(1);
    expect(r.tests[0]?.body).toThrow(own);
  });

  const dir = mkdtempSync(join(tmpdir(), "probe-at-load-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("under bun test a probe that never answers is a (fail) line naming the file's test, which the nightly runner collects", async () => {
    // A stand-in for a test file that probes at load: the probe never answers, the limit is
    // 200 ms, and the file's other tests depend on the answer.
    const standIn = join(dir, "stand-in.test.ts");
    writeFileSync(
      standIn,
      `import { describe, expect, test } from "bun:test";
import { probeAtLoad } from ${JSON.stringify(join(import.meta.dir, "probe-limit.ts"))};
const AVAILABLE =
  (await probeAtLoad("stand-in: capability probe", 200, () => new Promise<boolean>(() => {}), test)) ??
  false;
describe.skipIf(!AVAILABLE)("needs the capability", () => {
  test("uses it", () => {
    expect(AVAILABLE).toBe(true);
  });
});
`
    );
    const env: Record<string, string | undefined> = { ...process.env };
    // Bun prints passing and skipped lines only when none of these says an agent started it.
    for (const marker of ["CLAUDECODE", "REPL_ID", "AGENT"]) delete env[marker];
    const run = Bun.spawn([process.execPath, "test", "./stand-in.test.ts"], {
      cwd: dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [out, err, code] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      const text = out + err;
      // What the nightly runner collects a RED marker's `failing` with. Its script is outside
      // this package's sources, so it is loaded by path.
      const { failingTests } = (await import(
        join(import.meta.dir, "..", "..", "..", "..", "..", "scripts", "weekly-macos-tests.ts")
      )) as { failingTests(log: string): string[] };
      expect({ failing: failingTests(text), output: text }).toMatchObject({
        failing: ["stand-in: capability probe answers while the file loads"],
      });
      expect(text).toContain("stand-in: capability probe gave no answer within 200 ms");
      expect(text).not.toContain("Unhandled error between tests");
      expect(text).toMatch(/^\(skip\) needs the capability > uses it/m);
      expect(code).toBe(1);
    } finally {
      run.kill("SIGKILL");
      await run.exited;
    }
  }, 30_000);

  test("the pane resize file probes magmux at load only through probeAtLoad", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "pane-resize.integration.test.ts"),
      "utf8"
    );
    expect(/await probeAtLoad\(\s*"pane-resize\.integration\.test\.ts: /.test(source)).toBe(true);
    expect(/await probeWithin\(/.test(source)).toBe(false);
  });
});
