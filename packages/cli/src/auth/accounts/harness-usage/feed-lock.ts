/**
 * The lock the transcript feeder and the repeated read of a closed day take, one run at a time,
 * and the limits of one run. A lock nobody releases goes stale and is taken over.
 */

import { log } from "../../../logger.js";
import { FileLockUnavailableError, type LockHandle, acquireFileLock } from "../file-lock.js";
import { harnessFeedLockPath } from "../paths.js";

export const HARNESS_BUDGET_BYTES = 268_435_456;
export const HARNESS_BUDGET_MS = 2_000;
/** Bytes read between two turns given to the event loop. */
export const HARNESS_YIELD_BYTES = 4 * 1024 * 1024;

const LOCK_WAIT_MS = 200;
const LOCK_STALE_MS = 60_000;

/** The lock; `"busy"` while another run holds it; null when it cannot be taken at all. Never throws. */
export async function takeFeedLock(env: NodeJS.ProcessEnv): Promise<LockHandle | "busy" | null> {
  try {
    return await acquireFileLock(harnessFeedLockPath(env), {
      timeoutMs: LOCK_WAIT_MS,
      pollMs: 25,
      staleMs: LOCK_STALE_MS,
      heartbeatMs: 0,
    });
  } catch (err) {
    if (err instanceof FileLockUnavailableError) return err.reason === "timeout" ? "busy" : null;
    log("[harness-usage] the feed lock could not be taken");
    return null;
  }
}

export function releaseFeedLock(handle: LockHandle): void {
  try {
    handle.release();
  } catch {
    // A lock left behind goes stale and is taken over.
  }
}
