/**
 * Hermetic environments for process-spawning pane tests (architecture §12.1). Test-only.
 *
 * The environment is built by ALLOWLIST, never by deleting from `process.env`: no
 * `ANTHROPIC_*` or provider key survives because none is listed, and `HOME`,
 * `CLAUDE_CONFIG_DIR`, `ZDOTDIR` and `XDG_CONFIG_HOME` all point into a temp dir, so
 * nothing reads or writes the real `~/.claude`, `~/.claudish` or the keychain.
 *
 * `sockRoot` is a per-test `/tmp/cpt-<8 hex>`, never the user's `/tmp/claudish-mux-<uid>`.
 *
 * `assertNoOrphans` is the per-test no-orphan check: no process whose argv contains the
 * test's sockRoot or a session id, no process in any of the pane pgids, and no socket,
 * record or launcher dir left in sockRoot.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findMagmuxBinaryOrNull } from "../../launcher/magmux-binary.js";
import { projectDirNameFor } from "../../mcp-session/home-dir.js";
import { flockAvailable, tryAcquire } from "../../view/kernel-lock.js";
import {
  type PsRow,
  type PsSpawn,
  readProcessTable,
  readProcessTableAsync,
  setPsSpawnForTest,
} from "../process-identity.js";

export const FAKE_CHILD = join(import.meta.dir, "fake-interactive-child.ts");
export const MAGMUX = findMagmuxBinaryOrNull();
export const NO_MAGMUX_MESSAGE = "magmux not installed — not checked";

/**
 * The magmux under test writes each typed chunk of a gated send only once the box shows the
 * chunks before it (0.20.4+, `capabilities: typed-verify` in `magmux --help`). An older one
 * writes the whole line at a fixed pace. The two give different, both valid, delivery paths.
 */
export const MAGMUX_TYPES_ON_EVIDENCE =
  MAGMUX !== null &&
  /^\s*capabilities:.*\btyped-verify\b/m.test(
    new TextDecoder().decode(
      Bun.spawnSync([MAGMUX, "--help"], { env: { PATH: process.env.PATH ?? "" } }).stdout
    )
  );

export interface PaneTestEnv {
  tmp: string;
  home: string;
  configDir: string;
  cwd: string;
  sockRoot: string;
  env: Record<string, string>;
  /** a transcript path for `uuid` in this env's config dir (F1 slug of the realpath cwd) */
  transcriptPathFor(uuid: string): string;
  cleanup(): void;
}

