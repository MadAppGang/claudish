/**
 * `claudish view <target>`: one session's live screen in this terminal.
 *
 * Three connections make it: the endpoint of the MCP server that owns the target (rows), the
 * pane's read-only magmux view socket (frames), and this terminal (the painter and the keys).
 *
 * A viewer only watches. It never holds the view: the picture is painted at the session's size,
 * clipped to this terminal when the session is larger and left blank around it when it is smaller.
 *
 * A viewer claudish started in a session's own pane (`pane`) also reports that pane's size, which
 * the session follows while nobody holds its view. It is started before its session is listed, so
 * it waits for the target; it shows the bottom of a larger session, where the prompt is; and it
 * leaves its last screen up longer, since the pane closes with it.
 *
 * A viewer started by hand has one key, q, which quits, and no byte typed there reaches the
 * session. In a session's own pane every key goes to Claude Code while the session runs, q and
 * ctrl-c too (`PaneTyping`); once it has ended, q quits and any other key keeps the last screen up.
 */

import { readProcessTableAsync } from "../pane/process-identity.js";
import {
  ViewError,
  type ViewEvent,
  type ViewFrontEnd,
  type ViewItem,
  type ViewListResult,
  parseViewTarget,
} from "../pane/view-contract.js";
import type { PaneAttachment } from "../visible/viewer-env.js";
import { AnsiPainter, STATUS_ROWS, type StatusTone, type TermSize } from "./ansi-painter.js";
import {
  endpointOwnerAlive,
  endpointPathOf,
  listEndpoints,
  ownerOfEndpointName,
} from "./endpoints.js";
import { findRecordedItem } from "./history.js";
import { type Screen, cellCols } from "./magmux-frame.js";
import {
  DEFAULT_FPS,
  MagmuxViewClient,
  MagmuxViewRefused,
  type ViewStreamEnd,
} from "./magmux-view-client.js";
import { BRACKETED_PASTE_OFF, BRACKETED_PASTE_ON, PaneTyping } from "./pane-typing.js";
import { ViewClient } from "./view-client.js";
import { isFinishedItem } from "./view-directory.js";

/** How long the final screen and its verdict stay up before the viewer exits. */
export const VERDICT_MS = 2_000;
export const PANE_VERDICT_MS = 10_000;
export const RESIZE_DEBOUNCE_MS = 100;
const VIEW_RETRY_MS = 500;
/** An answer can take as long as magmux takes to confirm the keys it wrote. */
const INPUT_ANSWER_MS = 25_000;
/** The keys of a pane depend on this one answer, so a busy server gets longer than for a row. */
const ATTACH_ANSWER_MS = 25_000;
/** A refused attach is made again for this long: the server may still count the lost connection. */
const REGAIN_MS = 3_000;
const REGAIN_RETRY_MS = 200;

/**
 * What this viewer tells the terminal it runs in, beyond painting. A plain terminal is told
 * nothing; other front ends report the item's state to their host.
 */
export interface FrontEnd {
  readonly name: ViewFrontEnd;
  report(state: { item: ViewItem | null; ended: boolean }): void;
  close(): void | Promise<void>;
}

export const PLAIN_TERMINAL: FrontEnd = {
  name: "none",
  report() {},
  close() {},
};

/** The terminal, as the viewer uses it. */
export interface ViewerIo {
  write(s: string): void;
  term(): TermSize;
  /** `raw`: the bytes as they came, where a character can be cut; returns the unsubscribe */
  onKeys(fn: (chunk: string, raw?: Uint8Array) => void): () => void;
  onResize(fn: () => void): () => void;
}

export interface ViewerOptions {
  root: string;
  /** any of the six accepted spellings */
  target: string;
  fps?: number;
  io: ViewerIo;
  frontEnd?: FrontEnd;
  /** dial only this endpoint (its path) */
  endpoint?: string;
  /** whether an endpoint's server may run; default the process table (tests replace it) */
  endpointAlive?: (endpoint: string) => boolean;
  /** set when claudish started this viewer in the session's own pane */
  pane?: PaneAttachment;
  verdictMs?: number;
  resizeDebounceMs?: number;
  openView?: (path: string, o: { fps: number }) => Promise<MagmuxViewClient>;
  /** the target's item from its record, however old; default `findRecordedItem` */
  recorded?: (target: string) => ViewItem | null;
}

