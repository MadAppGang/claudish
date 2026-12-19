/**
 * The red banner over a running Claude Code session while account switching does
 * not work. Every session polls the state files, whichever process was refused:
 * one process switches for all of them, and all of them stop.
 *
 * The whole banner covers the middle of the screen, so it shows for
 * {@link ALERT_LARGE_MS} and again every {@link ALERT_REPEAT_MS}. Between, its one
 * line stays, above Claude Code's input, until switching works. Each poll draws
 * it again: magmux clears an overlay when the user types into an idle pane.
 */

import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import { log } from "../logger.js";
import { clearAlertOverlay, showAlertOverlay } from "../recovery/magmux-ui.js";

export const ALERT_POLL_MS = 15_000;
export const ALERT_LARGE_MS = 30_000;
export const ALERT_REPEAT_MS = 5 * 60_000;

/** The whole banner; the first line stands alone on a pane too small for the box. */
export function alertOverlayLines(alert: SwitchAlert): string[] {
  return [`✗ ${alert.title}`, "", alert.reason, alert.impact, "", alert.fix];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Starts the watch; returns the function that ends it and clears the banner. */
export function startSwitchAlertWatch(read: () => Promise<SwitchAlert | null>): () => void {
  let stopped = false;
  let shownText: string | null = null;
  let largeSince = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failureLogged = false;

  const check = async () => {
    const alert = await read();
    failureLogged = false;
    if (stopped) return;
    if (!alert) {
      if (shownText === null) return;
      shownText = null;
      log("[accounts] switching works again or is not needed: banner cleared");
      await clearAlertOverlay();
      return;
    }
    const lines = alertOverlayLines(alert);
    const text = lines.join("\n");
    const age = Date.now() - largeSince;
    const starts = text !== shownText || age >= ALERT_REPEAT_MS;
    const large = starts || age < ALERT_LARGE_MS;
    if (!(await showAlertOverlay(large ? lines : lines.slice(0, 1), large))) return;
    if (stopped) {
      void clearAlertOverlay();
      return;
    }
    if (text !== shownText) {
      log(`[accounts] switching banner shown: ${alert.title}: ${alert.reason}`);
    }
    shownText = text;
    if (starts) largeSince = Date.now();
  };

  const loop = () => {
    timer = setTimeout(() => {
      check()
        .catch((err: unknown) => {
          if (failureLogged) return;
          failureLogged = true;
          log(`[accounts] switching state not read for the banner: ${errorText(err)}`);
        })
        .finally(() => {
          if (!stopped) loop();
        });
    }, ALERT_POLL_MS);
    timer.unref?.();
  };
  loop();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (shownText !== null) void clearAlertOverlay();
    shownText = null;
  };
}
