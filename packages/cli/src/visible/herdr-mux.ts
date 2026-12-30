/**
 * herdr, through its socket. A herdr pane is born with the user's shell and `pane.split` takes no
 * command, so the viewer starts as one typed line, `exec <command>`, sent once.
 *
 * A reply that never came is not a refusal: the pane may exist, and nothing says which one it is.
 * No pane is touched after it.
 */

import { HerdrApiError, type HerdrSocket } from "../herdr/herdr-socket.js";
import type { PaneSize } from "../pane/pane-size.js";
import { herdrRecordPath, removeHerdrRecord, writeHerdrRecord } from "./herdr-records.js";
import {
  type Mux,
  NotVisible,
  type OwnedPane,
  type SplitRequest,
  type SplitResult,
  shellQuote,
} from "./mux.js";

/** How long the shell may take to draw its prompt before the line is typed anyway. */
const PROMPT_WAIT_MS = 5_000;
const PROMPT_POLL_MS = 100;

interface LayoutPane {
  pane_id?: string;
  rect?: { width?: number; height?: number };
}
interface PaneInfo {
  pane?: { pane_id?: string; terminal_id?: string };
}

export class HerdrMux implements Mux {
  readonly name = "herdr" as const;

  constructor(
    private readonly herdr: HerdrSocket,
    readonly caller: string,
    private readonly root: string,
    private readonly promptWaitMs: number = PROMPT_WAIT_MS
  ) {}

  async measure(pane: string) {
    const { layout } = await this.herdr
      .request<{ layout?: { zoomed?: boolean; panes?: LayoutPane[] } }>("pane.layout", {
        pane_id: pane,
      })
      .catch((e: Error) => {
        throw new NotVisible(`herdr cannot read pane ${pane} (${e.message})`);
      });
    const rect = layout?.panes?.find((p) => p.pane_id === pane)?.rect;
    if (!rect?.width || !rect.height) throw new NotVisible(`herdr has no pane ${pane}`);
    return { cols: rect.width, rows: rect.height, zoomed: layout?.zoomed === true };
  }

  async split(r: SplitRequest): Promise<SplitResult> {
    const answer = await this.herdr
      .request<PaneInfo>("pane.split", {
        target_pane_id: r.target,
        direction: r.direction,
        // herdr's ratio is what the target keeps
        ratio: 1 - r.share,
        cwd: r.cwd,
        env: r.env,
        focus: false,
      })
      .catch((e: Error) => {
        throw new NotVisible(
          e instanceof HerdrApiError
            ? `herdr did not split pane ${r.target} (${e.message})`
            : "herdr did not reply to the split, so claudish does not know whether a pane opened"
        );
      });
    const id = answer.pane?.pane_id;
    const terminalId = answer.pane?.terminal_id;
    if (!id || !terminalId) throw new NotVisible("herdr did not name the pane it opened");
    const recordPath = herdrRecordPath(this.root, this.herdr.path, id);
    const pane: OwnedPane = { id, owner: this.caller, session: r.session, terminalId, recordPath };
    try {
      writeHerdrRecord(this.root, recordPath, {
        version: 1,
        pane_id: id,
        terminal_id: terminalId,
        owner_pane_id: this.caller,
        session: r.session,
        server_pid: process.pid,
        created_at: new Date().toISOString(),
      });
      await this.promptDrawn(id, r.signal);
      if (r.signal.aborted) throw new NotVisible("the server is shutting down");
      await this.typeOnce(id, `exec ${r.argv.map(shellQuote).join(" ")}`);
    } catch (e) {
      await this.close(pane);
      throw e instanceof NotVisible
        ? e
        : new NotVisible(`the viewer did not start in herdr (${(e as Error).message})`);
    }
    return { pane, size: await this.sizeOf(id) };
  }

  /**
   * A line typed before the shell reads its keyboard can be lost to its startup, so this waits for
   * text on the screen that two reads in a row agree on. A shell may have an empty prompt: the wait
   * ends on its own.
   */
  private async promptDrawn(id: string, signal: AbortSignal): Promise<void> {
    const end = Date.now() + this.promptWaitMs;
    let before = "";
    while (Date.now() < end && !signal.aborted) {
      let text: string;
      try {
        const r = await this.herdr.request<{ read?: { text?: string } }>("pane.read", {
          pane_id: id,
          source: "visible",
        });
        text = (r.read?.text ?? "").trim();
      } catch (e) {
        if (e instanceof HerdrApiError) return;
        text = "";
      }
      if (text && text === before) return;
      before = text;
      await Bun.sleep(PROMPT_POLL_MS);
    }
  }

  /** Never sent again: without a reply the line may already run, and the viewer's attach tells. */
  private async typeOnce(id: string, text: string): Promise<void> {
    try {
      await this.herdr.request("pane.send_input", { pane_id: id, text, keys: ["enter"] });
    } catch (e) {
      if (e instanceof HerdrApiError) throw e;
    }
  }

  private async sizeOf(id: string): Promise<PaneSize | null> {
    try {
      const { cols, rows } = await this.measure(id);
      return { cols, rows };
    } catch {
      return null;
    }
  }

  /** What `pane.get` says about the recorded pane. */
  private async look(pane: OwnedPane): Promise<"ours" | "gone" | "unknown"> {
    try {
      const r = await this.herdr.request<PaneInfo>("pane.get", { pane_id: pane.id });
      const terminal = r.pane?.terminal_id;
      if (!terminal) return "unknown";
      return terminal === pane.terminalId ? "ours" : "gone";
    } catch (e) {
      return e instanceof HerdrApiError && /not_found/.test(e.code) ? "gone" : "unknown";
    }
  }

  async gone(panes: readonly OwnedPane[]): Promise<Set<string>> {
    const seen = await Promise.all(panes.map((p) => this.look(p)));
    const gone = panes.filter((_, i) => seen[i] === "gone");
    for (const p of gone) if (p.recordPath) removeHerdrRecord(p.recordPath);
    return new Set(gone.map((p) => p.id));
  }

  async close(pane: OwnedPane): Promise<boolean> {
    const seen = await this.look(pane);
    if (seen === "unknown") return false;
    if (seen === "ours")
      await this.herdr.request("pane.close", { pane_id: pane.id }).catch(() => {});
    if (pane.recordPath) removeHerdrRecord(pane.recordPath);
    return true;
  }
}
