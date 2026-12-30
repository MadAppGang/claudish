/**
 * The keys a user types in a session's own terminal pane, on their way to Claude Code.
 *
 * Bytes arrive in pieces cut anywhere. A character split over two pieces is put together again,
 * and the three spellings of ctrl-z are taken out: Claude Code answers it by suspending itself,
 * and a headless pane has no shell to bring it back.
 *
 * A control key goes in apart from the text around it (`key-writes.ts`): together they would be read
 * as pasted text, and an Enter would not submit. It also keeps a moment's distance (`KEY_PAUSE_MS`).
 *
 * The owner says for each piece whether it goes in now, waits, or is refused (`KeyRoute`). Waiting
 * keys go in later in the order typed, or are dropped when a dialog opened meanwhile: typed for the
 * input box, they would answer that dialog. The same holds for keys already on their way, which wait
 * for the write before them: each one typed for the box is written only while the box is there
 * (`KeyTarget`). Keys typed at a dialog go to it. No key is logged.
 */

import { StringDecoder } from "node:string_decoder";
import { type KeyWrite, PasteMarks, type TypedText, writesOf } from "./key-writes.js";

/** The most decoded bytes one piece may carry. */
export const MAX_KEY_BYTES = 16_384;
/** The most bytes held while Claude Code starts or claudish types. */
export const MAX_HELD_BYTES = 64 * 1024;
/**
 * How long a piece that ends inside a possible ctrl-z sequence waits for its rest. A terminal
 * writes a key's sequence at once, so the rest is already on its way; a lone Escape is such a
 * piece too and must not feel late.
 */
const SEQUENCE_REST_MS = 40;
/**
 * The least time between a control key and the write before or after it. While Claude Code draws, it
 * reads two writes at once, and then takes the key for pasted text. Measured on 2.1.358 with a write
 * right behind a cleared box: no pause, 11 of 12 read together; 5 ms, none of 12; 10 ms on a loaded
 * machine, none of 12. A person's own keys are further apart than this.
 */
export const KEY_PAUSE_MS = 20;
/** How often keys on their way ask again what they would reach. */
const TARGET_POLL_MS = 20;

/** ctrl-z as a byte, and as the two escape sequences of an extended keyboard protocol. */
const SUSPEND_SEQUENCES = ["\x1b[122;5u", "\x1b[27;5;122~"] as const;
const SUSPEND_KEYS = ["\x1a", ...SUSPEND_SEQUENCES] as const;

export type KeyRefusal = "starting" | "ended" | "busy" | "lost";
export type KeyAnswer = { accepted: true } | { accepted: false; reason: KeyRefusal };
/** What happens to a piece that arrives now. */
export type KeyRoute = "pass" | "hold" | "ended" | "busy";

/** What a key written now would reach: the input box, a dialog or panel over it, or not known yet. */
export type KeyTarget = "box" | "cover" | "unsure";

export interface UserKeysOwner {
  route(): KeyRoute;
  /** `unsure` is never the answer for long. */
  target(): KeyTarget;
  /** False when the text may not have reached the pane. */
  write(text: string): Promise<boolean>;
  /** What `held` or `dropped` say has changed. */
  changed(): void;
}

/** The length of the longest end of `text` that a ctrl-z sequence begins with. */
function openSequence(text: string): number {
  const longest = Math.max(...SUSPEND_SEQUENCES.map((s) => s.length)) - 1;
  for (let n = Math.min(longest, text.length); n > 0; n--) {
    const end = text.slice(-n);
    if (SUSPEND_SEQUENCES.some((s) => s.length > n && s.startsWith(end))) return n;
  }
  return 0;
}

function withoutSuspend(text: string): string {
  let out = text;
  for (const key of SUSPEND_KEYS) out = out.replaceAll(key, "");
  return out;
}

export class UserKeys {
  private decoder = new StringDecoder("utf8");
  /** the end of the last piece, while it may still become a ctrl-z sequence */
  private open = "";
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  /** the box was there when `open` was typed */
  private openForBox = false;
  private paste = new PasteMarks();
  private held: TypedText[] = [];
  private heldBytes = 0;
  private writing = 0;
  private lastWrite = { at: 0, control: false };
  private line: Promise<unknown> = Promise.resolve();
  private lastKey = 0;
  private droppedNote = false;
  private count = 0;
  private lost = 0;

  constructor(private readonly owner: UserKeysOwner) {}

  /** When the user's last key came to be written, or was written; 0 before the first. */
  get lastKeyAt(): number {
    return this.lastKey;
  }

  /**
   * Rises with every key of the user's that went to the pane, was refused or was dropped, and is
   * never reset. Keys that only wait do not count until one of these happens to them (`pending`).
   */
  get used(): number {
    return this.count;
  }

  /** What `used` was when a key's write last got no answer: that key may still land. 0: none did. */
  get lostAt(): number {
    return this.lost;
  }

  /** Keys are on their way to the pane, or wait to go. */
  get pending(): boolean {
    return this.writing > 0 || this.held.length > 0 || this.open !== "";
  }

  /** Keys are being written to the pane; held ones do not count. */
  get writes(): boolean {
    return this.writing > 0;
  }