export function makePaneTestEnv(extra: Record<string, string> = {}): PaneTestEnv {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pane-test-")));
  const home = join(tmp, "home");
  const configDir = join(home, ".claude");
  const cwd = join(tmp, "cwd");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(tmp, "xdg"), { recursive: true });
  const sockRoot = `/tmp/cpt-${randomBytes(4).toString("hex")}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    USER: process.env.USER ?? "test",
    LOGNAME: process.env.USER ?? "test",
    LANG: "en_US.UTF-8",
    HOME: home,
    CLAUDE_CONFIG_DIR: configDir,
    ZDOTDIR: home,
    XDG_CONFIG_HOME: join(tmp, "xdg"),
    SHELL: "/bin/zsh",
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    CLAUDISH_DISABLE_BUNDLED_LIST: "1",
    CLAUDISH_NO_PREDEFINED_ENDPOINTS: "1",
    CLAUDISH_BIN: FAKE_CHILD,
    CLAUDISH_PANE_ROOT: sockRoot,
    ...extra,
  };
  assertHermetic(env);
  const realCwd = realpathSync(cwd);
  return {
    tmp,
    home,
    configDir,
    cwd,
    sockRoot,
    env,
    transcriptPathFor: (uuid) =>
      join(configDir, "projects", projectDirNameFor(realCwd), `${uuid}.jsonl`),
    cleanup() {
      // Both removals are tried; the first one that failed is thrown after the second ran.
      let failure: { error: unknown } | undefined;
      for (const dir of [tmp, sockRoot]) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure) throw failure.error;
    },
  };
}

/** Multiplexer sockets a test must never reach: the user's herdr session and herdr-core terminals. */
const MULTIPLEXER_SOCKET_VARS = ["HERDR_SOCKET_PATH", "HC_TERMINAL_SOCKET", "HC_SOCKET"] as const;

/**
 * Fail when HOME, CLAUDE_CONFIG_DIR or ZDOTDIR resolve under the real home, and when a herdr or
 * herdr-core socket variable names a socket under the real home (`~/.config/herdr/herdr.sock`, a
 * named session's `~/.config/herdr/sessions/<name>/herdr.sock`, `~/.local/state/herdr-core/...`).
 * A test run from inside herdr inherits `HERDR_SOCKET_PATH`; without this check code under test
 * that dials herdr would act on the user's own session.
 */
export function assertHermetic(env: Record<string, string>): void {
  const realHome = homedir();
  for (const k of ["HOME", "CLAUDE_CONFIG_DIR", "ZDOTDIR"]) {
    const v = env[k];
    if (!v) throw new Error(`hermetic env lacks ${k}`);
    if (v === realHome || v.startsWith(`${realHome}/`))
      throw new Error(`hermetic env ${k}=${v} is under the real home ${realHome}`);
  }
  for (const k of MULTIPLEXER_SOCKET_VARS) {
    const v = env[k];
    if (v && (v.startsWith(`${realHome}/`) || v.startsWith("~")))
      throw new Error(`hermetic env ${k}=${v} is a real multiplexer socket under ${realHome}`);
  }
}

export function newSessionUuid(): string {
  return randomUUID();
}

/** A CLAUDE_PATH wrapper that runs the fake child in "claude" mode. */
export function writeFakeClaudeWrapper(dir: string): string {
  const p = join(dir, "fake-claude");
  writeFileSync(
    p,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CHILD)} --fake-as-claude "$@"\n`,
    {
      mode: 0o755,
    }
  );
  return p;
}

export interface OrphanReport {
  processes: string[];
  files: string[];
}

/**
 * The process table, or a throw: an unavailable table must fail a test, never read as
 * "no process" (an orphan check on it would pass with every orphan still running).
 */
export function requireProcessTable(): PsRow[] {
  const table = readProcessTable();
  if (!table) throw new Error("process table unavailable: ps could not run");
  return table;
}

/**
 * `requireProcessTable` without blocking the event loop: `ps` runs as a child while the
 * loop keeps serving timers and I/O. A test that reads the table while the code under test
 * is still working uses this one, so the read does not stall that work.
 */
export async function requireProcessTableAsync(): Promise<PsRow[]> {
  const table = await readProcessTableAsync();
  if (!table) throw new Error("process table unavailable: ps could not run");
  return table;
}

/** The spawn failure Bun throws from `execFile` itself inside a macOS Seatbelt sandbox. */
function sandboxEperm(): Error {
  return Object.assign(new Error("EPERM: operation not permitted, posix_spawn 'ps'"), {
    code: "EPERM",
    syscall: "spawn",
    path: "ps",
    errno: -1,
  });
}

/** `ps` as a sandbox leaves it: both spawns throw synchronously, as Bun does there. */
export const SANDBOX_REFUSED_PS: PsSpawn = {
  execFileSync() {
    throw sandboxEperm();
  },
  execFile() {
    throw sandboxEperm();
  },
};

/** Run `fn` with the process table unavailable (`ps` refused), then restore the real spawn. */
export async function withProcessTableUnavailable<T>(fn: () => T | Promise<T>): Promise<T> {
  const prev = setPsSpawnForTest(SANDBOX_REFUSED_PS);
  try {
    return await fn();
  } finally {
    setPsSpawnForTest(prev);
  }
}

