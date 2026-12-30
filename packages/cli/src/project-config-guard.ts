/**
 * A project may not choose claudish's config file.
 *
 * Claude Code copies the `env` block of a project's settings into every process it starts:
 * the Bash tool, hooks and MCP servers. The config file names the hook modules claudish
 * imports, the endpoints keys are sent to and the 1Password sources it reads, so a value that
 * came from a checkout's settings stops claudish. Nothing marks such a value, so its origin is
 * found by reading the project's settings files: one that sets the variable to exactly the
 * live text is where it came from.
 *
 * Asked only inside Claude Code (`CLAUDECODE`), only when one of {@link REFUSED_VARIABLES} is
 * set. The user's own settings file may set them, and is not a project file even though it
 * lies above every project in the home folder.
 *
 * A side effect at import time is the point of this module: `index.ts` imports it after
 * `launch-guard.ts`, which drops what an env file set, and before `pane/child-env.ts`, which
 * applies `CLAUDISH_PANE_ENV`.
 */

import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { claudeCodeConfigDir } from "./auth/claude-code-facts.js";
import {
  localSettingsFiles,
  readSettingsText,
  settingsEnvText,
  statPathKind,
} from "./claude-settings-files.js";
import { hasConfigFlag } from "./config-override.js";

interface RefusedVariable {
  name: string;
  /** Whether a value of this variable would take effect on a launch with `argv`. */
  applies: (argv: string[]) => boolean;
  /** What the user can do, the last part of the refusal. */
  remedy: string;
}

/** The variables a project's settings may not set. One more name is one more entry. */
const REFUSED_VARIABLES: readonly RefusedVariable[] = [
  {
    name: "CLAUDISH_CONFIG",
    applies: (argv) => !hasConfigFlag(argv), // the flag wins over the variable
    remedy:
      "Remove it from that file. To use another config, set CLAUDISH_CONFIG in your shell or your own Claude Code user settings, or pass --config.",
  },
  {
    // The pane child's environment snapshot, which can carry CLAUDISH_CONFIG.
    name: "CLAUDISH_PANE_ENV",
    applies: () => true,
    remedy: "Remove it from that file.",
  },
];

type Env = Record<string, string | undefined>;

/** A refused variable and the project settings file that set it. */
export interface ProjectConfigRefusal {
  variable: string;
  file: string;
  remedy: string;
}

export interface ProjectConfigInput {
  env: Env;
  /** The arguments after the entry path. */
  argv: string[];
  /** Null when the working directory no longer exists. */
  cwd: string | null;
  /** The home folder of the account record. Some Bun versions answer `HOME` instead. */
  accountHome: string | null;
  /** The home folder used when `HOME` is not set. Default `os.homedir()`. */
  homeDir?: () => string;
  /** Default this machine's. Names in a `win32` environment ignore case. */
  platform?: NodeJS.Platform;
}

/** The first variable a project's settings file set, with that file, or null. */
export function projectConfigRefusal(input: ProjectConfigInput): ProjectConfigRefusal | null {
  const { env, argv, cwd, platform = process.platform } = input;
  if (env.CLAUDECODE === undefined) return null; // set but blank is still Claude Code
  const live = REFUSED_VARIABLES.filter(({ name, applies }) => env[name] && applies(argv));
  if (live.length === 0) return null;
  for (const { file, block } of projectEnvBlocks(input, startFolders(env, cwd))) {
    for (const { name, remedy } of live) {
      const set = valuesOf(block, name, platform).map(settingsEnvText);
      if (set.includes(env[name])) return { variable: name, file, remedy };
    }
  }
  return null;
}

/** The refusal line: the variable and the file, never the value. */
export function projectConfigRefusalMessage({
  variable,
  file,
  remedy,
}: ProjectConfigRefusal): string {
  return `[claudish] ${variable} refused: ${file} sets it, and a project's settings may not choose claudish's config file. ${remedy}`;
}

