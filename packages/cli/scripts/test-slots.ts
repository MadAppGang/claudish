/**
 * Machine-wide test slots: at most `CLAUDISH_TEST_SLOTS` (default 2) test runs at once, across
 * every worktree and session of this user on this machine.
 *
 * A slot is a `flock(2)` on `slot-<i>.lock` in one shared directory (`~/.claudish/test-slots`
 * from the passwd home, so a run under a throwaway HOME still shares it; `CLAUDISH_TEST_SLOT_DIR`
 * overrides it). The kernel frees a flock when the holding process exits, however it exits, so a
 * crashed run never leaves a slot taken, and a reused pid cannot inherit one: there is no pid,
 * age or liveness rule to get wrong, and no process is ever signalled. The file's content (pid,
 * start time, working directory, command) is only there to say who holds the slot.
 *
 * A run that finds every slot taken waits: one line when it starts waiting, naming the holders,
 * one line a minute while it waits, and one when it takes a slot. It never fails for lack of a
 * slot.
 *
 * A run that holds a slot sets `CLAUDISH_TEST_SLOT_HELD=1` in its environment. A run started
 * below it (the macOS gate's ci-tests.ts children, a test that starts ci-tests.ts) sees it and
 * takes no slot of its own; two gates each waiting for a second slot would otherwise deadlock.
 */
import { ftruncateSync, mkdirSync, readFileSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { type KernelLock, flockAvailable, tryAcquire } from "../src/view/kernel-lock.ts";

export const TEST_SLOTS_ENV = "CLAUDISH_TEST_SLOTS";
export const TEST_SLOT_DIR_ENV = "CLAUDISH_TEST_SLOT_DIR";
export const TEST_SLOT_HELD_ENV = "CLAUDISH_TEST_SLOT_HELD";
export const DEFAULT_TEST_SLOTS = 2;

const POLL_MS = 1000;
const NOTICE_MS = 60_000;

type Env = Record<string, string | undefined>;

/** Who holds a slot: written into the slot file, read only to name the holder. */
export interface SlotHolder {
  pid: number;
  startedAt: string;
  cwd: string;
  command: string;
}

export interface TestSlot {
  /** 1-based */
  readonly index: number;
  /** idempotent */
  release(): void;
}

/** How many runs may hold a slot at once. Throws on a value that is not a whole number ≥ 1. */
export function slotCount(env: Env = process.env): number {
  const value = env[TEST_SLOTS_ENV];
  if (value === undefined) return DEFAULT_TEST_SLOTS;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${TEST_SLOTS_ENV} must be a whole number of 1 or more, not "${value}"`);
  }
  return Number(value);
}

/** The one directory every worktree's runs share. */
export function slotDir(env: Env = process.env): string {
  return env[TEST_SLOT_DIR_ENV] || join(userInfo().homedir, ".claudish", "test-slots");
}

function slotPath(dir: string, index: number): string {
  return join(dir, `slot-${index}.lock`);
}

function hold(lock: KernelLock, index: number, holder: SlotHolder): TestSlot {
  try {
    ftruncateSync(lock.fd, 0);
    writeSync(lock.fd, `${JSON.stringify(holder)}\n`, 0);
  } catch {
    // the record only names the holder; the flock is the slot
  }
  return { index, release: () => lock.close() };
}

/** A free slot, or null when all `slots` are held. Never waits. */
export function tryAcquireSlot(slots: number, dir: string, holder: SlotHolder): TestSlot | null {
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= slots; i++) {
    const lock = tryAcquire(slotPath(dir, i));
    if (lock) return hold(lock, i, holder);
  }
  return null;
}

/** What the held slots' files say, one phrase per slot. */
function describeHolders(slots: number, dir: string): string {
  const out: string[] = [];
  for (let i = 1; i <= slots; i++) {
    try {
      const h = JSON.parse(readFileSync(slotPath(dir, i), "utf8")) as Partial<SlotHolder>;
      out.push(`pid ${h.pid} in ${h.cwd} since ${h.startedAt} (${h.command})`);
    } catch {
      out.push(`slot ${i}: holder not recorded yet`);
    }
  }
  return out.join("; ");
}

export interface AcquireOptions {
  slots: number;
  dir: string;
  holder: SlotHolder;
  pollMs?: number;
  /** How often a waiting run says it is still waiting. */
  noticeMs?: number;
  log?: (line: string) => void;
}

/** Waits for a free slot, however long that takes, saying so while it waits. */
export async function acquireSlot(opts: AcquireOptions): Promise<TestSlot> {
  const { slots, dir, holder } = opts;
  const pollMs = opts.pollMs ?? POLL_MS;
  const noticeMs = opts.noticeMs ?? NOTICE_MS;
  const log = opts.log ?? ((line: string) => console.error(line));
  const first = tryAcquireSlot(slots, dir, holder);
  if (first) return first;
  const started = Date.now();
  log(
    `[test-slots] waiting for a free test slot (${slots} of ${slots} held: ${describeHolders(slots, dir)}); ${TEST_SLOTS_ENV} sets the number`
  );
  let nextNotice = started + noticeMs;
  for (;;) {
    await Bun.sleep(pollMs);
    const slot = tryAcquireSlot(slots, dir, holder);
    const waited = Math.round((Date.now() - started) / 1000);
    if (slot) {
      log(`[test-slots] took test slot ${slot.index} of ${slots} after ${waited} s`);
      return slot;
    }
    if (Date.now() >= nextNotice) {
      nextNotice += noticeMs;
      log(`[test-slots] still waiting after ${waited} s: ${describeHolders(slots, dir)}`);
    }
  }
}

/**
 * The slot a test run takes before it starts any `bun test`, or null when it takes none: a run
 * below one that holds a slot, a platform with no `flock`, or a slot directory it cannot use
 * (said in one line: the limit is there to spare the machine, never to stop a run). Marks `env`
 * (the process's own environment by default) so the processes this run starts take none either.
 * Throws only on an invalid `CLAUDISH_TEST_SLOTS`.
 */
export async function takeTestSlot(
  env: Env = process.env,
  log: (line: string) => void = (line) => console.error(line)
): Promise<TestSlot | null> {
  if (env[TEST_SLOT_HELD_ENV] === "1") return null;
  const slots = slotCount(env);
  if (!flockAvailable()) return null;
  let slot: TestSlot;
  try {
    slot = await acquireSlot({
      slots,
      dir: slotDir(env),
      holder: {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        cwd: process.cwd(),
        command: process.argv.slice(1).join(" "),
      },
      log,
    });
  } catch (err) {
    log(`[test-slots] no test slot taken: ${(err as Error).message}`);
    return null;
  }
  env[TEST_SLOT_HELD_ENV] = "1";
  return slot;
}
