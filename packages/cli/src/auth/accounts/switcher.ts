/**
 * The one switcher: a single process at a time switches Claude Code's login
 * for every session on the machine; every other session only shows it and
 * asks it. See `ai-docs/architecture/accounts.md` § One switcher.
 *
 * - **The lease.** `state.json` `providers["native-anthropic"].switcher`:
 *   `{pid, lstart, kind, session, since, renewedAt}`, written only through
 *   `StateStore.commitSwitcher` under `state.lock` (the compare-and-set). A
 *   lease is live while `renewedAt` is at most {@link SWITCHER_TTL_MS} old AND
 *   its process is running with the same start time; otherwise the next
 *   eligible process takes it. The owner renews every
 *   {@link SWITCHER_RENEW_MS}, only while it owns.
 * - **Who may own.** Only a process that may switch: an interactive launch
 *   (`followPermittedFor`) or the auto-switch screen. The caller decides that;
 *   this module never makes an ineligible process an owner.
 * - **Requests.** A session that is not the owner and wants a manual switch or
 *   automatic switching on or off appends a request ({@link requestSwitch});
 *   the owner takes it within {@link SWITCH_REQUEST_POLL_MS}, runs it, and
 *   writes the outcome the requester reads ({@link requestOutcomeOf}). With no
 *   live owner the requester runs the action itself, as before.
 * - **The follow.** `runClaudeFollow` skips while a live owner other than this
 *   process or its parent (the follow child an owner spawned) holds the lease.
 */

import { randomBytes } from "node:crypto";
import { log } from "../../logger.js";
import {
  type StateStore,
  type SwitchRequest,
  type SwitchRequestKind,
  type SwitchRequestOutcome,
  type SwitchRequestOutcomeKind,
  type SwitcherLease,
  type SwitcherState,
  getStateStore,
} from "./state-store.js";

/** A lease not renewed for this long is free. Three renewals' worth. */
export const SWITCHER_TTL_MS = 60_000;
/** The owner renews this often, only while it owns. */
export const SWITCHER_RENEW_MS = 20_000;
/** The owner looks for requests this often (a stat of `state.json`, a lock only when one waits). */
export const SWITCH_REQUEST_POLL_MS = 2_000;
/** A request the owner has not taken in this long expires. */
export const SWITCH_REQUEST_TTL_MS = 120_000;
/** At most this many requests wait; the oldest goes first. */
export const SWITCH_REQUESTS_MAX = 16;
/** At most this many outcomes are kept for requesters to read, newest last. */
export const SWITCH_OUTCOMES_MAX = 16;

const SESSION_MAX = 80;

/** How a lease's process is checked: running, and started when the lease says. */
export interface ProcessIdentity {
  alive(pid: number): boolean;
  /** `ps -o lstart=`; null when it cannot be read. */
  start(pid: number): string | null;
}

function aliveReal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function startReal(pid: number): string | null {
  try {
    const res = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode !== 0) return null;
    const started = res.stdout.toString("utf8").trim();
    return started === "" ? null : started;
  } catch {
    return null;
  }
}

/** The running system's process identity. */
export const realProcessIdentity: ProcessIdentity = { alive: aliveReal, start: startReal };

/** Is `lease` held by a running process, renewed within the TTL? */
export function leaseLive(
  lease: SwitcherLease | undefined,
  now: number,
  ident: ProcessIdentity
): lease is SwitcherLease {
  if (!lease || now - lease.renewedAt > SWITCHER_TTL_MS) return false;
  if (!ident.alive(lease.pid)) return false;
  const started = ident.start(lease.pid);
  // A start time that cannot be read leaves liveness to the pid, as the follow claim does.
  return started === null || lease.lstart === "" || started === lease.lstart;
}

/** Whether `ch` is a C0 control character or DEL. */
function isControl(ch: string): boolean {
  const n = ch.codePointAt(0) ?? 0;
  return n < 0x20 || n === 0x7f;
}

function cleanSession(text: string): string {
  // Each run of control characters becomes one space.
  let flat = "";
  let inControl = false;
  for (const ch of text) {
    if (isControl(ch)) {
      if (!inControl) flat += " ";
      inControl = true;
    } else {
      flat += ch;
      inControl = false;
    }
  }
  flat = flat.trim();
  return flat.length > SESSION_MAX ? `${flat.slice(0, SESSION_MAX - 1)}…` : flat;
}

/**
 * A name a person recognises for this process's session: the tmux session and
 * window, a herdr tab or pane name from the environment, else `claudish <pid>`.
 */
