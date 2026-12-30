/**
 * Ends a provider's stream that stays open and delivers no content.
 *
 * claudish pings Claude Code while a parser waits, so a stream that sends only keepalives
 * would hold the turn without end. Each parser reports the content it DECODES, not what it
 * sends on: suppressed thinking and buffered tool arguments produce no output while the
 * provider works.
 */

import { log } from "../../../logger.js";
import { type StallClock, StallGuard, systemStallClock } from "./responses/stall-guard.js";
import type { UpstreamReaderSlot } from "./upstream-cancel.js";

export const DEFAULT_STREAM_STALL_MS = 300_000;

export const STREAM_STALL_ENV_VAR = "CLAUDISH_STREAM_STALL_MS";

/** The longest delay a timer takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface StreamStall {
  /** How long a stream may go without content. 0 is no limit. */
  limitMs: number;
  /** The provider's name, for the message. */
  provider?: string;
  /** Aborts the provider's request: before Bun 1.4 a cancelled reader keeps the socket open. */
  release?: () => void;
  clock?: StallClock;
}

/** The limit for one request; undefined is no limit. */
export function resolveStreamStall(i: {
  env: Record<string, string | undefined>;
  /** The model runs on the user's own server, where reading a long prompt takes minutes. */
  local: boolean;
  provider: string;
  release?: () => void;
}): StreamStall | undefined {
  if (i.local) return undefined;
  const raw = i.env[STREAM_STALL_ENV_VAR];
  let limitMs = DEFAULT_STREAM_STALL_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms >= 0) limitMs = Math.min(ms, MAX_TIMER_MS);
    else log(`[StreamStall] ignoring ${STREAM_STALL_ENV_VAR}=${raw}: not a non-negative number`);
  }
  return limitMs > 0 ? { limitMs, provider: i.provider, release: i.release } : undefined;
}

/** Whether a decoded field holds anything: not null, "", [] or {}. */
export function isFilled(value: unknown): boolean {
  return typeof value === "object" && value !== null
    ? Object.keys(value).length > 0
    : Boolean(value);
}

/** One stream's watch. Its clock starts now, and again on each `content()`. */
export class StallWatch {
  /**
   * Why the stream was ended; set once the limit has passed. A cancelled reader answers
   * `done`, so a parser reads this before it takes the end of the body for the provider's.
   */
  message: string | undefined;
  private guard: StallGuard | undefined;

  constructor(
    private readonly stall: StreamStall | undefined,
    private readonly upstream: UpstreamReaderSlot
  ) {
    this.start();
  }

  content(): void {
    if (!this.guard?.armed) return;
    this.guard.disarm();
    this.start();
  }

  /** For the start of the turn's end: an end hook may take longer than the limit. */
  stop(): void {
    this.guard?.disarm();
  }

  private start(): void {
    if (!this.stall || this.stall.limitMs <= 0) return;
    const { limitMs, provider = "The provider", release, clock = systemStallClock } = this.stall;
    this.guard = new StallGuard(
      limitMs,
      clock.now(),
      () => {
        this.message = `${provider} sent no content for ${limitMs / 1000} s. Set ${STREAM_STALL_ENV_VAR} to wait longer.`;
        this.upstream.reader?.cancel().catch(() => {});
        release?.();
      },
      clock
    );
  }
}
