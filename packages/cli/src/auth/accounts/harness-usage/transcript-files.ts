/**
 * The transcripts of Claude Code config directories on disk: which files there are, and their
 * complete lines. Used by the feeder (what is new) and by the repeated read of a closed day.
 *
 * Only `*.jsonl` under a root (`<configDir>/projects`), recursively, `subagents/` included and
 * `tool-results/` excluded, never a symlink. Nothing here writes.
 */

import type { Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fnvHex } from "../allowance/prng.js";
import type { CursorFile } from "./cursor.js";
import { HARNESS_LINE_MAX } from "./transcript-record.js";

const CHUNK_BYTES = 4 * 1024 * 1024;
/** Folders and transcripts looked at together; the rest of the process needs file reads too. */
const LIST_CONCURRENCY = 16;
const NEWLINE = 0x0a;
const MARK_ASSISTANT = '"type":"assistant"';
const MARK_USAGE = '"usage":{';

export interface HarnessRoot {
  /** `<configDir>/projects`. */
  dir: string;
  /** The ledger key of the login item this directory's Claude Code uses (`itemKeyOf`). */
  item: string;
}

/** What a transcript's cursor is compared with. */
export interface FileFacts {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface Transcript extends FileFacts {
  path: string;
  /** The transcript's cursor key. */
  key: string;
  item: string;
}

/** The cursor key of a path: two FNV hashes, so the file holds no path text. */
function cursorKey(path: string): string {
  return `${fnvHex(path)}${fnvHex(`\u0000${path}`)}`;
}

/** Is `err` a file or directory that is not there? It holds no record to read. */
export function isGone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function factsOf(stat: FileFacts): FileFacts {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

/** Can `line` be an assistant record with usage? A cheap check before it is parsed. */
export function mayHoldUsage(line: string): boolean {
  return line.includes(MARK_ASSISTANT) && line.includes(MARK_USAGE);
}

export const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Every transcript under `roots`, newest first, the items with a folder or file that is there and
 * could not be read, and those whose root is not there at all: an empty folder, unless transcripts
 * of it are known ({@link addGoneRoots}). Never throws.
 */
export async function listTranscripts(
  roots: HarnessRoot[]
): Promise<{ files: Transcript[]; unreadable: Set<string>; gone: Set<string> }> {
  const files: Transcript[] = [];
  const unreadable = new Set<string>();
  const gone = new Set<string>();
  interface Entry {
    path: string;
    item: string;
    /** Folders below the root; null for a transcript. */
    depth: number | null;
  }
  const queue: Entry[] = roots.map(({ dir, item }) => ({ path: dir, item, depth: 0 }));
  const visit = async ({ path, item, depth }: Entry): Promise<void> => {
    try {
      if (depth === null) {
        const stat = await lstat(path);
        if (stat.isFile()) files.push({ path, item, key: cursorKey(path), ...factsOf(stat) });
        return;
      }
      const entries: Dirent[] = await readdir(path, { withFileTypes: true });
      for (const entry of entries) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "tool-results" && depth < 8) {
            queue.push({ path: child, item, depth: depth + 1 });
          }
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          queue.push({ path: child, item, depth: null });
        }
      }
    } catch (err) {
      if (!isGone(err)) unreadable.add(item);
      else if (depth === 0) gone.add(item);
    }
  };
  await new Promise<void>((resolve) => {
    let active = 0;
    const next = () => {
      while (active < LIST_CONCURRENCY) {
        const entry = queue.pop();
        if (!entry) break;
        active++;
        void visit(entry).then(() => {
          active--;
          next();
        });
      }
      if (active === 0) resolve();
    };
    next();
  });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files, unreadable, gone };
}

/** Add to `unreadable` the items whose root is `gone` while `cursor` names a transcript of them. */
export function addGoneRoots(
  unreadable: Set<string>,
  gone: ReadonlySet<string>,
  cursor: Pick<CursorFile, "files"> | null
): void {
  for (const { item } of Object.values(cursor?.files ?? {})) {
    if (item !== undefined && gone.has(item)) unreadable.add(item);
  }
}

/**
 * Read `path` from `start` towards `size`, complete lines only, handing each to
 * `onLine`; `"stop"` leaves the offset before that line. A line longer than
 * `HARNESS_LINE_MAX` bytes is counted with `overLong` and skipped to its
 * newline. A last line with no newline yet is left for the next run. No read
 * asks for more than the budget left; a line the budget cuts is left whole for
 * the next run, which starts at that line. Returns
 * where the next run starts, and whether a budget stopped the read or the file
 * could not be read.
 */
export async function readLines(
  path: string,
  start: number,
  size: number,
  h: {
    /** Bytes the run may still read; a read never asks for more. */
    budgetLeft: () => number;
    onBytes: (n: number) => Promise<void>;
    onLine: (line: string) => "next" | "stop";
    overLong: () => void;
    overBudget: () => boolean;
  }
): Promise<{ offset: number; budget: boolean; failed: boolean }> {
  let fd: Awaited<ReturnType<typeof open>> | undefined;
  let offset = start;
  let skipping = false;
  try {
    fd = await open(path, "r");
    while (offset < size) {
      if (h.overBudget()) return { offset, budget: true, failed: false };
      const unbounded = Math.min(CHUNK_BYTES, size - offset);
      const want = Math.min(unbounded, h.budgetLeft());
      /** The budget, not the chunk size or the file's end, cut this read short. */
      const cut = want < unbounded;
      const buf = Buffer.alloc(want);
      const { bytesRead } = await fd.read(buf, 0, want, offset);
      if (bytesRead <= 0) return { offset, budget: false, failed: true };
      await h.onBytes(bytesRead);
      const chunk = buf.subarray(0, bytesRead);
      let pos = 0;
      for (let nl = chunk.indexOf(NEWLINE, pos); nl >= 0; nl = chunk.indexOf(NEWLINE, pos)) {
        if (skipping) skipping = false;
        else if (nl - pos > HARNESS_LINE_MAX) h.overLong();
        else if (h.onLine(chunk.toString("utf8", pos, nl)) === "stop") {
          return { offset: offset + pos, budget: false, failed: false };
        }
        pos = nl + 1;
      }
      const rest = bytesRead - pos;
      if (rest === 0) {
        offset += pos;
        continue;
      }
      if (cut && !skipping && rest <= HARNESS_LINE_MAX) {
        // A line the budget cut: the next run reads it whole from its start.
        return { offset: offset + pos, budget: true, failed: false };
      }
      if (skipping || rest > HARNESS_LINE_MAX) {
        // An over-long line: its bytes so far are dropped, the rest up to its newline next.
        if (!skipping) h.overLong();
        skipping = true;
        offset += bytesRead;
        continue;
      }
      offset += pos;
      // The file's last line, still being written: read it whole on a later run.
      if (offset + rest >= size) break;
    }
  } catch (err) {
    // Keep what was consumed. A transcript that is gone holds nothing left to read.
    return { offset, budget: false, failed: !isGone(err) };
  } finally {
    await fd?.close().catch(() => {});
  }
  return { offset, budget: false, failed: false };
}
