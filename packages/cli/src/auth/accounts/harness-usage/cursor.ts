/**
 * The transcript feeder's cursor file, `usage/harness-cursor.json`: how far each
 * transcript was read, and over which time every record of a login item was read.
 *
 * - `files`: one entry per transcript, keyed by a hash of its path. The entry
 *   names its login item, so a run over some roots knows which entries are not its
 *   own. The device number is stored and never compared: a restart of the Mac can
 *   change it for every file at once.
 * - `read`: per login item, the time from `from` to `to` in which every record of
 *   its transcripts was read and handed to the ledger. Absent: nothing is known to
 *   be read.
 * - `skipped`: per login item, the end of the newest day the ledger did not take a
 *   record of, compacted or with a full raw file, while the interval is not past it
 *   yet: a run did not finish, or the day still runs. A finished run then moves
 *   `from` past it; until then no day before it was read in full (`readIn`).
 *
 * An entry that is malformed is ignored, never fatal. The file holds no path text.
 */

import { readFileSync } from "node:fs";
import { ITEM_KEY_PATTERN } from "../ledger/ledger-row.js";
import { harnessCursorPath } from "../paths.js";

export interface CursorEntry {
  dev: number;
  ino: number;
  size: number;
  offset: number;
  /** The login item of the transcript's root; absent in an entry of an older file. */
  item?: string;
}

/** The time in which every record of one login item's transcripts was read, epoch ms. */
export interface ReadInterval {
  from: number;
  to: number;
}

export interface CursorFile {
  version: 1;
  files: Record<string, CursorEntry>;
  read: Record<string, ReadInterval>;
  skipped: Record<string, number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function entryOf(value: unknown): CursorEntry | null {
  if (!isRecord(value)) return null;
  const { dev, ino, size, offset, item } = value;
  if (![dev, ino, size, offset].every(isFiniteNumber)) return null;
  return {
    dev: dev as number,
    ino: ino as number,
    size: size as number,
    offset: offset as number,
    ...(typeof item === "string" && ITEM_KEY_PATTERN.test(item) ? { item } : {}),
  };
}

/** The entries of a `Record<item, T>` whose key is an item and whose value `pick` accepts. */
function byItem<T>(value: unknown, pick: (v: unknown) => T | null): Record<string, T> {
  const out: Record<string, T> = {};
  if (!isRecord(value)) return out;
  for (const [item, v] of Object.entries(value)) {
    const picked = ITEM_KEY_PATTERN.test(item) ? pick(v) : null;
    if (picked !== null) out[item] = picked;
  }
  return out;
}

/** The cursor in `text`; an empty one for anything that is not a version 1 cursor. */
export function parseCursor(text: string): CursorFile {
  const out: CursorFile = { version: 1, files: {}, read: {}, skipped: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.files)) return out;
  for (const [key, value] of Object.entries(raw.files)) {
    const entry = /^[0-9a-f]{16}$/.test(key) ? entryOf(value) : null;
    if (entry) out.files[key] = entry;
  }
  out.read = byItem(raw.read, (v) =>
    isRecord(v) && isFiniteNumber(v.from) && isFiniteNumber(v.to) && v.from <= v.to
      ? { from: v.from, to: v.to }
      : null
  );
  out.skipped = byItem(raw.skipped, (v) => (isFiniteNumber(v) ? v : null));
  return out;
}

/** The file's text; `read` and `skipped` are left out while empty. */
export function cursorText(cursor: CursorFile): string {
  const { version, files, read, skipped } = cursor;
  return JSON.stringify({
    version,
    files,
    ...(Object.keys(read).length > 0 ? { read } : {}),
    ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
  });
}

/**
 * The cursor file as it is now; null when there is none. One that cannot be read says nothing
 * was read. Synchronous. Never throws.
 */
export function readCursorFile(env: NodeJS.ProcessEnv): CursorFile | null {
  try {
    return parseCursor(readFileSync(harnessCursorPath(env), "utf8"));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? null : parseCursor("");
  }
}

/**
 * Per login item, the time in which every record of its transcripts was read.
 * Synchronous; {} when the cursor file is absent or unreadable. Never throws.
 */
export function readIntervals(env: NodeJS.ProcessEnv): Record<string, ReadInterval> {
  return readCursorFile(env)?.read ?? {};
}
