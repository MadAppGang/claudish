/**
 * The argv that runs this same claudish, for a program another process starts on our behalf
 * (a multiplexer's pane runs `<selfArgv> view <target>`). That pane inherits the multiplexer's
 * environment, not ours, so a bare `claudish` could be another install or none at all.
 */

import { resolveClaudishSpawn } from "../spawn-claudish.js";

const SCRIPT = /\.(ts|tsx|js|mjs|cjs)$/;

export interface SelfArgvInput {
  env?: Readonly<Record<string, string | undefined>>;
  execPath?: string;
  /** `process.argv` */
  argv?: readonly string[];
}

/**
 * What runs `self view <target>` in a new pane. The terminal is raw before claudish starts: until
 * then it would echo what the user types and turn their Enter into a line feed, which Claude Code
 * takes for a new line and not for a prompt sent. What is typed meanwhile waits in the terminal for
 * the viewer, ctrl-c included.
 */
export function viewerArgv(self: readonly string[], target: string): string[] {
  const start = 'stty raw opost -echo 2>/dev/null; exec "$@"';
  return ["/bin/sh", "-c", start, "claudish", ...self, "view", target];
}

export function selfArgv(input: SelfArgvInput = {}): string[] {
  const env = input.env ?? process.env;
  const execPath = input.execPath ?? process.execPath;
  const argv = input.argv ?? process.argv;
  if (env.CLAUDISH_BIN?.trim()) {
    const spawn = resolveClaudishSpawn(env as NodeJS.ProcessEnv);
    return [spawn.command, ...spawn.prefixArgs];
  }
  const script = argv[1];
  if (script && SCRIPT.test(script)) return [execPath, "--no-env-file", "run", script];
  // a compiled claudish is its own executable
  return [execPath];
}
