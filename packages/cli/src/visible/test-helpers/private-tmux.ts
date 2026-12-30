/**
 * A tmux server of the test's own, on a socket in a fresh temp directory, started without any
 * tmux.conf. Every client call names that socket and carries no TMUX variable, so nothing here can
 * reach the server the test may be running in.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

export const TMUX = Bun.which("tmux");
export const NO_TMUX_MESSAGE = "tmux not installed — not checked";

/** The variables that name the terminal a process runs in. */
export function withoutTerminal(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && !/^(TMUX|TMUX_PANE|TERM_PROGRAM|HERDR_.*|HC_.*)$/.test(k)) out[k] = v;
  return out;
}

export interface PaneFacts {
  id: string;
  cols: number;
  rows: number;
  left: number;
  top: number;
  pid: number;
  active: boolean;
  owner: string;
  session: string;
}

export class PrivateTmux {
  readonly dir = realpathSync(mkdtempSync("/tmp/vpt-"));
  readonly socket = join(this.dir, "s");

  constructor(cols = 200, rows = 50) {
    this.run("new-session", "-d", "-x", String(cols), "-y", String(rows), "cat");
  }

  run(...args: string[]): string {
    const r = spawnSync(TMUX as string, ["-S", this.socket, "-f", "/dev/null", ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: this.dir, LANG: "en_US.UTF-8", SHELL: "/bin/sh" },
    });
    if (r.status !== 0) throw new Error(`tmux ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }

  /** A command that always prints something, asked again when Bun 1.3.10 hands back nothing. */
  ask(...args: string[]): string {
    for (let i = 0; i < 5; i++) {
      const out = this.run(...args);
      if (out) return out;
    }
    throw new Error(`tmux ${args.join(" ")}: no output`);
  }

  panes(): PaneFacts[] {
    const format =
      "#{pane_id} #{pane_width} #{pane_height} #{pane_left} #{pane_top} #{pane_pid} #{pane_active}|#{@claudish_owner}|#{@claudish_session}";
    return this.ask("list-panes", "-a", "-F", format)
      .split("\n")
      .map((line) => {
        const [facts = "", owner = "", session = ""] = line.split("|");
        const [id = "", cols, rows, left, top, pid, active] = facts.split(" ");
        return {
          id,
          cols: Number(cols),
          rows: Number(rows),
          left: Number(left),
          top: Number(top),
          pid: Number(pid),
          active: active === "1",
          owner,
          session,
        };
      });
  }

  pane(id: string): PaneFacts | undefined {
    return this.panes().find((p) => p.id === id);
  }

  screen(id: string): string {
    return this.run("capture-pane", "-p", "-t", id);
  }

  /** The environment of a process that runs in pane `id`. */
  envIn(id: string): Record<string, string> {
    return { TMUX: `${this.socket},1,0`, TMUX_PANE: id, PATH: process.env.PATH ?? "" };
  }

  stop(): void {
    try {
      this.run("kill-server");
    } catch {
      // the test ended it
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}
