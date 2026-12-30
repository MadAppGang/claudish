/**
 * The keys typed in a session's own pane, on their way to the server that started it.
 *
 * One `input.bytes` is in flight at a time; what is typed meanwhile goes into the next one. Bytes
 * whose answer never came are not sent again, since they may have arrived, and nothing typed while
 * there is no connection is kept: sent later it could answer a dialog the user never saw. The pane can
 * be there before its session: the server took nothing then, so the same bytes are offered again. It
 * took nothing from a connection that is not attached either: those bytes are offered once more after
 * the connection attached again.
 */

import { MAX_HELD_BYTES } from "../pane/user-keys.js";
import { ViewError, type ViewItem } from "../pane/view-contract.js";

export const BRACKETED_PASTE_ON = "\x1b[?2004h";
export const BRACKETED_PASTE_OFF = "\x1b[?2004l";
/** The most bytes one `input.bytes` carries. */
export const MAX_INPUT_BYTES = 16_384;
/** How often keys typed before the session exists are offered to it. */
const EARLY_RETRY_MS = 100;
const STARTING = "starting: typed keys go in when ready";

export interface PaneTypingOptions {
  /** one `input.bytes` with this base64; rejects when the connection ended before the answer */
  send: (data: string) => Promise<unknown>;
  /** attaches this connection again; rejects when the server refuses it */
  regain: () => Promise<unknown>;
  /** `note` may read differently now */
  changed: () => void;
}

/** What the user is told about keys that did not go in. */
const REFUSED: Readonly<Record<string, string>> = {
  busy: "keys not sent: too many are waiting",
  lost: "keys may be lost: Claude Code did not take them",
  forbidden: "keys not sent: this pane lost its session",
  server_gone: "keys may be lost: claudish did not answer",
};

function reasonOf(e: unknown): string {
  return e instanceof ViewError && e.code === "forbidden" ? e.code : "server_gone";
}

export class PaneTyping {
  private waiting: Uint8Array[] = [];
  private inFlight = false;
  /** the server took nothing, and what is typed waits to be offered again */
  private holding = false;
  /** why the last keys did not go in, a key of `REFUSED` */
  private refusal: string | null = null;

  constructor(private readonly o: PaneTypingOptions) {}

  type(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    const waiting = this.waiting.reduce((n, b) => n + b.byteLength, 0);
    if (this.holding && waiting + bytes.byteLength > MAX_HELD_BYTES) {
      this.refuse("busy");
      return;
    }
    this.waiting.push(bytes);
    void this.pump();
  }

  /** The new connection took the token this viewer held (null), refused it or never answered. */
  attached(failure: unknown): void {
    this.refuse(failure === null ? null : reasonOf(failure));
  }

  /** What the status row says about the keys of this pane now; null when they simply go in. */
  note(item: ViewItem | null): string | null {
    const state = item && item.kind !== "replay" ? item.state : "STARTING";
    if (state === "AWAITING_DIALOG") return "answer the dialog here";
    const starting = state === "STARTING";
    const keys = item && item.kind !== "replay" ? item.pane_keys : undefined;
    if (keys === "dropped") return "keys dropped: a dialog opened";
    if (keys === "held" && !starting) return "sending a prompt";
    const refused = this.refusal === null ? null : (REFUSED[this.refusal] ?? null);
    return refused ?? (starting ? STARTING : null);
  }

  private refuse(reason: string | null): void {
    if (this.refusal === reason) return;
    this.refusal = reason;
    this.o.changed();
  }

  private async pump(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      let regained = false;
      while (this.waiting.length > 0) {
        const typed = Buffer.concat(this.waiting);
        this.waiting = typed.length > MAX_INPUT_BYTES ? [typed.subarray(MAX_INPUT_BYTES)] : [];
        const data = typed.subarray(0, MAX_INPUT_BYTES).toString("base64");
        try {
          const r = (await this.o.send(data)) as { accepted?: boolean; reason?: string } | null;
          regained = false;
          this.holding = r?.accepted === false && r.reason === "starting";
          if (this.holding) {
            this.waiting.unshift(typed.subarray(0, MAX_INPUT_BYTES));
            await Bun.sleep(EARLY_RETRY_MS);
            continue;
          }
          this.refuse(r?.accepted === false ? (r.reason ?? null) : null);
        } catch (e) {
          const reason = reasonOf(e);
          if (reason === "forbidden" && !regained) {
            this.waiting.unshift(typed.subarray(0, MAX_INPUT_BYTES));
            this.holding = true;
            regained = await this.o.regain().then(
              () => true,
              () => false
            );
            if (regained) continue;
          }
          this.waiting = [];
          this.holding = false;
          regained = false;
          this.refuse(reason);
        }
      }
    } finally {
      this.inFlight = false;
    }
  }
}
