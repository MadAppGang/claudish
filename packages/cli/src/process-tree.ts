/**
 * Killing a spawned `claudish` means killing a TREE, not a process.
 *
 * The shape, on every spawn site in this repo:
 *
 *   orchestrator / session manager
 *    └─ node bin/claudish.cjs        ← the pid we hold
 *        └─ bun dist/index.js        ← the real CLI, owns the proxy
 *            └─ claude               ← Claude Code
 *                └─ bash, MCP servers, …
 *
 * `stdio: "inherit"` passes fd 0/1/2 all the way down, so the DEEPEST process
 * holds the write end of the pipe our caller reads. Signalling only the pid we
 * hold therefore kills the launcher and orphans everything that matters: it
 * keeps running, keeps billing, and keeps writing into our pipe.
 *
 * Measured 2026-08-15 against this exact topology:
 *
 *   SIGTERM to pid    → launcher dies, child leaks 330 B AFTER the kill
 *   SIGKILL to pid    → identical — 330 B still leaks
 *   SIGTERM to GROUP  → clean, 0 B
 *
 * SIGKILL not helping is the tell: this was never a stubborn process ignoring
 * signals, it was signalling the wrong process. In a real `team` run it cost a
 * model that was declared TIMEOUT with 0 B and then wrote a complete 40,699 B
 * answer into the response file 375 s later, where the judging phase scored it
 * as an empty submission.
 *
 * bin/claudish.cjs now forwards catchable signals, which fixes the common case
 * on its own. The group kill is still required, because nothing running inside
 * the launcher can forward a SIGKILL aimed at the launcher.
 */

import type { ChildProcess } from "node:child_process";
import {
  type GroupMember,
  type PsRow,
  readLstartAsync,
  readTreeTableAsync,
} from "./pane/process-identity.js";

/**
 * Whether to spawn children `detached` (own process group) and signal the group.
 *
 * Windows has no POSIX process groups and `process.kill(-pid)` is not
 * meaningful there, so it keeps the direct-pid behaviour it always had.
 */
export const KILL_PROCESS_GROUP = process.platform !== "win32";

/**
 * Send a signal to a child AND everything it spawned.
 *
 * Never throws — ESRCH just means the target is already gone, which is the
 * outcome we wanted.
 *
 * The group is only signalled when the child was spawned with
 * `detached: KILL_PROCESS_GROUP`. Sending `-pid` for a NON-detached child would
 * address our own process group, i.e. signal the orchestrator itself, so the
 * two must always be changed together.
 *
 * The pid itself is signalled whenever the child has not exited. `proc.killed`
 * is no guard: Node sets it once ANY signal was delivered, so gating on it
 * would drop the SIGKILL that follows a SIGTERM the child ignored — and for a
 * non-detached child, or on Windows, nothing else would deliver it.
 */
export function signalProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (KILL_PROCESS_GROUP && proc.pid) {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      // Group already gone.
    }
  }
  try {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
  } catch {
    // Already dead.
  }
}

/** Resolves when the child has exited, or after `ms` — whichever comes first. */
export function waitForExit(proc: ChildProcess, ms: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      proc.off("exit", onExit);
      resolve(value);
    };
    const onExit = () => done(true);
    proc.once("exit", onExit);
    const t = setTimeout(() => done(false), ms);
    t.unref?.();
  });
}

/**
 * Every process below `rootPid` in `table`, nearest first. Excludes `rootPid`, init and
 * this process, and stops at a repeated pid, so a table read mid-change cannot loop.
 */
