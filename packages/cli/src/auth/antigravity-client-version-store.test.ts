/**
 * The Antigravity client version across processes: the version a claudish process presents
 * when its own `agy --version` fails. Module state cannot stand in for a second process,
 * so every step is a real child with its own temporary HOME and a fake `agy` on PATH.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKER = join(import.meta.dir, "antigravity-client-version-store.test-helper.ts");
/** What a failing agy prints on both streams; it must never be repeated to the user. */
const CANARY = "agy-output-canary";
/** Room for two Bun starts on a loaded machine; no test waits for it. */
const TEST_TIMEOUT_MS = 30_000;

const FAIL = `echo "${CANARY}"; echo "${CANARY}" >&2; exit 3`;
/**
 * Prints the version in the `agy-version` file beside it, and fails when that file is empty.
 * Like a wrapper script, it carries no build stamp.
 */
const WRAPPER_AGY = `#!/bin/sh
read -r version < "\${0%/*}/agy-version"
if [ -n "$version" ]; then echo "$version"; exit 0; fi
${FAIL}
`;
/** The same, with the build stamp that the agy binary itself carries. */
const CONTROLLED_AGY = `${WRAPPER_AGY}# changelist 1021519450 with baseline 1021519450
`;
const REPLACED_AGY = `#!/bin/sh
${FAIL}
`;

interface WorkerResult {
  version: string;
  source: string;
  userAgent: string;
  stderr: string;
}

let root: string;
let home: string;
let bin: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claudish-agy-version-"));
  home = join(root, "home");
  bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  installAgy(CONTROLLED_AGY);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function installAgy(script: string): void {
  const path = join(bin, "agy");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

/** Set what the controlled agy reports, leaving the agy file itself unchanged. */
function setAgyVersion(version: string | null): void {
  writeFileSync(join(bin, "agy-version"), `${version ?? ""}\n`);
}

function runClaudishProcess(): WorkerResult {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", WORKER], {
    cwd: root,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, CLAUDISH_DISABLE_KEYCHAIN: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = child.stderr.toString();
  if (child.exitCode !== 0) throw new Error(`Worker exited with ${child.exitCode}: ${stderr}`);
  return { ...JSON.parse(child.stdout.toString()), stderr };
}

/** One process that reads 1.6.5 from agy, so a later process has an earlier good read. */
function runProcessWithGoodRead(): void {
  setAgyVersion("1.6.5");
  const first = runClaudishProcess();
  expect(first).toMatchObject({ version: "1.6.5", source: "agy" });
}

describe.skipIf(process.platform !== "darwin")(
  "Antigravity client version across processes",
  () => {
    test(
      "a failed read in a new process presents the version an earlier process read",
      () => {
        runProcessWithGoodRead();
        setAgyVersion(null);

        const second = runClaudishProcess();

        expect(second.userAgent).toStartWith("antigravity/cli/1.6.5 ");
        expect(second.source).toBe("agy");
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a failed read prints one line with its cause and the version used, without agy's output",
      () => {
        runProcessWithGoodRead();
        setAgyVersion(null);

        const { stderr } = runClaudishProcess();

        expect(stderr).not.toContain(CANARY);
        const lines = stderr.split("\n").filter((line) => line.trim() !== "");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("exited with code 3");
        expect(lines[0]).toContain("1.6.5");
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a failed read behind an unchanged wrapper presents the earlier version as a fallback",
      () => {
        installAgy(WRAPPER_AGY);
        runProcessWithGoodRead();
        setAgyVersion(null);

        const second = runClaudishProcess();

        expect(second.userAgent).toStartWith("antigravity/cli/1.6.5 ");
        expect(second).toMatchObject({ version: "1.6.5", source: "fallback" });
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a failed read of a replaced agy presents the earlier version as a fallback",
      () => {
        runProcessWithGoodRead();
        installAgy(REPLACED_AGY);

        const second = runClaudishProcess();

        expect(second.userAgent).toStartWith("antigravity/cli/1.6.5 ");
        expect(second.source).toBe("fallback");
      },
      TEST_TIMEOUT_MS
    );

    test(
      "a failed read with no earlier good read presents the 1.1.9 floor",
      () => {
        setAgyVersion(null);

        const only = runClaudishProcess();

        expect(only.userAgent).toStartWith("antigravity/cli/1.1.9 ");
        expect(only).toMatchObject({ version: "1.1.9", source: "fallback" });
      },
      TEST_TIMEOUT_MS
    );
  }
);
