/**
 * Keys typed while one screen of a command hands the terminal to the next
 * (the account selector → the auto-switch screen → the selector).
 *
 * Each screen is its own OpenTUI renderer, and a renderer's `destroy` puts
 * stdin back in normal mode. A key typed before the next renderer reads input
 * was echoed by the terminal and then lost. Instead, after a screen whose
 * answer opens another screen, stdin stays in raw mode with echo off and is
 * read here, and the bytes are held. The renderer reads stdin through
 * {@link rendererInput}, which ignores its own teardown's return to normal
 * mode once the answer is known to open another screen: a renderer's teardown
 * takes tens of milliseconds after it leaves raw mode, and a key typed in
 * that gap was echoed. The next screen's runner
 * (`picker/account-picker-run.tsx`) takes them, feeds them to its renderer
 * first, and holds the key events until the screen's key handler is
 * subscribed, so they arrive in order as the screen's first input.
 *
 * `releaseScreenInput` restores normal mode and drops anything held. The
 * command calls it before it prints a line and on every exit path; raw mode
 * also turns off Ctrl+C's signal, so nothing but a screen may run while input
 * is held. A screen answer that leads to an action (a login, a removal) is
 * never held.
 *
 * Before a screen that starts a browser login on Enter, {@link dropTypedInput}
 * drops what was typed instead, so an earlier Enter cannot start one.
 *
 * No imports: this module sits on the account commands' path, which must not
 * load the renderer.
 */

interface RawInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  emit(event: "data", chunk: Buffer): boolean;
  resume(): unknown;
  pause(): unknown;
}

interface Holding {
  input: RawInput;
  chunks: Buffer[];
  listener: (chunk: Buffer | string) => void;
}

let holding: Holding | null = null;
/** The input this module put in raw mode and no renderer has taken over yet. */
let rawOwned: RawInput | null = null;
/** Set while a screen whose answer opens another screen is torn down. */
let keepRaw = false;

function asBuffer(chunk: Buffer | string): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

/**
 * `input` as a renderer reads it: the same stream, except that its
 * `setRawMode(false)` does nothing while {@link keepRawThroughTeardown} holds.
 */
export function rendererInput<T extends object>(input: T): T {
  return new Proxy(input, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === "setRawMode" && typeof value === "function") {
        return (mode: boolean) => (!mode && keepRaw ? target : value.call(target, mode));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The screen answered with one that opens another screen: its renderer's
 * teardown leaves stdin raw. {@link holdScreenInput} or
 * {@link releaseScreenInput} follows the teardown and ends this.
 */
export function keepRawThroughTeardown(): void {
  keepRaw = true;
}

/**
 * After a screen whose answer opens another screen: keep `input` raw with
 * echo off and hold what is typed. A no-op when `input` is not a terminal.
 */
export function holdScreenInput(input: RawInput = process.stdin as unknown as RawInput): void {
  keepRaw = false;
  if (holding || input.isTTY !== true || typeof input.setRawMode !== "function") return;
  input.setRawMode(true);
  const chunks: Buffer[] = [];
  const listener = (chunk: Buffer | string) => {
    chunks.push(asBuffer(chunk));
  };
  input.on("data", listener);
  input.resume();
  holding = { input, chunks, listener };
  rawOwned = input;
}

/**
 * Before the next screen's renderer starts: stop holding and answer the held
 * bytes, oldest first. stdin stays raw and is paused, so what arrives from
 * here on waits in its buffer for the renderer to read.
 */
export function takeHeldInput(): Buffer[] {
  if (!holding) return [];
  const { input, chunks, listener } = holding;
  holding = null;
  input.removeListener("data", listener);
  input.pause();
  return chunks;
}

/**
 * The next screen's renderer started: it turned raw mode on and restores it
 * when it is destroyed, so this module no longer has to.
 */
export function screenOwnsInput(): void {
  rawOwned = null;
}

/**
 * Restore the terminal's normal mode and drop anything held. Safe to call at
 * any time, any number of times.
 */
export function releaseScreenInput(input: RawInput = process.stdin as unknown as RawInput): void {
  // A teardown that kept stdin raw left it to this module to restore.
  const owned = rawOwned ?? (keepRaw ? input : null);
  keepRaw = false;
  rawOwned = null;
  if (holding) {
    holding.input.removeListener("data", holding.listener);
    holding = null;
  }
  if (!owned) return;
  try {
    owned.setRawMode?.(false);
  } catch {
    /* the terminal is gone; nothing to restore */
  }
  owned.pause();
}

/** How long {@link dropTypedInput} reads: enough for what the terminal already buffered. */
const DROP_MS = 50;
const CTRL_C = 0x03;

/**
 * Drop what was typed while no screen read the keyboard. stdin stays raw until
 * a renderer or {@link releaseScreenInput} takes it. A dropped Ctrl+C still
 * interrupts the process: raw mode turned its signal off. A no-op when stdin
 * is not a terminal.
 */
export async function dropTypedInput(): Promise<void> {
  const wait = () => new Promise((resolve) => setTimeout(resolve, DROP_MS));
  holdScreenInput();
  if (!isHoldingScreenInput()) return;
  await wait();
  if (!takeHeldInput().some((chunk) => chunk.includes(CTRL_C))) return;
  releaseScreenInput();
  process.kill(process.pid, "SIGINT");
  // The signal's handler ends the process.
  await wait();
}

/** Whether input is being held now. */
export function isHoldingScreenInput(): boolean {
  return holding !== null;
}
