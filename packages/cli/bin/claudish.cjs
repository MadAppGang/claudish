#!/usr/bin/env -S bun --no-env-file

// Launcher script: starts the claudish CLI under Bun.
// Claudish uses Bun-specific APIs (bun:ffi for TUI, Bun.spawn, etc.)
// so it cannot run under Node.js directly.
//
// Line 1 runs this file under Bun, through `env -S`, with --no-env-file so
// Bun does not load the caller's .env files. It is not `node`: npm -g and
// bun -g install this bin as a symlink on Linux and macOS, so line 1 alone
// picks the interpreter, and a machine with Bun but no Node could not start.
// It is not a /bin/sh polyglot either: npm's cmd-shim and Bun's Windows shim
// read line 1 to build their wrappers, and neither can run /bin/sh on Windows.
// `env` finds bun on PATH, so bun must be on PATH for this start.
// Started as `node bin/claudish.cjs`, the file runs under Node; findBun()
// and the missing-Bun message below serve that path.
//
// ── Why this is spawn() and not spawnSync() ──────────────────────────────────
//
// This process is a THIN WRAPPER around the real CLI, and it is the process
// every caller's signal actually lands on. It used to run the child with
// `spawnSync(bun, ..., { stdio: "inherit" })`, which made the whole tree
// unkillable in a way that looked like the child was ignoring signals:
//
//   · `spawnSync` blocks the event loop, so this process cannot forward
//     anything while the child runs.
//   · `stdio: "inherit"` gives the Bun child THIS process's fd 0/1/2. When a
//     caller pipes our stdout, the Bun child holds the write end of that pipe.
//   · So SIGTERM killed only this launcher. The Bun child was ORPHANED, not
//     killed — it kept running, kept billing, and kept the caller's pipe open,
//     writing into it long after the caller had given up.
//
// Measured 2026-08-15 with a repro of this exact topology: SIGTERM to the
// launcher pid leaked 330 B of post-kill output, and so did SIGKILL — because
// the problem is signalling the wrong process, not a stubborn one. It cost a
// real `team` run: a model declared TIMEOUT with 0 B wrote a complete 40,699 B
// answer into the response file 375 s later, and was scored as empty.
//
// Now: async spawn, forward the signals a supervisor actually sends, and exit
// with the child's own status. A caller that terminates `claudish` terminates
// claudish.
//
// This does NOT cover being SIGKILLed ourselves — nothing running in this
// process can. Callers that need a hard guarantee should spawn claudish
// `detached` and signal the process GROUP, which reaches the Bun child (and its
// own descendants) directly; `team-orchestrator.ts` does exactly that.

const { execFileSync, execSync, spawn } = require("node:child_process");
const { homedir } = require("node:os");
const { resolve } = require("node:path");
const { NO_ENV_FILE_FLAG, envFileKeys, probeFailedNotice } = require("./env-files.cjs");

/**
 * The names `childEnv` left out, handed to the child so it prints ONE line for
 * everything ignored, after its own `.env` load (src/launch-env.ts reads and deletes it).
 */
const LAUNCHER_DROPPED_VAR = "CLAUDISH_LAUNCHER_DROPPED";

/**
 * The commands that need no working directory. The whole argument list must be
 * exactly one of these; any other argument may read or write relative to the
 * working directory.
 *
 * A deleted working directory makes `process.cwd()` throw, and package managers such
 * as npm cannot run there either, so these start the child in the home directory.
 * `-v` is not here: it is `--verbose`, not a version flag.
 */
const CWD_FREE_COMMANDS = ["update", "--version", "--help", "-h"];

/**
 * The shell command that asks PATH where bun is.
 *
 * `which` does not exist in cmd or PowerShell — it throws "'which' is not
 * recognized...", so Windows fell straight through to a list of POSIX-only
 * paths and reported Bun missing even when it was sitting on PATH.
 */
function lookupCommand(platform) {
  return platform === "win32" ? "where bun" : "which bun";
}

/**
 * Fallback install locations, in probe order.
 *
 * HOME is usually unset on Windows, which would interpolate the literal string
 * "undefined\.bun\..." — so the home directory is resolved per-platform rather
 * than assumed to exist.
 */
function bunCandidates(platform, env) {
  const home = env.HOME || env.USERPROFILE || "";
  if (platform === "win32") {
    return [`${home}\\.bun\\bin\\bun.exe`, `${env.LOCALAPPDATA || ""}\\bun\\bun.exe`];
  }
  return [`${home}/.bun/bin/bun`, "/usr/local/bin/bun", "/opt/homebrew/bin/bun"];
}

/** The install one-liner, in the shell the user is actually standing in. */
function installHint(platform) {
  return platform === "win32"
    ? 'powershell -c "irm bun.sh/install.ps1 | iex"'
    : "curl -fsSL https://bun.sh/install | bash";
}

