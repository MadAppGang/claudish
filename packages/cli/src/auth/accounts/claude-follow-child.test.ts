/**
 * The follow child is the same build as the running process: the current
 * runtime with the current entry, never whichever `claudish` comes first on
 * PATH. `CLAUDISH_BIN` still wins. A child that cannot start leaves a line in
 * the follow log. The spawner is injected: no process is started here.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, describe, expect, test } = await import("bun:test");
const { EventEmitter } = await import("node:events");
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } =
  await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { spawnFollowChild } = await import("./claude-follow-trigger.js");
const { CLAUDISH_BIN_ENV, resolveSelfSpawn } = await import("../../spawn-claudish.js");

const scratch = mkdtempSync(join(tmpdir(), "claudish-follow-child-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const decoyDir = join(scratch, "decoy-bin");
mkdirSync(decoyDir, { recursive: true });
writeFileSync(join(decoyDir, "claudish"), "#!/bin/sh\nexit 1\n");
chmodSync(join(decoyDir, "claudish"), 0o755);

const ARGS = { to: "acct-t", from: "acct-h", item: "item-key" };

type Call = { command: string; args: readonly string[] };

function fakeSpawner(calls: Call[], outcome: "exit" | "error" | "throw") {
  return (command: string, args: readonly string[]) => {
    calls.push({ command, args });
    if (outcome === "throw") throw new Error("spawn EACCES");
    const child = Object.assign(new EventEmitter(), { unref: () => {} });
    queueMicrotask(() => {
      if (outcome === "error") child.emit("error", new Error("spawn ENOENT"));
      else child.emit("exit", 0, null);
    });
    return child;
  };
}

function scratchEnv(name: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = join(scratch, name);
  mkdirSync(home, { recursive: true });
  return { HOME: home, PATH: `${decoyDir}:/usr/bin:/bin`, ...extra };
}

function followLog(env: NodeJS.ProcessEnv): string {
  const dir = join(env.HOME as string, ".claudish", "logs");
  return readdirSync(dir)
    .filter((f) => f.startsWith("follow-"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("");
}

describe("spawnFollowChild", () => {
  test("runs the running entry with the current runtime, not a claudish on PATH", async () => {
    const calls: Call[] = [];
    const env = scratchEnv("entry");
    const code = await spawnFollowChild(ARGS, env, {
      spawn: fakeSpawner(calls, "exit"),
      execPath: "/opt/bun/bin/bun",
      entry: "/work/claudish/dist/index.js",
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("/opt/bun/bin/bun");
    expect(calls[0].args).toEqual([
      "--no-env-file",
      "/work/claudish/dist/index.js",
      "switch",
      "claude",
      "--id",
      "acct-t",
      "--if-exhausted",
      "acct-h",
      "--item",
      "item-key",
    ]);
    expect(calls[0].command).not.toBe("claudish");
    expect(calls[0].command.startsWith(decoyDir)).toBe(false);
  });

  test("CLAUDISH_BIN still wins over the running entry", async () => {
    const calls: Call[] = [];
    const env = scratchEnv("bin", { [CLAUDISH_BIN_ENV]: "/opt/other/claudish" });
    await spawnFollowChild(ARGS, env, {
      spawn: fakeSpawner(calls, "exit"),
      execPath: "/opt/bun/bin/bun",
      entry: "/work/claudish/dist/index.js",
    });

    expect(calls[0].command).toBe("/opt/other/claudish");
    expect(calls[0].args[0]).toBe("switch");
  });

  test("a child that fails to start is logged to the follow log and counts as refused", async () => {
    const calls: Call[] = [];
    const env = scratchEnv("error");
    const code = await spawnFollowChild(ARGS, env, {
      spawn: fakeSpawner(calls, "error"),
      execPath: "/opt/bun/bin/bun",
      entry: "/work/claudish/dist/index.js",
    });

    expect(code).toBe(1);
    expect(followLog(env)).toContain("spawn ENOENT");
    expect(followLog(env)).toContain("/opt/bun/bin/bun");
  });

  test("a spawn that throws is logged and counts as refused", async () => {
    const env = scratchEnv("throw");
    const code = await spawnFollowChild(ARGS, env, {
      spawn: fakeSpawner([], "throw"),
      execPath: "/opt/bun/bin/bun",
      entry: "/work/claudish/dist/index.js",
    });

    expect(code).toBe(1);
    expect(followLog(env)).toContain("spawn EACCES");
  });
});

describe("resolveSelfSpawn", () => {
  test("a source or bundled entry runs under the current runtime without env files", () => {
    expect(
      resolveSelfSpawn({}, { execPath: "/opt/bun/bin/bun", entry: "/work/src/index.ts" })
    ).toEqual({
      command: "/opt/bun/bin/bun",
      prefixArgs: ["--no-env-file", "/work/src/index.ts"],
    });
  });

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["the executable itself", "/usr/local/bin/claudish"],
    ["Bun's embedded file system", "/$bunfs/root/claudish"],
  ])("a compiled binary whose entry is %s spawns the executable alone", (_label, entry) => {
    expect(resolveSelfSpawn({}, { execPath: "/usr/local/bin/claudish", entry })).toEqual({
      command: "/usr/local/bin/claudish",
      prefixArgs: [],
    });
  });

  test("CLAUDISH_BIN wins", () => {
    expect(
      resolveSelfSpawn(
        { [CLAUDISH_BIN_ENV]: "/opt/x/claudish" },
        { execPath: "/opt/bun/bin/bun", entry: "/w/i.js" }
      )
    ).toEqual({ command: "/opt/x/claudish", prefixArgs: [] });
  });
});
