/** @jsxImportSource @opentui/react */
/**
 * Runs a provider's own login program under the login dialog, reached only
 * through a dynamic import from `accounts-cli/select.ts`.
 *
 * The program runs with piped stdio: its output is drawn in the dialog
 * (`LoginSession`, `LoginDialog`), never on the terminal, and a code typed in
 * the dialog is written to its stdin. Claude Code's `auth login` supports
 * that: with stdin or stdout not a terminal it reads the code as a plain line
 * (its readline runs with `terminal: false`), still opens the browser, and
 * prints the sign-in URL and the code prompt as plain lines.
 *
 * The renderer is set up as the selector's (`ACCOUNT_SELECTOR_RENDERER_CONFIG`):
 * inline, cleared when it closes, Ctrl+C as cancel, and `setStderrQuiet(true)`
 * while it owns the screen. A login that ended with 0 closes the dialog after
 * {@link CLOSE_AFTER_MS}; one that did not waits for a key, so its last lines
 * can be read. A program still running when the dialog goes is stopped.
 *
 * What was typed before the dialog is up is dropped: an Enter or esc meant for
 * the screen before it neither sends a code nor cancels the login. A Ctrl+C
 * typed while the dialog starts cancels it once the dialog listens.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { LoginCancelledError } from "../auth/accounts/errors.js";
import { setStderrQuiet } from "../logger.js";
import { applyRendererThemeMode } from "../theme/renderer-theme.js";
import {
  dropTypedInput,
  releaseScreenInput,
  screenOwnsInput,
} from "../tui/runtime/screen-handover.js";
import { LoginSessionDialog } from "./LoginDialog.js";
import {
  ACCOUNT_SELECTOR_RENDERER_CONFIG,
  type KeyEvents,
  OnMounted,
  recordKeys,
} from "./account-picker-run.js";
import { LoginSession } from "./login-session.js";

/** How long a finished login's last lines stay before the dialog closes by itself. */
export const CLOSE_AFTER_MS = 1200;

export async function runLoginDialog(
  title: string,
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  note?: string
): Promise<number> {
  setStderrQuiet(true);
  let renderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined;
  let root: ReturnType<typeof createRoot> | undefined;
  let child: ChildProcess | undefined;
  try {
    await dropTypedInput();
    renderer = await createCliRenderer({ ...ACCOUNT_SELECTOR_RENDERER_CONFIG });
    screenOwnsInput();
    const replay = recordKeys(renderer.keyInput as unknown as KeyEvents, true);
    await applyRendererThemeMode(renderer);
    child = spawn(binary, [...args], { stdio: ["pipe", "pipe", "pipe"], env });
    const session = new LoginSession(child);
    const mounted = createRoot(renderer);
    root = mounted;
    let close = () => {};
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    mounted.render(
      <OnMounted ready={replay}>
        <LoginSessionDialog title={title} session={session} onClose={close} note={note} />
      </OnMounted>
    );
    const code = await session.done;
    // A login the user cancelled is a cancel, never a failed login.
    if (session.cancelled) throw new LoginCancelledError();
    if (code === 0) {
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, CLOSE_AFTER_MS))]);
    } else {
      await closed;
    }
    return code;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    try {
      root?.unmount();
    } catch {
      /* the tree is already gone; the destroy below is what matters */
    }
    try {
      renderer?.destroy();
    } catch {
      /* nothing left to restore */
    }
    releaseScreenInput();
    setStderrQuiet(false);
  }
}