export interface ViewerOutcome {
  code: number;
  /** one line for the normal screen once the viewer is gone; empty after `q` */
  message: string;
}

/**
 * The prefixed form of a target: `s:<session_id>`, `t:<run_id>/<slot>` or `r:<replay_id>`.
 * Accepts those and the bare `<session_id>`, `<run_id>/<slot>` and `replay-<hex>`.
 */
export function normalizeViewTarget(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let prefixed: string;
  if (/^[str]:/.test(s)) prefixed = s;
  else if (/^replay-[0-9a-f]+$/i.test(s)) prefixed = `r:${s}`;
  else if (s.includes("/")) prefixed = `t:${s}`;
  else prefixed = `s:${s}`;
  return parseViewTarget(prefixed) ? prefixed : null;
}

export interface LocatedTarget {
  endpoint: string;
  item: ViewItem;
}

/** The live endpoint whose items contain `target`; `servers` counts the endpoints that answered. */
export async function locateTarget(
  root: string,
  target: string,
  only?: string,
  alive?: (endpoint: string) => boolean
): Promise<{ found: LocatedTarget | null; servers: number }> {
  const names = await liveEndpoints(root, only, alive);
  let servers = 0;
  let found: LocatedTarget | null = null;
  for (const name of names) {
    let client: ViewClient | null = null;
    try {
      client = await ViewClient.connect(endpointPathOf(root, name), {
        hello: { name: "claudish view", kind: "viewer" },
      });
      const { items } = await client.request<ViewListResult>("list", { include_finished: true });
      servers += 1;
      const item = items.find((i) => i.target === target);
      if (item && !found) found = { endpoint: name, item };
    } catch {
      // a server that refuses or does not answer lists nothing
    } finally {
      client?.close();
    }
  }
  return { found, servers };
}

/** The boot wait of a replay plus the joiner's extra: a slow boot answers within it. */
export const REPLAY_OPEN_MS = 25_000;

/** The endpoints whose servers may run (`only`: just that path). */
async function liveEndpoints(
  root: string,
  only?: string,
  alive?: (endpoint: string) => boolean
): Promise<string[]> {
  const table = alive ? null : await readProcessTableAsync();
  return listEndpoints(root).filter(
    (n) =>
      (alive ? alive(n) : endpointOwnerAlive(n, table)) &&
      (!only || endpointPathOf(root, n) === only)
  );
}

/** Where a finished target nobody lists is opened: the lowest-pid live server. */
async function lowestLiveEndpoint(
  root: string,
  only?: string,
  alive?: (endpoint: string) => boolean
): Promise<string | null> {
  const names = (await liveEndpoints(root, only, alive)).sort(
    (a, b) => (ownerOfEndpointName(a)?.pid ?? 0) - (ownerOfEndpointName(b)?.pid ?? 0)
  );
  return names[0] ?? null;
}

function stateOf(item: ViewItem): string {
  return item.kind === "replay" ? (item.final ? "FINISHED" : "REPLAY") : item.state;
}

function verdictOf(item: ViewItem): string {
  if (item.kind === "replay") return `${item.target} finished`;
  const why = item.reason ? ` (${item.reason})` : "";
  return `${item.target} ${item.state}${why}`;
}

export class Viewer {
  private readonly painter: AnsiPainter;
  private readonly frontEnd: FrontEnd;
  private readonly fps: number;
  private target = "";
  private item: ViewItem | null = null;
  private client: ViewClient | null = null;
  private view: MagmuxViewClient | null = null;
  private viewPath: string | null = null;
  private opening = false;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private ending = false;
  private finished = false;
  private streamNote = "";
  /** the last screen painted, and the line that ended the session */
  private lastScreen: Screen | null = null;
  private verdict = "";
  private keptOpen = false;
  /** the keys of a session's own pane; null in a viewer started by hand */
  private typing: PaneTyping | null = null;
  /** what attaches the next connection of a session's own pane */
  private paneToken = "";
  /** the attach that is being made again */
  private regaining: Promise<void> | null = null;
  private readonly stops: Array<() => void> = [];
  private settle: ((o: ViewerOutcome) => void) | null = null;

  constructor(private readonly o: ViewerOptions) {
    this.painter = new AnsiPainter({
      write: (s) => o.io.write(s),
      term: () => o.io.term(),
      anchor: o.pane ? "bottom" : "top",
    });
    this.frontEnd = o.frontEnd ?? PLAIN_TERMINAL;
    this.fps = o.fps ?? DEFAULT_FPS;
  }

