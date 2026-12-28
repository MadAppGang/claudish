/**
 * What the last line of an hourly file says about the day's transcripts: a `harness-read` row
 * there means every record of the day in the known login items' transcripts was read. It lives
 * with the day's figures because the read interval beside them does not last: it starts again
 * after two days without a read, and an older claudish rewrites the cursor file without it.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { usageHourlyPath } from "../paths.js";
import { type HarnessReadRow, MAX_ROW_BYTES, parseLedgerRow } from "./ledger-row.js";

export interface HourlyMark {
  /** Changes whenever the file is replaced. */
  stamp: string;
  /** Every record of the day was read. */
  complete: boolean;
  /** The day's transcripts were read again after it was compacted. */
  reread: boolean;
}

/** The `harness-read` row that ends an hourly file's text, or null. */
function markRowOf(tail: string): HarnessReadRow | null {
  const line = tail.trimEnd().split("\n").at(-1) ?? "";
  const row = parseLedgerRow(line);
  return row?.kind === "harness-read" ? row : null;
}

const cache = new Map<string, HourlyMark>();

/**
 * The mark of `day`'s hourly file; null when there is no such file, or it cannot be read.
 * Reads at most one row's length, and only when the file changed.
 */
export function hourlyMark(day: string, env: NodeJS.ProcessEnv): HourlyMark | null {
  const path = usageHourlyPath(day, env);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    cache.delete(path);
    return null;
  }
  try {
    const { ino, size, mtimeMs } = fstatSync(fd);
    const stamp = `${ino}:${size}:${mtimeMs}`;
    const known = cache.get(path);
    if (known?.stamp === stamp) return known;
    const buffer = Buffer.alloc(Math.min(size, MAX_ROW_BYTES + 1));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const row = markRowOf(buffer.toString("utf8"));
    const mark = { stamp, complete: row !== null, reread: row?.reread === true };
    cache.set(path, mark);
    return mark;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
