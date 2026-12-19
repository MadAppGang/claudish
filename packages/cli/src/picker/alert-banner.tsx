/** @jsxImportSource @opentui/react */
/**
 * The app's error banner over a switch screen while account switching does not
 * work. It is as wide as the dialog under it, and the dialog gets the rows that
 * are left, so the key hints stay on the screen.
 */

import type { ReactNode } from "react";
import type { SwitchAlert } from "../auth/accounts/switch-alert.js";
import { ErrorBanner } from "../tui/components/ErrorBanner.js";
import { displayWidth } from "../tui/viz/text.js";
import { DIALOG_FRAME_COLUMNS, dialogCap } from "./chrome.js";
import { cutNoticeLines, failedNoticeLines } from "./failed-notice.js";

/** The widest the banner asks the dialog to be. */
const BANNER_COLUMNS = 100;
/** Below this many terminal rows the banner gives up its empty rows. */
const ROOMY_ROWS = 34;
/** The banner's border rows. */
const BORDER_ROWS = 2;

export interface AlertLayout {
  badge: string;
  lines: readonly string[];
  /** The columns the text was wrapped for: the dialog is at least this wide. */
  width: number;
  /** The terminal rows it takes. */
  rows: number;
}

/** The banner's rows for a terminal of `width` by `height`; null with no alert. */
export function alertLayout(
  alert: SwitchAlert | null | undefined,
  width: number,
  height: number
): AlertLayout | null {
  if (!alert) return null;
  const outer = Math.min(dialogCap(width), BANNER_COLUMNS);
  const room = outer - DIALOG_FRAME_COLUMNS;
  const gap = height >= ROOMY_ROWS ? [""] : [];
  // What stops goes beside the badge when it fits there whole, else under it.
  const beside = displayWidth(alert.title) + 3 + displayWidth(alert.impact) <= room;
  const why = cutNoticeLines(
    [
      ...(beside ? [] : failedNoticeLines(alert.impact, room)),
      ...failedNoticeLines(alert.reason, room),
    ],
    Math.max(2, Math.floor(height / 3) - 3)
  );
  const lines = [
    beside ? alert.impact : "",
    ...gap,
    ...why,
    ...gap,
    ...failedNoticeLines(alert.fix, room),
  ];
  return { badge: alert.title, lines, width: outer, rows: lines.length + BORDER_ROWS };
}

export function AlertBanner({
  layout,
  width,
}: {
  layout: AlertLayout | null;
  /** The dialog's columns. */
  width: number;
}): ReactNode {
  if (!layout) return null;
  return (
    <box width={width} flexDirection="column" flexShrink={0}>
      <ErrorBanner
        severity="error"
        bordered
        title=" account switching "
        badge={layout.badge}
        lines={layout.lines}
        width={width - DIALOG_FRAME_COLUMNS}
      />
    </box>
  );
}