  /** Leave now: the terminal is restored before `run` resolves. */
  quit(): void {
    void this.finish({ code: 0, message: "" });
  }

  /** Resolves when the viewer is done and the terminal is back on its normal screen. */
  run(): Promise<ViewerOutcome> {
    return new Promise<ViewerOutcome>((resolve) => {
      this.settle = resolve;
      this.start().catch((e) =>
        this.finish({ code: 1, message: e instanceof Error ? e.message : String(e) })
      );
    });
  }

  private async start(): Promise<void> {
    const target = normalizeViewTarget(this.o.target);
    if (!target) {
      this.done({ code: 2, message: `not a session, team slot or replay: ${this.o.target}` });
      return;
    }
    this.target = target;
    if (this.o.pane) {
      this.streamNote = "starting";
      await this.follow(await this.attachPane(this.o.pane));
      return;
    }
    const { found, servers } = await locateTarget(
      this.o.root,
      target,
      this.o.endpoint,
      this.o.endpointAlive
    );
    const isReplay = parseViewTarget(target)?.kind === "replay";
    if (servers === 0) {
      this.done({
        code: 1,
        message: "no claudish MCP server is running; open the session from Claude Code",
      });
      return;
    }
    if (isReplay && !found) {
      this.done({ code: 1, message: `no such replay: ${target}` });
      return;
    }
    const finished = !found || isFinishedItem(found.item);
    // a run no live server keeps any more is still in the records, which name its run path
    const recorded = found ? null : (this.o.recorded ?? findRecordedItem)(target);
    if (finished && isReplay) {
      this.done({ code: 1, message: `${target} has finished` });
      return;
    }
    const endpoint =
      found?.endpoint ??
      (await lowestLiveEndpoint(this.o.root, this.o.endpoint, this.o.endpointAlive));
    if (!endpoint) {
      this.done({ code: 1, message: `no running claudish MCP server lists ${target}` });
      return;
    }
    let client = await this.connectTo(endpoint);
    if (finished) {
      // a finished session or slot: open its replay, or join the one some server already runs
      let opened: { client: ViewClient; target: string };
      try {
        opened = await this.openReplay(client, target, found?.item ?? recorded);
      } catch (e) {
        // nobody lists it and no server knows it: it is not a session at all
        const unknown =
          e instanceof ViewError && (e.code === "unknown_session" || e.code === "unknown_op");
        if (!found && !recorded && unknown) {
          this.done({ code: 1, message: `no running claudish MCP server lists ${target}` });
          return;
        }
        throw e;
      }
      client = opened.client;
      this.target = opened.target;
      const { items } = await client.request<ViewListResult>("list", { include_finished: true });
      const item = items.find((i) => i.target === this.target);
      if (!item) {
        client.close();
        this.done({ code: 1, message: `${this.target} has finished` });
        return;
      }
      this.item = item;
    } else {
      this.item = (found as LocatedTarget).item;
      if (isReplay) {
        // a running replay is joined on this connection, so it is not reaped while this viewer looks
        try {
          await this.joinReplay(client);
        } catch (e) {
          client.close();
          if (e instanceof ViewError && e.code === "unknown_session") {
            this.done({ code: 1, message: `${target} has finished` });
            return;
          }
          throw e;
        }
      }
    }
    await this.follow(client);
    await this.ensureWatch();
  }

  /** Read the target's rows from `client`, and this terminal's keys and size, until the end. */
  private async follow(client: ViewClient): Promise<void> {
    this.client = client;
    client.on("event", (e) => this.onEvent(e));
    client.on("closed", (why) => {
      if (why === "server_gone") void this.finish({ code: 1, message: "claudish server ended" });
    });
    client.on("reconnected", () => void this.onReconnected());
    if (this.o.pane) this.startTyping();
    this.stops.push(this.o.io.onKeys((chunk, raw) => this.onKeys(chunk, raw)));
    this.stops.push(this.o.io.onResize(() => this.onResize()));
    await this.subscribe();
    this.render();
  }

