/**
 * A stand-in for herdr's socket with panes that can be split, read, typed into and closed. Test
 * only. It records every request, so a test can say which panes were touched and which never were.
 */

import { rmSync } from "node:fs";
import { type Server, type Socket, createServer } from "node:net";

type Json = Record<string, unknown>;

export interface FakePane {
  pane_id: string;
  terminal_id: string;
  cols: number;
  rows: number;
}

/** A method answers a result, an error code, or nothing at all (`drop`: the socket just closes). */
type Answer = { result: Json } | { error: string } | "drop";

export class FakeHerdrPanes {
  readonly calls: Array<{ method: string; params: Json }> = [];
  readonly panes = new Map<string, FakePane>();
  zoomed = false;
  /** what `pane.read` answers, one per call; the last one repeats */
  screens = ["$ "];
  /** answers given instead of the normal one, by method */
  readonly override = new Map<string, () => Answer>();
  private next = 1;
  private readonly server: Server;

  private constructor(readonly path: string) {
    this.server = createServer((sock) => this.accept(sock));
  }

  static async start(path: string): Promise<FakeHerdrPanes> {
    const f = new FakeHerdrPanes(path);
    await new Promise<void>((resolve, reject) => {
      f.server.once("error", reject);
      f.server.listen(path, resolve);
    });
    return f;
  }

  add(pane: Partial<FakePane> & { pane_id: string }): FakePane {
    const p = { terminal_id: `term-${this.next++}`, cols: 200, rows: 50, ...pane };
    this.panes.set(p.pane_id, p);
    return p;
  }

  callsOf(method: string): Json[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  /** Every pane id a request that changes something named. */
  touched(): string[] {
    const reads = new Set(["pane.get", "pane.layout", "pane.read"]);
    return this.calls
      .filter((c) => !reads.has(c.method))
      .map((c) => String(c.params.pane_id ?? c.params.target_pane_id));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(this.path, { force: true });
  }

  private accept(sock: Socket): void {
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const m = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: Json };
      this.calls.push({ method: m.method, params: m.params });
      const answer = this.override.get(m.method)?.() ?? this.answer(m.method, m.params);
      if (answer === "drop") {
        sock.destroy();
        return;
      }
      const body =
        "error" in answer
          ? { error: { code: answer.error, message: answer.error } }
          : { result: answer.result };
      sock.end(`${JSON.stringify({ id: m.id, ...body })}\n`);
    });
  }

  private answer(method: string, params: Json): Answer {
    const id = String(params.pane_id ?? params.target_pane_id);
    const pane = this.panes.get(id);
    if (!pane) return { error: "pane_not_found" };
    switch (method) {
      case "pane.layout":
        return {
          result: {
            type: "pane_layout",
            layout: {
              zoomed: this.zoomed,
              panes: [...this.panes.values()].map((p) => ({
                pane_id: p.pane_id,
                focused: false,
                rect: { x: 0, y: 0, width: p.cols, height: p.rows },
              })),
            },
          },
        };
      case "pane.split":
        return this.split(pane, params);
      case "pane.get":
        return { result: { type: "pane_info", pane: { ...pane } } };
      case "pane.read": {
        const text = this.screens.length > 1 ? this.screens.shift() : this.screens[0];
        return { result: { type: "pane_read", read: { text } } };
      }
      case "pane.send_input":
        return { result: { type: "ok" } };
      case "pane.close":
        this.panes.delete(id);
        return { result: { type: "ok" } };
      default:
        return { error: "unknown_method" };
    }
  }

  private split(from: FakePane, params: Json): Answer {
    const keeps = params.ratio as number;
    const side = params.direction === "right" ? "cols" : "rows";
    const total = from[side] - 1;
    const kept = Math.round(total * keeps);
    const made = this.add({
      ...from,
      pane_id: `w1:p${this.next}`,
      terminal_id: `term-new-${this.next}`,
      [side]: total - kept,
    });
    from[side] = kept;
    return { result: { type: "pane_info", pane: { ...made } } };
  }
}
