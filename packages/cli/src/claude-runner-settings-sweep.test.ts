import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STALE_TOKEN_FILE_MS,
  cleanupStaleSettingsFiles,
  createTempSettingsFile,
} from "./claude-runner.js";
import type { ProcessTable } from "./pane/process-identity.js";

/**
 * A settings file is removed only on a clean exit or a caught signal, and it can hold the
 * user's `env` secrets. A launch sweeps the ones nothing can still be reading.
 */

const NOW = Date.now();
const OLD = NOW - STALE_TOKEN_FILE_MS - 60_000;
const GONE = 4_000_001;
const ALIVE = 4_000_002;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-settings-sweep-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function settingsFile(name: string, mtime = OLD, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, '{"env":{"TOKEN":"x"}}');
  chmodSync(path, mode);
  utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

const row = (command: string) => ({ pid: 9, ppid: 1, pgid: 9, lstart: "", command });

function sweep(table: ProcessTable = [row("/usr/bin/true")]) {
  let reads = 0;
  const removed = cleanupStaleSettingsFiles(dir, NOW, STALE_TOKEN_FILE_MS, {
    pidMayBeAlive: (pid) => pid === ALIVE,
    processTable: () => {
      reads++;
      return table;
    },
  });
  return { removed, reads };
}

describe.skipIf(process.platform === "win32")("cleanupStaleSettingsFiles", () => {
  test("deletes old files of dead launchers, the older name without a pid included", () => {
    const files = [settingsFile(`settings-${GONE}-1700000000000.json`)];
    files.push(settingsFile("settings-1700000000001.json"));
    expect(sweep()).toEqual({ removed: 2, reads: 1 });
    expect(files.filter(existsSync)).toEqual([]);
  });

  test("keeps an old file whose launcher may be alive, without reading the process table", () => {
    const file = settingsFile(`settings-${ALIVE}-1700000000000.json`);
    expect(sweep()).toEqual({ removed: 0, reads: 0 });
    expect(existsSync(file)).toBe(true);
  });

  test("keeps an old file a running command line names after its launcher died", () => {
    const name = `settings-${GONE}-1700000000000.json`;
    const file = settingsFile(name);
    expect(sweep([row(`claude --settings /elsewhere/${name} -p hi`)]).removed).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  test("deletes nothing when the process table is unavailable", () => {
    const file = settingsFile(`settings-${GONE}-1700000000000.json`);
    expect(sweep(null).removed).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  test("keeps a young file, and reads no process table", () => {
    const file = settingsFile(`settings-${GONE}-1700000000000.json`, NOW - 60_000);
    expect(sweep()).toEqual({ removed: 0, reads: 0 });
    expect(existsSync(file)).toBe(true);
  });

  test("makes every kept file owner-only", () => {
    const kept = [
      settingsFile(`settings-${GONE}-1700000000000.json`, NOW - 60_000, 0o644),
      settingsFile(`settings-${ALIVE}-1700000000000.json`, OLD, 0o644),
      settingsFile("settings-1700000000001.json", OLD, 0o640),
    ];
    expect(sweep(null).removed).toBe(0);
    expect(kept.map((file) => statSync(file).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
  });

  test("leaves a symlink and every other name alone", () => {
    const target = join(dir, "target.txt");
    writeFileSync(target, "mine", { mode: 0o644 });
    chmodSync(target, 0o644);
    symlinkSync(target, join(dir, "settings-1700000000002.json"));
    mkdirSync(join(dir, "settings-1700000000003.json"));
    const names = ["settings.json", "settings-foo.json", "settings-1-2-3.json", "settings-1.json~"];
    for (const name of names) settingsFile(name, OLD, 0o644);
    const before = readdirSync(dir).sort();
    expect(sweep()).toEqual({ removed: 0, reads: 0 });
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(lstatSync(join(dir, "settings-1700000000002.json")).isSymbolicLink()).toBe(true);
    for (const name of [...names, "target.txt"]) {
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o644);
    }
  });

  test("a missing folder and a throwing reader are no error", () => {
    settingsFile(`settings-${GONE}-1700000000000.json`);
    const throwing = {
      pidMayBeAlive: () => false,
      processTable: (): ProcessTable => {
        throw new Error("no ps");
      },
    };
    expect(cleanupStaleSettingsFiles(join(dir, "missing"), NOW, 1, throwing)).toBe(0);
    expect(cleanupStaleSettingsFiles(dir, NOW, 1, throwing)).toBe(0);
  });

  test("a launch sweeps the folder its own settings file goes into", () => {
    const saved = process.env.HOME;
    process.env.HOME = dir;
    try {
      const folder = join(dir, ".claudish");
      mkdirSync(folder);
      const stale = join(folder, "settings-1700000000001.json");
      writeFileSync(stale, "{}");
      utimesSync(stale, OLD / 1000, OLD / 1000);
      const { path } = createTempSettingsFile("m", "4321", true);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(path)).toBe(true);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "HOME");
      else process.env.HOME = saved;
    }
  });
});