  /** The connection of the server that started this viewer, once it took the token. */
  private async attachPane(pane: PaneAttachment): Promise<ViewClient> {
    const paths = pane.endpoint
      ? [pane.endpoint]
      : (await liveEndpoints(this.o.root, this.o.endpoint, this.o.endpointAlive)).map((n) =>
          endpointPathOf(this.o.root, n)
        );
    for (const path of paths) {
      const client = await this.dial(path);
      this.paneToken = pane.token;
      try {
        await this.attachTo(client);
        return client;
      } catch (e) {
        client.close();
        if (!(e instanceof ViewError) || e.code !== "forbidden") throw e;
      }
    }
    throw new Error(`no claudish MCP server opened this pane for ${this.target}`);
  }

  /**
   * Spends the token this viewer holds, and keeps the one it is answered. Without an answer it
   * still holds the spent one, which the server takes again from the next connection.
   */
  private async attachTo(client: ViewClient): Promise<void> {
    const r = await client.request<{ token?: string }>(
      "pane.attach",
      { target: this.target, token: this.paneToken, ...this.pictureSize() },
      ATTACH_ANSWER_MS
    );
    this.paneToken = r.token ?? "";
  }

  /** Attaches the connection again; whoever asks while that runs gets the same answer. */
  private regain(): Promise<void> {
    this.regaining ??= this.attachAgain().finally(() => {
      this.regaining = null;
    });
    return this.regaining;
  }

  private async attachAgain(): Promise<void> {
    const end = Date.now() + REGAIN_MS;
    for (;;) {
      if (!this.client || this.ending) throw new ViewError("server_gone", "the viewer is ending");
      try {
        await this.attachTo(this.client);
        return;
      } catch (e) {
        if (!(e instanceof ViewError) || e.code !== "forbidden" || Date.now() >= end) throw e;
        await Bun.sleep(REGAIN_RETRY_MS);
      }
    }
  }

  private startTyping(): void {
    this.typing = new PaneTyping({
      regain: () => this.regain(),
      send: (data) =>
        this.client?.request("input.bytes", { data }, INPUT_ANSWER_MS) ??
        Promise.reject(new ViewError("server_gone", "the connection is closed")),
      changed: () => this.paintStatus(),
    });
    this.o.io.write(BRACKETED_PASTE_ON);
    this.stops.push(() => this.o.io.write(BRACKETED_PASTE_OFF));
  }

  /** This terminal without the status row: what the session's screen has to fit. */
  private pictureSize(): TermSize {
    const t = this.o.io.term();
    return { cols: Math.max(1, t.cols), rows: Math.max(1, t.rows - STATUS_ROWS) };
  }

  private connectTo(endpoint: string): Promise<ViewClient> {
    return this.dial(endpointPathOf(this.o.root, endpoint));
  }

  private dial(path: string): Promise<ViewClient> {
    return ViewClient.connect(path, {
      reconnect: true,
      hello: {
        name: "claudish view",
        kind: "viewer",
        front_end: this.frontEnd.name,
      },
    });
  }

  /**
   * `replay.open` on this connection, so the hold is this viewer's. A replay owned by another
   * server answers `replay_elsewhere`: the viewer joins it on that server by its id.
   */
  private async openReplay(
    client: ViewClient,
    target: string,
    item: ViewItem | null
  ): Promise<{ client: ViewClient; target: string }> {
    const t = parseViewTarget(target);
    const args =
      t?.kind === "team_slot"
        ? {
            run_id: t.runId,
            slot: t.slot,
            ...(item?.kind === "team_slot" ? { path: item.run_path } : {}),
          }
        : { session_id: t?.kind === "session" ? t.sessionId : target };
    try {
      const r = await client.request<{ target: string }>("replay.open", args, REPLAY_OPEN_MS);
      return { client, target: r.target };
    } catch (e) {
      if (!(e instanceof ViewError) || e.code !== "replay_elsewhere" || !e.elsewhere) {
        client.close();
        throw e;
      }
      client.close();
      const there = await this.connectTo(e.elsewhere.endpoint);
      try {
        const r = await there.request<{ target: string }>(
          "replay.open",
          { replay_id: e.elsewhere.replay_id },
          REPLAY_OPEN_MS
        );
        return { client: there, target: r.target };
      } catch (e2) {
        there.close();
        throw e2;
      }
    }
  }

  /** `replay.open {replay_id}`: this connection's hold on a replay that is already running. */
  private async joinReplay(client: ViewClient): Promise<void> {
    const t = parseViewTarget(this.target);
    if (t?.kind !== "replay") return;
    await client.request("replay.open", { replay_id: t.replayId }, REPLAY_OPEN_MS);
  }

