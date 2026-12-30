/**
 * finish-binary.ts makes a freshly compiled binary usable, or fails the build.
 *
 * On macOS the signature `bun build --compile` writes can hold a wrong page hash, and the kernel
 * then kills the process with SIGKILL when it reads that page. A binary with a wrong hash can
 * also start, so a start alone proves nothing: the script signs, verifies, and only then starts.
 *
 * The start check runs on stand-in shell scripts. `codesign` is a stand-in too, except in the
 * macOS case that compiles and signs a real binary.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProblem } from "./finish-binary";

const CLI_DIR = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8"));
const VERSION: string = pkg.version;
const VERSION_LINE = `echo "claudish version ${VERSION}"`;
const onMac = process.platform === "darwin";

/** Below Bun's 5 s test timeout, so a stand-in that hangs fails with the time limit's message. */
const LIMIT_MS = 4_000;

const scratch = mkdtempSync(join(tmpdir(), "finish-binary-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const freshDir = () => mkdtempSync(join(scratch, "d-"));

/** An executable shell script named `name` in a directory of its own. */
function standIn(name: string, ...body: string[]): string {
  const path = join(freshDir(), name);
  writeFileSync(path, `#!/bin/sh\n${body.join("\n")}\n`, { mode: 0o755 });
  return path;
}

describe("startProblem", () => {
  test("a binary that prints the expected version has no problem", async () => {
    expect(await startProblem(standIn("good", VERSION_LINE), VERSION, LIMIT_MS)).toBeNull();
  });

  test("the binary is started with --version", async () => {
    const binary = standIn("args", '[ "$*" = "--version" ] || exit 9', VERSION_LINE);
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toBeNull();
  });

  test("a binary killed by a signal is reported with the signal's name", async () => {
    const binary = standIn("killed", VERSION_LINE, "kill -KILL $$");
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toContain("SIGKILL");
  });

  test("a non-zero exit is reported with its code, even after the right version", async () => {
    const binary = standIn("failing", VERSION_LINE, "exit 42");
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toContain("42");
  });

  test("a binary that does not end is stopped at the time limit", async () => {
    const binary = standIn("hanging", VERSION_LINE, "exec sleep 30");
    expect(await startProblem(binary, VERSION, 200)).toMatch(/time limit/i);
  });

  test("another version is reported with the version printed", async () => {
    const binary = standIn("other", 'echo "claudish version 0.0.1"');
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toContain("0.0.1");
  });

  test("a version that only begins with the expected one is another version", async () => {
    const binary = standIn("longer", `echo "claudish version ${VERSION}9"`);
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toContain(`${VERSION}9`);
  });

  test("the binary sees a temporary HOME, removed afterwards", async () => {
    const seen = join(freshDir(), "home");
    const binary = standIn("home", `[ -d "$HOME" ] && echo "$HOME" > "${seen}"`, VERSION_LINE);
    expect(await startProblem(binary, VERSION, LIMIT_MS)).toBeNull();
    const home = readFileSync(seen, "utf8").trim();
    expect(home).not.toBe("");
    expect(home).not.toBe(process.env.HOME ?? "");
    expect(existsSync(home)).toBe(false);
  });
});

/**
 * Runs the script as build:binary does, with a stand-in `codesign` first on PATH that records
 * its arguments and exits 1 when they contain `failOn`.
 */
function finish(args: string[], failOn = "never") {
  const log = join(freshDir(), "codesign.log");
  const codesign = standIn(
    "codesign",
    `echo "$*" >> "${log}"`,
    `case "$*" in *${failOn}*) echo "stand-in refusal" >&2; exit 1;; esac`
  );
  const r = Bun.spawnSync(
    [process.execPath, "--no-env-file", "run", "scripts/finish-binary.ts", ...args],
    {
      cwd: CLI_DIR,
      env: { PATH: `${join(codesign, "..")}:/usr/bin:/bin`, HOME: freshDir() },
    }
  );
  return {
    exitCode: r.exitCode,
    stderr: r.stderr.toString(),
    codesign: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

describe("finish-binary", () => {
  test("a good binary passes, signed and then verified on macOS only", () => {
    const binary = standIn("good", VERSION_LINE);
    const r = finish([binary]);
    expect(r).toMatchObject({ exitCode: 0 });
    expect(r.codesign).toEqual(
      onMac ? [`--force --sign - ${binary}`, `--verify --strict ${binary}`] : []
    );
  });

  test("a binary with a start problem fails, with the reason on stderr", () => {
    const r = finish([standIn("other", 'echo "claudish version 0.0.1"')]);
    expect(r.stderr).toContain("0.0.1");
    expect(r.exitCode).toBe(1);
  });

  test("no argument fails with a usage line", () => {
    const r = finish([]);
    expect(r.stderr).toMatch(/usage: .*finish-binary/i);
    expect(r.exitCode).toBe(1);
    expect(r.codesign).toEqual([]);
  });

  for (const step of ["--sign", "--verify"]) {
    test.if(onMac)(`a failing codesign ${step} fails, with a message`, () => {
      const r = finish([standIn("good", VERSION_LINE)], step);
      expect(r.stderr).toMatch(new RegExp(`codesign.*${step}`));
      expect(r.exitCode).toBe(1);
      expect(r.codesign.at(-1)).toContain(step);
    });
  }

  test("build:binary runs the script on its output, after the compile", () => {
    const steps: string[] = pkg.scripts["build:binary"].split(" && ");
    expect(steps.at(-1)).toBe("bun run scripts/finish-binary.ts claudish");
    expect(steps.at(-2)).toMatch(/^bun build .*--compile .*--outfile claudish$/);
  });

  test.if(onMac)(
    "a real compiled binary, given by a relative path, verifies afterwards",
    () => {
      const dir = freshDir();
      const env = { PATH: "/usr/bin:/bin", HOME: freshDir() };
      writeFileSync(join(dir, "main.ts"), `console.log("claudish version ${VERSION}");\n`);
      const exec = (...argv: string[]) => {
        const r = Bun.spawnSync(argv, { cwd: dir, env: { ...env } });
        return { exitCode: r.exitCode, stderr: r.stderr.toString() };
      };
      const compile = exec(process.execPath, "build", "main.ts", "--compile", "--outfile", "app");
      expect(compile).toMatchObject({ exitCode: 0 });
      const script = join(import.meta.dir, "finish-binary.ts");
      expect(exec(process.execPath, "--no-env-file", script, "app")).toMatchObject({ exitCode: 0 });
      expect(exec("codesign", "--verify", "--strict", "app")).toEqual({ exitCode: 0, stderr: "" });
    },
    60_000
  );
});
