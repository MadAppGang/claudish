/**
 * The panes of this server's sessions, tied to the sessions: the one-use token that proves a viewer
 * is the one started in a session's pane, and the session's size, which follows that pane.
 *
 * The token's path is all that travels to the pane; the token itself is in no argv, environment,
 * log line or answer. The pane never holds the view. While Claude Code does, the pane's size is
 * only remembered, and it is applied again when that claim ends.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { VisiblePane } from "../pane/contract.js";
import { ensureSockRoot } from "../pane/pane-launch.js";
import type { PaneSize } from "../pane/pane-size.js";
import { pidMayBeAlive } from "../pane/process-identity.js";
import { ViewError } from "../pane/view-contract.js";
import { STATUS_ROWS } from "../view/ansi-painter.js";
import { NotVisible } from "./mux.js";
import { VIEW_PANE_ENDPOINT, VIEW_PANE_TOKEN_FILE } from "./viewer-env.js";
import { type OpenRequest, VisiblePanes } from "./visible-panes.js";

/** A shutdown goes on without a multiplexer that does not answer. */
const SHUTDOWN_MS = 5_000;
const TOKEN_FILE = /^pane-token-(\d+)-[0-9a-f]{16}$/;

/** What the pane's viewer needs from this server's environment. */
const PASSED_ON = ["CLAUDISH_BIN", "CLAUDISH_PANE_ROOT", "CLAUDISH_HERDR", "CLAUDISH_HERDR_TITLE"];

export interface VisibleSessionsOptions {
  env: Readonly<Record<string, string | undefined>>;
  root: string;
  /** the argv that runs this claudish */
  self: readonly string[];
  /** the local view socket's path; null when it is off */
  endpoint: () => Promise<string | null>;
  /** whether Claude Code holds the view of `target` now */
  held: (target: string) => boolean;
  /** sizes the session of `target` without taking its view; nothing when there is none yet */
  resize: (target: string, size: PaneSize) => Promise<void>;
  /** the row of `target` changed */
  changed: (target: string) => void;
  log: (line: string) => void;
  attachTimeoutMs?: number;
}

/** What the owners of sessions and team runs need of their panes. */
export type SessionPanes = Pick<VisibleSessions, "open" | "close" | "current" | "follow">;

interface Attached {
  connId: string;
  size: PaneSize;
}

export class VisibleSessions {
  private readonly panes: VisiblePanes;
  private readonly tokens = new Map<string, { token: string; path: string }>();
  /** the attached viewer of each target */
  private readonly attachments = new Map<string, Attached>();
  /** targets whose resize is running, and whether another one is due after it */
  private readonly resizing = new Map<string, { again: boolean }>();
  private endpointPath: string | null = null;

  constructor(private readonly o: VisibleSessionsOptions) {
    sweepTokenFiles(o.root);
    this.panes = new VisiblePanes({
      env: o.env,
      root: o.root,
      command: (target) => [...o.self, "view", target],
      commandEnv: (target) => this.viewerEnv(target),
      log: o.log,
      attachTimeoutMs: o.attachTimeoutMs,
      onChange: (target, v) => {
        if (v.status !== "opened") this.revoke(target);
        o.changed(target);
      },
    });
  }

  /**
   * Opens the pane of a session that is about to start. Answers the size the session should start
   * at: the new pane's, less the row the viewer keeps for its status line.
   */
  async open(r: OpenRequest): Promise<PaneSize | null> {
    this.endpointPath ??= await this.o.endpoint().catch(() => null);
    const { visible, size } = await this.panes.open(r);
    if (visible.status !== "opened") this.revoke(r.target);
    return size ? { cols: size.cols, rows: Math.max(1, size.rows - STATUS_ROWS) } : null;
  }

  current(target: string): VisiblePane | undefined {
    return this.panes.current(target);
  }

  /** The session never started: its pane goes. */
  close(target: string): Promise<void> {
    return this.panes.close(target);
  }

  async shutdown(): Promise<void> {
    await Promise.race([this.panes.shutdown(), Bun.sleep(SHUTDOWN_MS)]);
    for (const target of [...this.tokens.keys()]) this.revoke(target);
    this.attachments.clear();
  }

  /** The viewer in a session's pane names itself, once, on its own connection. */
  attach(connId: string, target: string, token: string, size: PaneSize): void {
    const held = this.tokens.get(target);
    if (!held || !sameToken(held.token, token))
      throw new ViewError("forbidden", "this token does not open that session's pane");
    this.revoke(target);
    this.attachments.set(target, { connId, size });
    this.panes.attached(target);
    this.follow(target);
  }

  /** The pane of an attached viewer has a new size. */
  size(connId: string, size: PaneSize): void {
    for (const [target, a] of this.attachments) {
      if (a.connId !== connId) continue;
      a.size = size;
      this.follow(target);
      return;
    }
    throw new ViewError("forbidden", "only the viewer in a session's own pane reports a size");
  }

  connectionGone(connId: string): void {
    for (const [target, a] of this.attachments)
      if (a.connId === connId) this.attachments.delete(target);
  }

  /** The session can be sized now, or nobody holds its view any more. */
  follow(target: string): void {
    const running = this.resizing.get(target);
    if (running) {
      running.again = true;
      return;
    }
    void this.applySize(target);
  }

  private async applySize(target: string): Promise<void> {
    const state = { again: true };
    this.resizing.set(target, state);
    try {
      while (state.again) {
        state.again = false;
        const a = this.attachments.get(target);
        if (!a || this.o.held(target)) return;
        await this.o.resize(target, a.size);
      }
    } catch (e) {
      this.o.log(`[visible] ${target}: resize failed (${(e as Error).message})`);
    } finally {
      this.resizing.delete(target);
    }
  }

  private viewerEnv(target: string): Record<string, string> {
    if (!this.endpointPath) throw new NotVisible("the local view socket is off");
    const env: Record<string, string> = { [VIEW_PANE_ENDPOINT]: this.endpointPath };
    for (const name of PASSED_ON) {
      const value = this.o.env[name];
      if (value) env[name] = value;
    }
    env[VIEW_PANE_TOKEN_FILE] = this.mint(target);
    return env;
  }

  /** A fresh token for `target`, in a file only this user reads. Answers the file's path. */
  private mint(target: string): string {
    this.revoke(target);
    const root = ensureSockRoot(this.o.root);
    const path = join(root, `pane-token-${process.pid}-${randomBytes(8).toString("hex")}`);
    const token = randomBytes(32).toString("hex");
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    this.tokens.set(target, { token, path });
    return path;
  }

  private revoke(target: string): void {
    const held = this.tokens.get(target);
    if (!held) return;
    this.tokens.delete(target);
    rmSync(held.path, { force: true });
  }
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Token files of servers that died before their viewer attached. */
function sweepTokenFiles(root: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = TOKEN_FILE.exec(name)?.[1];
    if (pid && !pidMayBeAlive(Number(pid))) rmSync(join(root, name), { force: true });
  }
}
