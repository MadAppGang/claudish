/**
 * The npm launcher executed by its path, as a global install's bin symlink runs it: the
 * kernel reads line 1 and starts the interpreter it names through `env`. The PATH holds
 * only a `bun` and the system directories, so a machine with Bun and no Node is
 * reproduced. The launcher is copied beside a stub `dist/index.js` that prints a marker
 * and two environment values.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "..", "bin");
const MARKER = "claudish-stub-child-started";
const SYSTEM_PATH = "/usr/bin:/bin";

const systemHasNode =
  process.platform !== "win32" && Bun.which("node", { PATH: SYSTEM_PATH }) !== null;

const root = realpathSync(mkdtempSync(join(tmpdir(), "claudish-launcher-shebang-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const home = join(root, "home");
const work = join(root, "work");
const bunOnlyBin = join(root, "bun-only-bin");
const pkg = join(root, "pkg");
const launcher = join(pkg, "bin", "claudish.cjs");

mkdirSync(home);
mkdirSync(work);
mkdirSync(bunOnlyBin);
mkdirSync(join(pkg, "bin"), { recursive: true });
mkdirSync(join(pkg, "dist"));
copyFileSync(join(BIN, "claudish.cjs"), launcher);
copyFileSync(join(BIN, "env-files.cjs"), join(pkg, "bin", "env-files.cjs"));
chmodSync(launcher, 0o755);
writeFileSync(
  join(pkg, "dist", "index.js"),
  [
    "console.log(JSON.stringify({",
    `  marker: ${JSON.stringify(MARKER)},`,
    "  shared: process.env.CLAUDISH_TEST_SHARED ?? null,",
    "  dropped: process.env.CLAUDISH_LAUNCHER_DROPPED ?? null,",
    "}));",
    "",
  ].join("\n")
);
if (process.platform !== "win32") symlinkSync(process.execPath, join(bunOnlyBin, "bun"));
// A .env in the working directory that sets a name the shell also exports.
writeFileSync(join(work, ".env"), "CLAUDISH_TEST_SHARED=from-dotenv\n");

type ChildReport = { marker: string; shared: string | null; dropped: string | null };

describe("npm launcher executed by its path", () => {
  // A machine with Bun and no Node must start the launcher by its path.
  test.skipIf(process.platform === "win32" || systemHasNode)(
    "starts on a PATH holding bun and no node, and keeps the shell's value over the cwd's .env",
    () => {
      const proc = Bun.spawnSync([launcher, "--version"], {
        cwd: work,
        env: {
          PATH: `${bunOnlyBin}:${SYSTEM_PATH}`,
          HOME: home,
          NO_COLOR: "1",
          CLAUDISH_TEST_SHARED: "from-shell",
        },
        stdin: "ignore",
        timeout: 10_000,
      });
      const stdout = proc.stdout.toString();
      const stderr = proc.stderr.toString();
      expect({ code: proc.exitCode, signal: proc.signalCode ?? null, stderr }).toEqual({
        code: 0,
        signal: null,
        stderr: "",
      });
      const out = JSON.parse(stdout) as ChildReport;
      expect(out).toEqual({ marker: MARKER, shared: "from-shell", dropped: null });
    }
  );
});
