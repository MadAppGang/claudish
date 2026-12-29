/**
 * The panes of this server's sessions, tied to the sessions: the one-use tokens that prove a viewer
 * is the one started in a session's pane, the session's size, which follows that pane, and the keys
 * the user types in it.
 *
 * The first token's path is all that travels to the pane; the token itself is in no argv,
 * environment, log line or row. An attach spends its token and is answered the next one, which the
 * viewer keeps in memory for a connection it has to make again. The answer can be lost with its
 * connection, so the token spent last is taken again while no other connection is attached.
 *
 * The pane never holds the view. While Claude Code does, the pane's size is only remembered, and it
 * is applied again when that claim ends.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { VisiblePane } from "../pane/contract.js";
import type { KeyAnswer } from "../pane/index.js";
import { ensureSockRoot } from "../pane/pane-launch.js";
import type { PaneSize } from "../pane/pane-size.js";
import { pidMayBeAlive } from "../pane/process-identity.js";
import { ViewError } from "../pane/view-contract.js";
import { STATUS_ROWS } from "../view/ansi-painter.js";
import { NotVisible } from "./mux.js";
import { viewerArgv } from "./self-argv.js";
import { VIEW_PANE_ENDPOINT, VIEW_PANE_TOKEN_FILE } from "./viewer-env.js";
import { type OpenRequest, VisiblePanes } from "./visible-panes.js";

/** A shutdown goes on without a multiplexer that does not answer. */
const SHUTDOWN_MS = 5_000;
/** A viewer gone for longer is not coming back to a connection it lost. */
export const VIEWER_GONE_MS = 15_000;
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
  /** the viewer in the pane of `target` attached, or is gone; may repeat what was said before */
  attached: (target: string, on: boolean) => void;
  /** bytes the user typed in the pane of `target` */
  input: (target: string, bytes: Uint8Array) => Promise<KeyAnswer>;
  /** the row of `target` changed */
  changed: (target: string) => void;
  log: (line: string) => void;
  attachTimeoutMs?: number;
  viewerGoneMs?: number;
}

/** What the owners of sessions and team runs need of their panes. */
export type SessionPanes = Pick<VisibleSessions, "open" | "close" | "current" | "follow">;

interface HeldToken {
  token: string;
  path: string | null;
  /** the token the last attach spent; its viewer still holds it when the answer was lost */
  spent: string | null;
}

interface Attached {
  /** null while its viewer has lost its connection */
  connId: string | null;
  size: PaneSize;
  /** ends the attachment of a viewer that does not come back */
  goneTimer: ReturnType<typeof setTimeout> | null;
}

export class VisibleSessions {
  private readonly panes: VisiblePanes;
  /** the unused token of each target, and the file it is in until it was used once */
  private readonly tokens = new Map<string, HeldToken>();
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
      command: (target) => viewerArgv(o.self, target),
      commandEnv: (target) => this.viewerEnv(target),
      log: o.log,
      attachTimeoutMs: o.attachTimeoutMs,
      onChange: (target, v) => {
        if (v.status !== "opened") {
          this.revoke(target);
          this.detach(target);
        }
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
    for (const target of [...this.attachments.keys()]) this.detach(target);
  }

  /**
   * The viewer in a session's pane names itself on its own connection. Answers the token its next
   * connection attaches with.
   */
  attach(connId: string, target: string, token: string, size: PaneSize): string {
    const held = this.tokens.get(target);
    if (!held || !this.opens(held, connId, target, token))
      throw new ViewError("forbidden", "this token does not open that session's pane");
    if ([...this.attachments].some(([t, a]) => t !== target && a.connId === connId))
      throw new ViewError("forbidden", "this connection already shows another session's pane");
    this.revoke(target);
    const next = freshToken();
    this.tokens.set(target, { token: next, path: null, spent: token });
    const before = this.attachments.get(target);
    if (before?.goneTimer) clearTimeout(before.goneTimer);
    this.attachments.set(target, { connId, size, goneTimer: null });
    this.panes.attached(target);
    this.follow(target);
    return next;
  }

  private opens(held: HeldToken, connId: string, target: string, token: string): boolean {
    if (sameToken(held.token, token)) return true;
    if (held.spent === null || !sameToken(held.spent, token)) return false;
    const other = this.attachments.get(target)?.connId ?? null;
    return other === null || other === connId;
  }

  /** Keys typed in the pane of the session this connection attached to. */
  input(connId: string, bytes: Uint8Array): Promise<KeyAnswer> {
    for (const [target, a] of this.attachments)
      if (a.connId === connId) return this.o.input(target, bytes);
    throw new ViewError("forbidden", "only the viewer in a session's own pane passes keys on");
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

  /** The viewer may only have lost its connection: it has a while to make another one. */
  connectionGone(connId: string): void {
    for (const [target, a] of this.attachments) {
      if (a.connId !== connId) continue;
      a.connId = null;
      a.goneTimer = setTimeout(() => this.detach(target), this.o.viewerGoneMs ?? VIEWER_GONE_MS);
      a.goneTimer.unref?.();
    }
  }

  private detach(target: string): void {
    const a = this.attachments.get(target);
    if (!a) return;
    if (a.goneTimer) clearTimeout(a.goneTimer);
    this.attachments.delete(target);
    this.o.attached(target, false);
  }

  /** The session can be reached now, or nobody holds its view any more. */
  follow(target: string): void {
    if (this.attachments.has(target)) this.o.attached(target, true);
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
    const token = freshToken();
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    this.tokens.set(target, { token, path, spent: null });
    return path;
  }

  private revoke(target: string): void {
    const held = this.tokens.get(target);
    if (!held) return;
    this.tokens.delete(target);
    if (held.path) rmSync(held.path, { force: true });
  }
}

function freshToken(): string {
  return randomBytes(32).toString("hex");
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
