/**
 * The selector's clipboard writer.
 *
 * OSC 52 first, through the renderer that owns the terminal: the escape travels
 * with the rest of the frame, so it reaches the clipboard of the machine the
 * user is sitting at, over SSH and inside tmux (with `set-clipboard on`), and
 * nothing is written behind the renderer's back.
 *
 * `pbcopy` only when the renderer reports the terminal does not take OSC 52
 * (Terminal.app, for one) and the session is a local macOS one. Over SSH the
 * remote Mac's `pbcopy` would fill a clipboard the user cannot paste from, so
 * it is not tried there.
 */

/** The part of the renderer the writer uses. */
export interface Osc52Sink {
  copyToClipboardOSC52(text: string): boolean;
}

export interface ClipboardEnv {
  platform: NodeJS.Platform;
  /** True inside an SSH session (`SSH_CONNECTION` or `SSH_TTY` set). */
  remote: boolean;
  /** Runs `pbcopy` with `text` on stdin; true when it exited 0. */
  pbcopy: (text: string) => boolean;
}

function runPbcopy(text: string): boolean {
  try {
    const result = Bun.spawnSync(["pbcopy"], {
      stdin: new TextEncoder().encode(text),
      stdout: "ignore",
      stderr: "ignore",
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

export function defaultClipboardEnv(): ClipboardEnv {
  return {
    platform: process.platform,
    remote: Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY),
    pbcopy: runPbcopy,
  };
}

/** Puts `text` on the clipboard; false when neither path took it. */
export function writeClipboard(
  sink: Osc52Sink,
  text: string,
  env: ClipboardEnv = defaultClipboardEnv()
): boolean {
  let sent = false;
  try {
    sent = sink.copyToClipboardOSC52(text);
  } catch {
    sent = false;
  }
  if (sent) return true;
  if (env.platform === "darwin" && !env.remote) return env.pbcopy(text);
  return false;
}
