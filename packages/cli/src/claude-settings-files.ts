/**
 * How a Claude Code settings file is read, where Claude Code finds a checkout's project-local
 * ones, and which `--settings` values may be printed. Imports only Node, so the entry can ask before it loads anything that
 * reads the environment or a config.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * A settings layer's place in Claude Code's precedence, highest first:
 * managed, then the command line (`--settings`), local, project, user.
 */
export type SettingsTier = "managed" | "cli" | "local" | "project" | "user";

/**
 * A Claude Code settings file's text, decoded as Claude Code decodes it: UTF-16LE when it starts
 * with that byte order mark, else UTF-8. The mark is removed. Every settings reader uses this
 * one: a file claudish cannot decode but Claude Code applies would pass each check unseen.
 */
export function readSettingsText(path: string): string {
  const bytes = readFileSync(path);
  const isUtf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  return withoutByteOrderMark(bytes.toString(isUtf16 ? "utf16le" : "utf-8"));
}

/** `text` without the byte order mark a decoder left at its start. */
export function withoutByteOrderMark(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * The text Claude Code puts in the environment for a value of a settings `env` block: the
 * value's JavaScript text, so a list of one path is that path. Undefined when the key is absent
 * or the value has no text (an object whose own `toString` is not a function).
 */
export function settingsEnvText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return String(value);
  } catch {
    return undefined;
  }
}

/**
 * The project-local settings files Claude Code loads for a launch from `cwd`,
 * measured on Claude Code 2.1.325: `.claude/settings.local.json` at the
 * repository's MAIN checkout (for a linked worktree, the checkout that owns the
 * common Git directory, never the worktree itself), plus the legacy file in the
 * working directory. Outside Git only the working directory's file. Project
 * settings (`settings.json`) load from the working directory alone.
 */
export function localSettingsFiles(
  cwd: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): Array<[string, SettingsTier]> {
  const cwdFile = join(cwd, ".claude", "settings.local.json");
  const root = mainCheckoutRoot(cwd, readFile, pathKind);
  const rootFile = root === undefined ? undefined : join(root, ".claude", "settings.local.json");
  const files = rootFile && rootFile !== cwdFile ? [rootFile, cwdFile] : [cwdFile];
  return files.map((file) => [file, "local"]);
}

/**
 * The main checkout of the Git repository holding `cwd`, read from the files
 * alone (no `git` process): the first `.git` walking up from `cwd`. A `.git`
 * directory makes its parent the root. A `.git` file (`gitdir: <path>`, a
 * linked worktree) points at a Git directory whose `commondir` names the common
 * Git directory; the root is that directory's parent. A `.git` file with no
 * readable `commondir` keeps its own directory as the root, and so does one whose
 * `commondir` `pathKind` does not call a file: a named pipe is never read, since
 * a read with no writer blocks. No `.git` at all: undefined.
 */
export function mainCheckoutRoot(
  cwd: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    const entry = join(dir, ".git");
    const kind = pathKind(entry);
    if (kind === "dir") return dir;
    if (kind === "file") return linkedCheckoutRoot(dir, entry, readFile, pathKind);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The main checkout a `.git` FILE at `entry` (in `dir`) leads to through its Git
 * directory's `commondir`, else `dir` ({@link mainCheckoutRoot}).
 */
function linkedCheckoutRoot(
  dir: string,
  entry: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): string {
  const gitDir = gitDirOfFile(entry, readFile);
  if (gitDir === undefined) return dir;
  const commondir = join(gitDir, "commondir");
  if (pathKind(commondir) !== "file") return dir;
  let common: string;
  try {
    common = readFile(commondir).trim();
  } catch {
    return dir;
  }
  return common ? dirname(resolve(gitDir, common)) : dir;
}

/** The Git directory a `.git` file's `gitdir:` line names, resolved against the file's directory. */
function gitDirOfFile(entry: string, readFile: (path: string) => string): string | undefined {
  let text: string;
  try {
    text = readFile(entry);
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? resolve(dirname(entry), match[1]) : undefined;
}

/**
 * The path-kind reader on the real file system, symlinks followed. Only a regular
 * file is a "file": a named pipe, socket or device is undefined, as a missing
 * path is, since a synchronous read of a pipe with no writer blocks the whole
 * process. Claude Code skips such config files too.
 */
export function statPathKind(path: string): "dir" | "file" | undefined {
  try {
    const stat = statSync(path);
    if (stat.isDirectory()) return "dir";
    return stat.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

/** True for a `--settings` value given as inline JSON rather than a file path. */
export function isInlineSettings(source: string): boolean {
  return source.trimStart().startsWith("{");
}

/**
 * True for a `--settings` value that names something on disk. Any other value may be mistyped
 * inline JSON, and so may hold a secret.
 */
export function isExistingPath(source: string): boolean {
  return !isInlineSettings(source) && existsSync(source);
}

/**
 * True for a `--settings` value a refusal may name as a file, a missing one included. Mistyped
 * inline JSON (an opening brace lost) still holds a quote or a brace, so it is never named.
 */
export function mayNameFile(source: string): boolean {
  return isExistingPath(source) || !/["{}]/.test(source);
}
