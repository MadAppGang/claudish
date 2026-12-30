/**
 * The Antigravity client version claudish presents, as captured from the
 * installed `agy` CLI.
 *
 * The Antigravity backend gates BOTH discovery and generation on the version in
 * the User-Agent (`antigravity/cli/<version>`). Measured 2026-10-14, same
 * token, project and host, only the version varying: at 1.1.9
 * `fetchAvailableModels` omits `gemini-4-argon-*` and
 * `gemini-3.8-flash-{high,medium,low}`, and generating with
 * `gemini-4-argon-low` answers 404; at 1.3.5 they are listed and generation
 * answers 200. agy auto-updates, so the only version that cannot drift is the
 * one read from agy itself — `antigravity-token.ts` reads it once per auth
 * session (once per access token) and records it here; `antigravity-user.ts`
 * reads it when it builds the User-Agent and when it decides whether its
 * served-models cache is still valid.
 *
 * A leaf module with no imports, so the writer and the reader depend on it
 * rather than on each other.
 */

/** Presented when no version is known: a floor, not a pinned target. */
export const AGY_FALLBACK_CLIENT_VERSION = "1.1.9";

/** The version in use, and the access token the last read was made for. */
let version: string | null = null;
/**
 * False while the version in use came from the store and is not known to be the
 * installed agy's, which may be newer.
 */
let confirmed = true;
let readForToken: string | null = null;
/**
 * The build changelist of the agy the version was read from (`cl=<number>` in
 * agy's User-Agent), or null when it could not be read. It belongs to one
 * version: a read that changes the version replaces it, null included.
 */
let build: string | null = null;

/** The version read from `agy --version`, now or by an earlier process; null when none is known. */
export function getAgyClientVersion(): string | null {
  return version;
}

/** The build changelist of the agy whose version is in use, or null when unknown. */
export function getAgyClientBuild(): string | null {
  return build;
}

/** True when the version in use is known to be the installed agy's. */
export function isAgyClientVersionConfirmed(): boolean {
  return version !== null && confirmed;
}

/** True when a read was already made for this access token (successful or not). */
export function agyClientVersionReadFor(accessToken: string): boolean {
  return readForToken === accessToken;
}

/**
 * Record one read for one access token. A failed read (`null`) keeps the
 * previous good version — a transient agy failure must not demote a session
 * from the version agy last reported to the fallback floor — but still marks
 * the token as read, so the failure is not retried on every request.
 *
 * `readBuild` is the build changelist read from the same agy. It is taken with
 * every successful version read, so the pair always describes one binary.
 *
 * Returns true when the version in use changed.
 */
export function recordAgyClientVersionRead(
  read: string | null,
  accessToken: string,
  readBuild: string | null = null
): boolean {
  readForToken = accessToken;
  if (read === null) return false;
  build = readBuild;
  confirmed = true;
  if (read === version) return false;
  version = read;
  return true;
}

/**
 * Use the version and build an earlier process read. `isCurrent` says whether
 * they are known to be the installed agy's.
 */
export function useStoredAgyClientVersion(
  stored: { version: string; build: string | null },
  isCurrent: boolean
): void {
  version = stored.version;
  build = stored.build;
  confirmed = isCurrent;
}

/** Test seam: forget the captured version and the token it was read for. */
export function _resetAgyClientVersion(): void {
  version = null;
  readForToken = null;
  build = null;
  confirmed = true;
}
