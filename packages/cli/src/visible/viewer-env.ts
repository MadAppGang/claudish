/** What a session's pane tells the viewer started in it, through its environment. */

import { readFileSync } from "node:fs";

/** The file with the viewer's one-use token. */
export const VIEW_PANE_TOKEN_FILE = "CLAUDISH_VIEW_PANE_TOKEN_FILE";
/** The path of the local view socket the viewer attaches to. */
export const VIEW_PANE_ENDPOINT = "CLAUDISH_VIEW_PANE_ENDPOINT";

export interface PaneAttachment {
  token: string;
  /** the view socket's path; null = ask every running server */
  endpoint: string | null;
}

/**
 * The token this process was started with, read once: the variables go, and the server removes the
 * file at the attach. Null for a viewer started by hand, and when the file is not there.
 */
export function takePaneAttachment(env: NodeJS.ProcessEnv): PaneAttachment | null {
  const path = env[VIEW_PANE_TOKEN_FILE]?.trim();
  const endpoint = env[VIEW_PANE_ENDPOINT]?.trim() || null;
  delete env[VIEW_PANE_TOKEN_FILE];
  delete env[VIEW_PANE_ENDPOINT];
  if (!path) return null;
  try {
    const token = readFileSync(path, "utf8").trim();
    return token ? { token, endpoint } : null;
  } catch {
    return null;
  }
}