  private async subscribe(): Promise<void> {
    await this.client?.request("subscribe", { targets: [this.target], include_finished: true });
  }

  /* ───────────────────────────── the frames ───────────────────────────── */

  private async ensureWatch(): Promise<void> {
    if (this.ending || this.opening) return;
    const path = this.item?.magmux?.view_socket ?? null;
    if (!path) {
      this.streamNote = "waiting for the pane's view socket";
      this.render();
      return;
    }
    if (this.view && !this.view.isEnded && this.viewPath === path) {
      await this.view.watch();
      return;
    }
    this.view?.close();
    this.view = null;
    this.opening = true;
    let opened: MagmuxViewClient;
    try {
      const open = this.o.openView ?? ((p, o) => MagmuxViewClient.open(p, o));
      opened = await open(path, { fps: this.fps });
    } catch (e) {
      this.opening = false;
      this.streamNote = `cannot open the pane's view: ${e instanceof Error ? e.message : String(e)}`;
      this.render();
      // a socket that is not read-only stays refused; one that could not be reached may come up
      if (!(e instanceof MagmuxViewRefused)) this.retryWatch();
      return;
    }
    this.opening = false;
    if (this.ending) {
      opened.close();
      return;
    }
    this.view = opened;
    this.viewPath = path;
    this.streamNote = "";
    opened.setListener({
      frame: (screen, changed, keyframe) => this.onFrame(screen, changed, keyframe),
      ended: (why) => this.onStreamEnded(opened, why),
    });
    await opened.watch();
  }

