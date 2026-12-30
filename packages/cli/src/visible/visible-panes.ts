/**
 * Panes beside Claude Code, in the tmux or herdr it runs in, one per session the caller asked to
 * see. Each pane runs the viewer of one session.
 *
 * Two rules hold everywhere. Only the caller's pane and the panes this object opened are ever
 * split, and only the panes it opened are ever closed, each after its mark was read back. And a
 * session never depends on its pane: `open` answers why there is none and does not reject.
 */

import { herdrPaneEnv } from "../herdr/front-end.js";
import { HerdrSocket } from "../herdr/herdr-socket.js";
import type { VisiblePane } from "../pane/contract.js";
import type { PaneSize } from "../pane/pane-size.js";
import { HerdrMux } from "./herdr-mux.js";
import { sweepHerdrRecords } from "./herdr-records.js";
import { type Mux, NotVisible, type OwnedPane, splitCells } from "./mux.js";
import { TmuxMux } from "./tmux-mux.js";

export type { VisiblePane } from "../pane/contract.js";

/** Panes of one caller at a time: two columns of three beside it. */
export const MAX_VISIBLE_PANES = 6;
/** Below this, neither half of a split shows a usable Claude Code. */
export const MIN_VISIBLE_COLS = 40;
export const MIN_VISIBLE_ROWS = 10;
export const ATTACH_TIMEOUT_MS = 15_000;
const LIVENESS_MS = 1_000;

export interface VisiblePanesOptions {
  /** TMUX, TMUX_PANE, TERM_PROGRAM, HERDR_*, HC_TERMINAL_ID and PATH are read from it */
  env: Readonly<Record<string, string | undefined>>;
  /** the pane root */
  root: string;
  /** the viewer's argv for a target */
  command: (target: string) => string[];
  /** its environment; called once per pane, right before the split */
  commandEnv?: (target: string) => Record<string, string>;
  log: (line: string) => void;
  attachTimeoutMs?: number;
  /** a pane's state changed after `open` answered */
  onChange?: (target: string, v: VisiblePane) => void;
}

export interface OpenRequest {
  /** `s:<session_id>` or `t:<run_id>/<slot>` */
  target: string;
  /** the mark: the session id, or `<run_id>/<slot>` */
  session: string;
  /** which of how many panes opened together this is, from 0; null when the caller cannot say */
  group: { index: number; count: number } | null;
  cwd: string;
}

export interface OpenResult {
  visible: VisiblePane;
  /** the new pane's size; null when there is no pane or its size could not be read */
  size: PaneSize | null;
}

interface Entry {
  target: string;
  pane: OwnedPane;
  /** false once the pane is known to be gone, or was closed */
  alive: boolean;
  attached: boolean;
  /** no viewer attached in time, and its pane is being closed */
  closing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export function notVisible(reason: string): VisiblePane {
  return { status: "none", reason: `NOT VISIBLE: ${reason}. The session runs headless.` };
}

/** The multiplexer the caller's own pane is in, or why there is none. */
function findMux(o: VisiblePanesOptions): Mux | string {
  const { env } = o;
  const tmuxPane = env.TMUX_PANE?.trim();
  const socket = env.TMUX?.split(",")[0]?.trim();
  if (socket && tmuxPane && env.TERM_PROGRAM !== "herdr") {
    const binary = Bun.which("tmux", { PATH: env.PATH ?? "" });
    if (!binary) return "this Claude Code runs in tmux, but no tmux is on claudish's PATH";
    return new TmuxMux(binary, socket, tmuxPane, env);
  }
  const herdr = herdrPaneEnv(env);
  if (herdr) return new HerdrMux(new HerdrSocket(herdr.socketPath), herdr.paneId, o.root);
  if (env.HC_TERMINAL_ID?.trim())
    return "this Claude Code runs in Herdr.app, where claudish cannot split a pane";
  return "this Claude Code runs in neither tmux nor herdr";
}

export class VisiblePanes {
  private readonly mux: Mux | string;
  /** the panes opened here, in the order they were opened */
  private readonly entries: Entry[] = [];
  private readonly answers = new Map<string, VisiblePane>();
  private readonly attachTimeoutMs: number;
  private readonly stopping = new AbortController();
  /** the target being opened, and whether its viewer attached before the split answered */
  private opening: { target: string; attached: boolean } | null = null;
  /** splits of one server run one at a time: each is placed by the panes before it */
  private queue: Promise<unknown> = Promise.resolve();
  private poll: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(private readonly o: VisiblePanesOptions) {
    this.attachTimeoutMs = o.attachTimeoutMs ?? ATTACH_TIMEOUT_MS;
    this.mux = findMux(o);
    sweepHerdrRecords(o.root);
  }

