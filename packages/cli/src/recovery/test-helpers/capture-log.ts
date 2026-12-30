/**
 * Read what `logger.log()` actually wrote, through the real logger.
 *
 * `log()` is a no-op unless a log path is configured, so a `[Recovery]` line is
 * invisible to a plain assertion. The alternative — `mock.module("../logger")` —
 * is forbidden here: Bun's module registry bleeds a module mock into sibling
 * test FILES, which has broken this suite's e2e files before. So the capture
 * goes through the logger's own debug-log path instead of replacing it.
 *
 * The debug log is opened in write-through mode: each line is in the file before
 * `log()` returns, so a read needs no wait, and a line that is absent from
 * `capturedLines()` was not logged. The logger's buffered mode cannot promise
 * that: its appends are asynchronous and land whenever the disk allows.
 *
 * `capturedLines()` throws when it cannot tell what was logged: no capture is
 * running, the logger no longer writes to the capture file, or the file or its
 * marker is gone. An empty answer there would satisfy every "must not contain"
 * assertion without having checked anything.
 *
 * Opening the debug log alone leaves the ALWAYS-ON log, which lives in
 * `~/.claudish/logs`, as it was. A captured line must not reach the user's home,
 * and the logger has no call that closes an open always-on log, so
 * `startLogCapture()` refuses to start beside one. The debug log lands in
 * `<cwd>/logs`, which is gitignored, and is deleted on stop.
 *
 * ─── WHY THERE IS A MARKER ───
 *
 * A test that used the logger's buffered mode can leave lines in the module-level
 * `logBuffer`: a flush with no log path set keeps the buffer. The first line
 * logged after a capture starts flushes that buffer into the capture file, so an
 * earlier test file's trailing lines would read as this test's own.
 *
 * The marker is that first line. The buffer is FIFO, so everything stale lands
 * ahead of the marker, and only what follows it is returned.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import {
  getAlwaysOnLogPath,
  getLogFilePath,
  initLogger,
  initWriteThroughDebugLog,
  log,
} from "../../logger.js";

let capturePath: string | null = null;
let marker = "";

export function startLogCapture(): void {
  const alwaysOn = getAlwaysOnLogPath();
  if (alwaysOn) {
    throw new Error(`startLogCapture: an always-on log is open (${alwaysOn})`);
  }
  initWriteThroughDebugLog("debug");
  capturePath = getLogFilePath();
  marker = `[CaptureMarker] ${randomUUID()}`;
  // Through `log()`, so it follows the stale lines out of the same FIFO buffer.
  log(marker);
}

/** Everything logged since `startLogCapture`. Throws when the capture cannot be read. */
export async function capturedLines(): Promise<string[]> {
  if (!capturePath) throw new Error("capturedLines: no log capture is running");
  if (!existsSync(capturePath)) {
    throw new Error(`capturedLines: the capture file is missing (${capturePath})`);
  }
  if (getLogFilePath() !== capturePath) {
    throw new Error(`capturedLines: the logger no longer writes to ${capturePath}`);
  }
  const all = readFileSync(capturePath, "utf-8").split("\n").filter(Boolean);
  const at = all.findLastIndex((l) => l.includes(marker));
  if (at < 0) throw new Error(`capturedLines: the start marker is not in ${capturePath}`);
  return all.slice(at + 1);
}

/** Lines carrying `[Recovery]`, with the ISO timestamp prefix left intact. */
export async function capturedRecoveryLines(): Promise<string[]> {
  return (await capturedLines()).filter((l) => l.includes("[Recovery]"));
}

export function stopLogCapture(): void {
  const path = capturePath;
  capturePath = null;
  marker = "";
  // Turns write-through and the debug log off, and clears a flush timer an earlier test left.
  initLogger(false, "info", true);
  if (path) {
    try {
      rmSync(path, { force: true });
    } catch {
      // A file that cannot be removed fails no test: its directory is gitignored.
    }
  }
}
