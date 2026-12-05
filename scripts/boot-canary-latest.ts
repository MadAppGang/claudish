#!/usr/bin/env bun
/**
 * The boot canary (scripts/boot-canary.ts) on npm's `latest` Claude Code:
 *
 *   bun scripts/boot-canary-latest.ts --out <dir>
 *
 * Reads the version npm's `latest` tag names for `@anthropic-ai/claude-code`, fetches the darwin
 * package of that version the way the pinned canary is fetched (`installPinnedClaudeCode`:
 * `npm pack`, untar, `--version` must print it), and boots it with `boot-canary.ts --bin <it>
 * --out <dir>`. Exits with the canary's code; any failure before the boot exits 1, a fetch past
 * its time limit included.
 *
 * It is the advisory step of one nightly part (`LATEST_CANARY_STEP` in scripts/test-macos.ts),
 * so a red run is recorded and fails nothing. Everything it fetches goes into one `mkdtemp`
 * directory, removed when it exits or a signal ends it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeCanaryOutput } from "./boot-canary.output.ts";
import { removeWhenDone } from "./run-dir.ts";
import {
  type ClaudeCodePin,
  NO_ENV_FILE,
  installPinnedClaudeCode,
  parseClaudeCodePin,
} from "./test-macos.ts";

function fail(message: string): never {
  console.error(`[boot-canary-latest] ${message}`);
  process.exit(1);
}

/** How long `npm view` may take before `npmLatestClaudeCodePin` gives up. */
export const NPM_VIEW_TIMEOUT_MS = 60_000;

function darwinArch(arch: string, onFail: (message: string) => never): "arm64" | "x64" {
  if (arch !== "arm64" && arch !== "x64") onFail(`no Claude Code darwin package for arch ${arch}`);
  return arch;
}

/**
 * The darwin package of the version npm's `latest` tag names for `@anthropic-ai/claude-code`,
 * for this Mac's arch. A failure, `npm view` past `timeoutMs` included, goes to `onFail`.
 */
export function npmLatestClaudeCodePin(
  onFail: (message: string) => never,
  timeoutMs: number = NPM_VIEW_TIMEOUT_MS
): ClaudeCodePin {
  const arch = darwinArch(process.arch, onFail);
  const view = spawnSync("npm", ["view", "@anthropic-ai/claude-code@latest", "version"], {
    encoding: "utf8",
    env: { ...process.env },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (view.status !== 0)
    onFail(
      `npm view @anthropic-ai/claude-code@latest failed:\n${view.error?.message ?? view.stderr ?? ""}`
    );
  try {
    return parseClaudeCodePin(view.stdout ?? "", arch);
  } catch {
    onFail(`npm's latest is not one x.y.z version: ${JSON.stringify(view.stdout ?? "")}`);
  }
}

/**
 * Refuses an arch with no darwin package first, then removes an earlier run's output at `out`,
 * so a run that fails before the boot leaves no old screens, and an unsupported Mac keeps them.
 */
export function prepareLatestCanaryOut(
  out: string,
  arch: string,
  onFail: (message: string) => never
): void {
  darwinArch(arch, onFail);
  removeCanaryOutput(resolve(out));
}

if (import.meta.main) {
  const at = process.argv.indexOf("--out");
  const out = at === -1 ? undefined : process.argv[at + 1];
  if (!out || process.argv.length !== 4) fail("usage: boot-canary-latest.ts --out <dir>");
  prepareLatestCanaryOut(out, process.arch, fail);

  const pin = npmLatestClaudeCodePin(fail);

  const runDir = mkdtempSync(join(tmpdir(), "claudish-boot-canary-latest-"));
  removeWhenDone(runDir);
  const claude = installPinnedClaudeCode(pin, runDir);
  console.log(`[boot-canary-latest] Claude Code ${pin.version} (npm latest): ${claude}`);

  const canary = spawnSync(
    process.execPath,
    [NO_ENV_FILE, join(import.meta.dir, "boot-canary.ts"), "--bin", claude, "--out", resolve(out)],
    { stdio: "inherit", env: { ...process.env } }
  );
  process.exit(canary.status ?? 1);
}