  open(r: OpenRequest): Promise<OpenResult> {
    const turn = this.queue.then(async (): Promise<OpenResult> => {
      this.opening = { target: r.target, attached: false };
      try {
        return await this.openNow(r);
      } catch (e) {
        const why =
          e instanceof NotVisible ? e.message : `the pane failed (${(e as Error).message})`;
        this.o.log(`[visible] ${r.target}: ${why}`);
        const visible = notVisible(why);
        this.answers.set(r.target, visible);
        return { visible, size: null };
      } finally {
        this.opening = null;
      }
    });
    this.queue = turn;
    return turn;
  }

  /** The viewer of `target` proved itself; its pane now stays until it closes. */
  attached(target: string): void {
    const entry = this.entries.find((e) => e.target === target && e.alive);
    if (!entry) {
      if (this.opening?.target === target) this.opening.attached = true;
      return;
    }
    entry.attached = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
  }

  /** The value a row carries; undefined for a target no pane was asked for. */
  current(target: string): VisiblePane | undefined {
    return this.answers.get(target);
  }

  /** Close the pane of a session that never started. */
  async close(target: string): Promise<void> {
    await this.queue;
    for (const e of this.entries.filter((x) => x.target === target && x.alive)) {
      await this.closeEntry(e);
      this.become(e, this.closed(e));
    }
  }

  async shutdown(): Promise<void> {
    this.stopping.abort();
    await this.queue;
    this.stopPolling();
    await Promise.all(
      this.entries.map(async (e) => {
        if (e.timer) clearTimeout(e.timer);
        e.timer = null;
        if (!e.alive) return;
        await this.closeEntry(e);
        this.answers.set(e.target, this.closed(e));
      })
    );
  }

  private async openNow(r: OpenRequest): Promise<OpenResult> {
    if (this.stopping.signal.aborted) throw new NotVisible("the server is shutting down");
    const mux = this.mux;
    if (typeof mux === "string") throw new NotVisible(mux);
    await this.check();
    const place = this.place(mux.caller, r.group);
    const from = await mux.measure(place.target);
    if (from.zoomed) throw new NotVisible("the window is zoomed");
    const across = place.direction === "right";
    const { next, rest } = splitCells(across ? from.cols : from.rows, place.share);
    const smallest = Math.min(next, rest);
    const cols = across ? smallest : from.cols;
    const rows = across ? from.rows : smallest;
    if (cols < MIN_VISIBLE_COLS || rows < MIN_VISIBLE_ROWS)
      throw new NotVisible(
        `no room: a split would leave a pane of ${cols}x${rows}, under ${MIN_VISIBLE_COLS}x${MIN_VISIBLE_ROWS}`
      );
    const { pane, size } = await mux.split({
      ...place,
      from,
      session: r.session,
      cwd: r.cwd,
      argv: this.o.command(r.target),
      env: this.o.commandEnv?.(r.target) ?? {},
      signal: this.stopping.signal,
    });
    const visible: VisiblePane = {
      status: "opened",
      mux: mux.name,
      pane_id: pane.id,
      owner_pane_id: pane.owner,
      ...(pane.terminalId ? { terminal_id: pane.terminalId } : {}),
      ...(pane.recordPath ? { record_path: pane.recordPath } : {}),
    };
    const attached = this.opening?.attached === true;
    const entry: Entry = {
      target: r.target,
      pane,
      alive: true,
      attached,
      closing: false,
      timer: null,
    };
    this.entries.push(entry);
    this.answers.set(r.target, visible);
    if (!attached) this.awaitAttach(entry, this.attachTimeoutMs);
    this.startPolling();
    return { visible, size };
  }

