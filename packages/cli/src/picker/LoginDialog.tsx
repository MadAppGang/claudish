/** @jsxImportSource @opentui/react */
/**
 * A provider's own login (Claude Code's `auth login`) drawn inside the account
 * selector's frame, for a login started from the selector.
 *
 * - The login's lines show in order, each one whole: a line wider than the
 *   dialog (the sign-in URL) is wrapped, never cut with `…`. A `note` stays above
 *   them, so the login's own lines never scroll it away.
 * - While the login waits on a prompt, a one-line field takes the code, typed
 *   or pasted, shown masked; Enter hands it over.
 * - `^Y` copies the sign-in link; a mouse selection is copied as in the
 *   selector. What a copy did shows dim under the rule.
 * - Esc stops the login. Once it has ended, any key closes the dialog.
 * - `tokens.*` is read at render time; nothing here writes to a stream.
 */

import { decodePasteBytes } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { truncate } from "../tui/viz/text.js";
import { tokens } from "../tui/viz/tokens.js";
import { wrapWords } from "./DiscoveryNotice.js";
import { Centred, Dialog, type Hint, Hints, Rule } from "./chrome.js";
import { writeClipboard } from "./clipboard.js";
import type { LoginSession, LoginState } from "./login-session.js";
import { WORDMARK_WIDTH, Wordmark, wordmarkRows } from "./wordmark.js";

export interface LoginDialogProps {
  title: string;
  state: LoginState;
  onSubmit: (code: string) => void;
  onCancel: () => void;
  onClose: () => void;
  /** Puts text on the clipboard; false when the terminal did not take it. */
  copy?: (text: string) => boolean;
  /** What the user must know before signing in. */
  note?: string;
}

/** Columns the border and the padding take from the dialog's width. */
const FRAME_COLUMNS = 4;
/** The widest the dialog grows, so a long URL wraps into a readable block. */
const MAX_WIDTH = 100;
const MIN_WIDTH = 60;

const LINK = /^https?:\/\/\S+$/;

/** `line` cut into pieces of `width` columns; an empty line stays one empty piece. */
export function wrapLine(line: string, width: number): string[] {
  const w = Math.max(1, width);
  if (line.length <= w) return [line];
  const pieces: string[] = [];
  for (let i = 0; i < line.length; i += w) pieces.push(line.slice(i, i + w));
  return pieces;
}

function printable(raw: string | undefined): boolean {
  return raw !== undefined && raw.length === 1 && raw >= " " && raw !== "\u007f";
}

function statusOf(state: LoginState): string {
  if (state.exit === null) return "signing in";
  return state.exit === 0 ? "done" : "not finished";
}