export function sessionNameOf(
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  tmuxName: (pane: string) => string | null = tmuxNameReal
): string {
  const herdr = env.HERDR_TAB_NAME ?? env.HERDR_PANE_NAME;
  if (herdr && herdr.trim() !== "") return cleanSession(herdr);
  if (env.TMUX_PANE) {
    const name = tmuxName(env.TMUX_PANE);
    if (name && name.trim() !== "") return cleanSession(name);
  }
  return `claudish ${pid}`;
}

function tmuxNameReal(pane: string): string | null {
  try {
    const res = Bun.spawnSync(["tmux", "display-message", "-p", "-t", pane, "#S:#W"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 500,
    });
    return res.exitCode === 0 ? res.stdout.toString("utf8").trim() : null;
  } catch {
    return null;
  }
}

/** The switcher as a view shows it. `self`: this process owns it. */
export interface SwitcherView {
  session: string;
  kind: "launch" | "autoswitch";
  since: number;
  self: boolean;
}

/** The live owner, as a view shows it; null when no process owns the switching. */
export function readSwitcher(
  opts: { state?: StateStore; now?: number; ident?: ProcessIdentity; pid?: number } = {}
): SwitcherView | null {
  const state = opts.state ?? getStateStore();
  const now = opts.now ?? Date.now();
  const lease = state.switcherSnapshot({ force: false }).switcher;
  if (!leaseLive(lease, now, opts.ident ?? realProcessIdentity)) return null;
  return {
    session: lease.session,
    kind: lease.kind,
    since: lease.since,
    self: lease.pid === (opts.pid ?? process.pid),
  };
}

/**
 * The live owner that is neither `pid` nor its parent `ppid`, or null. A follow
 * runs only when this is null: no owner (the caller then switches alone, as
 * before), this process, or the process that spawned this follow child.
 */
export function otherSwitcher(
  state: StateStore,
  now: number,
  ident: ProcessIdentity,
  pid: number,
  ppid: number
): SwitcherLease | null {
  const lease = state.switcherSnapshot({ force: true }).switcher;
  if (!leaseLive(lease, now, ident)) return null;
  return lease.pid === pid || lease.pid === ppid ? null : lease;
}

/** Waiting requests at `now`: expired ones out (with an `expired` outcome), at most the cap. */
function pruned(current: SwitcherState, now: number): SwitcherState {
  const outcomes = [...(current.requestOutcomes ?? [])];
  const live: SwitchRequest[] = [];
  for (const r of current.switchRequests ?? []) {
    if (now - r.at > SWITCH_REQUEST_TTL_MS) {
      outcomes.push({ id: r.id, outcome: "expired", reason: "no switcher took it", at: now });
    } else live.push(r);
  }
  return {
    ...current,
    switchRequests: live.slice(-SWITCH_REQUESTS_MAX),
    requestOutcomes: outcomes.slice(-SWITCH_OUTCOMES_MAX),
  };
}

export type RequestResult =
  | { kind: "queued"; id: string; owner: SwitcherView }
  /** No live owner, or this process owns: the caller runs the action itself. */
  | { kind: "run-here" };

/**
 * Ask the live owner to run `kind` (for `use`, on `accountId`). Compare-and-set:
 * the owner is checked again under the lock, so a request never waits for an
 * owner that has just gone.
 */
export async function requestSwitch(o: {
  kind: SwitchRequestKind;
  accountId?: string;
  session: string;
  state?: StateStore;
  now?: () => number;
  ident?: ProcessIdentity;
  pid?: number;
}): Promise<RequestResult> {
  const state = o.state ?? getStateStore();
  const now = o.now ?? Date.now;
  const ident = o.ident ?? realProcessIdentity;
  const pid = o.pid ?? process.pid;
  let result: RequestResult = { kind: "run-here" };
  await state.commitSwitcher((current) => {
    const at = now();
    const lease = current.switcher;
    if (!leaseLive(lease, at, ident) || lease.pid === pid) {
      result = { kind: "run-here" };
      return current;
    }
    const id = randomBytes(8).toString("hex");
    const request: SwitchRequest = {
      id,
      kind: o.kind,
      ...(o.accountId !== undefined ? { accountId: o.accountId } : {}),
      from: { pid, session: cleanSession(o.session) || `claudish ${pid}` },
      at,
    };
    result = {
      kind: "queued",
      id,
      owner: { session: lease.session, kind: lease.kind, since: lease.since, self: false },
    };
    const next = pruned(current, at);
    return {
      ...next,
      switchRequests: [...(next.switchRequests ?? []), request].slice(-SWITCH_REQUESTS_MAX),
    };
  });
  return result;
}