  /** Which pane to split, how, and what share the new pane takes, from the panes alive now. */
  private place(
    caller: string,
    group: OpenRequest["group"]
  ): { target: string; direction: "right" | "down"; share: number } {
    const alive = this.entries.filter((e) => e.alive && !e.closing).map((e) => e.pane.id);
    const n = alive.length;
    if (n >= MAX_VISIBLE_PANES) throw new NotVisible(`${MAX_VISIBLE_PANES} session panes are open`);
    if (n === 0) return { target: caller, direction: "right", share: 1 / 2 };
    if (n >= 3) return { target: alive[n - 3] as string, direction: "right", share: 1 / 2 };
    // the column will hold three: the second pane leaves the first a third, the third takes half
    const threeComing = group !== null && n + group.count - group.index >= 3;
    return {
      target: alive[n - 1] as string,
      direction: "down",
      share: n === 1 && threeComing ? 2 / 3 : 1 / 2,
    };
  }

  private closed(e: Entry): VisiblePane {
    return {
      status: "closed",
      mux: (this.mux as Mux).name,
      pane_id: e.pane.id,
      owner_pane_id: e.pane.owner,
    };
  }

  private become(e: Entry, v: VisiblePane): void {
    this.answers.set(e.target, v);
    this.o.onChange?.(e.target, v);
  }

  private async closeEntry(e: Entry): Promise<void> {
    e.alive = false;
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    await (this.mux as Mux).close(e.pane);
  }

  private awaitAttach(e: Entry, ms: number): void {
    e.timer = setTimeout(() => void this.attachExpired(e), ms);
    e.timer.unref?.();
  }

  private async attachExpired(e: Entry): Promise<void> {
    e.timer = null;
    if (e.attached || !e.alive || this.stopping.signal.aborted) return;
    e.closing = true;
    const closed = await (this.mux as Mux).close(e.pane);
    e.closing = false;
    if (!e.alive || this.stopping.signal.aborted) return;
    if (!closed) {
      // the pane may still be there: its viewer can attach until the pane can be asked for
      if (!e.attached) this.awaitAttach(e, LIVENESS_MS);
      return;
    }
    e.alive = false;
    this.o.log(`[visible] ${e.target}: no viewer attached in pane ${e.pane.id}`);
    this.become(
      e,
      notVisible(
        `no viewer attached to the pane within ${Math.ceil(this.attachTimeoutMs / 1000)} s, so claudish closed it`
      )
    );
  }

  /** Reads which panes are still there; a pane that is gone turns `closed`. */
  private async check(): Promise<void> {
    const alive = this.entries.filter((e) => e.alive && !e.closing);
    if (alive.length === 0 || typeof this.mux === "string") return;
    const gone = await this.mux.gone(alive.map((e) => e.pane));
    for (const e of alive) {
      if (!e.alive || e.closing || !gone.has(e.pane.id)) continue;
      e.alive = false;
      if (e.timer) clearTimeout(e.timer);
      e.timer = null;
      this.become(e, this.closed(e));
    }
  }

  private startPolling(): void {
    if (this.poll) return;
    this.poll = setInterval(() => {
      if (this.polling) return;
      if (!this.entries.some((e) => e.alive)) {
        this.stopPolling();
        return;
      }
      this.polling = true;
      void this.check()
        .catch(() => {})
        .finally(() => {
          this.polling = false;
        });
    }, LIVENESS_MS);
    this.poll.unref?.();
  }

  private stopPolling(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }
}