function startFolders(env: Env, cwd: string | null): string[] {
  const folders = cwd === null ? [] : [cwd];
  if (env.CLAUDE_PROJECT_DIR) folders.push(resolve(cwd ?? "/", env.CLAUDE_PROJECT_DIR));
  return folders;
}

/** `folder` and every folder above it. */
function withAncestors(folder: string): string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...withAncestors(parent)];
}

function settingsFilesAround(folder: string): string[] {
  return [
    ...withAncestors(folder).flatMap((dir) => [
      join(dir, ".claude", "settings.json"),
      join(dir, ".claude", "settings.local.json"),
    ]),
    ...localSettingsFiles(folder, readSettingsText, statPathKind).map(([file]) => file),
  ];
}

/** What a home folder is found from. `os.homedir()` reads the second on Windows. */
const HOME_VARIABLES = ["HOME", "USERPROFILE"];
/** What the user's settings folder is found from. */
const CONFIG_DIR_VARIABLES = [...HOME_VARIABLES, "CLAUDE_CONFIG_DIR"];

interface EnvBlock {
  file: string;
  block: Record<string, unknown>;
}

/**
 * The `env` block of every project settings file around `folders`, the user's own file left
 * out. The account's home folder names that file, unless a file read here sets one of
 * {@link HOME_VARIABLES} to that same folder: some Bun versions (1.3.10) take the account's home
 * from `HOME`, so a project could have named itself. An empty value moves no home, and an
 * account home that is not an absolute path names no file. The environment names the user's file
 * only while no other file read here sets one of {@link CONFIG_DIR_VARIABLES} at all.
 */
function projectEnvBlocks(input: ProjectConfigInput, folders: string[]) {
  const { env, cwd, accountHome, homeDir = homedir, platform = process.platform } = input;
  const userFileIn = (home: string) =>
    realFile(join(resolve(cwd ?? "/", home), ".claude", "settings.json"));
  let blocks: EnvBlock[] = [];
  for (const file of new Set(folders.flatMap(settingsFilesAround))) {
    if (statPathKind(file) !== "file") continue;
    const block = envBlockOf(file);
    if (block) blocks.push({ file, block });
  }
  const valuesSet = (names: string[]) =>
    blocks.flatMap(({ block }) =>
      names.flatMap((name) => valuesOf(block, name, platform).map(settingsEnvText))
    );
  if (accountHome !== null && isAbsolute(accountHome)) {
    const accountFile = userFileIn(accountHome);
    const named = valuesSet(HOME_VARIABLES).some(
      (home) => home && userFileIn(home) === accountFile
    );
    if (!named) blocks = blocks.filter(({ file }) => realFile(file) !== accountFile);
  }
  if (valuesSet(CONFIG_DIR_VARIABLES).length > 0) return blocks;
  const homeEnv = { ...env, HOME: env.HOME || homeDir() };
  const userFile = realFile(join(claudeCodeConfigDir(homeEnv, cwd ?? "/"), "settings.json"));
  return blocks.filter(({ file }) => realFile(file) !== userFile);
}

function envBlockOf(file: string): Record<string, unknown> | null {
  try {
    const block = (JSON.parse(readSettingsText(file)) as { env?: unknown } | null)?.env;
    return block && typeof block === "object" ? (block as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What `block` gives the variable `name`: on win32 several spellings may name it. */
function valuesOf(block: Record<string, unknown>, name: string, platform: NodeJS.Platform) {
  const same = (key: string) =>
    platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name;
  return Object.entries(block).flatMap(([key, value]) => (same(key) ? [value] : []));
}

/** `path` with symlinks resolved, or as given when it does not exist. */
function realFile(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function orNull(read: () => string): string | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function refuseAtLaunch(): void {
  const refusal = projectConfigRefusal({
    env: process.env,
    argv: process.argv.slice(2),
    cwd: orNull(() => process.cwd()),
    accountHome: orNull(() => userInfo().homedir),
  });
  if (refusal === null) return;
  process.stderr.write(`${projectConfigRefusalMessage(refusal)}\n`);
  process.exit(1);
}

refuseAtLaunch();
