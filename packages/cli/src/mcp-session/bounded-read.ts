/**
 * One bounded, non-blocking read of a config file Claude Code owns: `.claude.json`, a settings
 * file, `installed_plugins.json`, a plugin manifest.
 *
 * The file is opened with `O_RDONLY | O_NONBLOCK`, so a FIFO or a device put at that path
 * answers at once instead of holding the server until a writer appears; the descriptor (not the
 * path) is checked for a regular file, so nothing can be swapped in between the check and the
 * read; and at most `maxBytes + 1` bytes are read, so a file that grows while it is read is
 * refused at the cap rather than read whole.
 */

import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";

export type BoundedRead =
  | { text: string; mode: number }
  | "missing"
  | "not_file"
  | "oversize"
  | "unreadable";

const CHUNK = 64 * 1024;

/**
 * The text of the regular file at `path` (followed through symlinks) and its permission bits,
 * or why not: `missing` (no such path, or a parent is not a folder), `not_file` (a folder, FIFO,
 * socket or device), `oversize` (more than `maxBytes`), `unreadable` (any other failure).
 */
export function readBoundedText(path: string, maxBytes: number): BoundedRead {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "not_file";
    if (stat.size > maxBytes) return "oversize";
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const room = Math.min(CHUNK, maxBytes + 1 - total);
      const chunk = Buffer.allocUnsafe(room);
      const n = readSync(fd, chunk, 0, room, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return "oversize";
      parts.push(chunk.subarray(0, n));
    }
    return { text: Buffer.concat(parts, total).toString("utf-8"), mode: stat.mode & 0o777 };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // closed already
      }
    }
  }
}

/**
 * The JSON value of the file at `path`, read by {@link readBoundedText}; `unreadable` for text
 * that is not JSON.
 */
export function readBoundedJson(
  path: string,
  maxBytes: number
): { value: unknown } | Exclude<BoundedRead, { text: string }> {
  const read = readBoundedText(path, maxBytes);
  if (typeof read === "string") return read;
  try {
    return { value: JSON.parse(read.text) };
  } catch {
    return "unreadable";
  }
}
