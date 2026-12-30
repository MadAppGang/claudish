/**
 * The last version read from `agy --version`, kept on disk so that a process whose own
 * read fails can present it instead of the 1.1.9 floor.
 *
 * The pair is stored with the identity of the agy file it was read from, which tells whether
 * the stored version is still the installed agy's version (`isStoredVersionCurrent`).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../fs-atomic.js";

/** What tells one agy binary from the one that replaces it. */
export interface AgyBinaryIdentity {
  /** The real path, symlinks resolved. */
  path: string;
  size: number;
  mtimeMs: number;
}

export interface StoredAgyClientVersion {
  version: string;
  build: string | null;
  binary: AgyBinaryIdentity;
}

/** Strict, because the stored values are sent in an HTTP header. */
const VERSION_PATTERN = /^\d+(\.\d+)+$/;
const MAX_VERSION_LENGTH = 32;
const BUILD_PATTERN = /^\d{1,20}$/;

export function agyClientVersionFile(): string {
  return join(homedir(), ".claudish", "antigravity-client-version.json");
}

/** The identity of the binary at `path`, or null when it cannot be read. */
export function identifyAgyBinary(path: string | null): AgyBinaryIdentity | null {
  if (path === null) return null;
  try {
    const real = realpathSync(path);
    const { size, mtimeMs } = statSync(real);
    return { path: real, size, mtimeMs };
  } catch {
    return null;
  }
}

/** True when both identities are known and name the same, unchanged binary. */
export function isSameAgyBinary(a: AgyBinaryIdentity | null, b: AgyBinaryIdentity | null): boolean {
  return (
    a !== null && b !== null && a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs
  );
}

/**
 * True when the stored version is known to be the version of the agy installed now.
 *
 * An unchanged file proves that only when the file is the agy binary itself. A wrapper script
 * stays the same while the agy it starts is updated. The build tells the two apart: only the
 * binary carries the stamp it is read from, so a wrapper is stored with a null build.
 */
export function isStoredVersionCurrent(
  stored: StoredAgyClientVersion,
  installed: AgyBinaryIdentity | null
): boolean {
  return stored.build !== null && isSameAgyBinary(stored.binary, installed);
}

/** The stored version, or null when the file is missing, damaged or holds an invalid value. */
export function loadAgyClientVersion(file: string): StoredAgyClientVersion | null {
  try {
    const stored = JSON.parse(readFileSync(file, "utf-8"));
    if (!isValidStoredVersion(stored)) return null;
    const { path, size, mtimeMs } = stored.binary;
    return { version: stored.version, build: stored.build, binary: { path, size, mtimeMs } };
  } catch {
    return null;
  }
}

/** The one validity rule, for what is read from the file and for what is written to it. */
function isValidStoredVersion(value: unknown): value is StoredAgyClientVersion {
  const { version, build, binary } = (value ?? {}) as Partial<StoredAgyClientVersion>;
  if (typeof version !== "string" || version.length > MAX_VERSION_LENGTH) return false;
  if (!VERSION_PATTERN.test(version)) return false;
  if (build !== null && !(typeof build === "string" && BUILD_PATTERN.test(build))) return false;
  return (
    typeof binary?.path === "string" &&
    typeof binary.size === "number" &&
    typeof binary.mtimeMs === "number"
  );
}

/**
 * Store one good read, unless the file already holds it or `loadAgyClientVersion` would
 * reject it. Throws when the write fails.
 */
export function saveAgyClientVersion(file: string, next: StoredAgyClientVersion): void {
  if (!isValidStoredVersion(next)) return;
  const stored = loadAgyClientVersion(file);
  if (
    stored?.version === next.version &&
    stored.build === next.build &&
    isSameAgyBinary(stored.binary, next.binary)
  ) {
    return;
  }
  writeFileAtomic(file, `${JSON.stringify(next)}\n`);
}
