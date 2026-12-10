/**
 * What the latest Claude forecast expected to come next, kept for the switch that
 * follows it. The report's builder writes it (`AllowanceService.report`, any
 * process that draws the forecast); the login follow reads it when it commits a
 * switch and records it as `state.json` `lastFollow.expected`, so the screen can
 * say when a switch went elsewhere than the forecast said.
 *
 * One small file beside `state.json`, written atomically. Only times and
 * pattern-checked account ids: nothing else is read back. A reading older than
 * {@link EXPECTED_NEXT_MAX_AGE_MS} says nothing about a switch now. Never throws.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./atomic-write.js";
import { accountIdFits } from "./ledger/ledger-row.js";
import { accountsDir } from "./paths.js";

/** A forecast older than this does not speak for a switch. */
export const EXPECTED_NEXT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

const PROVIDER = "native-anthropic";

export interface ExpectedNext {
  /** When the forecast was drawn. */
  at: number;
  /** The account its path started from; null when none. */
  from: string | null;
  /** The account it expected to take over next; null: no switch in its horizon. */
  next: string | null;
}

export function expectedNextPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(accountsDir(env), "forecast-expected-next.json");
}

const idOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === "string" && accountIdFits(PROVIDER, v) ? v : undefined;

/** Writes the forecast's expectation. A failure is swallowed: it is a record, never a decision. */
export function writeExpectedNext(env: NodeJS.ProcessEnv, value: ExpectedNext): void {
  try {
    const from = idOrNull(value.from);
    const next = idOrNull(value.next);
    if (!Number.isFinite(value.at) || from === undefined || next === undefined) return;
    atomicWriteFileSync(
      expectedNextPath(env),
      `${JSON.stringify({ version: 1, at: value.at, from, next })}\n`
    );
  } catch {
    /* a record only */
  }
}

/** The expectation in force at `now`; undefined when none is known or it is too old. */
export function readExpectedNext(env: NodeJS.ProcessEnv, now: number): ExpectedNext | undefined {
  try {
    const raw = JSON.parse(readFileSync(expectedNextPath(env), "utf8")) as Record<string, unknown>;
    if (raw.version !== 1 || typeof raw.at !== "number" || !Number.isFinite(raw.at))
      return undefined;
    const from = idOrNull(raw.from);
    const next = idOrNull(raw.next);
    if (from === undefined || next === undefined) return undefined;
    if (raw.at > now || now - raw.at > EXPECTED_NEXT_MAX_AGE_MS) return undefined;
    return { at: raw.at, from, next };
  } catch {
    return undefined;
  }
}
