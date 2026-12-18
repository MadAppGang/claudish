/**
 * What Claude Code's `.credentials.json` holds. Claude Code keeps its MCP server
 * logins in that file too, so the file existing does not mean it holds a Claude
 * login: only the `claudeAiOauth` key does.
 *
 * The answer names a state and nothing else: no text of the file, and no parse
 * error (which can quote it), is logged or returned.
 */

import {
  type Stats,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { CLAUDE_CODE_OAUTH_ITEM_KEY } from "./claude-code-facts.js";

/**
 * What `.credentials.json` at `file` is proven to hold:
 *
 * - `absent`: there is no such file (`ENOENT`, no other error);
 * - `none`: a JSON object without the Claude login key;
 * - `login`: a JSON object with that key, whatever its value;
 * - `unreadable`: anything else, so nothing is proven.
 */
export type ClaudeFileLogin = "absent" | "none" | "login" | "unreadable";

/** Reads `file` once and says what it holds. Never throws, never follows a symlink. */
export function claudeFileLogin(file: string): ClaudeFileLogin {
  try {
    const parsed: unknown = JSON.parse(readUnchanged(file));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "unreadable";
    return Object.hasOwn(parsed, CLAUDE_CODE_OAUTH_ITEM_KEY) ? "login" : "none";
  } catch (err) {
    return err instanceof FileAbsentError ? "absent" : "unreadable";
  }
}

class FileAbsentError extends Error {}

/**
 * The text of a regular file, as strict UTF-8 with no byte order mark accepted.
 * Throws when the file is anything else or changed during the read: a write in
 * place can leave a mix of old and new bytes that still parses.
 */
function readUnchanged(file: string): string {
  const before = lstatIfPresent(file);
  if (!before.isFile()) throw new Error("not a regular file");
  // O_NONBLOCK: a FIFO put at the path after the check above must not hang the open.
  const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("not a regular file");
    const bytes = readFileSync(fd);
    for (const stat of [opened, fstatSync(fd), lstatSync(file)]) {
      if (
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.size !== before.size ||
        stat.mtimeMs !== before.mtimeMs ||
        stat.ctimeMs !== before.ctimeMs
      ) {
        throw new Error("changed while it was read");
      }
    }
    // `ignoreBOM` keeps a byte order mark in the text, where JSON.parse refuses it.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

function lstatIfPresent(file: string): Stats {
  try {
    return lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FileAbsentError();
    throw err;
  }
}
