/**
 * The folder trust a child's work_dir is given in Claude Code's global config. Every world is a
 * temp dir with its own `CLAUDE_CONFIG_DIR` and `HOME`, passed explicitly: no test reads or
 * writes the real `~/.claude.json`.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as fs from "node:fs";
import * as logger from "../logger.js";
import {
  ensurePaneRootTrust,
  ensureWorkDirTrust,
  takeConfigLock,
  trustedBy,
} from "./work-dir-trust.js";

let root: string;
let cfg: string;
let file: string;
let env: Record<string, string>;
let work: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-dir-trust-")));
  cfg = join(root, "cfg");
  mkdirSync(cfg);
  file = join(cfg, ".claude.json");
  env = { HOME: join(root, "home"), CLAUDE_CONFIG_DIR: cfg };
  mkdirSync(env.HOME as string);
  work = join(root, "work");
  mkdirSync(work);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeConfig(value: unknown, mode = 0o600): void {
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2), {
    mode,
  });
  chmodSync(file, mode);
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
}

const trusted = (config: Record<string, unknown>, key: string) =>
  (config.projects as Record<string, { hasTrustDialogAccepted?: unknown }> | undefined)?.[key]
    ?.hasTrustDialogAccepted;

describe("trustedBy: whether Claude Code already trusts a folder", () => {
  test("its own record, a trusted parent outside Git, and a trusted repository root", () => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    const deep = join(repo, "a", "b");
    const record = (key: string) => ({ projects: { [key]: { hasTrustDialogAccepted: true } } });
    expect(trustedBy(record(work), work)).toBe(work);
    expect(trustedBy(record(root), work)).toBe(root);
    expect(trustedBy(record(repo), deep)).toBe(repo);
    expect(trustedBy(record(join(repo, "a")), deep)).toBe(join(repo, "a"));
    // inside a repository the walk stops at its root: a folder above it does not count
    expect(trustedBy(record(root), deep)).toBeNull();
    expect(trustedBy({ projects: { [work]: { hasTrustDialogAccepted: false } } }, work)).toBeNull();
    expect(trustedBy({}, work)).toBeNull();
  });

  test("a linked worktree is trusted by its main checkout's record", () => {
    const main = join(root, "main");
    const gitDir = join(main, ".git", "worktrees", "wt");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    const wt = join(root, "wt");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${gitDir}\n`);
    const config = { projects: { [realpathSync(main)]: { hasTrustDialogAccepted: true } } };
    expect(trustedBy(config, realpathSync(wt))).toBe(realpathSync(main));
  });
});

describe("ensureWorkDirTrust", () => {
  test("writes projects[<real path>].hasTrustDialogAccepted and keeps every other key and the file mode", async () => {
    writeConfig(
      {
        numStartups: 3,
        oauthAccount: { emailAddress: "placeholder" },
        projects: { "/elsewhere": { hasTrustDialogAccepted: true, allowedTools: ["x"] } },
        unknownFutureKey: { nested: [1, 2] },
      },
      0o640
    );
    // a symlink to work_dir: the record is keyed by the real path
    const link = join(root, "link");
    symlinkSync(work, link);
    expect(await ensureWorkDirTrust({ workDir: link, env })).toBe("written");
    const after = readConfig();
    expect(trusted(after, work)).toBe(true);
    expect(after.numStartups).toBe(3);
    expect(after.oauthAccount).toEqual({ emailAddress: "placeholder" });
    expect(after.unknownFutureKey).toEqual({ nested: [1, 2] });
    expect((after.projects as Record<string, unknown>)["/elsewhere"]).toEqual({
      hasTrustDialogAccepted: true,
      allowedTools: ["x"],
    });
    expect((after.projects as Record<string, unknown>)[link]).toBeUndefined();
    expect(statSync(file).mode & 0o777).toBe(0o640);
    // no lock and no temp file left beside it
    expect(readdirSync(cfg).sort()).toEqual([".claude.json"]);
  });

  test("keeps the existing entry of work_dir and only sets the one key", async () => {
    writeConfig({
      projects: { [work]: { allowedTools: ["Read"], hasTrustDialogAccepted: false } },
    });
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("written");
    expect((readConfig().projects as Record<string, unknown>)[work]).toEqual({
      allowedTools: ["Read"],
      hasTrustDialogAccepted: true,
    });
  });

  test("an already trusted work_dir, or one under a trusted folder, is left as it is", async () => {
    writeConfig({ projects: { [root]: { hasTrustDialogAccepted: true } } });
    const before = readFileSync(file, "utf-8");
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("already_trusted");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("the home folder and the file system root are never written", async () => {
    writeConfig({ projects: {} });
    expect(await ensureWorkDirTrust({ workDir: env.HOME as string, env })).toBe("home_dir");
    expect(await ensureWorkDirTrust({ workDir: "/", env })).toBe("filesystem_root");
    expect(readConfig()).toEqual({ projects: {} });
  });

  test("a missing, unreadable or non-object config is refused with a log line and left untouched", async () => {
    const logged = spyOn(logger, "log").mockImplementation(() => {});
    let lines: string[] = [];
    try {
      expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("config_missing");
      expect(existsSync(file)).toBe(false);
      writeConfig('{"oauthAccount": {"token": "sk-ant-secret-looking"');
      expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("config_unreadable");
      writeConfig("[1,2]");
      expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("config_not_object");
      writeConfig({ projects: "nope" });
      const before = readFileSync(file, "utf-8");
      expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("config_not_object");
      expect(readFileSync(file, "utf-8")).toBe(before);
    } finally {
      lines = logged.mock.calls.map((c) => String(c[0]));
      logged.mockRestore();
    }
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).not.toContain("sk-ant-secret-looking");
  });

  test("a lock held by another process is waited for, then given up on", async () => {
    writeConfig({ projects: {} });
    mkdirSync(`${file}.lock`);
    const before = readFileSync(file, "utf-8");
    expect(await ensureWorkDirTrust({ workDir: work, env, lockWaitMs: 200 })).toBe("lock_busy");
    expect(readFileSync(file, "utf-8")).toBe(before);
    expect(existsSync(`${file}.lock`)).toBe(true);
  });

  test("a lock of any age is never taken over: it is waited for, then lock_busy, and left in place", async () => {
    writeConfig({ projects: {} });
    mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    const ino = statSync(`${file}.lock`).ino;
    expect(await ensureWorkDirTrust({ workDir: work, env, lockWaitMs: 200 })).toBe("lock_busy");
    expect(statSync(`${file}.lock`).ino).toBe(ino);
    expect(trusted(readConfig(), work)).toBeUndefined();
  });

  test("a symlinked config file is written through to its target, the link kept", async () => {
    const target = join(root, "dotfiles", "claude.json");
    mkdirSync(join(root, "dotfiles"));
    writeFileSync(target, JSON.stringify({ projects: {} }), { mode: 0o600 });
    symlinkSync(target, file);
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("written");
    expect(trusted(JSON.parse(readFileSync(target, "utf-8")), work)).toBe(true);
    expect(realpathSync(file)).toBe(realpathSync(target));
  });

  test("the file is ~/.claude.json when CLAUDE_CONFIG_DIR is unset", async () => {
    const home = env.HOME as string;
    const homeFile = join(home, ".claude.json");
    writeFileSync(homeFile, JSON.stringify({ projects: {} }));
    expect(await ensureWorkDirTrust({ workDir: work, env: { HOME: home } })).toBe("written");
    expect(trusted(JSON.parse(readFileSync(homeFile, "utf-8")), work)).toBe(true);
  });

  test("a legacy .config.json in the config dir, which Claude Code may read instead, is refused", async () => {
    writeConfig({ projects: {} });
    writeFileSync(join(cfg, ".config.json"), "{}");
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("legacy_config");
    expect(trusted(readConfig(), work)).toBeUndefined();
  });
});

describe("the config lock: stale locks, ownership and the wait", () => {
  const old = new Date(Date.now() - 60_000);

  test("a stale lock that is a regular file is given up on within the wait", async () => {
    writeConfig({ projects: {} });
    writeFileSync(`${file}.lock`, "");
    utimesSync(`${file}.lock`, old, old);
    const started = Date.now();
    expect(await ensureWorkDirTrust({ workDir: work, env, lockWaitMs: 200 })).toBe("lock_busy");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(existsSync(`${file}.lock`)).toBe(true);
    expect(trusted(readConfig(), work)).toBeUndefined();
  });

  test("a stale lock folder that is not empty is given up on within the wait, and left in place", async () => {
    writeConfig({ projects: {} });
    mkdirSync(`${file}.lock`);
    writeFileSync(join(`${file}.lock`, "inside"), "");
    utimesSync(`${file}.lock`, old, old);
    const started = Date.now();
    expect(await ensureWorkDirTrust({ workDir: work, env, lockWaitMs: 200 })).toBe("lock_busy");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(existsSync(join(`${file}.lock`, "inside"))).toBe(true);
  });

  test("a missing config folder is config_missing, not lock_busy", async () => {
    const gone = join(root, "no-such-cfg");
    expect(
      await ensureWorkDirTrust({ workDir: work, env: { ...env, CLAUDE_CONFIG_DIR: gone } })
    ).toBe("config_missing");
    expect(existsSync(gone)).toBe(false);
  });

  test("a stale empty lock folder is left for Claude Code to clear: lock_busy, nothing moved", async () => {
    const lock = `${file}.lock`;
    mkdirSync(lock);
    utimesSync(lock, old, old);
    const ino = statSync(lock).ino;
    expect(await takeConfigLock(lock, 100)).toBe("lock_busy");
    expect(statSync(lock).ino).toBe(ino);
    expect(readdirSync(cfg).filter((n) => n.includes("claudish-stale"))).toEqual([]);
  });

  test("two takers of a free lock: one holds it, the other waits and gives up", async () => {
    const lock = `${file}.lock`;
    const [a, b] = await Promise.all([takeConfigLock(lock, 150), takeConfigLock(lock, 150)]);
    const held = [a, b].filter((got) => typeof got === "object");
    expect(held).toHaveLength(1);
    expect([a, b]).toContain("lock_busy");
    for (const got of held) if (typeof got === "object") got.release();
    expect(existsSync(lock)).toBe(false);
  });

  test("lease refreshes the held lock's mtime, and the release still removes it", async () => {
    const lock = `${file}.lock`;
    const got = await takeConfigLock(lock, 100);
    if (typeof got !== "object") throw new Error(`lock not taken: ${got}`);
    const taken = statSync(lock).mtimeMs;
    await Bun.sleep(30);
    got.lease();
    expect(statSync(lock).mtimeMs).toBeGreaterThan(taken);
    got.release();
    expect(existsSync(lock)).toBe(false);
    // a lock another process touched is not this one's to lease or release
    const again = await takeConfigLock(lock, 100);
    if (typeof again !== "object") throw new Error(`lock not taken: ${again}`);
    utimesSync(lock, old, old);
    again.lease();
    expect(statSync(lock).mtimeMs).toBe(old.getTime());
    again.release();
    expect(existsSync(lock)).toBe(true);
  });

  test("a release leaves a lock that is no longer the one it took", async () => {
    const lock = `${file}.lock`;
    const got = await takeConfigLock(lock, 100);
    if (typeof got !== "object") throw new Error(`lock not taken: ${got}`);
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    const otherIno = statSync(lock).ino;
    got.release();
    expect(statSync(lock).ino).toBe(otherIno);
  });
});

describe("what is checked under the lock, and how the file is read", () => {
  test("a work_dir removed while the lock was waited for is not_a_directory, nothing written", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    mkdirSync(`${file}.lock`);
    const pending = ensureWorkDirTrust({ workDir: work, env, lockWaitMs: 3_000 });
    rmSync(work, { recursive: true });
    rmdirSync(`${file}.lock`);
    expect(await pending).toBe("not_a_directory");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("a stop asked for before the write is cancelled, nothing written", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    let asked = 0;
    const got = await ensureWorkDirTrust({
      workDir: work,
      env,
      // false at the start, true by the time the write would run
      shouldStop: () => asked++ > 0,
    });
    expect(got).toBe("cancelled");
    expect(asked).toBeGreaterThan(1);
    expect(readFileSync(file, "utf-8")).toBe(before);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test("a FIFO at .claude.json answers at once: config_unreadable", async () => {
    const made = spawnSync("/usr/bin/mkfifo", [file], { env: { PATH: "/usr/bin:/bin" } });
    expect(made.status).toBe(0);
    const started = Date.now();
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("config_unreadable");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("what the trust write refuses and how it writes", () => {
  test("a work_dir that does not exist, or is a file, is not_a_directory and writes nothing", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    expect(await ensureWorkDirTrust({ workDir: join(root, "typo"), env })).toBe("not_a_directory");
    const plain = join(root, "plain-file");
    writeFileSync(plain, "");
    expect(await ensureWorkDirTrust({ workDir: plain, env })).toBe("not_a_directory");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("CLAUDE_CODE_IGNORE_PERSISTED_TRUST or --ignore-persisted-trust is ignored_trust and writes nothing", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    expect(
      await ensureWorkDirTrust({
        workDir: work,
        env: { ...env, CLAUDE_CODE_IGNORE_PERSISTED_TRUST: "true" },
      })
    ).toBe("ignored_trust");
    expect(
      await ensureWorkDirTrust({ workDir: work, env, childFlags: ["--ignore-persisted-trust"] })
    ).toBe("ignored_trust");
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("CLAUDE_CODE_SANDBOXED=0 is off, as Claude Code parses it", async () => {
    writeConfig({ projects: {} });
    expect(
      await ensureWorkDirTrust({ workDir: work, env: { ...env, CLAUDE_CODE_SANDBOXED: "0" } })
    ).toBe("written");
    expect(
      await ensureWorkDirTrust({
        workDir: join(root, "home"),
        env: { ...env, CLAUDE_CODE_SANDBOXED: "yes" },
      })
    ).toBe("sandboxed");
  });

  test("only the permission bits of the old mode are kept", async () => {
    writeConfig({ projects: {} }, 0o1600);
    expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("written");
    expect(statSync(file).mode & 0o7777).toBe(0o600);
  });

  test("a config larger than the read cap is config_unreadable and left as it is", async () => {
    writeConfig({ projects: {}, pad: "x".repeat(500) });
    const before = readFileSync(file, "utf-8");
    expect(await ensureWorkDirTrust({ workDir: work, env, maxConfigBytes: 100 })).toBe(
      "config_unreadable"
    );
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("a write the kernel takes in short pieces is written whole", async () => {
    writeConfig({ projects: {}, keep: "y".repeat(300) });
    const real = fs.writeSync;
    const short = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      data: string | NodeJS.ArrayBufferView,
      offset?: number,
      length?: number
    ) => {
      const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer);
      const from = typeof offset === "number" ? offset : 0;
      const left = (typeof length === "number" ? length : bytes.length - from) || 0;
      return real(fd, bytes, from, Math.min(16, left));
    }) as typeof fs.writeSync);
    try {
      expect(await ensureWorkDirTrust({ workDir: work, env })).toBe("written");
      expect(short.mock.calls.length).toBeGreaterThan(1);
    } finally {
      short.mockRestore();
    }
    const after = readConfig();
    expect(after.keep).toBe("y".repeat(300));
    expect(trusted(after, work)).toBe(true);
  });

  test("never throws: an unexpected failure is write_failed and the file is kept", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    const boom = spyOn(JSON, "stringify").mockImplementation(() => {
      throw new Error("boom");
    });
    let got: unknown;
    try {
      got = await ensureWorkDirTrust({ workDir: work, env }).catch((err: unknown) => err);
    } finally {
      boom.mockRestore();
    }
    expect(got).toBe("write_failed");
    expect(readFileSync(file, "utf-8")).toBe(before);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("ensurePaneRootTrust: the pane root that holds every turn directory", () => {
  let paneRoot: string;
  let paneEnv: Record<string, string>;

  beforeEach(() => {
    // under /tmp, as the default root is: the record must name its real path (/private/tmp on macOS)
    paneRoot = `/tmp/wdt-pane-${randomBytes(4).toString("hex")}`;
    paneEnv = { ...env, CLAUDISH_PANE_ROOT: paneRoot };
  });

  afterEach(() => {
    rmSync(paneRoot, { recursive: true, force: true });
  });

  test("writes one record keyed by the root's real path, which then trusts a launch folder under it", async () => {
    writeConfig({ projects: {} });
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("written");
    const real = realpathSync(paneRoot);
    const config = readConfig();
    expect(Object.keys(config.projects as object)).toEqual([real]);
    expect(trusted(config, real)).toBe(true);
    expect(statSync(paneRoot).mode & 0o777).toBe(0o700);
    const turnDir = join(real, "launch-Ab12Cd");
    mkdirSync(turnDir);
    expect(trustedBy(config, turnDir)).toBe(real);
  });

  test("a second call is already_trusted and the file does not grow", async () => {
    writeConfig({ projects: {} });
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("written");
    const once = readFileSync(file, "utf-8");
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("already_trusted");
    expect(readFileSync(file, "utf-8")).toBe(once);
    // a turn directory under the trusted root needs no record of its own
    const turnDir = join(realpathSync(paneRoot), "launch-Zz99Yy");
    mkdirSync(turnDir);
    expect(await ensureWorkDirTrust({ workDir: turnDir, env: paneEnv })).toBe("already_trusted");
    expect(readFileSync(file, "utf-8")).toBe(once);
  });

  test("writes no record for any folder above the root", async () => {
    writeConfig({ projects: {} });
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("written");
    const real = realpathSync(paneRoot);
    const keys = Object.keys(readConfig().projects as object);
    for (const key of keys) expect(key === real || !real.startsWith(`${key}/`)).toBe(true);
    expect(keys).not.toContain("/tmp");
    expect(keys).not.toContain("/private/tmp");
  });

  test("a root that is not a private folder of this user gets no record", async () => {
    writeConfig({ projects: {} });
    const before = readFileSync(file, "utf-8");
    mkdirSync(paneRoot, { mode: 0o755 });
    chmodSync(paneRoot, 0o755);
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("not_a_directory");
    expect(await ensurePaneRootTrust({ env: { ...env, CLAUDISH_PANE_ROOT: "/tmp" } })).toBe(
      "not_a_directory"
    );
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("an outcome that is not a trust record is tried again on the next call", async () => {
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("config_missing");
    writeConfig({ projects: {} });
    expect(await ensurePaneRootTrust({ env: paneEnv })).toBe("written");
  });

  test("names the pane root, not a work_dir, in its log line", async () => {
    writeConfig({ projects: {} });
    const seen: string[] = [];
    const spy = spyOn(logger, "log").mockImplementation((line: string) => {
      seen.push(line);
    });
    try {
      await ensurePaneRootTrust({ env: paneEnv });
    } finally {
      spy.mockRestore();
    }
    expect(seen.some((l) => l.startsWith("[mcp-session] pane root trust written:"))).toBe(true);
    expect(seen.some((l) => l.includes("work_dir trust"))).toBe(false);
  });
});
