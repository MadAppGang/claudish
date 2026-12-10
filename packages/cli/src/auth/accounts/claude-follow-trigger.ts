/**
 * Automatic follow, the proxy's side: when to start the follow child, the
 * in-process gates that keep it to one at a time, and the follow window.
 *
 * The proxy never writes Claude Code's item and never waits for the child: a
 * request that triggers a follow is answered as it would be without one. The
 * child, `claudish switch claude --id <T> --if-exhausted <H> --item <key>`,
 * checks everything again and takes the claim (`claude-follow.ts`).
 *
 * The follow window runs from the claim to 60 s after the switch committed.
 * Inside it, Claude Code's sessions still send H's bearer until they adopt
 * T's login: such a request is forwarded as it came, never signed with T's
 * stored token, and H's quota rejection is answered with claudish's transient
 * 429, which Claude Code retries.
 */

import { type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { log } from "../../logger.js";
import { resolveSelfSpawn } from "../../spawn-claudish.js";
import type { ItemBinding } from "../claude-code-facts.js";
import { followEnabled } from "./follow-setting.js";
import { pickHolds } from "./manual-pick.js";
import { claudishHome } from "./paths.js";
import { isUsageOverThreshold, liveWindows, poolSwitchAtFor, ranksAhead } from "./policy.js";
import type { FollowState } from "./state-store.js";
import { DEFAULT_SWITCH_AT, type UsageSnapshot } from "./types.js";

/** A claim this old may be replaced, whoever made it; the window ends with it. */
export const FOLLOW_CLAIM_MS = 60_000;
/** At most one follow in this long, in every process. */
export const FOLLOW_SPACING_MS = 60_000;
/** The window stays open this long after the switch committed. */
export const FOLLOW_WINDOW_AFTER_MS = 60_000;
/** After a refused follow, this process waits this long, doubling up to the cap. */
export const FOLLOW_REFUSED_BACKOFF_MS = 10 * 60_000;
export const FOLLOW_REFUSED_BACKOFF_CAP_MS = 2 * 3_600_000;
/** A child that has not exited by then is treated as an unknown outcome. */
export const FOLLOW_CHILD_WAIT_MS = 120_000;

/** The `--item` value naming one Claude Code login item: a hash of its binding. */
export function itemBindingKey(binding: ItemBinding): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding.backend,
        binding.service,
        binding.keychainAccount,
        binding.configDir,
        binding.keychainFile ?? "",
      ])
    )
    .digest("hex")
    .slice(0, 16);
}

export { followEnabled };

// ---------------------------------------------------------------------------
// When to start a child: pure
// ---------------------------------------------------------------------------

/** What says whether H, the account Claude Code holds, is spent. */
export interface SpentFacts {
  exhaustedUntil?: number;
  usage?: UsageSnapshot | null;
  /** H's own maximum per window slot, a fraction in (0, 1]. */
  maxUsageByWindow?: Record<string, number>;
}

/** The pool's switch thresholds as configured: only the values the user set. */
export interface Thresholds {
  switchAt?: number;
  switchAtByWindow?: Record<string, number>;
}

/** Why H is spent, and the window that says so when one does. */
export interface SpentCause {
  why: "limit" | "maximum" | "threshold";
  window?: "session" | "week";
}

function spentWindowName(slot: string): SpentCause["window"] {
  if (slot === "5h") return "session";
  if (slot === "7d") return "week";
  return undefined;
}

/**
 * {@link heldSpent} with the window, first match wins: exhausted
 * (`exhaustedUntil` ahead) is a limit with no window; a live window at or past
 * its own maximum is a maximum; a live window at 100% with no own value is a
 * limit, unless a pool value below 100% is set for it; a live window at or
 * past the pool's value (`switchAtByWindow`, else `switchAt`) is a threshold.
 * These are the thresholds `thresholdFor` applies, so H is spent exactly where
 * selection calls it over threshold. With no value set anywhere, the default
 * is 100%, which reads as a limit.
 */
