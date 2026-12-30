/**
 * The mark of a pane claudish opened in herdr, which has no pane options: one owner-only JSON file
 * per pane, `<root>/herdr-panes/<hash of the herdr socket path>/<pane id>.json`. The server that
 * opened the pane removes its file; the next server to start removes the file of a server that died.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ensurePrivateSubdir } from "../pane/pane-launch.js";
import { pidMayBeAlive } from "../pane/process-identity.js";

const DIR = "herdr-panes";

export interface HerdrPaneRecord {
  version: 1;
  pane_id: string;
  terminal_id: string;
  owner_pane_id: string;
  session: string;
  server_pid: number;
  created_at: string;
}

export function herdrRecordPath(root: string, socketPath: string, paneId: string): string {
  const server = createHash("sha256").update(socketPath).digest("hex").slice(0, 12);
  return join(root, DIR, server, `${paneId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

/** A whole file or none: written beside its place, then renamed over it. */
export function writeHerdrRecord(root: string, path: string, record: HerdrPaneRecord): void {
  const tmp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const place = (): void => {
    const parent = ensurePrivateSubdir(root, DIR);
    ensurePrivateSubdir(parent, dirname(path).slice(parent.length + 1));
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  };
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    place();
  } catch (e) {
    rmSync(tmp, { force: true });
    // another server removed the folder it had just emptied
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    place();
  }
}

/** Removes the file, and its folders once they are empty. */
export function removeHerdrRecord(path: string): void {
  rmSync(path, { force: true });
  removeEmpty(dirname(path));
}

function removeEmpty(serverDir: string): void {
  for (const dir of [serverDir, dirname(serverDir)]) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Removes the records of servers that no longer run. A file that is not a record is left alone. */
export function sweepHerdrRecords(root: string): void {
  for (const server of list(join(root, DIR))) {
    const dir = join(root, DIR, server);
    for (const name of list(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        const pid = (JSON.parse(readFileSync(path, "utf8")) as Partial<HerdrPaneRecord>).server_pid;
        if (typeof pid === "number" && !pidMayBeAlive(pid)) removeHerdrRecord(path);
      } catch {
        // unreadable: nothing says whose it is
      }
    }
  }
}
