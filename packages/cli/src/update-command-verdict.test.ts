/**
 * What `performUpdate` reports when the package manager ends with an error.
 *
 * `bun add -g` checks every global package, so it can put the new claudish in
 * place and still exit 1 because another package did not download.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { VERSION } from "./version.js";

const UPDATE_COMMAND = resolve(import.meta.dir, "update-command.ts");
const NEWER = "999.0.0";
const OUTCOME = "OUTCOME ";
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/**
 * Runs `performUpdate` from an installed copy in a scratch home. The `bun` on PATH
 * replaces that copy with `installs` (what it prints for --version, or null for a
 * copy that does not start) and exits with `exitCode`.
 */
async function update(installs: string | null, exitCode: number) {
  const home = mkdtempSync(join(tmpdir(), "claudish-update-verdict-"));
  homes.push(home);
  const copy = join(home, ".bun/install/global/node_modules/claudish/dist/index.js");
  const next = join(home, "next.js");
  const bin = join(home, "bin");
  mkdirSync(dirname(copy), { recursive: true });
  mkdirSync(bin);
  writeFileSync(
    copy,
    `import(${JSON.stringify(UPDATE_COMMAND)}).then(async (m) => {
  console.log(${JSON.stringify(OUTCOME)} + JSON.stringify(await m.performUpdate()));
});\n`
  );
  writeFileSync(
    next,
    installs === null
      ? 'throw new Error("a file is missing");\n'
      : `if (process.argv[2] === "--version") console.log("claudish version ${installs}");\n`
  );
  const fakeBun = join(bin, "bun");
  writeFileSync(fakeBun, `#!/bin/sh\ncp "${next}" "${copy}"\nexit ${exitCode}\n`);
  chmodSync(fakeBun, 0o755);

  const child = Bun.spawn([process.execPath, copy], {
    cwd: home,
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      HOME: home,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const line = stdout.split("\n").find((l) => l.startsWith(OUTCOME));
  return { outcome: line ? JSON.parse(line.slice(OUTCOME.length)) : stderr, stderr };
}

test("reports an update when the new version is in place and bun exits 1", async () => {
  const { outcome, stderr } = await update(NEWER, 1);
  expect(outcome).toEqual({ status: "updated", method: "bun" });
  expect(stderr).not.toContain("Update failed");
  expect(stderr).toContain(`claudish v${NEWER} is installed`);
  expect(stderr).toContain("bun add -g claudish@latest");
});

test("reports a failure when bun exits 1 and the version is the same", async () => {
  const { outcome, stderr } = await update(VERSION, 1);
  expect(outcome).toEqual({ status: "failed", method: "bun" });
  expect(stderr).toContain("Update failed");
  expect(stderr).toContain("bun add -g claudish@latest");
});

test("reports a failure when bun exits 1 and the installed copy does not start", async () => {
  const { outcome, stderr } = await update(null, 1);
  expect(outcome).toEqual({ status: "failed", method: "bun" });
  expect(stderr).toContain("Update failed");
});

test("prints no warning when bun exits 0", async () => {
  const { outcome, stderr } = await update(NEWER, 0);
  expect(outcome).toEqual({ status: "updated", method: "bun" });
  expect(stderr).not.toContain("is installed");
});
