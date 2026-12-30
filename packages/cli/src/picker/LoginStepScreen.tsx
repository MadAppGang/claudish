/** @jsxImportSource @opentui/react */
/**
 * The two screens of a guided login (`accounts-cli/login-renewal.ts`): the step that asks before
 * each browser login, and the one that closes the run.
 *
 * - A step says what the last login did, then `Log in as <email>`, the email in bold. `⏎` starts
 *   the login, `s` skips the account (where offered), `esc` or Ctrl+C stops the run.
 * - The closing screen says how many are done and which were skipped; `⏎` or `esc` closes it.
 * - Every line wraps, an email longer than a row included; only a step's outcome or a
 *   skipped list longer than the terminal is cut, so the account, the result and the keys stay on
 *   screen.
 * - `tokens.*` is read at render time; nothing here writes to a stream.
 */

import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import type { ReactNode } from "react";
import { type LoginStep, accountName } from "../accounts-cli/login-renewal.js";
import { A } from "../tui/theme.js";
import { tokens } from "../tui/viz/tokens.js";
import { logoFor } from "./AccountPicker.js";
import {
  Centred,
  DIALOG_FRAME_COLUMNS,
  Dialog,
  type Hint,
  Hints,
  Rule,
  TextRow,
  dialogCap,
} from "./chrome.js";
import { cutNoticeLines, failedNoticeLines } from "./failed-notice.js";
import { Wordmark } from "./wordmark.js";

const TITLE = "log in";
const LEAD = "Log in as";
/** One width for every step, so the dialog does not move between two of them. */
const DIALOG_WIDTH = 60;
/** The border's two rows, the rule and the key hints. */
const CHROME_ROWS = 4;

const isEnter = (name: string) => name === "return" || name === "enter" || name === "linefeed";

function useDialog() {
  const { width: termWidth, height: termHeight } = useTerminalDimensions();
  const width = Math.min(dialogCap(termWidth), DIALOG_WIDTH);
  return {
    termWidth,
    termHeight,
    width,
    wrap: (text: string) => failedNoticeLines(text, width - DIALOG_FRAME_COLUMNS),
  };
}

function LoginFrame({
  dialog,
  status,
  rows,
  hints,
  children,
}: {
  dialog: ReturnType<typeof useDialog>;
  status: string;
  /** The rows `children` take. */
  rows: number;
  hints: Hint[];
  children: ReactNode;
}): ReactNode {
  const { termWidth, termHeight, width } = dialog;
  const logo = logoFor(termWidth, termHeight, rows + CHROME_ROWS);
  return (
    <Centred width={termWidth} height={termHeight}>
      {logo ? <Wordmark compact={logo === "compact"} /> : null}
      <Dialog title={TITLE} status={status} width={width} marginLeft={0}>
        {children}
        <Rule />
        <Hints hints={hints} />
      </Dialog>
    </Centred>
  );
}

/** Wrapped lines, one row each. */
function Lines({ lines, color }: { lines: readonly string[]; color: string }): ReactNode {
  return lines.map((text, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity beyond their place
    <TextRow key={i} text={text} color={color} indent={0} />
  ));
}

export function LoginStepScreen({
  step,
  onAnswer,
}: {
  step: LoginStep;
  onAnswer: (answer: "login" | "skip" | "stop") => void;
}): ReactNode {
  const dialog = useDialog();
  useKeyboard((key) => {
    if (key.name === "escape" || (key.ctrl && key.name === "c")) onAnswer("stop");
    else if (isEnter(key.name)) onAnswer("login");
    else if (key.name === "s" && !key.ctrl && !key.meta && step.skip) onAnswer("skip");
  });
  const { message } = step;
  const color = { ok: tokens.success, warn: tokens.warn, error: tokens.error };
  const [first = "", ...rest] = dialog.wrap(`${LEAD} ${accountName(step.account)}`);
  const said = message
    ? cutNoticeLines(dialog.wrap(message.text), dialog.termHeight - CHROME_ROWS - 1 - rest.length)
    : [];
  const hints: Hint[] = [
    { key: "⏎", label: "log in" },
    ...(step.skip ? [{ key: "s", label: "skip" }] : []),
    { key: "esc", label: "stop" },
  ];
  return (
    <LoginFrame
      dialog={dialog}
      status={step.total === 1 ? "" : `${step.step} of ${step.total}`}
      rows={said.length + 1 + rest.length}
      hints={hints}
    >
      {message ? <Lines lines={said} color={color[message.tone]} /> : null}
      <box height={1 + rest.length} flexShrink={0}>
        <text>
          <span fg={tokens.text}>{first.slice(0, LEAD.length)}</span>
          <span fg={tokens.text} attributes={A.bold}>
            {[first.slice(LEAD.length), ...rest].join("\n")}
          </span>
        </text>
      </box>
    </LoginFrame>
  );
}

export function LoginDoneScreen({
  lines,
  onClose,
}: {
  lines: string[];
  onClose: () => void;
}): ReactNode {
  const dialog = useDialog();
  useKeyboard((key) => {
    if (isEnter(key.name) || key.name === "escape" || (key.ctrl && key.name === "c")) onClose();
  });
  const [outcome = "", ...others] = lines;
  const head = dialog.wrap(outcome);
  const detail = cutNoticeLines(
    others.flatMap(dialog.wrap),
    dialog.termHeight - CHROME_ROWS - head.length
  );
  return (
    <LoginFrame
      dialog={dialog}
      status=""
      rows={head.length + detail.length}
      hints={[{ key: "⏎", label: "close" }]}
    >
      <Lines lines={head} color={tokens.success} />
      <Lines lines={detail} color={tokens.text} />
    </LoginFrame>
  );
}