export function heldSpentCause(h: SpentFacts & Thresholds, now: number): SpentCause | null {
  if (h.exhaustedUntil !== undefined && h.exhaustedUntil > now) return { why: "limit" };
  const windows = liveWindows(h.usage ?? null, now);
  const own = h.maxUsageByWindow ?? {};
  // Whether a window is spent is the rule's (`isUsageOverThreshold`, through `thresholdFor`); with
  // nothing set, the Claude default (99 %) is the pool's value. What follows only names why.
  const rule = {
    switchAt: h.switchAt ?? DEFAULT_SWITCH_AT,
    ...(h.switchAtByWindow ? { switchAtByWindow: h.switchAtByWindow } : {}),
  };
  const spent = windows.filter((w) =>
    isUsageOverThreshold({ observedAt: now, windows: [w] }, now, {
      ...rule,
      ...(own[w.slot] !== undefined ? { maxUsageByWindow: { [w.slot]: own[w.slot]! } } : {}),
    })
  );
  if (spent.length === 0) return null;
  const cause = (why: SpentCause["why"], slot: string): SpentCause => {
    const window = spentWindowName(slot);
    return window ? { why, window } : { why };
  };
  // Its own maximum first; then a window at 100 % with no pool value under 100 % is its limit;
  // else the pool's value.
  const atMaximum = spent.find((w) => own[w.slot] !== undefined);
  if (atMaximum) return cause("maximum", atMaximum.slot);
  const full = spent.find((w) => {
    const value = poolSwitchAtFor(w.slot, h);
    return w.usedFraction >= 1 && (value === undefined || value >= 1);
  });
  if (full) return cause("limit", full.slot);
  return cause("threshold", spent[0]!.slot);
}

/** H is spent: exhausted, or a live window at or past its switch-at ({@link heldSpentCause}). */
export function heldSpent(h: SpentFacts & Thresholds, now: number): SpentCause["why"] | null {
  return heldSpentCause(h, now)?.why ?? null;
}

export interface FollowTriggerFacts {
  now: number;
  /** The response was a 429 (a unified quota rejection or a per-minute limit) or a 401. */
  rejected: boolean;
  /** The request was signed with claudish's stored token of `to`. */
  storeLease: boolean;
  /** The account Claude Code holds in the request's item, H. */
  held: ({ id: string } & SpentFacts) | null;
  /** The pool's switch-at values as configured; H is spent at them too. */
  shared?: Thresholds;
  to: string;
  /** T's latest usage reading: its weekly refill places it in the switching order. */
  toUsage?: UsageSnapshot | null;
  setting: "on" | "off" | undefined;
  accounts: number;
  state: FollowState;
  /** The priority order, the switching order's tiebreak (pinned, else measured); absent: no return. */
  priority?: readonly string[];
}

/**
 * `a` comes before `b` in the switching order (`policy.ts` `switchOrderCompare`: the sooner weekly
 * refill, then the priority order). With no priority order known there is no return.
 */
export function ranksBefore(
  priority: readonly string[] | undefined,
  a: { id: string; usage?: UsageSnapshot | null },
  b: { id: string; usage?: UsageSnapshot | null },
  now: number
): boolean {
  if (!priority) return false;
  return ranksAhead(a, b, priority, now);
}

/**
 * Start a follow child? Only on a served request of T while H is spent ({@link heldSpent}), or
 * while T comes before H in the priority order (priority fill's return: the proxy already signs
 * the higher account, so Claude Code's login goes back to it).
 */
export function followTriggerDecision(f: FollowTriggerFacts): boolean {
  if (f.rejected || !f.storeLease || !f.held || f.held.id === f.to) return false;
  const spent = heldSpent({ ...f.shared, ...f.held }, f.now) !== null;
  // No return away from the account the user chose by hand while it serves.
  const mayReturn =
    ranksBefore(
      f.priority,
      { id: f.to, ...(f.toUsage !== undefined ? { usage: f.toUsage } : {}) },
      { id: f.held.id, ...(f.held.usage !== undefined ? { usage: f.held.usage } : {}) },
      f.now
    ) && !pickHolds(f.state.manualPick, f.held.id);
  if (!spent && !mayReturn) return false;
  if (!followEnabled(f.setting, f.accounts) || f.state.followSuspended) return false;
  if (f.state.follow && f.now - f.state.follow.startedAt < FOLLOW_CLAIM_MS) return false;
  if (f.state.lastFollow && f.now - f.state.lastFollow.at < FOLLOW_SPACING_MS) return false;
  return true;
}