function findBun(platform = process.platform, env = process.env) {
  try {
    const out = execSync(lookupCommand(platform), {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    // `where` prints EVERY match, one per line. Take the first.
    const path = out.split(/\r?\n/)[0].trim();
    if (path) return path;
  } catch {}

  for (const c of bunCandidates(platform, env)) {
    try {
      execFileSync(c, ["--version"], { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}

/**
 * The arguments Bun is started with. `--no-env-file` comes first: without it Bun
 * loads `.env`, `.env.local`, `.env.<NODE_ENV>` and `.env.<NODE_ENV>.local` from the
 * caller's working directory into the environment before claudish runs, and that
 * directory is often a checkout nobody has reviewed. claudish reads the provider API
 * keys in `.env` itself, and nothing else (src/dotenv-allowlist.ts).
 */
function bunArgv(entry, argv) {
  return [NO_ENV_FILE_FLAG, entry, ...argv];
}

/**
 * The environment the Bun child is given, or null when it cannot be built safely.
 *
 * Node never loads env files, so under Node this is the launcher's own environment.
 * Bun does, unless it was started with `--no-env-file`: `bun <path>/claudish.cjs`
 * puts the checkout's env files into THIS process, and the child's `--no-env-file`
 * would then vouch for them as the real environment. So under such a Bun every name
 * those files set is left out (env-files.cjs asks Bun which). A real value sharing a
 * name with a file's is left out too, the safe direction; the child still reads the
 * provider API keys and model settings in `.env`. When Bun cannot answer, there is no child.
 * A null `cwd` (the working directory no longer exists) means no file was loaded.
 */
function childEnv({ isBun, execArgv, bunPath, cwd, env }) {
  const out = { ...env };
  delete out[LAUNCHER_DROPPED_VAR];
  // A null `cwd` means the working directory is gone, so Bun loaded no env file from it.
  if (!isBun || execArgv.includes(NO_ENV_FILE_FLAG) || cwd === null) {
    return { env: out, dropped: [] };
  }
  const fileKeys = envFileKeys({ bunPath, execArgv, cwd, env });
  if (fileKeys === null) return null;
  const dropped = [];
  for (const key of fileKeys) {
    if (out[key] === undefined) continue;
    delete out[key];
    dropped.push(key);
  }
  if (dropped.length > 0) out[LAUNCHER_DROPPED_VAR] = dropped.join(",");
  return { env: out, dropped };
}

function main() {
  // `spawnCwd` stays undefined while the working directory exists, so the child
  // inherits it. `cwd` is null when the directory is gone.
  let cwd;
  let spawnCwd;
  try {
    cwd = process.cwd();
  } catch {
    const args = process.argv.slice(2);
    if (args.length !== 1 || !CWD_FREE_COMMANDS.includes(args[0])) {
      console.error(
        "[claudish] the current directory no longer exists (it was deleted or moved). cd to a folder that exists and run claudish again."
      );
      process.exit(1);
    }
    cwd = null;
    spawnCwd = homedir();
  }

  const bun = findBun();
  if (!bun) {
    console.error(`claudish requires the Bun runtime but it was not found.

Install Bun (one command):
  ${installHint(process.platform)}

Then retry:
  claudish --version

Learn more: https://bun.sh`);
    process.exit(1);
  }

  const entry = resolve(__dirname, "..", "dist", "index.js");

  const base = childEnv({
    isBun: process.versions.bun !== undefined,
    execArgv: process.execArgv,
    bunPath: process.execPath,
    cwd,
    env: process.env,
  });
  if (base === null) {
    console.error(probeFailedNotice());
    process.exit(1);
  }

  let child;
  try {
    child = spawn(bun, bunArgv(entry, process.argv.slice(2)), {
      stdio: "inherit",
      cwd: spawnCwd,
      // The pid pair tells the Bun child who launched it: this launcher, and the
      // launcher's own parent (Claude Code, for an MCP server). The child
      // believes the pair only when CLAUDISH_LAUNCHER_PID is its real parent
      // (channel/parent-session.ts `hostPidFrom`), so a value leaked into a
      // nested claudish is inert.
      env: {
        ...base.env,
        CLAUDISH_LAUNCHER_PID: String(process.pid),
        CLAUDISH_LAUNCHER_PPID: String(process.ppid),
      },
    });
  } catch (err) {
    console.error("Failed to start claudish:", err.message);
    process.exit(1);
  }

  // Forward the signals a supervisor, terminal, or parent process actually sends.
  // SIGKILL is deliberately absent — it cannot be caught, which is the whole
  // reason callers wanting a hard kill must target the process group instead.
  //
  // Handlers are installed only AFTER a successful spawn, so a signal arriving
  // during startup keeps Node's default terminate-immediately behaviour rather
  // than being swallowed by a forward to a child that does not exist yet.
  const FORWARDED =
    process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of FORWARDED) {
    process.on(signal, () => {
      // Best-effort: the child may have exited between the signal and this line.
      try {
        if (!child.killed) child.kill(signal);
      } catch {}
      // Do NOT exit here. Waiting for the child's own "exit" keeps our status
      // honest and, more importantly, keeps this process alive as long as the
      // child is — a caller watching OUR pid must not see us disappear while the
      // real work is still running.
    });
  }

  child.on("error", (err) => {
    console.error("Failed to start claudish:", err.message);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      // Re-raise the signal on ourselves so our parent observes the same cause
      // of death the child had, rather than a synthesised exit code. The handler
      // is removed first, or we would forward it straight back to a dead child.
      process.removeAllListeners(signal);
      try {
        process.kill(process.pid, signal);
        return;
      } catch {
        // Re-raise failed (unsupported signal on this platform) — fall back to
        // the shell convention for "died from signal N".
        const NUMBERS = { SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGHUP: 1 };
        process.exit(128 + (NUMBERS[signal] ?? 0));
      }
    }
    process.exit(code ?? 1);
  });
}

// Running it as a program launches. Requiring it exposes the helpers so the
// platform branches can be tested from macOS, which is how the Windows bug
// stayed alive: nothing here was reachable without actually being on Windows.
if (require.main === module) {
  main();
} else {
  module.exports = { findBun, lookupCommand, bunCandidates, installHint, bunArgv, childEnv };
}
