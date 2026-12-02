/**
 * One login program running under the login dialog: its stdout and stderr
 * read into {@link LoginOutput}, a code typed in the dialog written to its
 * stdin, and its exit code. The dialog reads {@link LoginSession.state} and
 * redraws on each change; nothing here touches the terminal.
 */

import type { Readable, Writable } from "node:stream";
import { LoginOutput, type LoginStream } from "./login-output.js";

/** What the session needs of a spawned child; `node:child_process` gives it with piped stdio. */
export interface LoginChild {
  stdout: Readable | null;
  stderr: Readable | null;
  stdin: Writable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export interface LoginState {
  lines: readonly string[];
  /** The prompt the program waits on, or null. */
  prompt: string | null;
  /** The program's exit code once it has ended; 1 when a signal ended it. */
  exit: number | null;
}

export class LoginSession {
  /** Resolves to the exit code; rejects when the program could not start. */
  readonly done: Promise<number>;
  private readonly output = new LoginOutput();
  private readonly listeners = new Set<() => void>();
  private current: LoginState = { lines: [], prompt: null, exit: null };

  constructor(private readonly child: LoginChild) {
    const read = (stream: LoginStream, source: Readable | null) => {
      source?.setEncoding("utf8");
      source?.on("data", (chunk: string) => {
        this.output.feed(stream, chunk);
        this.changed();
      });
    };
    read("stdout", child.stdout);
    read("stderr", child.stderr);
    // A child that exits before reading its stdin closes the pipe; that is not an error here.
    child.stdin?.on("error", () => {});
    this.done = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => {
        this.current = { ...this.current, exit: code ?? 1 };
        this.notify();
        resolve(code ?? 1);
      });
    });
  }

  state(): LoginState {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Answers the pending prompt with `text`; the text is never kept or shown. */
  submit(text: string): void {
    this.child.stdin?.write(`${text}\n`);
    this.output.answer(text.length);
    this.changed();
  }

  /** True once the user cancelled: the child's exit then says nothing about the login. */
  cancelled = false;

  cancel(): void {
    this.cancelled = true;
    this.child.kill("SIGTERM");
  }

  private changed(): void {
    this.current = {
      lines: this.output.lines(),
      prompt: this.output.prompt(),
      exit: this.current.exit,
    };
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
