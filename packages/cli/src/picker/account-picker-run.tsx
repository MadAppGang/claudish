/** @jsxImportSource @opentui/react */
/**
 * Bootstrap and teardown of the account selector, reached only through a
 * dynamic import from `accounts-cli/select.ts`.
 *
 * Inline (`screenMode: "main-screen"`) as in `model-picker-run.tsx`,
 * `exitOnCtrlC: false` because Ctrl+C here means cancel and returns a value,
 * and `setStderrQuiet(true)` for as long as the renderer owns the screen, so a
 * log line cannot interleave with a frame. The `finally` unmounts React before
 * it destroys the renderer, each step guarded on its own.
 *
 * Unlike the model picker, the selector clears its screen when it closes
 * (`clearOnShutdown`: the renderer ends with `ESC[H ESC[J`). What the chosen
 * row runs next (Claude Code's login in this terminal, a switch's lines) is
 * printed right after; with the last frame left in place it would be written
 * over the dialog's leftovers.
 */

import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { setStderrQuiet } from "../logger.js";
import { applyRendererThemeMode } from "../theme/renderer-theme.js";
import {
  AccountPicker,
  type AccountPickerChoice,
  type AccountPickerProps,
} from "./AccountPicker.js";

export const ACCOUNT_SELECTOR_RENDERER_CONFIG = {
  screenMode: "main-screen",
  clearOnShutdown: true,
  exitOnCtrlC: false,
} as const;

export async function runAccountPicker(
  props: Omit<AccountPickerProps, "onDone">
): Promise<AccountPickerChoice> {
  setStderrQuiet(true);
  let renderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined;
  let root: ReturnType<typeof createRoot> | undefined;
  try {
    renderer = await createCliRenderer({ ...ACCOUNT_SELECTOR_RENDERER_CONFIG });
    await applyRendererThemeMode(renderer);
    const mounted = createRoot(renderer);
    root = mounted;
    return await new Promise<AccountPickerChoice>((resolve) => {
      let settled = false;
      mounted.render(
        <AccountPicker
          {...props}
          onDone={(choice) => {
            if (settled) return;
            settled = true;
            resolve(choice);
          }}
        />
      );
    });
  } finally {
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
    setStderrQuiet(false);
  }
}