export function descendantsOf(
  table: ReadonlyArray<Pick<PsRow, "pid" | "ppid" | "lstart">>,
  rootPid: number
): GroupMember[] {
  const childrenOf = new Map<number, Pick<PsRow, "pid" | "lstart">[]>();
  for (const { pid, ppid, lstart } of table) {
    const siblings = childrenOf.get(ppid);
    if (siblings) siblings.push({ pid, lstart });
    else childrenOf.set(ppid, [{ pid, lstart }]);
  }
  const seen = new Set<number>([rootPid, process.pid]);
  const out: GroupMember[] = [];
  const queue = [rootPid];
  for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
    for (const child of childrenOf.get(parent) ?? []) {
      if (child.pid <= 1 || seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** How long a watched process gets to exit before its descendants cost a `ps`. */
const DESCENDANT_FIRST_READ_MS = 250;

/** The pause between two reads of a watch. */
const DESCENDANT_READ_PAUSE_MS = 500;

/** The descendants of one process, read again and again until it is time to kill them. */
export interface DescendantWatch {
  /**
   * The descendants as fresh as `budgetMs` allows, and the end of the watch. A read started
   * now answers if it finishes in time; otherwise the newest one that did finish does. Empty
   * when none did, so a failed or hung `ps` costs the descendants and never the kill that
   * follows. Settles at once when the watch is stopped.
   */
  latest(budgetMs: number): Promise<GroupMember[]>;
  /** Ends the watch and cancels its running `ps`. */
  stop(): void;
}

/**
 * Watches the descendants of `rootPid`, for a kill that cannot be aimed at a process group:
 * a child that is not detached shares its parent's group, and the tree has to be read
 * before the kill, because a dead parent's children reparent to init.
 *
 * One read of the process table can take longer than the kill may wait, so the reads run
 * while the process is still being given time to exit, one at a time.
 */
export function watchDescendants(rootPid: number): DescendantWatch {
  const cancel = new AbortController();
  let newest: { read: number; members: GroupMember[] } = { read: 0, members: [] };
  let reads = 0;
  let running: Promise<boolean> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshing = true;

  /** Whether the table was read. A read that started later wins, whichever ends first. */
  const read = async (): Promise<boolean> => {
    const started = ++reads;
    const table = await readTreeTableAsync(cancel.signal);
    if (!table) return false;
    if (started > newest.read) newest = { read: started, members: descendantsOf(table, rootPid) };
    return true;
  };
  const scheduleRead = (delayMs: number): void => {
    timer = setTimeout(async () => {
      running = read();
      await running;
      if (refreshing) scheduleRead(DESCENDANT_READ_PAUSE_MS);
    }, delayMs);
    timer.unref?.();
  };
  const stopRefreshing = (): void => {
    refreshing = false;
    clearTimeout(timer);
  };
  const stop = (): void => {
    stopRefreshing();
    cancel.abort();
  };

  scheduleRead(DESCENDANT_FIRST_READ_MS);
  return {
    async latest(budgetMs) {
      stopRefreshing();
      const earlier = running;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        // A failed read leaves the one still running from before as the freshest to hope for.
        read().then((ok) => ok || earlier),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, budgetMs);
        }),
      ]);
      clearTimeout(deadline);
      stop();
      return newest.members;
    },
    stop,
  };
}

/** How many descendants are identified at once: each costs a `ps`, and its spawn blocks. */
const IDENTITY_CHECKS_AT_ONCE = 4;

/**
 * SIGKILLs each of the `members` that a fresh `ps` shows is still the same process, as soon
 * as it does, and returns how many. A pid can be reused once its process exits, and
 * reparenting changes neither pid nor start time, so the match survives the parent's death.
 * A member not identified within `budgetMs` is not signalled: a wrong kill is worse than a
 * missed one. `members` nearest first are killed nearest first when the budget runs out.
 */
export async function killStillLiveMembers(
  members: readonly GroupMember[],
  budgetMs: number
): Promise<number> {
  const deadline = Date.now() + budgetMs;
  const pending = members.values();
  let killed = 0;
  const checkPending = async (): Promise<void> => {
    for (const { pid, lstart } of pending) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return;
      if ((await readLstartAsync(pid, remainingMs)) !== lstart) continue;
      try {
        process.kill(pid, "SIGKILL");
        killed += 1;
      } catch {
        // Already gone, or not this user's to signal.
      }
    }
  };
  const checks: Promise<void>[] = [];
  for (let i = 0; i < Math.min(IDENTITY_CHECKS_AT_ONCE, members.length); i++) {
    checks.push(checkPending());
    // A turn of the event loop between spawns lets a check that has answered signal its pid.
    await new Promise((resolve) => setImmediate(resolve));
  }
  await Promise.all(checks);
  return killed;
}

/** Default pause between SIGTERM and the SIGKILL that follows it. */
export const TERMINATE_GRACE_MS = 5_000;

/**
 * Stop a child and everything it started: SIGTERM to the tree, then SIGKILL to
 * the tree if it is still alive after `graceMs`.
 *
 * Returns whether the child was observed to exit. `false` means something
 * survived SIGKILL — worth reporting rather than assuming the kill worked.
 */
export async function terminateChildTree(
  proc: ChildProcess,
  graceMs: number = TERMINATE_GRACE_MS
): Promise<boolean> {
  signalProcessTree(proc, "SIGTERM");
  if (await waitForExit(proc, graceMs)) return true;

  signalProcessTree(proc, "SIGKILL");
  return waitForExit(proc, graceMs);
}
