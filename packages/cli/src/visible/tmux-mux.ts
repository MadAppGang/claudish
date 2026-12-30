/**
 * tmux, through its own client on the caller's server socket.
 *
 * A pane is opened empty, marked with two pane options, and only then given its program, so no
 * program of ours ever runs in a pane without a mark. tmux never uses a pane id twice while its
 * server runs, and the marks are read again before a pane is closed.
 */

import {
  type Mux,
  NotVisible,
  type OwnedPane,
  type SplitRequest,
  type SplitResult,
  shellQuote,
  splitCells,
} from "./mux.js";

type Env = Readonly<Record<string, string | undefined>>;

const TMUX_TIMEOUT_MS = 5_000;
export const OWNER_OPTION = "@claudish_owner";
export const SESSION_OPTION = "@claudish_session";
const MARK_FORMAT = `#{pane_id}|#{${OWNER_OPTION}}|#{${SESSION_OPTION}}`;

class TmuxFailed extends Error {
  constructor(
    readonly stderr: string,
    readonly timedOut: boolean
  ) {
    super(timedOut ? "tmux did not answer" : stderr || "tmux failed");
  }
}

/** tmux ends a command at a word whose last character is an unescaped semicolon. */
function word(arg: string): string {
  return arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg;
}

/** `-c` is a tmux format, where `#` starts an expansion. */
function literalFormat(text: string): string {
  return text.replaceAll("#", "##");
}

/** The server ended, and its panes with it; one that did not answer in time may still run. */
function serverGone(e: unknown): boolean {
  return (
    e instanceof TmuxFailed &&
    !e.timedOut &&
    /no server running|error connecting|lost server|server exited/i.test(e.stderr)
  );
}

export class TmuxMux implements Mux {
  readonly name = "tmux" as const;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly binary: string,
    private readonly socket: string,
    readonly caller: string,
    env: Env
  ) {
    const { TMUX: _tmux, TMUX_PANE: _pane, ...rest } = env;
    this.env = { ...rest } as NodeJS.ProcessEnv;
  }

  /**
   * What one tmux client printed. A client that does not end within the limit is an error of its own,
   * since one that is stopped exits 0 without output. `execFile` is no substitute: on Bun 1.3.10 it
   * now and then never reports a client that has ended.
   */
  private async run(args: string[]): Promise<string> {
    const client = Bun.spawn([this.binary, "-S", this.socket, ...args], {
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(() => {
        client.kill();
        reject(new TmuxFailed("", true));
      }, TMUX_TIMEOUT_MS);
    });
    const ended = Promise.all([
      new Response(client.stdout).text(),
      new Response(client.stderr).text(),
      client.exited,
    ]);
    try {
      const [stdout, stderr, code] = await Promise.race([ended, late]);
      if (code !== 0) throw new TmuxFailed(stderr.trim(), false);
      return stdout;
    } finally {
      clearTimeout(limit);
    }
  }

  async measure(pane: string) {
    const format = "#{pane_id} #{pane_width} #{pane_height} #{window_zoomed_flag}";
    const out = await this.run(["list-panes", "-t", pane, "-F", format]).catch((e: Error) => {
      throw new NotVisible(`tmux cannot read pane ${pane} (${e.message})`);
    });
    for (const line of out.split("\n")) {
      const [id, cols, rows, zoomed] = line.split(" ");
      if (id === pane) return { cols: Number(cols), rows: Number(rows), zoomed: zoomed === "1" };
    }
    throw new NotVisible(`tmux has no pane ${pane}`);
  }

  async split(r: SplitRequest): Promise<SplitResult> {
    const across = r.direction === "right";
    const cells = splitCells(across ? r.from.cols : r.from.rows, r.share).next;
    const out = await this.run([
      "split-window",
      "-d",
      across ? "-h" : "-v",
      "-t",
      r.target,
      "-l",
      String(cells),
      "-c",
      word(literalFormat(r.cwd)),
      "-P",
      "-F",
      "#{pane_id} #{pane_width} #{pane_height}",
      "",
    ]).catch((e: Error) => {
      throw new NotVisible(`tmux did not split pane ${r.target} (${e.message})`);
    });
    const [id = "", cols, rows] = out.trim().split(" ");
    if (!/^%\d+$/.test(id)) throw new NotVisible("tmux did not name the pane it opened");
    const pane: OwnedPane = { id, owner: this.caller, session: r.session };
    try {
      await this.run(this.startArgs(pane, r));
    } catch (e) {
      // without an answer the viewer may still start, and its attach tells
      if (e instanceof TmuxFailed && e.timedOut)
        return { pane, size: { cols: Number(cols), rows: Number(rows) } };
      // the split named this pane a moment ago and nothing runs in it
      await this.run(["kill-pane", "-t", id]).catch(() => {});
      throw new NotVisible(`tmux did not start the viewer (${(e as Error).message})`);
    }
    return { pane, size: { cols: Number(cols), rows: Number(rows) } };
  }

  /** One client call: mark the pane, then start its program. */
  private startArgs(pane: OwnedPane, r: SplitRequest): string[] {
    const option = (name: string, value: string): string[] => [
      "set-option",
      "-p",
      "-t",
      pane.id,
      name,
      word(value),
      ";",
    ];
    // one word would be run by a shell, several are run as they are
    const program = r.argv.length === 1 ? [shellQuote(r.argv[0] as string)] : r.argv;
    return [
      ...option(OWNER_OPTION, pane.owner),
      ...option(SESSION_OPTION, pane.session),
      // the pane closes with its program, whatever the user's default for other panes is
      ...option("remain-on-exit", "off"),
      "respawn-pane",
      "-t",
      pane.id,
      "-c",
      word(literalFormat(r.cwd)),
      ...Object.entries(r.env).flatMap(([k, v]) => ["-e", word(`${k}=${v}`)]),
      "--",
      ...program.map(word),
    ];
  }

  /** The panes of this server that carry the mark they were opened with. */
  private async marked(): Promise<Set<string>> {
    const out = await this.run(["list-panes", "-a", "-F", MARK_FORMAT]);
    // a running server has a pane and ends each line: anything else is not its whole answer
    if (!out.endsWith("\n")) throw new TmuxFailed("", true);
    return new Set(out.split("\n").filter(Boolean));
  }

  private static markOf(p: OwnedPane): string {
    return `${p.id}|${p.owner}|${p.session}`;
  }

  async gone(panes: readonly OwnedPane[]): Promise<Set<string>> {
    let marked: Set<string>;
    try {
      marked = await this.marked();
    } catch (e) {
      if (!serverGone(e)) return new Set();
      marked = new Set();
    }
    return new Set(panes.filter((p) => !marked.has(TmuxMux.markOf(p))).map((p) => p.id));
  }

  async close(pane: OwnedPane): Promise<boolean> {
    try {
      if (!(await this.marked()).has(TmuxMux.markOf(pane))) return true;
    } catch (e) {
      return serverGone(e);
    }
    await this.run(["kill-pane", "-t", pane.id]).catch(() => {});
    return true;
  }
}
