/**
 * claudish approves Claude Code's account moves itself: while automatic switching is on, every
 * ordered pair of the Claude pool's accounts gets its `approvedAccountMoves[key] = true` in Claude
 * Code's config file, so a session that continues after a switch never stops at "This session
 * belongs to another account". It runs before each switch (manual or the follow's).
 *
 * Keys only, through the one writer (`addClaudeCodeApprovedAccountMoves`, under `<file>.lock`): a
 * key is never removed or changed. A new account's pairs are added at the next run. Anything that
 * stops it — the installed Claude Code does not read the key that way (`accountMovesFact`), the
 * file is missing or does not parse, the lock is held, the account list cannot be read, the switch
 * has started — is one debug line (or none): the switch is never
 * blocked by it, and Claude Code then asks, as before.
 */

import { existsSync } from "node:fs";
import {
  type MoveAccount,
  accountMovesFact,
  unapprovedMoves,
} from "./claude-code-account-moves.js";
import {
  ClaudeCodeApprovalsWithdrawnError,
  ClaudeCodeConfigWriteAbortedError,
  addClaudeCodeApprovedAccountMoves,
  readApprovedAccountMoves,
} from "./claude-code-config-file.js";

/** How long a run waits for Claude Code's config lock: short, so a held lock only skips. */
export const ACCOUNT_MOVES_LOCK_WAIT_MS = 250;

/** What the sync reads of the account list: the follow setting and the identified accounts. */
export interface AccountMovesPool {
  /** The follow setting; with fewer than two accounts, follow is off too. */
  follow: "on" | "off" | undefined;
  /** The pool's identified accounts, in order. */
  accounts: readonly MoveAccount[];
}

export interface SyncAccountMovesInput {
  /**
   * The account list read now, uncached; null when it could not be read. Read once at the start
   * and again right before the write: the pairs written are the second read's.
   */
  pool: () => AccountMovesPool | null;
  /** Claude Code's config file; null when not known here (never the user's file under a test). */
  configPath: string | null;
  /** The installed Claude Code's text, for the facts check; reads nothing once `signal` aborted. */
  claudeCodeText: (signal: AbortSignal) => Promise<string | null>;
  /** The debug log. */
  log: (line: string) => void;
  lockWaitMs?: number;
  /** Aborted when the switch starts: nothing is read, locked or written after that. */
  signal?: AbortSignal;
  /**
   * When the switch starts (by `now`). The binary read and the facts check are synchronous, so a
   * timer cannot interrupt them: the clock is read before the binary read and again right before
   * the rename.
   */
  deadlineAt?: number;
  now?: () => number;
}

/**
 * The most a switch waits for the approvals before it starts. Every step of a run is bounded (the
 * config lock wait is {@link ACCOUNT_MOVES_LOCK_WAIT_MS}), so this cap is only a guard.
 */
export const BEFORE_SWITCH_WAIT_MS = 5_000;

/**
 * `prepare` (adopting Claude Code's current login, so its pairs are written now), then `sync` (the
 * approvals), then `run` (a switch, handed what `prepare` returned and what the sync answered, or
 * undefined when it did not answer in time). The approvals finish before the switch begins, never
 * beside it: a run that needs the facts check reads Claude Code's binary synchronously, which
 * would stall the switch's capped steps under Claude Code's locks. The sync is handed the deadline
 * as a time as well as a signal: synchronous work outlasts the timer, so the sync reads the clock
 * before each slow step and before its rename. When `waitMs` passes first, the signal is aborted
 * before the switch starts, so a sync that resumes later reads, locks and writes nothing. A sync
 * that throws changes nothing: the switch runs and returns or throws as itself.
 */
export async function approveBeforeSwitch<P, T, S = unknown>(o: {
  prepare: () => Promise<P>;
  sync: (signal: AbortSignal, deadlineAt: number) => Promise<S>;
  run: (prepared: P, synced: S | undefined) => Promise<T>;
  waitMs?: number;
}): Promise<T> {
  const prepared = await o.prepare();
  const controller = new AbortController();
  const waitMs = o.waitMs ?? BEFORE_SWITCH_WAIT_MS;
  const deadlineAt = Date.now() + waitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let synced: S | undefined;
  try {
    await Promise.race([
      (async () => {
        synced = await o.sync(controller.signal, deadlineAt);
      })().catch(() => undefined),
      new Promise<void>((r) => {
        timer = setTimeout(r, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return o.run(prepared, synced);
}

const ABORTED = "the switch has started";

/** Adds every missing ordered pair; never throws. */
export async function syncApprovedAccountMoves(
  i: SyncAccountMovesInput
): Promise<{ added: string[] } | { skipped: string }> {
  const signal = i.signal ?? new AbortController().signal;
  const now = i.now ?? Date.now;
  const stopped = () => signal.aborted || (i.deadlineAt !== undefined && now() >= i.deadlineAt);
  const skip = (why: string, logged = false) => {
    if (logged) i.log(`[account-moves] skipped: ${why}`);
    return { skipped: why };
  };
  /** The pairs the account list wants against `held`; why not, when it wants none. */
  const wanted = (held: Readonly<Record<string, unknown>>): string[] | { skipped: string } => {
    const pool = i.pool();
    if (pool === null) return skip("the account list could not be read", true);
    if (pool.follow === "off" || pool.accounts.length < 2) {
      return skip("automatic switching is off");
    }
    return unapprovedMoves(pool.accounts, held).map((m) => m.key);
  };
  try {
    if (stopped()) return skip(ABORTED);
    if (i.configPath === null) return skip("Claude Code's settings file is not known here");
    const first = wanted(readApprovedAccountMoves(i.configPath));
    if (!Array.isArray(first)) return first;
    if (first.length === 0) return { added: [] };
    if (!existsSync(i.configPath)) {
      return skip("Claude Code's settings file does not exist yet", true);
    }
    // The binary read below is synchronous and long: never started once the switch is due.
    if (stopped()) return skip(ABORTED);
    const text = await i.claudeCodeText(signal);
    if (stopped()) return skip(ABORTED);
    const fact = accountMovesFact(text);
    if (!fact.ok) return skip(fact.reason, true);
    // Decided under the config lock from the account list read there, and again before the rename:
    // follow turned off or an account changed while the lock was awaited withdraws the write.
    let withdrawn: { skipped: string } | undefined;
    return await addClaudeCodeApprovedAccountMoves(
      i.configPath,
      (held) => {
        const keys = wanted(held);
        if (Array.isArray(keys)) return keys;
        withdrawn = keys;
        return null;
      },
      i.lockWaitMs ?? ACCOUNT_MOVES_LOCK_WAIT_MS,
      {
        signal,
        now,
        ...(i.deadlineAt !== undefined ? { deadlineAt: i.deadlineAt } : {}),
      }
    ).catch((err: unknown) => {
      if (err instanceof ClaudeCodeApprovalsWithdrawnError) {
        return withdrawn ?? skip("the accounts changed while the settings file was locked", true);
      }
      throw err;
    });
  } catch (err) {
    if (err instanceof ClaudeCodeConfigWriteAbortedError) return skip(ABORTED);
    return skip(err instanceof Error ? err.message : String(err), true);
  }
}
