import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempSettingsFile } from "./claude-runner.js";
import { ensureClaudishDir } from "./claudish-dir.js";

/** `~/.claudish` holds keys, logins and settings copies: only its owner may list it. */

const ENTRY = join(import.meta.dir, "index.ts");

describe.skipIf(process.platform === "win32")("the ~/.claudish folder", () => {
  let previousUmask: number;
  let home: string;
  beforeAll(() => {
    previousUmask = process.umask(0o022);
  });
  afterAll(() => {
    process.umask(previousUmask);
  });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "claudish-dir-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const modeOf = () => statSync(join(home, ".claudish")).mode & 0o777;

  function claudish(...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, "--no-env-file", ENTRY, ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        NO_COLOR: "1",
      },
      stdin: "ignore",
      timeout: 20_000,
      killSignal: "SIGKILL",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  }

  test("a first run creates it for the owner only", () => {
    claudish("hooks", "list", "--json");
    expect(modeOf()).toBe(0o700);
  });

  test("so does a run that only prints the version", () => {
    claudish("--version");
    expect(modeOf()).toBe(0o700);
  }, 30_000);

  test("an existing folder keeps the mode its owner gave it", () => {
    mkdirSync(join(home, ".claudish"));
    chmodSync(join(home, ".claudish"), 0o755);
    claudish("hooks", "list", "--json");
    expect(modeOf()).toBe(0o755);
  });

  test("createTempSettingsFile alone creates it for the owner only", () => {
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      createTempSettingsFile("m", "4321", true);
      expect(modeOf()).toBe(0o700);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, "HOME");
      else process.env.HOME = saved;
    }
  });

  test("a home that cannot hold it, or an empty one, is no error", () => {
    const file = join(home, "file");
    writeFileSync(file, "");
    ensureClaudishDir(file);
    ensureClaudishDir("");
    expect(existsSync(".claudish")).toBe(false);
  });
});