  get holding(): boolean {
    return this.held.length > 0;
  }

  /** Keys typed for the box were dropped because a dialog opened, and nothing was typed since. */
  get dropped(): boolean {
    return this.droppedNote;
  }

  async input(bytes: Uint8Array): Promise<KeyAnswer> {
    const route = this.owner.route();
    if (route !== "pass" && route !== "hold") {
      this.count++;
      this.restart();
      // the rest of a paste is still pasted text when its start was refused
      this.paste.parts(Buffer.from(bytes).toString("latin1"));
      return { accepted: false, reason: route };
    }
    const waits = route === "hold" || this.held.length > 0;
    if (waits && this.heldBytes + bytes.byteLength > MAX_HELD_BYTES) {
      this.count++;
      return { accepted: false, reason: "busy" };
    }
    if (!waits) {
      this.count++;
      this.lastKey = Date.now();
    }
    if (this.droppedNote) {
      this.droppedNote = false;
      this.owner.changed();
    }
    const forBox = this.owner.target() === "box";
    const text = this.take(this.open + this.decoder.write(Buffer.from(bytes)));
    this.openForBox = forBox;
    if (!text) return { accepted: true };
    if (waits) {
      this.hold(text);
      return { accepted: true };
    }
    return (await this.send(this.paste.parts(text), forBox))
      ? { accepted: true }
      : { accepted: false, reason: "lost" };
  }

  /** Send the held keys, in the order typed. */
  release(): void {
    if (this.held.length === 0) return;
    const held = this.held;
    this.forgetHeld();
    void this.send(held, true);
    this.owner.changed();
  }

  /** A dialog opened over the box the held keys were typed for. */
  drop(): void {
    if (this.held.length === 0) return;
    this.forgetHeld();
    this.restart();
    this.noteDropped();
  }

  private noteDropped(): void {
    this.droppedNote = true;
    this.owner.changed();
  }

  /** The user's pane is gone, or the session ended: nothing typed there goes in any more. */
  clear(): void {
    this.forgetHeld();
    this.restart();
    this.paste = new PasteMarks();
    this.droppedNote = false;
  }

  /** Held keys end here on every way: written, dropped, or lost with the user's pane. */
  private forgetHeld(): void {
    if (this.held.length > 0) this.count++;
    this.held = [];
    this.heldBytes = 0;
  }

  /** A refused piece is not the start of the next one. */
  private restart(): void {
    if (this.open) this.count++;
    this.decoder = new StringDecoder("utf8");
    this.open = "";
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
  }

  /** What of `text` may go now; an end that may become a ctrl-z sequence waits for its rest. */
  private take(text: string): string {
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    const n = openSequence(text);
    this.open = n > 0 ? text.slice(-n) : "";
    if (this.open) this.openTimer = setTimeout(() => this.closeSequence(), SEQUENCE_REST_MS);
    return withoutSuspend(n > 0 ? text.slice(0, -n) : text);
  }

  /** The rest never came: it was no ctrl-z, so it goes in as typed. */
  private closeSequence(): void {
    this.openTimer = null;
    const text = this.open;
    this.open = "";
    if (!text) return;
    const route = this.owner.route();
    if (route === "hold" || this.held.length > 0) this.hold(text);
    else if (route === "pass") void this.send(this.paste.parts(text), this.openForBox);
  }

  private hold(text: string): void {
    for (const part of this.paste.parts(text)) {
      const last = this.held.at(-1);
      if (last?.pasted === part.pasted) last.text += part.text;
      else this.held.push(part);
    }
    this.heldBytes += Buffer.byteLength(text);
    this.owner.changed();
  }

  /**
   * One write after another, whoever asked: the pane gets the keys in the order typed. Those typed
   * `forBox` end where something else opened over it.
   */
  private send(typed: TypedText[], forBox: boolean): Promise<boolean> {
    this.count++;
    this.writing++;
    const sent = this.line.then(async () => {
      try {
        for (const part of typed.flatMap(writesOf)) {
          await this.keepDistance(part);
          if (forBox && !(await this.boxThere())) {
            this.noteDropped();
            return true;
          }
          if (!(await this.put(part))) return false;
        }
        return true;
      } finally {
        this.writing--;
        this.lastKey = Date.now();
      }
    });
    this.line = sent.catch(() => false);
    return sent.catch(() => false);
  }

  private async boxThere(): Promise<boolean> {
    let target = this.owner.target();
    while (target === "unsure") {
      await Bun.sleep(TARGET_POLL_MS);
      target = this.owner.target();
    }
    return target === "box";
  }

  private async keepDistance({ control }: KeyWrite): Promise<void> {
    const early = this.lastWrite.at + KEY_PAUSE_MS - Date.now();
    if ((control || this.lastWrite.control) && early > 0) await Bun.sleep(early);
  }

  private async put({ text, control }: KeyWrite): Promise<boolean> {
    try {
      const written = await this.owner.write(text);
      if (!written) this.lost = ++this.count;
      return written;
    } finally {
      this.lastWrite = { at: Date.now(), control };
    }
  }
}