/** The outcome the switcher wrote for request `id`, or null while it waits. */
export function requestOutcomeOf(
  id: string,
  state: StateStore = getStateStore()
): SwitchRequestOutcome | null {
  return state.switcherSnapshot({ force: true }).requestOutcomes?.find((o) => o.id === id) ?? null;
}

/** What the owner runs for a request; every end is an outcome, never a throw. */
export type SwitchRequestExecutor = (
  request: SwitchRequest
) => Promise<{ outcome: SwitchRequestOutcomeKind; reason?: string }>;

export interface SwitcherOptions {
  kind: "launch" | "autoswitch";
  session?: string;
  /** Runs the requests this process takes as owner. */
  execute: SwitchRequestExecutor;
  state?: StateStore;
  now?: () => number;
  ident?: ProcessIdentity;
  pid?: number;
  /** false: no timers (tests drive `tick`). */
  timers?: boolean;
  /**
   * Work the owner runs while it owns: once on taking the lease, then every `everyMs`
   * (the background forecast). Never two runs at once.
   */
  background?: { everyMs: number; run: () => Promise<void> };
}

/** The switcher that last wrote each process's lease, by state file and pid. */
const leaseWriters = new Map<string, Switcher>();

/**
 * This process's side of the lease: take it when free, renew it while owned,
 * run the requests sent to it, release it on `stop`. A process that exits
 * without `stop` leaves a lease its identity check frees at once. A stopped one
 * never owns the lease again: the process builds a new one.
 */
export class Switcher {
  private readonly state: StateStore;
  private readonly now: () => number;
  private readonly ident: ProcessIdentity;
  private readonly pid: number;
  private readonly session: string;
  private lease: SwitcherLease | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private backgroundTimer: ReturnType<typeof setInterval> | null = null;
  private backgroundRunning = false;
  private running = false;
  private paused = false;
  /** Settles when the requests being run have all ended. */
  private serving: Promise<void> = Promise.resolve();
  private stopped = false;
  /** Claims whose write has not returned yet: each may have written the lease. */
  private claiming = 0;

  constructor(private readonly opts: SwitcherOptions) {
    this.state = opts.state ?? getStateStore();
    this.now = opts.now ?? Date.now;
    this.ident = opts.ident ?? realProcessIdentity;
    this.pid = opts.pid ?? process.pid;
    this.session = cleanSession(opts.session ?? sessionNameOf()) || `claudish ${this.pid}`;
  }

  /** Does this process own the switching now (as of its last write, within the TTL)? */
  isOwner(): boolean {
    return (
      !this.stopped && this.lease !== null && this.now() - this.lease.renewedAt <= SWITCHER_TTL_MS
    );
  }

  /**
   * Take the lease when no live process holds it, or renew it when this one
   * does. Returns whether this process owns it. Never throws: a state file that
   * cannot be written leaves this process a non-owner.
   */
  async claim(): Promise<boolean> {
    if (this.stopped) return false;
    this.claiming++;
    try {
      const written = await this.state.commitSwitcher((current) => {
        if (this.stopped) return current;
        const at = this.now();
        const lease = current.switcher;
        if (leaseLive(lease, at, this.ident) && lease.pid !== this.pid) return current;
        const mine = lease?.pid === this.pid;
        leaseWriters.set(this.leaseKey(), this);
        return {
          ...current,
          switcher: {
            pid: this.pid,
            lstart: mine && lease ? lease.lstart : (this.ident.start(this.pid) ?? ""),
            kind: this.opts.kind,
            session: this.session,
            since: mine && lease ? lease.since : at,
            renewedAt: at,
          },
        };
      });
      // `stop` released what this wrote.
      if (this.stopped) return false;
      const lease = written.switcher;
      const wasOwner = this.lease !== null;
      this.lease = lease && lease.pid === this.pid ? lease : null;
      if (this.lease && !wasOwner) {
        log(`[accounts] native-anthropic: this session switches accounts (${this.session})`);
      }
    } catch (err) {
      this.lease = null;
      log(`[accounts] native-anthropic: the switcher lease was not written: ${String(err)}`);
    } finally {
      this.claiming--;
    }
    this.syncTimers();
    return this.lease !== null;
  }