export function LoginDialog({
  title,
  state,
  onSubmit,
  onCancel,
  onClose,
  copy,
  note,
}: LoginDialogProps): ReactNode {
  const { width: termWidth, height: termHeight } = useTerminalDimensions();
  const renderer = useRenderer();
  const writeText = copy ?? ((text: string) => writeClipboard(renderer, text));
  const writeRef = useRef(writeText);
  writeRef.current = writeText;
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const ended = state.exit !== null;
  const asking = !ended && state.prompt !== null;
  const link = state.lines.find((line) => LINK.test(line));

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const onSelection = (selection: { getSelectedText(): string } | null) => {
      const text = selection?.getSelectedText() ?? "";
      if (text.trim() === "") return;
      setNotice(
        writeRef.current(text)
          ? "Copied the selection."
          : "Could not copy: the terminal did not take the clipboard write."
      );
    };
    renderer.on("selection", onSelection);
    return () => {
      renderer.off("selection", onSelection);
    };
  }, [renderer]);

  // A pasted code arrives as one paste event, not as keys.
  const askingRef = useRef(asking);
  askingRef.current = asking;
  useEffect(() => {
    const onPaste = (event: { bytes: Uint8Array }) => {
      if (!askingRef.current) return;
      const text = decodePasteBytes(event.bytes)
        .replace(/[\r\n]+/g, "")
        .trim();
      setDraft((v) => v + text);
    };
    renderer.keyInput.on("paste", onPaste);
    return () => {
      renderer.keyInput.off("paste", onPaste);
    };
  }, [renderer]);

  useKeyboard((key) => {
    const name = key.name;
    if (ended) {
      onClose();
      return;
    }
    if ((key.ctrl && name === "c") || name === "escape") {
      onCancel();
      return;
    }
    if (renderer.hasSelection) renderer.clearSelection();
    if (key.ctrl && name === "y") {
      if (link)
        setNotice(
          writeText(link)
            ? "Copied the sign-in link."
            : "Could not copy: the terminal did not take the clipboard write."
        );
      return;
    }
    if (!asking) return;
    if (name === "return" || name === "enter") {
      if (draft === "") return;
      onSubmit(draft);
      setDraft("");
      return;
    }
    if (name === "backspace") {
      setDraft((v) => v.slice(0, -1));
      return;
    }
    if (!key.ctrl && !key.meta && printable(key.raw)) setDraft((v) => v + key.raw);
  });

  const term = Number.isFinite(termWidth) ? Math.max(1, Math.floor(termWidth)) : 80;
  const cap = term >= MIN_WIDTH ? term - 4 : term;
  const width = Math.min(cap, MAX_WIDTH);
  const inner = width - FRAME_COLUMNS;
  const wrapped = state.lines.flatMap((line) =>
    wrapLine(line, inner).map((text) => ({ text, link: LINK.test(line) }))
  );
  const noteRows = note ? wrapWords(note, inner) : [];
  // Border 2, the note, the field 1 when asking, the rule, the notice line and the hints.
  const chrome = 2 + noteRows.length + (asking ? 1 : 0) + 1 + 1 + 1;
  const logo =
    termHeight >= chrome + Math.min(wrapped.length, 12) + wordmarkRows(term < WORDMARK_WIDTH + 4)
      ? term >= WORDMARK_WIDTH + 4
        ? "block"
        : "compact"
      : null;
  const room = Math.max(1, termHeight - chrome - (logo ? wordmarkRows(logo === "compact") : 0));
  const shown = wrapped.slice(Math.max(0, wrapped.length - room));

  const hints: Hint[] = ended
    ? [{ key: "any key", label: "close" }]
    : [
        ...(asking ? [{ key: "⏎", label: "send code" }] : []),
        ...(link ? [{ key: "^Y", label: "copy link" }] : []),
        { key: "esc", label: "cancel" },
      ];

  return (
    <Centred width={termWidth} height={termHeight}>
      {logo ? <Wordmark compact={logo === "compact"} /> : null}
      <Dialog title={title} status={statusOf(state)} width={width} marginLeft={0}>
        {noteRows.map((text) => (
          <box key={text} height={1} flexShrink={0}>
            <text>
              <span fg={tokens.warn}>{text}</span>
            </text>
          </box>
        ))}
        {shown.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity beyond their place
          <box key={i} height={1} flexShrink={0}>
            <text>
              <span fg={line.link ? tokens.accent : tokens.text}>{line.text}</span>
            </text>
          </box>
        ))}
        {asking ? (
          <box height={1} flexShrink={0}>
            <text>
              <span fg={tokens.accent}>{"› "}</span>
              <span fg={tokens.text}>{"*".repeat(draft.length)}</span>
              <span fg={tokens.accent}>▍</span>
            </text>
          </box>
        ) : null}
        <Rule />
        <box height={1} flexShrink={0}>
          <text>
            <span fg={tokens.subtle}>{notice ? truncate(notice, inner) : ""}</span>
          </text>
        </box>
        <Hints hints={hints} />
      </Dialog>
    </Centred>
  );
}

/** {@link LoginDialog} over a running {@link LoginSession}, redrawn on each change. */
export function LoginSessionDialog({
  title,
  session,
  onClose,
  copy,
  note,
}: {
  title: string;
  session: LoginSession;
  onClose: () => void;
  copy?: (text: string) => boolean;
  note?: string;
}): ReactNode {
  const state = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.state()
  );
  return (
    <LoginDialog
      title={title}
      state={state}
      onSubmit={(code) => session.submit(code)}
      onCancel={() => session.cancel()}
      onClose={onClose}
      {...(copy ? { copy } : {})}
      note={note}
    />
  );
}