  private retryWatch(): void {
    if (this.retryTimer || this.ending) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensureWatch();
    }, VIEW_RETRY_MS);
  }

  /** A keyframe carries the pane's own size: the picture follows it, whatever this terminal is. */
  private onFrame(screen: Screen, changed: number[], keyframe: boolean): void {
    if (this.ending) return;
    this.lastScreen = screen;
    if (keyframe) {
      this.painter.size(screen.rows, screen.cols);
      this.painter.clear();
    }
    for (const y of changed) {
      const line = screen.lines[y];
      if (line) this.painter.row(y, line, cellCols(line));
    }
    this.painter.cursor(screen.cur);
    this.paintStatus();
  }

  private onStreamEnded(client: MagmuxViewClient, why: ViewStreamEnd): void {
    if (this.view !== client) return;
    this.view = null;
    this.viewPath = null;
    if (this.ending) return;
    if (why === "disconnected") {
      // the pane's magmux may come back on the same path; the endpoint says when it is gone
      this.streamNote = "the pane's view socket closed; reconnecting";
      this.retryWatch();
    } else {
      this.streamNote = why === "pane_closed" ? "the pane closed" : "the pane's magmux shut down";
    }
    this.render();
  }

  /* ───────────────────────────── the endpoint ───────────────────────────── */

  private onEvent(e: ViewEvent): void {
    if (this.ending) return;
    switch (e.event) {
      case "snapshot": {
        const item = e.items.find((i) => i.target === this.target) ?? null;
        if (!item) {
          // the server opens a session's pane before it lists the session
          if (this.o.pane && !this.item) return;
          void this.end(`${this.target} is no longer listed`);
          return;
        }
        this.onItem(item);
        return;
      }
      case "item.upsert":
        if (e.item.target === this.target) this.onItem(e.item);
        return;
      case "item.remove":
        if (e.target === this.target) void this.end(`${this.target} is no longer listed`);
        return;
      case "server.closing":
        void this.finish({ code: 1, message: "claudish server ended" });
        return;
    }
  }

  private onItem(item: ViewItem): void {
    const pathBefore = this.item?.magmux?.view_socket ?? null;
    this.item = item;
    if (isFinishedItem(item)) {
      void this.end(verdictOf(item));
      return;
    }
    // the pane's view socket appeared or moved: follow it
    if ((item.magmux?.view_socket ?? null) !== pathBefore) void this.ensureWatch();
    this.frontEnd.report({ item, ended: false });
    this.paintStatus();
  }

  private async onReconnected(): Promise<void> {
    if (this.ending) return;
    // the dropped connection's hold went with it. A replay that is gone ends through the new
    // subscription's snapshot, which no longer lists it: a remove sent while the connection was
    // down never reaches this one
    if (this.client) await this.joinReplay(this.client).catch(() => {});
    if (this.client && this.typing)
      await this.regain().then(
        () => this.typing?.attached(null),
        (e) => this.typing?.attached(e)
      );
    await this.subscribe().catch(() => {});
  }

  /* ───────────────────────────── the terminal ───────────────────────────── */

  private onKeys(chunk: string, raw?: Uint8Array): void {
    if (this.typing && !this.ending) {
      this.typing.type(raw ?? Buffer.from(chunk));
      return;
    }
    for (const ch of chunk) {
      if (ch === "q" || ch === "Q" || ch === "\x03") {
        void this.finish({ code: 0, message: "" });
        return;
      }
    }
    if (this.ending && this.o.pane && !this.keptOpen) {
      this.keptOpen = true;
      this.paintStatus("ended");
    }
  }

  /** This terminal changed: the picture is painted again, and a session's own pane says its size. */
  private onResize(): void {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      if (this.o.pane) this.onPaneResized();
      else if (!this.ending) this.render();
    }, this.o.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS);
  }

  private onPaneResized(): void {
    if (!this.ending) {
      this.render();
      // refused while the connection is being replaced: the next attach says the size again
      this.client?.request("pane.size", { ...this.pictureSize() }).catch(() => {});
      return;
    }
    if (this.lastScreen && !this.finished) this.painter.repaint(this.lastScreen);
    this.paintStatus("ended");
  }

  /** Paint the session's current screen, at the pane's size, and the status row. */
  private render(): void {
    if (this.finished) return;
    const screen = this.shownScreen();
    if (screen) this.painter.repaint(screen);
    this.paintStatus();
  }

  /** The status row, most important first: a narrow terminal cuts it from the right. */
  private paintStatus(tone?: StatusTone): void {
    const screen = this.shownScreen();
    const verdict = this.verdict;
    const head = verdict
      ? [verdict]
      : [this.target, this.streamNote, this.item ? stateOf(this.item) : ""];
    if (verdict && this.o.pane) head.push(this.keptOpen ? "q quit" : "any key keeps this, q quits");
    else if (!verdict) head.unshift(this.typing?.note(this.item) ?? "");
    const bits = [...head, this.item?.model ?? "", ...this.geometryBits(screen)];
    if (!verdict) bits.push(this.o.pane ? "close this pane to stop watching" : "q quit");
    const live = screen !== null && !this.streamNote;
    this.painter.status(bits.filter(Boolean).join(" · "), tone ?? (live ? "live" : "waiting"));
  }

  /** The screen on display, once a frame has arrived. */
  private shownScreen(): Screen | null {
    const screen = this.view?.isWatching ? this.view.screen : null;
    return screen && screen.frames > 0 ? screen : null;
  }

  private geometryBits(screen: Screen | null): string[] {
    if (!screen) return [];
    const bits = [`${screen.cols}x${screen.rows}`];
    if (this.painter.clipped()) {
      const t = this.o.io.term();
      bits.push(`CLIPPED to ${t.cols}x${Math.max(0, t.rows - STATUS_ROWS)}`);
    }
    return bits;
  }

  /* ───────────────────────────── the end ───────────────────────────── */

  /** The final screen stays up with its verdict, then the viewer exits. */
  private async end(verdict: string): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    this.verdict = verdict;
    this.frontEnd.report({ item: this.item, ended: true });
    this.paintStatus("ended");
    this.painter.flush();
    await Bun.sleep(this.o.verdictMs ?? (this.o.pane ? PANE_VERDICT_MS : VERDICT_MS));
    if (this.keptOpen) return;
    await this.finish({ code: 0, message: verdict });
  }

  private async finish(outcome: ViewerOutcome): Promise<void> {
    if (this.finished) return;
    this.ending = true;
    this.finished = true;
    for (const t of [this.resizeTimer, this.retryTimer]) if (t) clearTimeout(t);
    for (const stop of this.stops.splice(0)) stop();
    const client = this.client;
    const view = this.view;
    this.view = null;
    if (view) {
      await view.unwatch().catch(() => {});
      view.close();
    }
    client?.close();
    await this.frontEnd.close();
    this.painter.end();
    this.done(outcome);
  }

  private done(outcome: ViewerOutcome): void {
    this.finished = true;
    const settle = this.settle;
    this.settle = null;
    settle?.(outcome);
  }
}
