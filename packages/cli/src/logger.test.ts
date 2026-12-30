import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir && existsSync(tempDir)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
  tempDir = undefined;
});

describe("logger filenames", () => {
  test("concurrent processes in the same second create distinct rotation-compatible paths", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "claudish-logger-test-"));
    const loggerUrl = pathToFileURL(
      join(dirname(fileURLToPath(import.meta.url)), "logger.ts")
    ).href;
    const fixedTime = Date.parse("2026-09-17T00:00:00.000Z");
    const childCode = `
      const NativeDate = Date;
      globalThis.Date = class extends NativeDate {
        constructor(...args) {
          if (args.length === 0) super(${fixedTime});
          else super(...args);
        }
        static now() { return ${fixedTime}; }
      };
      const { initLogger } = await import(${JSON.stringify(loggerUrl)});
      initLogger(true, "info", true);
      process.exit(0);
    `;

    const children = [
      Bun.spawn([process.execPath, "--eval", childCode], {
        cwd: tempDir,
        env: { ...process.env, HOME: tempDir },
        stdout: "pipe",
        stderr: "pipe",
      }),
      Bun.spawn([process.execPath, "--eval", childCode], {
        cwd: tempDir,
        env: { ...process.env, HOME: tempDir },
        stdout: "pipe",
        stderr: "pipe",
      }),
    ];
    const outcomes = await Promise.all(
      children.map(async (child) => ({
        exitCode: await child.exited,
        stderr: await new Response(child.stderr).text(),
      }))
    );

    expect(outcomes).toEqual([
      { exitCode: 0, stderr: "" },
      { exitCode: 0, stderr: "" },
    ]);

    const logNames = readdirSync(join(tempDir, "logs")).sort();

    expect(logNames).toHaveLength(2);
    expect(logNames[0]).not.toBe(logNames[1]);
    expect(new Set(logNames.map((name) => name.replace(/_\d+\.log$/, ""))).size).toBe(1);
    for (const name of logNames) {
      expect(name.startsWith("claudish_")).toBe(true);
      expect(name.endsWith(".log")).toBe(true);
      expect(name).toMatch(/^claudish_2026-09-17_00-00-00_\d+\.log$/);
    }
  });
});

/** Run `body` in a child with its own HOME and working directory, both `tempDir`. */
async function runLoggerChild(body: string) {
  tempDir = mkdtempSync(join(tmpdir(), "claudish-logger-test-"));
  const loggerUrl = pathToFileURL(join(import.meta.dir, "logger.ts")).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      `
      import { readFileSync, rmSync, statSync } from "node:fs";
      const { getLogFilePath, initLogger, initWriteThroughDebugLog, log, setStderrQuiet } =
        await import(${JSON.stringify(loggerUrl)});
      ${body}
      `,
    ],
    {
      cwd: tempDir,
      env: { PATH: process.env.PATH ?? "", HOME: tempDir, CLAUDISH_DISABLE_KEYCHAIN: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const logsDir = join(tempDir, "logs");
    const logs = existsSync(logsDir)
      ? readdirSync(logsDir).map((name) => readFileSync(join(logsDir, name), "utf8"))
      : [];
    return { stdout, stderr, exitCode, logs };
  } finally {
    clearTimeout(timer);
  }
}

describe("debug log permissions", () => {
  // The log holds upstream response text, which other local users must not read.
  test("only the owner can read the file, whichever way it was created", async () => {
    const printMode = "console.log((statSync(getLogFilePath()).mode & 0o777).toString(8));";
    const run = await runLoggerChild(`
      process.umask(0o022);
      initWriteThroughDebugLog("debug");
      ${printMode}
      rmSync(getLogFilePath());
      log("this line creates the file again");
      ${printMode}
      rmSync(getLogFilePath());
      initLogger(true, "debug", true);
      ${printMode}
      process.exit(0);
    `);
    expect(run).toMatchObject({ exitCode: 0, stderr: "", stdout: "600\n600\n600\n" });
  });
});

describe("write-through debug log", () => {
  test("holds every line when the process exits right after the last one", async () => {
    const run = await runLoggerChild(`
      initWriteThroughDebugLog("debug");
      for (let i = 0; i < 1000; i++) log("line " + i);
      process.exit(0);
    `);
    expect({ exitCode: run.exitCode, stderr: run.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(run.logs).toHaveLength(1);
    expect([...(run.logs[0]?.match(/line \d+$/gm) ?? [])]).toEqual(
      Array.from({ length: 1000 }, (_, i) => `line ${i}`)
    );
  });

  // A flush timer would keep the event loop alive, and a screen that closes by letting the loop
  // run empty would then hang on Ctrl-C.
  test("does not keep the process alive", async () => {
    const run = await runLoggerChild('initWriteThroughDebugLog("debug"); log("only line");');
    expect({ exitCode: run.exitCode, stderr: run.stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(run.logs[0]).toContain("only line");
  });

  test("a failed write prints one warning, and nothing while stderr is quiet", async () => {
    const failTwice = `
      rmSync("logs", { recursive: true });
      log("first lost line");
      log("second lost line");
    `;
    const quiet = await runLoggerChild(
      `initWriteThroughDebugLog("debug"); setStderrQuiet(true); ${failTwice}`
    );
    rmSync(tempDir as string, { recursive: true, force: true });
    expect(quiet).toEqual({ stdout: "", stderr: "", exitCode: 0, logs: [] });

    const loud = await runLoggerChild(`initWriteThroughDebugLog("debug"); ${failTwice}`);
    expect({ exitCode: loud.exitCode, stdout: loud.stdout }).toEqual({ exitCode: 0, stdout: "" });
    expect(loud.stderr.match(/Failed to write to log file/g)).toHaveLength(1);
  });

  test("initLogger afterwards buffers again", async () => {
    const run = await runLoggerChild(`
      initWriteThroughDebugLog("debug");
      initLogger(true, "debug", true);
      log("buffered line");
      console.log(readFileSync(getLogFilePath(), "utf8").includes("buffered line"));
      process.exit(0);
    `);
    expect({ exitCode: run.exitCode, stderr: run.stderr, stdout: run.stdout }).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "false\n",
    });
    expect(run.logs.join("")).toContain("buffered line");
  });
});
