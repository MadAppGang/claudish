/**
 * Codex usage from the vendor's read-only usage endpoint.
 *
 * The Codex CLI shows its limits (`/status`) from `GET <base>/wham/usage` under
 * the ChatGPT backend (`/api/codex/usage` under any other base). Reading it
 * sends no inference request, so it spends nothing: claudish reads it after a
 * login, when `claudish config` shows the account list, on its refresh key, and
 * for `claudish usage codex`.
 *
 * Usage belongs to the ChatGPT account, not to the token: a login does not
 * reset it. The reading taken right after a login is what the account list
 * shows, and a reading at 100 % marks the account exhausted with the vendor's
 * own reset, decided after the login, so the mark survives it.
 *
 * The body is parsed defensively: a field that is missing or not the expected
 * type gives no window, never an invented number.
 */

import { log } from "../../../logger.js";
import { acquireSigningLease } from "../../../redact.js";
import type { RequestAuth } from "../../credentials/types.js";
import { CODEX_WINDOW_SLOTS } from "../../quota/codex-window-slots.js";
import { codexPlanLabel, formatWindowMinutes } from "../../quota/sources/codex.js";
import { formatReset } from "../errors.js";
import { codexQuotaOutcome } from "../outcomes.js";
import { type AccountPool, getAccountPool } from "../pool.js";
import type { AccountRef, UsageSnapshot, UsageWindow } from "../types.js";

/** How long one usage read may take before it counts as failed. */
export const CODEX_USAGE_READ_TIMEOUT_MS = 10_000;

/** The body field that carries each slot's window, by stable slot id. */
const WINDOW_FIELDS: Record<(typeof CODEX_WINDOW_SLOTS)[number]["fallbackId"], string> = {
  primary: "primary_window",
  secondary: "secondary_window",
};

/** What one read produced. A failure carries the real status when there was one. */
export type CodexUsageRead =
  | { kind: "usage"; usage: UsageSnapshot }
  | {
      kind: "failed";
      reason: "not-signed" | "wrong-account" | "unreachable" | "http" | "malformed";
      status?: number;
    };

/** What recording a reading did to the account's state. */
export type CodexUsageRecord =
  | { kind: "recorded"; usage: UsageSnapshot; cleared: boolean }
  | { kind: "exhausted"; usage: UsageSnapshot; resetAt: number; estimated: boolean }
  | { kind: "failed"; read: Extract<CodexUsageRead, { kind: "failed" }> };

export interface CodexUsageReadDeps {
  /** Sign for one account. Default: the Codex transport's `signRequest`, pinned. */
  sign?: (account: AccountRef | undefined) => Promise<RequestAuth>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** One slot's window, or undefined when the body does not state its percent. */
function windowOf(slot: string, raw: unknown, now: number): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const pct = finiteNumber(raw.used_percent);
  if (pct === undefined) return undefined;

  let lengthMinutes: number | undefined;
  const seconds = finiteNumber(raw.limit_window_seconds);
  if (seconds !== undefined) {
    // A zero-length window is a slot this plan does not use.
    if (seconds <= 0) return undefined;
    lengthMinutes = Math.round(seconds / 60);
  }

  let resetAt: number | undefined;
  const resetAtSeconds = finiteNumber(raw.reset_at);
  const resetAfter = finiteNumber(raw.reset_after_seconds);
  if (resetAtSeconds !== undefined && resetAtSeconds > 0) resetAt = resetAtSeconds * 1000;
  else if (resetAfter !== undefined && resetAfter >= 0) resetAt = now + resetAfter * 1000;

