/**
 * A login program's output as lines a dialog can draw. Pure: no stream, no
 * renderer.
 *
 * Claude Code's `auth login` with piped stdio writes plain lines, except that
 * its URL is wrapped in an OSC 8 link, and its code prompt (`Paste code here
 * if prompted > `) ends with no newline: the next thing it writes ("Login
 * successful.") lands on the prompt's line. So escape sequences are dropped,
 * a pending prompt is closed as its own line before more output, and every
 * line goes through `redactSecrets` before anyone sees it.
 */

import { redactSecrets } from "../redact.js";

export type LoginStream = "stdout" | "stderr";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences requires them
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences requires them
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences requires them
const OTHER_ESCAPE = /\x1b[@-Z\\-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters requires them
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** A prompt: text that ends with `>` and waits for a line. */
const PROMPT = />\s*$/;

/** Lines kept; a login writes a handful, so this bounds only a runaway child. */
const MAX_LINES = 200;

/** One line as shown: escapes and control characters gone, secrets redacted, trailing space trimmed. */
export function cleanLine(raw: string): string {
  const afterReturn = raw.slice(raw.lastIndexOf("\r") + 1);
  const plain = afterReturn
    .replace(OSC, "")
    .replace(CSI, "")
    .replace(OTHER_ESCAPE, "")
    .replace(CONTROL, "");
  return redactSecrets(plain).trimEnd();
}

/** Whether `raw` ends inside an escape sequence that a later chunk completes. */
function endsInEscape(raw: string): boolean {
  const at = raw.lastIndexOf("\x1b");
  if (at < 0) return false;
  const tail = raw.slice(at);
  return tail.replace(OSC, "").replace(CSI, "").replace(OTHER_ESCAPE, "") === tail;
}

export class LoginOutput {
  private readonly done: string[] = [];
  private readonly partial: Record<LoginStream, string> = { stdout: "", stderr: "" };

  feed(stream: LoginStream, chunk: string): void {
    let text = this.partial[stream];
    if (stream === "stdout" && PROMPT.test(cleanLine(text)) && !endsInEscape(text)) {
      this.push(text);
      text = "";
    }
    const parts = (text + chunk).replace(/\r\n/g, "\n").split("\n");
    this.partial[stream] = parts.pop() ?? "";
    for (const part of parts) this.push(part);
  }

  /** The pending prompt, answered with `length` characters: shown masked, then closed. */
  answer(length: number): void {
    const prompt = this.prompt();
    if (prompt === null) return;
    this.partial.stdout = "";
    this.done.push(`${prompt} ${"*".repeat(length)}`);
    this.trim();
  }

  /** The prompt the program waits on, or null. */
  prompt(): string | null {
    const raw = this.partial.stdout;
    if (endsInEscape(raw)) return null;
    const line = cleanLine(raw);
    return PROMPT.test(line) ? line : null;
  }

  /** Every line so far, a pending partial line last. */
  lines(): string[] {
    const pending = [this.partial.stdout, this.partial.stderr]
      .filter((raw) => !endsInEscape(raw))
      .map(cleanLine)
      .filter((line) => line !== "");
    return [...this.done, ...pending];
  }

  private push(raw: string): void {
    this.done.push(cleanLine(raw));
    this.trim();
  }

  private trim(): void {
    if (this.done.length > MAX_LINES) this.done.splice(0, this.done.length - MAX_LINES);
  }
}
