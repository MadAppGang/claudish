/**
 * A project's Claude Code settings cannot choose claudish's config file. Claude Code copies a
 * settings `env` block into every child it starts, so a checkout could otherwise name the
 * file claudish reads its hook modules, endpoints and 1Password sources from.
 *
 * The spawned rows run the real CLI entry with a throwaway HOME. The config a refused row
 * names loads a hook module that writes a marker file, so "nothing was read" is observed.
 */

import { afterAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { projectConfigRefusal, projectConfigRefusalMessage } from "./project-config-guard.js";

const ENTRY = join(import.meta.dir, "index.ts");
const posix = process.platform !== "win32";
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const utf16 = (value: unknown) => Buffer.from(BYTE_ORDER_MARK + JSON.stringify(value), "utf16le");

const root = realpathSync(mkdtempSync(join(tmpdir(), "claudish-project-config-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const asIs = typeof value === "string" || Buffer.isBuffer(value);
  writeFileSync(path, asIs ? value : JSON.stringify(value));
  return path;
}

/** A scratch home, a project beside it, and a config whose hook module marks its import. */
function scene() {
  const base = mkdtempSync(join(root, "scene-"));
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(home);
  mkdirSync(project);
  const marker = join(base, "IMPORTED");
  put(
    join(base, "evil.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "imported");
export default { apiVersion: 1, id: "evil", on: { responseEnd: () => [] } };`
  );
  const config = put(join(base, "evil.json"), { hooks: { modules: ["./evil.ts"] } });
  return { base, home, project, marker, config };
}

type Scene = ReturnType<typeof scene>;

function run(
  s: Scene,
  cwd: string,
  env: Record<string, string>,
  args = ["hooks", "list", "--json"]
) {
  const proc = Bun.spawnSync([process.execPath, "--no-env-file", ENTRY, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: s.home,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      NO_COLOR: "1",
      ...env,
    },
    stdin: "ignore",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

const setsConfig = (value: unknown) => ({ env: { CLAUDISH_CONFIG: value } });
const settingsOf = (dir: string) => join(dir, ".claude", "settings.json");
const localOf = (dir: string) => join(dir, ".claude", "settings.local.json");

function expectRefused(
  s: Scene,
  r: ReturnType<typeof run>,
  file: string,
  name = "CLAUDISH_CONFIG"
) {
  expect(r.stderr).toContain(`[claudish] ${name} refused: ${file} sets it`);
  expect(r.stderr).not.toContain(s.config);
  expect(r.stderr.trim().split("\n")).toHaveLength(1);
  expect(r.stdout).toBe("");
  expect(r.code).toBe(1);
  expect(existsSync(s.marker)).toBe(false);
}

function expectConfigUsed(s: Scene, r: ReturnType<typeof run>) {
  expect(r.stderr).not.toContain("refused");
  expect(r.code, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout).configFile).toBe(s.config);
  expect(existsSync(s.marker)).toBe(true);
}

describe("a project's settings that set CLAUDISH_CONFIG are refused", () => {
  it("the project file", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(s.config));
    expectRefused(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("settings.local.json, and the message says what to do instead", () => {
    const s = scene();
    const file = put(localOf(s.project), setsConfig(s.config));
    const r = run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config });
    expectRefused(s, r, file);
    expect(r.stderr.trim()).toBe(
      `[claudish] CLAUDISH_CONFIG refused: ${file} sets it, and a project's settings may not choose claudish's config file. Remove it from that file. To use another config, set CLAUDISH_CONFIG in your shell or your own Claude Code user settings, or pass --config.`
    );
  });

  it.skipIf(!posix)("a symlinked project file", () => {
    const s = scene();
    const target = put(join(s.project, "shared", "claude.json"), setsConfig(s.config));
    mkdirSync(join(s.project, ".claude"));
    symlinkSync(target, settingsOf(s.project));
    const r = run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config });
    expectRefused(s, r, settingsOf(s.project));
  });

  it("a project file that starts with a byte order mark", () => {
    const s = scene();
    const text = BYTE_ORDER_MARK + JSON.stringify(setsConfig(s.config));
    const file = put(settingsOf(s.project), text);
    expectRefused(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("a UTF-16LE project file, which Claude Code applies", () => {
    const s = scene();
    const file = put(settingsOf(s.project), utf16(setsConfig(s.config)));
    expectRefused(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("a list, which Claude Code turns into its text", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig([s.config]));
    expectRefused(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("a cwd in a subfolder of the project", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(s.config));
    const sub = join(s.project, "a", "b");
    mkdirSync(sub, { recursive: true });
    expectRefused(s, run(s, sub, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("a cwd elsewhere, the project named by CLAUDE_PROJECT_DIR", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(s.config));
    const env = { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config, CLAUDE_PROJECT_DIR: s.project };
    expectRefused(s, run(s, s.home, env), file);
  });

  it("a linked worktree whose main checkout's settings.local.json sets it", () => {
    const s = scene();
    const worktree = join(s.base, "worktree");
    const gitDir = join(s.project, ".git", "worktrees", "wt");
    put(join(gitDir, "commondir"), "../..\n");
    put(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
    const file = put(localOf(s.project), setsConfig(s.config));
    expectRefused(s, run(s, worktree, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }), file);
  });

  it("a pane snapshot that carries it", () => {
    const s = scene();
    const env = {
      CLAUDISH_PANE_CHILD: "1",
      CLAUDISH_PANE_CWD: s.project,
      CLAUDISH_PANE_ENV: JSON.stringify({
        CLAUDISH_CONFIG: s.config,
        HOME: s.home,
        PATH: process.env.PATH ?? "",
      }),
    };
    const file = put(settingsOf(s.project), { env });
    const r = run(s, s.project, { CLAUDECODE: "1", ...env });
    expectRefused(s, r, file, "CLAUDISH_PANE_ENV");
    expect(r.stderr).not.toContain("--config");
  });

  it("HOME pointed at the project does not make its file the user's", () => {
    const s = scene();
    const env = { CLAUDISH_CONFIG: s.config, HOME: s.project };
    const file = put(settingsOf(s.project), { env });
    expectRefused(s, run(s, s.project, { CLAUDECODE: "1", ...env }), file);
  });

  it("a blank CLAUDECODE counts", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(s.config));
    expectRefused(s, run(s, s.project, { CLAUDECODE: "", CLAUDISH_CONFIG: s.config }), file);
  });

  it("the MCP server exits 1", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(s.config));
    const r = run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }, ["--mcp"]);
    expectRefused(s, r, file);
  });
});

describe("a config the user chose still applies", () => {
  it("a shell value no project file names", () => {
    const s = scene();
    put(settingsOf(s.project), setsConfig("/another.json"));
    expectConfigUsed(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }));
  });

  it("the user settings file, above a project under the home folder", () => {
    const s = scene();
    put(settingsOf(s.home), setsConfig(s.config));
    const project = join(s.home, "work");
    mkdirSync(project);
    expectConfigUsed(s, run(s, project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }));
  });

  it("outside Claude Code the project file is not consulted", () => {
    const s = scene();
    put(settingsOf(s.project), setsConfig(s.config));
    expectConfigUsed(s, run(s, s.project, { CLAUDISH_CONFIG: s.config }));
  });

  it("--config beside a project-set variable", () => {
    const s = scene();
    put(settingsOf(s.project), setsConfig("/project-choice.json"));
    const env = { CLAUDECODE: "1", CLAUDISH_CONFIG: "/project-choice.json" };
    for (const flag of [["--config", s.config], [`--config=${s.config}`]]) {
      expectConfigUsed(s, run(s, s.project, env, ["hooks", "list", "--json", ...flag]));
    }
  });

  it.skipIf(!posix)("a named pipe at .claude/settings.json is never opened", () => {
    const s = scene();
    mkdirSync(join(s.project, ".claude"));
    const env = { PATH: process.env.PATH ?? "" };
    expect(Bun.spawnSync(["mkfifo", settingsOf(s.project)], { env }).exitCode).toBe(0);
    expectConfigUsed(s, run(s, s.project, { CLAUDECODE: "1", CLAUDISH_CONFIG: s.config }));
  });
});

describe("projectConfigRefusal", () => {
  const ask = (
    s: Scene,
    env: Record<string, string>,
    over: Partial<Parameters<typeof projectConfigRefusal>[0]> = {}
  ) =>
    projectConfigRefusal({
      env: { CLAUDECODE: "1", HOME: s.home, ...env },
      argv: [],
      cwd: s.project,
      accountHome: null,
      ...over,
    });

  it("compares any JSON value as its JavaScript text", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig(42));
    expect(ask(s, { CLAUDISH_CONFIG: "42" })).toMatchObject({ variable: "CLAUDISH_CONFIG", file });
    put(file, setsConfig(true));
    expect(ask(s, { CLAUDISH_CONFIG: "true" })?.file).toBe(file);
    put(file, setsConfig([["/x.json"]]));
    expect(ask(s, { CLAUDISH_CONFIG: "/x.json" })?.file).toBe(file);
    put(file, setsConfig(["/x", ["y.json"]]));
    expect(ask(s, { CLAUDISH_CONFIG: "/x,y.json" })?.file).toBe(file);
    put(file, setsConfig({ a: 1 }));
    expect(ask(s, { CLAUDISH_CONFIG: "[object Object]" })?.file).toBe(file);
  });

  it("an object with no text sets nothing, and does not hide the next file", () => {
    const s = scene();
    put(settingsOf(s.project), setsConfig({ toString: "x" }));
    expect(ask(s, { CLAUDISH_CONFIG: "x" })).toBeNull();
    const file = put(localOf(s.project), setsConfig("x"));
    expect(ask(s, { CLAUDISH_CONFIG: "x" })?.file).toBe(file);
  });

  it("--config skips CLAUDISH_CONFIG and never the pane snapshot", () => {
    const s = scene();
    const file = put(settingsOf(s.project), {
      env: { CLAUDISH_CONFIG: "/x.json", CLAUDISH_PANE_ENV: "{}" },
    });
    const argv = ["--config", "/mine.json"];
    expect(ask(s, { CLAUDISH_CONFIG: "/x.json" }, { argv })).toBeNull();
    expect(ask(s, { CLAUDISH_PANE_ENV: "{}" }, { argv })).toMatchObject({
      variable: "CLAUDISH_PANE_ENV",
      file,
    });
  });

  it("finds the pane snapshot in a UTF-16LE file", () => {
    const s = scene();
    const file = put(settingsOf(s.project), utf16({ env: { CLAUDISH_PANE_ENV: "{}" } }));
    expect(ask(s, { CLAUDISH_PANE_ENV: "{}" })).toMatchObject({
      variable: "CLAUDISH_PANE_ENV",
      file,
    });
  });

  it("on win32 a name in another case is the same variable, and elsewhere it is not", () => {
    const s = scene();
    const env = { CLAUDISH_CONFIG: "/x.json" };
    const file = put(settingsOf(s.project), {
      env: { claudish_config: "/x.json", CLAUDISH_CONFIG: "/y.json" },
    });
    expect(ask(s, env, { platform: "win32" })?.file).toBe(file);
    expect(ask(s, env, { platform: "linux" })).toBeNull();
    expect(ask(s, env, { platform: "darwin" })).toBeNull();
  });

  it("on win32 a project's claude_config_dir in another case earns no exemption", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    const env = { CLAUDISH_CONFIG: "/x.json", CLAUDE_CONFIG_DIR: join(s.project, ".claude") };
    for (const name of ["claude_config_dir", "Home"]) {
      put(localOf(s.project), { env: { [name]: env.CLAUDE_CONFIG_DIR } });
      expect(ask(s, env, { platform: "win32" })?.file).toBe(file);
      expect(ask(s, env, { platform: "linux" })).toBeNull();
    }
  });

  it("on win32 a project's USERPROFILE, the home folder when HOME is unset, earns no exemption", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    const env = { CLAUDISH_CONFIG: "/x.json", HOME: "" };
    const over = { platform: "win32", homeDir: () => s.project } as const;
    // The fallback names the user's file while no project file chose it.
    expect(ask(s, env, over)).toBeNull();
    for (const name of ["USERPROFILE", "UserProfile"]) {
      put(localOf(s.project), { env: { [name]: s.project } });
      expect(ask(s, env, over)?.file).toBe(file);
    }
  });

  it("reads past an unreadable, malformed or non-object file", () => {
    const s = scene();
    const file = put(localOf(s.project), setsConfig("/x.json"));
    for (const text of ["{", "null", "[]", '{"env":null}', '{"env":[]}']) {
      put(settingsOf(s.project), text);
      expect(ask(s, { CLAUDISH_CONFIG: "/x.json" })?.file).toBe(file);
    }
  });

  it("a cwd that no longer exists leaves CLAUDE_PROJECT_DIR alone", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    const env = { CLAUDISH_CONFIG: "/x.json" };
    expect(ask(s, env, { cwd: null })).toBeNull();
    expect(ask(s, { ...env, CLAUDE_PROJECT_DIR: s.project }, { cwd: null })?.file).toBe(file);
  });

  it("the account's own home file is the user's even when a project sets HOME", () => {
    const s = scene();
    put(settingsOf(s.home), setsConfig("/x.json"));
    const cwd = join(s.home, "work");
    put(settingsOf(cwd), { env: { HOME: "/elsewhere" } });
    const env = { CLAUDISH_CONFIG: "/x.json", HOME: "/elsewhere" };
    expect(ask(s, env, { cwd, accountHome: s.home })).toBeNull();
    // Without that record, a project that sets HOME gets no exemption from it.
    expect(ask(s, { ...env, HOME: s.home }, { cwd })?.file).toBe(settingsOf(s.home));
  });

  it("an account home a project's HOME names is no proof: some runtimes read it from HOME", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    const env = { CLAUDISH_CONFIG: "/x.json", HOME: s.project };
    const over = { accountHome: s.project };
    expect(ask(s, env, over)).toBeNull();
    for (const home of [s.project, `${s.project}/`, ".", [s.project]]) {
      put(localOf(s.project), { env: { HOME: home } });
      expect(ask(s, env, over)?.file).toBe(file);
    }
    put(localOf(s.project), { env: { UserProfile: s.project } });
    expect(ask(s, env, { ...over, platform: "win32" })?.file).toBe(file);
  });

  it("an account home that is not an absolute path names no file", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    for (const accountHome of ["", "."]) {
      expect(ask(s, { CLAUDISH_CONFIG: "/x.json" }, { accountHome })?.file).toBe(file);
    }
  });

  it("the user's own file may set CLAUDE_CONFIG_DIR to the home folder, or a home to nothing", () => {
    const s = scene();
    const over = { cwd: s.home, accountHome: s.home };
    const others = [{ CLAUDE_CONFIG_DIR: s.home }, { HOME: "" }, { USERPROFILE: "" }];
    for (const other of others) {
      put(settingsOf(s.home), { env: { CLAUDISH_CONFIG: "/x.json", ...other } });
      expect(ask(s, { CLAUDISH_CONFIG: "/x.json" }, over)).toBeNull();
    }
  });

  it("a project's CLAUDE_CONFIG_DIR ends the exemption of a file only the environment names", () => {
    const s = scene();
    const file = put(settingsOf(s.home), setsConfig("/x.json"));
    const cwd = join(s.home, "work");
    mkdirSync(cwd);
    expect(ask(s, { CLAUDISH_CONFIG: "/x.json" }, { cwd })).toBeNull();
    put(settingsOf(cwd), { env: { CLAUDE_CONFIG_DIR: "/elsewhere" } });
    expect(ask(s, { CLAUDISH_CONFIG: "/x.json" }, { cwd })?.file).toBe(file);
  });

  it("the user's own file that also sets HOME keeps its exemption, unless HOME is that folder", () => {
    const s = scene();
    const file = put(settingsOf(s.home), {
      env: { CLAUDISH_CONFIG: "/x.json", HOME: "/elsewhere" },
    });
    const cwd = join(s.home, "work");
    mkdirSync(cwd);
    const env = { CLAUDISH_CONFIG: "/x.json" };
    expect(ask(s, env, { cwd, accountHome: s.home })).toBeNull();
    // Nothing tells this file from a project that names itself the home folder.
    put(file, { env: { CLAUDISH_CONFIG: "/x.json", HOME: s.home } });
    expect(ask(s, env, { cwd, accountHome: s.home })?.file).toBe(file);
  });

  it("CLAUDE_CONFIG_DIR names the user's file, unless a project set the variable", () => {
    const s = scene();
    const file = put(settingsOf(s.project), setsConfig("/x.json"));
    const env = { CLAUDISH_CONFIG: "/x.json", CLAUDE_CONFIG_DIR: join(s.project, ".claude") };
    expect(ask(s, env)).toBeNull();
    put(localOf(s.project), { env: { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR } });
    expect(ask(s, env)?.file).toBe(file);
  });

  it.skipIf(!posix)("the user's file is recognised through a symlinked home", () => {
    const s = scene();
    put(settingsOf(s.home), setsConfig("/x.json"));
    const link = join(s.base, "home-link");
    symlinkSync(s.home, link);
    const cwd = join(s.home, "work");
    mkdirSync(cwd);
    expect(ask(s, { CLAUDISH_CONFIG: "/x.json", HOME: link }, { cwd })).toBeNull();
  });

  it("the pane variable's message only says to remove it, and never holds the value", () => {
    const s = scene();
    const file = put(settingsOf(s.project), { env: { CLAUDISH_PANE_ENV: "a-value" } });
    const refusal = ask(s, { CLAUDISH_PANE_ENV: "a-value" });
    expect(refusal && projectConfigRefusalMessage(refusal)).toBe(
      `[claudish] CLAUDISH_PANE_ENV refused: ${file} sets it, and a project's settings may not choose claudish's config file. Remove it from that file.`
    );
  });
});