  /** Renew, then run waiting requests while owner. Tests call it directly. */
  async tick(): Promise<void> {
    if (this.isOwner()) await this.claim();
    if (this.isOwner()) await this.serveRequests();
  }

  /**
   * While `paused`, waiting requests stay queued and the lease is still renewed. Pausing resolves
   * once the requests already taken have ended.
   */
  async pauseRequests(paused: boolean): Promise<void> {
    this.paused = paused;
    if (paused) await this.serving;
  }

  /** Take every waiting request, run each, and write its outcome. */
  async serveRequests(): Promise<number> {
    if (!this.isOwner() || this.running || this.paused) return 0;
    const waiting = this.state.switcherSnapshot({ force: false }).switchRequests ?? [];
    if (waiting.length === 0) return 0;
    this.running = true;
    let ended = () => {};
    this.serving = new Promise((resolve) => {
      ended = resolve;
    });
    try {
      let taken: SwitchRequest[] = [];
      await this.state.commitSwitcher((current) => {
        const at = this.now();
        if (current.switcher?.pid !== this.pid) {
          taken = [];
          return current;
        }
        const next = pruned(current, at);
        taken = next.switchRequests ?? [];
        return { ...next, switchRequests: [] };
      });
      // The batch left the queue: each request gets its outcome, one failure never drops the rest.
      for (const request of taken) {
        let ended: { outcome: SwitchRequestOutcomeKind; reason?: string };
        try {
          ended = await this.opts.execute(request);
        } catch (err) {
          ended = { outcome: "refused", reason: String(err) };
        }
        try {
          await this.recordOutcome(request.id, ended);
        } catch (err) {
          log(
            `[accounts] native-anthropic: switch request ${request.id}'s outcome was not recorded: ${String(err)}`
          );
        }
      }
      return taken.length;
    } catch (err) {
      log(`[accounts] native-anthropic: switch requests were not served: ${String(err)}`);
      return 0;
    } finally {
      this.running = false;
      ended();
    }
  }

  private async recordOutcome(
    id: string,
    ended: { outcome: SwitchRequestOutcomeKind; reason?: string }
  ): Promise<void> {
    const outcome: SwitchRequestOutcome = {
      id,
      outcome: ended.outcome,
      ...(ended.reason ? { reason: ended.reason } : {}),
      at: this.now(),
    };
    await this.state.commitSwitcher((current) => ({
      ...current,
      requestOutcomes: [...(current.requestOutcomes ?? []), outcome].slice(-SWITCH_OUTCOMES_MAX),
    }));
  }

  private leaseKey(): string {
    return `${this.state.path()}\n${this.pid}`;
  }

  /**
   * Stop the timers and release the lease this one wrote, that of a claim still being written
   * included. A lease a newer switcher of this process has written since stays.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    if (this.lease === null && this.claiming === 0) return;
    this.lease = null;
    try {
      await this.state.commitSwitcher((current) => {
        const key = this.leaseKey();
        if (current.switcher?.pid !== this.pid || leaseWriters.get(key) !== this) return current;
        leaseWriters.delete(key);
        return { ...current, switcher: undefined };
      });
    } catch {
      // The identity check frees a lease whose process has gone.
    }
  }

  /** One run of the background work while owner; skipped while one runs. Tests call it directly. */
  async runBackground(): Promise<boolean> {
    const background = this.opts.background;
    if (!background || !this.isOwner() || this.backgroundRunning || this.stopped) return false;
    this.backgroundRunning = true;
    try {
      await background.run();
    } catch (err) {
      log(`[accounts] native-anthropic: the switcher's background work failed: ${String(err)}`);
    } finally {
      this.backgroundRunning = false;
    }
    return true;
  }

  private syncTimers(): void {
    if (this.opts.timers === false) return;
    if (this.isOwner() && this.renewTimer === null) {
      this.renewTimer = setInterval(() => void this.claim(), SWITCHER_RENEW_MS);
      this.renewTimer.unref?.();
      this.pollTimer = setInterval(() => void this.serveRequests(), SWITCH_REQUEST_POLL_MS);
      this.pollTimer.unref?.();
      const background = this.opts.background;
      if (background) {
        this.backgroundTimer = setInterval(() => void this.runBackground(), background.everyMs);
        this.backgroundTimer.unref?.();
        void this.runBackground();
      }
    } else if (!this.isOwner()) {
      this.clearTimers();
    }
  }

  private clearTimers(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.backgroundTimer) clearInterval(this.backgroundTimer);
    this.renewTimer = null;
    this.pollTimer = null;
    this.backgroundTimer = null;
  }
}
