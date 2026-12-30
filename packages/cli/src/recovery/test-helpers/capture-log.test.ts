import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAlwaysOnLogPath, getLogFilePath, initLogger, log } from "../../logger.js";
import { capturedLines, startLogCapture, stopLogCapture } from "./capture-log.js";

afterEach(() => stopLogCapture());

function capturePath(): string {
  const path = getLogFilePath();
  if (!path) throw new Error("no debug log is open");
  return path;
}

describe("capturedLines", () => {
  test("holds a line logged after the start while every async append is held back", async () => {
    // The stand-in never writes and never calls back: an append that has not landed yet.
    const held = spyOn(fs, "appendFile").mockImplementation(
      (() => {}) as unknown as typeof fs.appendFile
    );
    try {
      startLogCapture();
      log("a line from the code under test");
      const lines = await capturedLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toEndWith("] a line from the code under test");
    } finally {
      held.mockRestore();
    }
  });

  test("returns [] when nothing was logged after the start", async () => {
    startLogCapture();
    expect(await capturedLines()).toEqual([]);
  });

  test("leaves out a line an earlier test left in the logger's buffer", async () => {
    initLogger(true, "debug", true);
    const earlierPath = capturePath();
    log("a line from an earlier test");
    startLogCapture();
    try {
      log("a line from this test");
      const lines = await capturedLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toEndWith("] a line from this test");
    } finally {
      fs.rmSync(earlierPath, { force: true });
    }
  });

  test("throws when no capture was started", async () => {
    await expect(capturedLines()).rejects.toThrow("no log capture is running");
  });

  test("throws when the capture file is missing", async () => {
    startLogCapture();
    fs.rmSync(capturePath());
    await expect(capturedLines()).rejects.toThrow("the capture file is missing");
  });

  test("throws when the start marker is not in the capture file", async () => {
    startLogCapture();
    fs.writeFileSync(capturePath(), "a line with no marker before it\n");
    await expect(capturedLines()).rejects.toThrow("the start marker is not in");
  });

  test("throws when the logger stopped writing to the capture file", async () => {
    startLogCapture();
    const path = capturePath();
    initLogger(false, "info", true);
    try {
      log("a line that reaches no file");
      await expect(capturedLines()).rejects.toThrow("the logger no longer writes to");
    } finally {
      fs.rmSync(path, { force: true });
    }
  });
});

/** Run `body` in a child whose HOME and working directory are both a new temporary directory. */
async function runCaptureChild(body: string) {
  const root = fs.mkdtempSync(join(tmpdir(), "claudish-capture-log-"));
  const url = (file: string) => JSON.stringify(pathToFileURL(join(import.meta.dir, file)).href);
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      `
      import { existsSync, readdirSync } from "node:fs";
      const { getLogFilePath, initLogger, isLoggingEnabled, log } = await import(${url("../../logger.ts")});
      const { capturedLines, startLogCapture, stopLogCapture } = await import(${url("./capture-log.ts")});
      ${body}
      `,
    ],
    {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root, CLAUDISH_DISABLE_KEYCHAIN: "1" },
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
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("the logger's state around a capture", () => {
  test("the always-on log is never opened by a capture", () => {
    startLogCapture();
    expect(getAlwaysOnLogPath()).toBeNull();
  });

  // The child ends only when its event loop is empty, so a flush timer left behind hangs it.
  test("stopLogCapture turns the logger off and leaves no file and no timer", async () => {
    const run = await runCaptureChild(`
      initLogger(true, "debug", true);
      startLogCapture();
      log("[Recovery] a line");
      const captured = (await capturedLines()).length;
      stopLogCapture();
      console.log(JSON.stringify({
        captured,
        logging: isLoggingEnabled(),
        path: getLogFilePath(),
        files: readdirSync("logs"),
        homeLog: existsSync(".claudish"),
      }));
    `);
    expect({ stderr: run.stderr, exitCode: run.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect(JSON.parse(run.stdout)).toEqual({
      captured: 1,
      logging: false,
      path: null,
      files: [],
      homeLog: false,
    });
  });

  test("startLogCapture refuses to run beside an open always-on log", async () => {
    const run = await runCaptureChild(`
      initLogger(false, "info", false);
      try {
        startLogCapture();
        console.log("started");
      } catch (error) {
        console.log(error.message);
      }
      process.exit(0);
    `);
    expect({ stderr: run.stderr, exitCode: run.exitCode }).toEqual({ stderr: "", exitCode: 0 });
    expect(run.stdout).toContain("an always-on log is open");
  });
});
