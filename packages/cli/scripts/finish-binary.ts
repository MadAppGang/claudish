/**
 * Finish a binary written by `bun build --compile`: sign it, verify it, start it.
 *
 * Some Bun versions write a macOS signature with a wrong hash for the last page before the
 * signature. macOS then kills the binary at start, or does not, depending on the Bun version, so
 * a binary that starts can still have an invalid signature. Signing again computes the hashes
 * anew; the verification proves them, and the start proves the binary runs.
 *
 * Usage: bun run scripts/finish-binary.ts <binary>
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** macOS scans a new large binary at its first start, which can take many seconds. */
const START_LIMIT_MS = 60_000;

/** Starts `<binary> --version` on an empty HOME. Returns what is wrong, or null. */
export function startProblem(
  binary: string,
  expectedVersion: string,
  limitMs: number
): string | null {
  const home = mkdtempSync(join(tmpdir(), "finish-binary-home-"));
  try {
    const run = Bun.spawnSync([resolve(binary), "--version"], {
      env: { PATH: process.env.PATH ?? "", HOME: home },
      timeout: limitMs,
      killSignal: "SIGKILL",
    });
    if (run.exitedDueToTimeout) return `did not end within the time limit of ${limitMs} ms`;
    if (run.signalCode) return `was killed by ${run.signalCode}`;
    if (run.exitCode !== 0) return `exited with code ${run.exitCode}: ${run.stderr}`.trim();
    const printed = run.stdout.toString().trim();
    const expected = `claudish version ${expectedVersion}`;
    return printed === expected ? null : `printed "${printed}", expected "${expected}"`;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Runs `codesign` and returns what is wrong, or null. */
function codesignProblem(...args: string[]): string | null {
  const run = Bun.spawnSync(["codesign", ...args], { env: process.env });
  if (run.exitCode === 0) return null;
  const status = run.signalCode ?? `code ${run.exitCode}`;
  return `codesign ${args.join(" ")} failed (${status}): ${run.stderr}`.trim();
}

function finishProblem(binary: string): string | null {
  if (process.platform === "darwin") {
    const problem =
      codesignProblem("--force", "--sign", "-", binary) ??
      codesignProblem("--verify", "--strict", binary);
    if (problem) return problem;
  }
  const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf-8"));
  const problem = startProblem(binary, pkg.version, START_LIMIT_MS);
  return problem && `${binary} --version ${problem}`;
}

if (import.meta.main) {
  const binary = process.argv[2];
  const problem = binary
    ? finishProblem(resolve(binary))
    : "usage: bun run scripts/finish-binary.ts <binary>";
  if (problem) {
    console.error(`[finish-binary] ${problem}`);
    process.exit(1);
  }
  console.log(`[finish-binary] ${binary} starts`);
}