/**
 * The account whose bearer is inside the follow window for `item`, or null:
 * from the claim to {@link FOLLOW_WINDOW_AFTER_MS} after a committed switch.
 */
export function followWindowFrom(state: FollowState, item: string, now: number): string | null {
  const claim = state.follow;
  if (claim && claim.item === item && now - claim.startedAt < FOLLOW_CLAIM_MS) return claim.from;
  const last = state.lastFollow;
  if (
    last?.outcome === "switched" &&
    (last.item === undefined || last.item === item) &&
    now - last.at < FOLLOW_WINDOW_AFTER_MS
  ) {
    return last.from;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Starting the child: the in-process gates
// ---------------------------------------------------------------------------

export interface FollowArgs {
  to: string;
  from: string;
  item: string;
}

/** Start the child; resolves with its exit code, null for a signal or no exit. */
export type SpawnFollow = (args: FollowArgs) => Promise<number | null>;

export interface FollowTriggerOptions {
  spawn: SpawnFollow;
  /** Records the suspension a child could not (a crash, a signal, no exit). */
  suspend: (reason: string) => Promise<void>;
  now?: () => number;
  childWaitMs?: number;
}

/**
 * One child per item at a time, and a next-attempt time per item: 60 s after
 * exit 0 (switched or skipped), 10 min after exit 1 doubling to 2 h, never
 * again after any other end, which also suspends the follow.
 */
export class FollowTrigger {
  private readonly inFlight = new Set<string>();
  private readonly nextAt = new Map<string, number>();
  private readonly refusals = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: FollowTriggerOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Start a child unless one runs or is not yet due. Never waits, never throws. */
  fire(args: FollowArgs): boolean {
    const { item } = args;
    if (this.inFlight.has(item) || this.now() < (this.nextAt.get(item) ?? 0)) return false;
    this.inFlight.add(item);
    let exited: Promise<number | null>;
    try {
      exited = this.opts.spawn(args);
    } catch (err) {
      log(`[accounts] native-anthropic: the follow could not start: ${errorText(err)}`);
      exited = Promise.resolve(1);
    }
    log(`[accounts] native-anthropic: follow ${args.from} -> ${args.to} started`);
    void this.waitFor(exited).then((code) => this.settle(args, code));
    return true;
  }

  private waitFor(exited: Promise<number | null>): Promise<number | null> {
    const waitMs = this.opts.childWaitMs ?? FOLLOW_CHILD_WAIT_MS;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), waitMs);
      timer.unref?.();
      exited.then(
        (code) => {
          clearTimeout(timer);
          resolve(code);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        }
      );
    });
  }

  private async settle(args: FollowArgs, code: number | null): Promise<void> {
    const { item } = args;
    this.inFlight.delete(item);
    const outcome = code === 0 ? "done" : code === 1 ? "refused" : "unknown";
    log(
      `[accounts] native-anthropic: follow ${args.from} -> ${args.to}: ${outcome} ` +
        `(exit ${code ?? "none"})`
    );
    if (code === 0) {
      this.refusals.delete(item);
      this.nextAt.set(item, this.now() + FOLLOW_SPACING_MS);
      return;
    }
    if (code === 1) {
      const streak = this.refusals.get(item) ?? 0;
      this.refusals.set(item, streak + 1);
      const wait = Math.min(FOLLOW_REFUSED_BACKOFF_MS * 2 ** streak, FOLLOW_REFUSED_BACKOFF_CAP_MS);
      this.nextAt.set(item, this.now() + wait);
      return;
    }
    this.nextAt.set(item, Number.POSITIVE_INFINITY);
    try {
      await this.opts.suspend(
        code === null
          ? "the follow child did not exit"
          : `the follow child exited ${code}; its outcome is unknown`
      );
    } catch (err) {
      log(`[accounts] native-anthropic: the follow could not be suspended: ${errorText(err)}`);
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// The real child
// ---------------------------------------------------------------------------

/** What `spawnFollowChild` uses of a started child. */
export interface FollowChildProcess {
  once(event: "error", listener: (err: unknown) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  unref(): void;
}

/** The process-starting seam of `spawnFollowChild`; tests inject it. */
export interface FollowChildDeps {
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => FollowChildProcess;
  execPath: string;
  entry: string | undefined;
}

const realChildDeps = (): FollowChildDeps => ({
  spawn: (command, args, options) => spawn(command, [...args], options),
  execPath: process.execPath,
  entry: process.argv[1],
});

/**
 * `claudish switch claude --id <T> --if-exhausted <H> --item <key>`, detached
 * and unref'd, with stdout and stderr appended to a 0600
 * `~/.claudish/logs/follow-<date>.log`: never the terminal, which Claude Code
 * owns. The child is the same build as this process (`resolveSelfSpawn`): a
 * `claudish` first on PATH may be an older release with no `switch`. A child
 * that cannot start counts as refused, and the reason goes to the same log.
 */
export function spawnFollowChild(
  args: FollowArgs,
  env: NodeJS.ProcessEnv = process.env,
  deps: FollowChildDeps = realChildDeps()
): Promise<number | null> {
  return spawnSwitchChild(
    `follow ${args.from} -> ${args.to}`,
    ["--id", args.to, "--if-exhausted", args.from, "--item", args.item],
    env,
    deps
  );
}

/**
 * `claudish switch claude <switchArgs>` as {@link spawnFollowChild} starts it:
 * detached, logged to the follow log, never the terminal. `label` names it in
 * the log. Resolves with the exit code, null for a signal; 1 when it could not
 * start.
 */
export function spawnSwitchChild(
  label: string,
  switchArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: FollowChildDeps = realChildDeps()
): Promise<number | null> {
  const dir = join(claudishHome(env), "logs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const day = new Date().toISOString().slice(0, 10);
  const logPath = join(dir, `follow-${day}.log`);
  const target = resolveSelfSpawn(env, { execPath: deps.execPath, entry: deps.entry });
  const noteFailure = (err: unknown): void => {
    const line =
      `${new Date().toISOString()} ${label}: ` +
      `the child could not be started (${target.command}): ${errorText(err)}`;
    try {
      appendFileSync(logPath, `${line}\n`, { mode: 0o600 });
    } catch {
      // The proxy log below still records it.
    }
    log(`[accounts] native-anthropic: ${line}`);
  };
  const fd = openSync(logPath, "a", 0o600);
  try {
    const child = deps.spawn(
      target.command,
      [...target.prefixArgs, "switch", "claude", ...switchArgs],
      { detached: true, stdio: ["ignore", fd, fd], env, shell: false }
    );
    child.unref();
    return new Promise((resolve) => {
      child.once("error", (err: unknown) => {
        noteFailure(err);
        resolve(1);
      });
      child.once("exit", (code: number | null, signal: string | null) =>
        resolve(signal ? null : code)
      );
    });
  } catch (err) {
    noteFailure(err);
    return Promise.resolve(1);
  } finally {
    closeSync(fd);
  }
}

let processTrigger: FollowTrigger | null = null;

/** The process's trigger, starting real children. */
export function getFollowTrigger(): FollowTrigger {
  processTrigger ??= new FollowTrigger({
    spawn: (args) => spawnFollowChild(args),
    suspend: async (reason) => {
      const { getStateStore } = await import("./state-store.js");
      await getStateStore().commitFollow((current) => ({
        ...current,
        followSuspended: current.followSuspended ?? { at: Date.now(), reason },
      }));
    },
  });
  return processTrigger;
}