  const displayId = (lengthMinutes && formatWindowMinutes(lengthMinutes)) || slot;
  return {
    slot,
    displayId,
    usedFraction: Math.max(0, Math.min(1, pct / 100)),
    ...(lengthMinutes === undefined ? {} : { lengthMinutes }),
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

/**
 * The usage body → the snapshot a response's headers would give, with the same
 * stable slot ids. Null when no window states its percent.
 */
export function parseCodexUsageBody(body: unknown, now: number = Date.now()): UsageSnapshot | null {
  if (!isRecord(body) || !isRecord(body.rate_limit)) return null;
  const limits = body.rate_limit;
  const windows: UsageWindow[] = [];
  for (const { fallbackId } of CODEX_WINDOW_SLOTS) {
    const window = windowOf(fallbackId, limits[WINDOW_FIELDS[fallbackId]], now);
    if (window) windows.push(window);
  }
  if (windows.length === 0) return null;
  // The plan name only from a plain word: the label is printed.
  const plan =
    typeof body.plan_type === "string" && /^[a-z][a-z0-9_]{0,31}$/i.test(body.plan_type)
      ? body.plan_type
      : null;
  return { windows, observedAt: now, label: codexPlanLabel(plan) };
}

/**
 * The usage endpoint for a signed Responses endpoint: `<base>/wham/usage` under
 * the ChatGPT backend, `<base>/api/codex/usage` under any other base.
 */
export function codexUsageUrl(responsesEndpoint: string): string {
  const base = responsesEndpoint.replace(/\/codex\/responses\/?$/, "").replace(/\/+$/, "");
  return /\/backend-api$/.test(base) ? `${base}/wham/usage` : `${base}/api/codex/usage`;
}

async function defaultSign(account: AccountRef | undefined): Promise<RequestAuth> {
  const [{ OpenAICodexTransport }, { getRegisteredRemoteProviders }] = await Promise.all([
    import("../../../providers/transport/openai-codex.js"),
    import("../../../providers/remote-provider-registry.js"),
  ]);
  const provider = getRegisteredRemoteProviders().find((p) => p.name === "openai-codex");
  if (!provider) throw new Error("openai-codex is not a registered provider");
  const transport = new OpenAICodexTransport(provider, "", "");
  return transport.signRequest({ ...(account ? { pin: account } : {}), requireOAuth: true });
}

/** The headers the usage read sends: the login's own, as the Codex CLI sends them. */
function usageHeaders(auth: RequestAuth): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  for (const [name, value] of Object.entries(auth.headers)) {
    const lower = name.toLowerCase();
    if (lower === "authorization" || lower === "chatgpt-account-id" || lower === "originator") {
      headers[name] = value;
    }
  }
  return headers;
}

/** Every credential value in the signed headers, the bare token included. */
function signingValues(headers: Record<string, string>): string[] {
  const values = Object.values(headers);
  for (const value of values.slice()) {
    const bearer = /^Bearer\s+(.+)$/i.exec(value);
    if (bearer?.[1]) values.push(bearer[1]);
  }
  return values;
}

/**
 * Read one account's usage. Never throws. The token is held on a signing lease
 * for as long as anything can log, and is never logged itself.
 */
export async function readCodexAccountUsage(
  account: AccountRef | undefined,
  deps: CodexUsageReadDeps = {}
): Promise<CodexUsageRead> {
  const now = deps.now ?? Date.now;
  let auth: RequestAuth;
  try {
    auth = await (deps.sign ?? defaultSign)(account);
  } catch {
    log("[accounts] usage read: the account could not be signed");
    return { kind: "failed", reason: "not-signed" };
  }
  if (auth.arm !== "oauth" || !auth.endpoint) return { kind: "failed", reason: "not-signed" };
  // A pin the pool could not honour signs another account: its numbers are not this one's.
  if (account && auth.account && auth.account.id !== account.id) {
    return { kind: "failed", reason: "wrong-account" };
  }
  const lease = acquireSigningLease();
  lease.add(signingValues(auth.headers));
  try {
    let res: Response;
    try {
      res = await (deps.fetchImpl ?? fetch)(codexUsageUrl(auth.endpoint), {
        method: "GET",
        headers: usageHeaders(auth),
        signal: AbortSignal.timeout(deps.timeoutMs ?? CODEX_USAGE_READ_TIMEOUT_MS),
      });
    } catch {
      log("[accounts] usage read: the usage endpoint could not be reached");
      return { kind: "failed", reason: "unreachable" };
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { kind: "failed", reason: "unreachable" };
    }
    if (!res.ok) {
      log(`[accounts] usage read answered ${res.status}`);
      return { kind: "failed", reason: "http", status: res.status };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { kind: "failed", reason: "malformed" };
    }
    const usage = parseCodexUsageBody(body, now());
    return usage ? { kind: "usage", usage } : { kind: "failed", reason: "malformed" };
  } finally {
    lease.release();
  }
}

/**
 * Record a reading in the account's state, as a response's usage is recorded.
 * A window at 100 % marks the account exhausted until that window's reset; a
 * reading below 100 % clears an exhaustion mark still in the future (the vendor
 * reset the window early).
 */
export async function recordCodexUsageReading(
  account: AccountRef,
  usage: UsageSnapshot,
  pool: AccountPool = getAccountPool("openai-codex")
): Promise<CodexUsageRecord> {
  if (usage.windows.some((w) => w.usedFraction >= 1)) {
    const outcome = codexQuotaOutcome(null, usage, usage.observedAt);
    await pool.report(account, outcome);
    return {
      kind: "exhausted",
      usage,
      resetAt: outcome.resetAt,
      estimated: outcome.estimated,
    };
  }
  await pool.report(account, { kind: "usage", usage });
  const until = pool.observationState(account).exhaustedUntil;
  const cleared = until !== undefined && until > usage.observedAt;
  if (cleared) await pool.clearExhausted(account);
  return { kind: "recorded", usage, cleared };
}

/** Read one account's usage and record it. Never throws. */
export async function refreshCodexAccountUsage(
  account: AccountRef,
  deps: CodexUsageReadDeps & { pool?: AccountPool } = {}
): Promise<CodexUsageRecord> {
  const read = await readCodexAccountUsage(account, deps);
  if (read.kind === "failed") return { kind: "failed", read };
  try {
    return await recordCodexUsageReading(account, read.usage, deps.pool);
  } catch {
    log(`[accounts] usage reading for ${account.label} could not be recorded`);
    return { kind: "recorded", usage: read.usage, cleared: false };
  }
}

function windowText(w: UsageWindow): string {
  return `${w.displayId} ${Math.round(w.usedFraction * 100)}%`;
}

/** The one line a login prints about the account's usage. */
export function codexUsageLine(record: CodexUsageRecord, now: number = Date.now()): string {
  if (record.kind === "failed") {
    return "Could not read usage yet; it appears after the next request.";
  }
  const windows = record.usage.windows;
  if (record.kind === "exhausted") {
    const spent = windows
      .filter((w) => w.usedFraction >= 1)
      .map(windowText)
      .join(", ");
    return `Codex reports this account still spent (${spent}); ${formatReset(record.resetAt, now, record.estimated)}.`;
  }
  const parts = windows.map((w) =>
    w.resetAt === undefined ? windowText(w) : `${windowText(w)} (${formatReset(w.resetAt, now)})`
  );
  return `Usage now: ${parts.join(" · ")}.`;
}
