import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localSettingsFiles, settingsClaudeLoginToken, statPathKind } from "./claude-runner.js";
import type { ClaudishConfig } from "./types.js";

let tmp: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "claudish-path-kind-")));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function mkfifo(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const made = Bun.spawnSync(["mkfifo", path], { env: { PATH: "/usr/bin:/bin" } });
  expect(made.exitCode).toBe(0);
}

/**
 * A reader that records every path it is asked for. It opens regular files under
 * `tmp` only. The pipe is never opened: asked for it, the reader answers the
 * relative path a real `commondir` holds, so a wrong read changes the result
 * instead of blocking.
 */
function recordingReader(pipe: string): { reads: string[]; readFile: (path: string) => string } {
  const reads: string[] = [];
  return {
    reads,
    readFile: (path) => {
      reads.push(path);
      if (path === pipe) return "../..\n";
      if (!path.startsWith(`${tmp}/`)) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      }
      return readFileSync(path, "utf-8");
    },
  };
}

/** A main checkout at tmp/main and a linked worktree at tmp/wt whose Git directory's `commondir` is a named pipe. */
function worktreeWithFifoCommondir(): { pipe: string; worktree: string } {
  const main = join(tmp, "main");
  const gitDir = join(main, ".git", "worktrees", "wt");
  mkdirSync(gitDir, { recursive: true });
  const pipe = join(gitDir, "commondir");
  mkfifo(pipe);
  mkdirSync(join(main, ".claude"), { recursive: true });
  writeFileSync(
    join(main, ".claude", "settings.local.json"),
    JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "main-checkout-token" } })
  );
  const worktree = join(tmp, "wt");
  mkdirSync(worktree);
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  return { pipe, worktree };
}

describe("statPathKind", () => {
  test("a directory is dir, a regular file is file, a missing path is undefined", () => {
    const file = join(tmp, "f.json");
    writeFileSync(file, "{}");

    expect([statPathKind(tmp), statPathKind(file), statPathKind(join(tmp, "missing"))]).toEqual([
      "dir",
      "file",
      undefined,
    ]);
  });

  test("a named pipe is not a file", () => {
    const fifo = join(tmp, "pipe");
    mkfifo(fifo);

    expect(statPathKind(fifo)).toBeUndefined();
  });
});

describe("the default settings path and a named-pipe commondir", () => {
  test("localSettingsFiles with the real statPathKind returns without reading the pipe", () => {
    const { pipe, worktree } = worktreeWithFifoCommondir();
    const { reads, readFile } = recordingReader(pipe);

    expect(localSettingsFiles(worktree, readFile, statPathKind)).toEqual([
      [join(worktree, ".claude", "settings.local.json"), "local"],
    ]);
    expect(reads).toEqual([join(worktree, ".git")]);
  });

  test("settingsClaudeLoginToken with no injected pathKind treats the worktree as its own root", () => {
    const { pipe, worktree } = worktreeWithFifoCommondir();
    const { reads, readFile } = recordingReader(pipe);
    const home = join(tmp, "home");
    mkdirSync(home);

    const token = settingsClaudeLoginToken(
      { claudeArgs: [] } as unknown as ClaudishConfig,
      { HOME: home },
      { cwd: worktree, home, readFile }
    );

    expect(token).toBe("absent");
    expect(reads).toContain(join(worktree, ".git"));
    expect(reads).not.toContain(pipe);
  });
});