export function orphanReport(
  o: {
    sockRoot: string;
    ids?: string[];
    pgids?: number[];
  },
  table: PsRow[] = requireProcessTable()
): OrphanReport {
  const needles = [o.sockRoot, ...(o.ids ?? [])];
  const pgids = new Set((o.pgids ?? []).filter((p) => p > 1));
  const processes = table
    .filter((r) => r.pid !== process.pid)
    .filter((r) => needles.some((n) => r.command.includes(n)) || pgids.has(r.pgid))
    .map((r) => `${r.pid} ${r.pgid} ${r.command.slice(0, 200)}`);
  const files: string[] = [];
  if (existsSync(o.sockRoot)) {
    const sharedDirs = new Set(["panes", "endpoints", "feed", "herdr", "replays"]);
    const visit = (relative: string): void => {
      const path = join(o.sockRoot, relative);
      const stat = lstatSync(path);
      // Discovery sockets are server resources, not session panes. A dead server's
      // socket remains until startup sweep; all other files in endpoints still count.
      if (/^endpoints\/c[0-9]+-[0-9a-z]+[.]sock$/.test(relative) && stat.isSocket()) return;
      // A free lock file is inert; a held lock must still fail the orphan check.
      if (/^(?:herdr|replays)\/[^/]+[.]lock$/.test(relative) && stat.isFile() && flockAvailable()) {
        const lock = tryAcquire(path);
        if (lock) {
          lock.close();
          return;
        }
      }
      files.push(relative);
    };
    for (const name of readdirSync(o.sockRoot)) {
      const path = join(o.sockRoot, name);
      if (sharedDirs.has(name) && lstatSync(path).isDirectory()) {
        for (const entry of readdirSync(path)) visit(`${name}/${entry}`);
      } else files.push(name);
    }
  }
  return { processes, files };
}

/**
 * How long a leftover check waits for a pane's reap. The reap is complete, not fast: on a
 * machine with about 1,500 processes and a load average of 15 to 35, 360 reaps of the
 * pane-hooks suite all ended with nothing left, taking 3.5 to 6.4 s at the median and up
 * to 26.3 s. A shorter wait fails a test whose reap would have finished. Pass it only from
 * a test whose own timeout leaves room for it, or a real leak ends in a test timeout
 * before the leftover list is printed.
 */
export const REAP_DEADLINE_MS = 60_000;

/** How long `waitNoOrphans` waits for nothing of the test to remain by default. */
export const WAIT_NO_ORPHANS_MS = 8000;

/**
 * Wait up to `ms` for nothing of the test to remain; returns the last report. A process table
 * `ps` could not read inside the wait is read again on the next poll, since `ps` can fail to
 * start for a moment on a loaded machine; one still unavailable when the wait ends throws.
 */
export async function waitNoOrphans(
  o: { sockRoot: string; ids?: string[]; pgids?: number[] },
  ms = WAIT_NO_ORPHANS_MS
): Promise<OrphanReport> {
  const end = Date.now() + ms;
  const poll = (): OrphanReport | null => {
    const table = readProcessTable();
    return table ? orphanReport(o, table) : null;
  };
  let r = poll();
  while ((r === null || r.processes.length || r.files.length) && Date.now() < end) {
    await Bun.sleep(200);
    r = poll();
  }
  return r ?? orphanReport(o);
}

/** How many times `killLeftovers` reads a process table `ps` could not read, 200 ms apart. */
const KILL_LEFTOVERS_READS = 5;

/**
 * SIGKILL anything a failed test left behind (by sockRoot / session id needles only). Several
 * sock roots take one process table read, not one each. A table `ps` could not read is read
 * again, since `ps` can fail to start for a moment on a loaded machine; one still unavailable
 * after the last read throws.
 */
export function killLeftovers(o: { sockRoot: string | string[]; ids?: string[] }): void {
  const needles = [...(Array.isArray(o.sockRoot) ? o.sockRoot : [o.sockRoot]), ...(o.ids ?? [])];
  let table = readProcessTable();
  for (let read = 1; !table && read < KILL_LEFTOVERS_READS; read++) {
    Bun.sleepSync(200);
    table = readProcessTable();
  }
  for (const r of table ?? requireProcessTable()) {
    if (r.pid === process.pid) continue;
    if (needles.some((n) => r.command.includes(n))) {
      try {
        process.kill(r.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
}
