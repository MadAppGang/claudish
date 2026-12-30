/** The `~/.claudish` folder. Imports only Node, so the entry can create it first. */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Create `<home>/.claudish` for its owner only: it holds keys, logins and settings copies. A
 * folder that exists keeps the mode its owner gave it. Never throws, since a home that cannot
 * hold the folder must not stop a launch.
 */
export function ensureClaudishDir(home: string): void {
  if (!home) return; // a relative path would create it in the working directory
  try {
    mkdirSync(join(home, ".claudish"), { recursive: true, mode: 0o700 });
  } catch {
    // each writer reports its own failure
  }
}
