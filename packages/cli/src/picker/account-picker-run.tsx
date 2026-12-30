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
 *
 * The auto-switch screen (`AutoSwitchScreen.tsx`) runs under the same
 * renderer configuration and the same teardown.
 *
 * Between two screens of one command (the selector's `f` opens the
 * auto-switch screen; its `esc`, `f` and switch-at answers open the selector
 * or the screen again) the keys typed are held (`tui/runtime/screen-handover.ts`)
 * and given to the next screen once its key handler is subscribed: the held
 * bytes are fed to the new renderer first, and every key event it makes before
 * the screen's `useKeyboard` is live is recorded and replayed in order. Any
 * other answer releases the terminal to its normal mode before the command
 * goes on. A `fresh` screen (`login-step-run.tsx`, the auto-switch screen
 * after a login) gets none of those keys but a Ctrl+C typed while it starts:
 * its keys open a browser, so only one typed while it is up may count.
 */

import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { type ReactNode, useEffect } from "react";
import { setStderrQuiet } from "../logger.js";
import { applyRendererThemeMode } from "../theme/renderer-theme.js";
import {
  dropTypedInput,
  holdScreenInput,
  keepRawThroughTeardown,
  releaseScreenInput,
  rendererInput,
  screenOwnsInput,
  takeHeldInput,
} from "../tui/runtime/screen-handover.js";
import {
  AccountPicker,
  type AccountPickerChoice,
  type AccountPickerProps,
} from "./AccountPicker.js";
import {
  type AutoSwitchChoice,
  AutoSwitchScreen,
  type AutoSwitchScreenProps,
} from "./AutoSwitchScreen.js";

export const ACCOUNT_SELECTOR_RENDERER_CONFIG = {
  screenMode: "main-screen",
  clearOnShutdown: true,
  exitOnCtrlC: false,
} as const;

/** The key events a renderer's key input carries. */
const KEY_EVENTS = ["keypress", "paste"] as const;

export interface KeyEvents {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  emit(event: string, ...args: unknown[]): boolean;
}

function isCtrlC(event: string, arg: unknown): boolean {
  const key = arg as { ctrl?: boolean; name?: string } | undefined;
  return event === "keypress" && key?.ctrl === true && key.name === "c";
}

/**
 * Records `keys`' events from now until `replay`, which hands them, in order,
 * to the listeners subscribed by then. `onlyCtrlC`: every other key is dropped.
 */
export function recordKeys(keys: KeyEvents, onlyCtrlC = false): () => void {
  const recorded: Array<{ event: string; args: unknown[] }> = [];
  const recorders = KEY_EVENTS.map((event) => {
    const recorder = (...args: unknown[]) => {
      if (!onlyCtrlC || isCtrlC(event, args[0])) recorded.push({ event, args });
    };
    keys.on(event, recorder);
    return { event, recorder };
  });
  return () => {
    for (const { event, recorder } of recorders) keys.off(event, recorder);
    for (const { event, args } of recorded.splice(0)) keys.emit(event, ...args);
  };
}

/**
 * Calls `ready` once the screen is mounted. Its effect runs after the
 * screen's own effects in the same commit, so the screen's `useKeyboard` is
 * subscribed and no key can reach both.
 */
export function OnMounted({
  ready,
  children,
}: { ready: () => void; children: ReactNode }): ReactNode {
  useEffect(() => {
    ready();
  }, [ready]);
  return children;
}

/**
 * Mounts one screen until it answers, the renderer and stderr restored in a
 * `finally`. `opensScreen` says which answers open another screen next: after
 * one of those the keys typed are held for it; after any other the terminal
 * is released to its normal mode. `fresh`: every key typed before the screen
 * listens is dropped instead of handed to it, except Ctrl+C.
 */
export async function runScreen<T>(
  screen: (onDone: (choice: T) => void) => ReactNode,
  opensScreen: (choice: T) => boolean,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<T> {
  setStderrQuiet(true);
  // A fresh screen leaves them to `dropTypedInput`, which looks for a Ctrl+C among them.
  const held = fresh ? [] : takeHeldInput();
  let renderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined;
  let root: ReturnType<typeof createRoot> | undefined;
  let answered: { choice: T } | undefined;
  try {
    if (fresh) await dropTypedInput();
    renderer = await createCliRenderer({
      ...ACCOUNT_SELECTOR_RENDERER_CONFIG,
      stdin: rendererInput(process.stdin),
    });
    screenOwnsInput();
    // Every key until the screen listens is kept: the held bytes first, then
    // what is typed while the screen starts. A fresh screen keeps only Ctrl+C.
    const replay = recordKeys(renderer.keyInput as unknown as KeyEvents, fresh);
    if (!fresh) for (const chunk of held) process.stdin.emit("data", chunk);
    await applyRendererThemeMode(renderer);
    const mounted = createRoot(renderer);
    root = mounted;
    return await new Promise<T>((resolve) => {
      mounted.render(
        <OnMounted ready={replay}>
          {screen((choice) => {
            if (answered) return;
            answered = { choice };
            resolve(choice);
          })}
        </OnMounted>
      );
    });
  } finally {
    const handover = answered !== undefined && opensScreen(answered.choice);
    if (handover) keepRawThroughTeardown();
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
    if (handover) holdScreenInput();
    else releaseScreenInput();
    setStderrQuiet(false);
  }
}

/** The selector's answer that opens the auto-switch screen. */
function selectorOpensScreen(choice: AccountPickerChoice): boolean {
  // A moved priority order opens the selector again at once.
  return choice.kind === "auto" || choice.kind === "priority";
}

/**
 * The screen's answers that open the selector or the screen again at once. Ctrl+C leaves, and
 * `use`, `login` and `login-all` may run Claude Code's login first: keys are not held across any of
 * them.
 */
const RELEASES_INPUT: ReadonlySet<AutoSwitchChoice["kind"]> = new Set([
  "cancel",
  "use",
  "login",
  "login-all",
]);

function screenOpensScreen(choice: AutoSwitchChoice): boolean {
  return !RELEASES_INPUT.has(choice.kind);
}

export function runAccountPicker(
  props: Omit<AccountPickerProps, "onDone">
): Promise<AccountPickerChoice> {
  return runScreen<AccountPickerChoice>(
    (onDone) => <AccountPicker {...props} onDone={onDone} />,
    selectorOpensScreen
  );
}

export function runAutoSwitchScreen(
  props: Omit<AutoSwitchScreenProps, "onDone">,
  o: { fresh?: boolean } = {}
): Promise<AutoSwitchChoice> {
  return runScreen<AutoSwitchChoice>(
    (onDone) => <AutoSwitchScreen {...props} onDone={onDone} />,
    screenOpensScreen,
    o
  );
}
