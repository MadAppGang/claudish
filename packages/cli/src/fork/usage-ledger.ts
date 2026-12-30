/**
 * #1697 (grain A) — the usage ledger: one `usage-ledger/1` line per finished
 * upstream attempt.
 *
 * The cluster's usage questions (what did this lane pay, on which concrete,
 * with which cache split) were answered by re-reading captures: a corpus
 * scan per question, and a reader per script (`scripts/lib/usage_reader.py`).
 * The ledger gives those readers a direct, pre-joined NDJSON stream instead:
 * identity at ingestion, routing at the cascade loop, usage at the parser's
 * terminal state, one line each — and never a synthetic value: every key is
 * ALWAYS present and null when unknown, never guessed.
 *
 * Contract (issue #1697, schema agreed on #116):
 *   - `v` (1) · `ts` · `ts_req` · `instance` · `req_n` · `attempt` · `final`
 *   - identity: `machine` · `workspace` · `cwd_tail` · `session8` · `device8`
 *     · `entrypoint` · `workload` · `lane` · `inbound_key` · `subagent`
 *   - routing: `model_req` · `role` · `provider` · `model_served` · `parser`
 *     · `step` · `direction`
 *   - outcome: `status` · `http` · `stop_reason` · `closed`
 *   - usage: `in` · `cache_read` · `cache_create` · `out`
 *   - timing: `ttft_ms` · `elapsed_ms`
 *   - plane: `relay`
 *
 * Usage follows the coherent-triple rule of `scripts/lane-out-trend.py`
 * (`scan_usage`/`select_usage`, #414/#600/#603/#607) applied to the frames
 * the proxy EMITS: each usage block is one snapshot, the LAST block with
 * `in + cache_read + cache_create > 0` wins WHOLE (a counter absent from the
 * winning block reads 0, exactly as the reader's `i or 0`), `out` is the last
 * `output_tokens` seen. Tapping emitted frames — the object in hand at each
 * parser's emit chokepoint, never a re-parse of the SSE text — makes the line
 * reconcile by construction with every capture reader (grain C).
 *
 * `final` — exactly one `true` per request that reached an answer: the attempt
 * whose response the client received. A request's ended lines are HELD until
 * the route answers (`answeredRequest`), because the answering attempt is not
 * always the last one (a failing cascade walk surfaces the nominal's own
 * refusal). A handed stream writes its line `final:true` at its end point.
 *
 * Join key: the request number assigned at INGESTION (`assignRequestNumber`),
 * read at each end point through `keyedRequestNumberFor` — never through
 * `requestNumberFor`'s global-counter fallback, which would hand an unkeyed
 * caller the latest request's number and attribute its attempt to a stranger.
 *
 * Never-hang: the writer is a single serialized async queue. `appendFile`
 * batches the leading same-file run, so two lines cannot interleave; every
 * failure is counted (`dropped` / `lastError`) and swallowed — an unwritable
 * directory must never stop a stream or throw into the pipeline.
 *
 * Kill switch: `CLAUDISH_USAGE_LEDGER=0` (re-read at each write). Directory:
 * `CLAUDISH_USAGE_LEDGER_DIR`, else `${CLAUDISH_CAPTURE_DIR}/usage-ledger/`;
 * neither set → every hook is a no-op. A NOMINAL relay FORWARD writes nothing
 * (the hub captures): `createResponseCapture(..., enabled=false)` returns
 * NOOP, and the enqueue-time relay check is the second gate for a line with no
 * admitted request. The plane itself is stamped at ADMISSION (`noteRelayPlane`,
 * #2052): a request admitted on an AUTONOMOUS seat writes the line it earned
 * even if the seat has recovered to NOMINAL by the time its stream ends.
 *
 * This module is a leaf: it imports only node builtins and sibling leaf
 * modules (the relay mailbox, the instance id, the relay-local mode's type).
 * It must never import `request-logger.ts` or `response-capture.ts`
 * (they import it), nor anything from `fork/server/` (layering).
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RelayLocalMode } from "../handlers/shared/relay-local-answer.js";
import { getRelayModeSnapshot } from "../handlers/shared/relay-mode-snapshot.js";
import { getInstanceId } from "../instance-id.js";

/** The closed key order of a `usage-ledger/1` line (tests pin it). */
export const LEDGER_KEYS = [
  "v",
  "ts",
  "ts_req",
  "instance",
  "req_n",
  "attempt",
  "final",
  "machine",
  "workspace",
  "cwd_tail",
  "session8",
  "device8",
  "entrypoint",
  "workload",
  "lane",
  "inbound_key",
  "subagent",
  "model_req",
  "role",
  "provider",
  "model_served",
  "parser",
  "step",
  "direction",
  "status",
  "http",
  "stop_reason",
  "closed",
  "in",
  "cache_read",
  "cache_create",
  "out",
  "ttft_ms",
  "elapsed_ms",
  "relay",
] as const;

export const LEDGER_STATUSES = [
  "ok",
  "upstream_error",
  "refused_local",
  "client_cancel",
  "broken",
] as const;

export type UsageLedgerStatus = (typeof LEDGER_STATUSES)[number];

export interface UsageLedgerLine {
  v: 1;
  ts: string | null;
  ts_req: string | null;
  instance: string | null;
  req_n: number | null;
  attempt: number | null;
  final: boolean | null;
  machine: string | null;
  workspace: string | null;
  cwd_tail: string | null;
  session8: string | null;
  device8: string | null;
  entrypoint: string | null;
  workload: string | null;
  lane: string | null;
  inbound_key: string | null;
  subagent: boolean | null;
  model_req: string | null;
  role: string | null;
  provider: string | null;
  model_served: string | null;
  parser: string | null;
  step: number | null;
  direction: string | null;
  status: UsageLedgerStatus;
  http: number | null;
  stop_reason: string | null;
  closed: boolean | null;
  in: number | null;
  cache_read: number | null;
  cache_create: number | null;
  out: number | null;
  ttft_ms: number | null;
  elapsed_ms: number | null;
  relay: "hub" | "autonomous" | "local";
}

/** Identity retained at ingestion, joined at the request's end point. */
export interface LedgerIdentity {
  req_n: number;
  ts_req: string;
  machine: string | null;
  workspace: string | null;
  lane: string | null;
  inbound_key: string | null;
  subagent: boolean | null;
  cwd_tail: string | null;
  session8: string | null;
  device8: string | null;
  entrypoint: string | null;
  workload: string | null;
  model_req: string | null;
}

/** Routing of the attempt being served (announced by the cascade loop). */
export interface LedgerRouting {
  role: string | null;
  /** Cascade rung as published: 0 = nominal, 1..n = the cascade's steps. */
  step: number;
  direction: string | null;
}

/** What an end point knows — the line minus identity, routing and `final`. */
export interface AttemptEnd {
  parser: string | null;
  model_served: string | null;
  provider: string | null;
  http: number | null;
  status: UsageLedgerStatus;
  stop_reason: string | null;
  closed: boolean | null;
  usage_in: number | null;
  usage_cache_read: number | null;
  usage_cache_create: number | null;
  usage_out: number | null;
  ttft_ms: number | null;
  elapsed_ms: number | null;
}

interface ProducedEntry {
  response: Response;
  kind: "ended" | "stream" | "local" | "gone";
  ordinal: number;
}

interface ReqState {
  identity: LedgerIdentity;
  routing: LedgerRouting | null;
  startedAtMs: number | null;
  /** `ended` count when the current attempt began. */
  endedBefore: number;
  /** End points seen so far (0-based ordinals). */
  ended: number;
  /** One line per ended attempt, held until the route answers. */
  lines: UsageLedgerLine[];
  produced: ProducedEntry[];
  /** The response handed to the client is a stream still running. */
  handed: boolean;
  /**
   * #2052 — the plane this request was ADMITTED on, stamped once by the route
   * right after ingestion (`noteRelayPlane`). `null` = never stamped (a direct
   * caller of `retainIdentity`): the write-time snapshot still decides, as it
   * did before #2052.
   */
  plane: UsageLedgerLine["relay"] | null;
}

const MAX_STATES = 8192;
const MAX_QUEUE = 10000;
/** Held lines per request: the cascade is bounded far below this. */
const MAX_HELD_LINES = 64;

const states = new Map<number, ReqState>();
const createdDirs = new Set<string>();

interface PendingWrite {
  file: string;
  text: string;
}

let queue: PendingWrite[] = [];
let draining = false;
/**
 * Drain calls currently in flight. Unlike `draining`, a test reset does not
 * clear it: a reset can abandon a drain that is still awaiting its append, and
 * "idle" must stay false until that append has really settled.
 */
let activeDrains = 0;
/** Bumped by the test reset: a drain started under an older epoch stops. */
let epoch = 0;
let written = 0;
let dropped = 0;
let lastError: string | null = null;

type Sink = (file: string, text: string) => Promise<void>;

async function defaultSink(file: string, text: string): Promise<void> {
  const dir = dirname(file);
  if (!createdDirs.has(dir)) {
    await mkdir(dir, { recursive: true });
    createdDirs.add(dir);
  }
  await appendFile(file, text, "utf8");
}

let sink: Sink = defaultSink;

/** Test seam: swap the append sink (returns the previous one). */
export function __setUsageLedgerSink(next: Sink): Sink {
  const prev = sink;
  sink = next;
  return prev;
}

/** Test seam: forget all state, counters and queued writes. */
export function __resetUsageLedger(): void {
  epoch += 1; // a drain still awaiting an append stops at its next iteration
  states.clear();
  createdDirs.clear();
  queue = [];
  draining = false;
  written = 0;
  dropped = 0;
  lastError = null;
  sink = defaultSink;
}

/** Test seam: true when no line is queued and no append is in flight. */
export function __usageLedgerIdle(): boolean {
  return activeDrains === 0 && !draining && queue.length === 0;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** `CLAUDISH_USAGE_LEDGER=0` disables; "" (compose default) is unset. */
function killSwitchOn(): boolean {
  const raw = process.env.CLAUDISH_USAGE_LEDGER;
  return raw === undefined || raw.trim() !== "0";
}

/**
 * The directory lines are appended under, or null when the ledger is not
 * configured. `CLAUDISH_USAGE_LEDGER_DIR` wins; else the capture dir; else
 * no-op. Re-read per call (cheap, and the kill switch must be live).
 */
export function resolveUsageLedgerDir(): string | null {
  const explicit = process.env.CLAUDISH_USAGE_LEDGER_DIR?.trim();
  if (explicit) return explicit;
  const capture = process.env.CLAUDISH_CAPTURE_DIR?.trim();
  if (capture) return join(capture, "usage-ledger");
  return null;
}

/** Configured and not kill-switched — what `/health` reports as `enabled`. */
export function usageLedgerConfigured(): boolean {
  return killSwitchOn() && resolveUsageLedgerDir() !== null;
}

/**
 * The plane word the CURRENT mode suggests. Same predicate as `/health`'s
 * `role` (`fork/server/relay.ts` `relayHealthFields`): no relay configured →
 * "hub". ⚠ A plain local proxy (`claudish serve` on a workstation) is
 * indistinguishable from the hub by the process alone and also writes "hub".
 * On a request this is only the fallback for a line nothing stamped at
 * admission (an orphan): an admitted request carries `noteRelayPlane`'s word.
 */
function relayWord(): "hub" | "autonomous" | "local" {
  const snap = getRelayModeSnapshot();
  if (!snap) return "hub";
  return snap.mode === "autonomous" ? "autonomous" : "local";
}

function relaySuppressesWrites(): boolean {
  return getRelayModeSnapshot()?.mode === "nominal";
}

/**
 * #2052 — stamp the plane this request was ADMITTED on, from the routing
 * decision the route already made before its relay branch
 * (`relayLocalAnswerMode`: `null` = no relay upstream → "hub"; "autonomous" →
 * "autonomous"; "forward-fell-through" | "loop-back" → "local" — a nominal
 * seat serving locally anyway). Called ONCE per ingress right after
 * `logRequest`; the write never reads the mode again: a request that
 * outlives the seat's recovery writes the plane it was SERVED on (the 27/12
 * episode lost 9 lines to the write-time read). The FIRST stamp stands.
 */
export function noteRelayPlane(reqN: number | undefined, mode: RelayLocalMode | null): void {
  if (reqN === undefined) return;
  const st = states.get(reqN);
  if (!st || st.plane !== null) return;
  st.plane = mode === null ? "hub" : mode === "autonomous" ? "autonomous" : "local";
}

/** UTC day file: `usage-YYYY-MM-DD.ndjson`. */
export function usageLedgerFileName(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `usage-${y}-${m}-${d}.ndjson`;
}

/**
 * `plane` is the request's admission stamp, or `null` for a line with no
 * admitted request (an orphan, or a state no route stamped). #2052: an
 * ADMITTED line is written whatever the seat's mode is at the write — its
 * `relay` word is the plane it was served on — and only a `null` plane falls
 * under the #1697 pin-5 NOMINAL silence and the write-time word.
 */
function enqueueLine(line: UsageLedgerLine, plane: UsageLedgerLine["relay"] | null = null): void {
  if (!killSwitchOn()) return;
  if (plane === null && relaySuppressesWrites()) return;
  const dir = resolveUsageLedgerDir();
  if (!dir) return;
  const now = new Date();
  const stamped: UsageLedgerLine = { ...line, ts: now.toISOString(), relay: plane ?? relayWord() };
  let text: string;
  try {
    text = `${JSON.stringify(stamped)}\n`;
  } catch (err) {
    dropped += 1;
    lastError = `serialize: ${errMessage(err)}`;
    return;
  }
  if (queue.length >= MAX_QUEUE) {
    dropped += 1;
    lastError = "queue-overflow";
    return;
  }
  queue.push({ file: join(dir, usageLedgerFileName(now)), text });
  if (!draining) {
    draining = true;
    void drain();
  }
}

/**
 * THE serialization point (#1697 pin 9): one loop, every append awaited before
 * the next is issued. There is never a second writer — `enqueueLine` starts a
 * drain only when none is running.
 */
async function drain(): Promise<void> {
  const myEpoch = epoch;
  activeDrains += 1;
  try {
    while (queue.length > 0) {
      // A reset (test seam) abandoned this drain: what it spliced is not ours.
      if (myEpoch !== epoch) break;
      // One appendFile per leading same-file run: lines can never interleave,
      // and the per-line write syscall count stays bounded.
      const file = queue[0].file;
      let n = 1;
      while (n < queue.length && queue[n].file === file) n++;
      const batch = queue.splice(0, n);
      try {
        await sink(file, batch.map((b) => b.text).join(""));
        if (myEpoch === epoch) written += batch.length;
      } catch (err) {
        if (myEpoch === epoch) {
          dropped += batch.length;
          lastError = `append: ${errMessage(err)}`;
        }
      }
    }
  } finally {
    activeDrains -= 1;
    if (myEpoch === epoch) draining = false;
  }
}

/** `/health` counters — process-lifetime, never reset by rotation. */
export function usageLedgerHealth(): {
  enabled: boolean;
  written: number;
  dropped: number;
  lastError: string | null;
} {
  return { enabled: usageLedgerConfigured(), written, dropped, lastError };
}

const CWD_MARKER = "Primary working directory:";

/**
 * `cwd_tail` — the basename of the LAST `Primary working directory:` marker,
 * mirroring `scripts/lib/cwd_lane.py` (`marker_line` + `lane_key`) step for
 * step, on the DECODED system text (the Python reads the raw JSON file and
 * un-escapes it first; here the escapes are already resolved):
 *   - LAST marker wins (a body may quote an older preamble); 400-char window;
 *     cut at the first newline, then at the first quote; trimmed; trailing
 *     separators dropped; `(was …)` / `(previously …)` group removed;
 *   - ABSOLUTE guard (drive letter + separator, POSIX root, UNC prefix) — a
 *     bare word or a lone backslash is not a cwd; `<`/`>` refused (a quoted
 *     example);
 *   - the BASENAME only — never the path (coordinator arbitration 15/11) —
 *     LOWERCASED, as the instrument's table axis; a POSIX root publishes the
 *     axis value `(root)`.
 * The published value IS the reader's axis value, character for character
 * (no extra sanitizing: a workspace may legitimately end in `)`), so a ledger
 * table reconciles with a capture table by construction. Null when there is
 * no marker or the line is not a path (the reader's `None` / `(unparsed)`) —
 * never guessed. The window bounds the value (≤ 400 chars).
 */
export function deriveCwdTail(systemText: string | null | undefined): string | null {
  if (!systemText) return null;
  const marker = CWD_MARKER;
  const idx = systemText.lastIndexOf(marker);
  if (idx < 0) return null;
  const chunk = systemText.slice(idx + marker.length, idx + marker.length + 400);
  const line = chunk.split("\n", 1)[0].split('"', 1)[0].trim().replace(/\\+$/, "").trim();
  const path = line.replace(/\s+\((?:was|previously)\b[^)]*\)/gi, "").trim();
  if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)) return null;
  if (/[<>]/.test(path)) return null;
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const leaf = normalized ? (normalized.split("/").pop() ?? "").trim() : "";
  return leaf.toLowerCase() || "(root)";
}

/** #1797 — the `traffic-mxws.py` window: the leading blocks of the first messages. */
const CWD_FALLBACK_LEADING_MESSAGES = 2;
const CWD_FALLBACK_LEADING_BLOCKS = 3;
/**
 * #1797 — the bounded read of the conversation for the `cwd_tail` fallback. The
 * largest corpus read (po-2026, 1 240 bodies) takes 185 659 chars of it.
 */
const CWD_FALLBACK_MAX_CHARS = 1048576;

/** The text values one message contributes to the fallback — references only. */
function messageFallbackTexts(msg: unknown, harness: boolean): unknown[] {
  if (!msg || typeof msg !== "object") return [];
  const content = (msg as Record<string, unknown>).content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const blocks = harness ? content : content.slice(0, CWD_FALLBACK_LEADING_BLOCKS);
  const texts: unknown[] = [];
  for (const block of blocks) {
    if (block && typeof block === "object") texts.push((block as Record<string, unknown>).text);
  }
  return texts;
}

/** The text candidates of the fallback, in conversation order — references only. */
function cwdFallbackTexts(messages: unknown[]): unknown[] {
  const texts: unknown[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown> | null | undefined;
    const harness = !!msg && typeof msg === "object" && msg.role === "system";
    if (!harness && i >= CWD_FALLBACK_LEADING_MESSAGES) continue;
    texts.push(...messageFallbackTexts(msg, harness));
  }
  return texts;
}

/**
 * `cwd_tail` FALLBACK (#1797) — where the preamble is read when `system`
 * carries no marker. Measured on po-2026 (1 240 request captures of the 18/12):
 * `system` holds the marker on 0 of 1 218 Claude Code bodies, and every one of
 * them carries it in an INLINE `role: "system"` message of `messages` — index 1
 * in a fresh session, index 4 after a compaction, and again in each later
 * `# Environment` update. None carries it in the leading blocks of its first
 * user message, where the older `<env>` harness block sat and where
 * `scripts/traffic-mxws.py` (l.81–92) still looks: that window alone reads 73
 * of the 1 218 (6.0 %).
 *
 * Read in conversation order, bounded:
 *   - every text block of every inline `role: "system"` message, at any index
 *     (the harness's own voice: the preamble, its updates, mid-turn nudges);
 *   - the first 3 text blocks of each of the first 2 messages, whatever their
 *     role — the `traffic-mxws.py` window, for a client that writes the `<env>`
 *     block into its first user message.
 * Nothing else is searched, so a prose echo in a user, assistant or tool
 * message deeper in the conversation never wins: the bound is the guard. The
 * LAST marker of what is read decides — the rule of the system text and of
 * `scripts/lib/cwd_lane.py` (`rfind`). On the corpus above the value equals the
 * capture reader's on 1 218 of 1 218 rows: the 64 whose compaction summary
 * quotes an older preamble (a `user` block past the window) and the 112 whose
 * working directory changed mid-session included. 22 bodies of other clients
 * stay null.
 *
 * Bounded read: `CWD_FALLBACK_MAX_CHARS` chars, past which the marker is simply
 * not sought. Nothing is copied or joined — one native substring search per
 * block, the one parse on the block that carries the last marker.
 *
 * Known exposure, shared with every capture reader: a mid-turn steer is a
 * `role: "system"` message carrying the user's own words
 * (`handlers/shared/format/inline-system.ts`).
 */
export function deriveCwdTailFromMessages(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  let chars = 0;
  let winner: string | undefined;
  for (const text of cwdFallbackTexts(messages)) {
    if (typeof text !== "string") continue;
    if (chars >= CWD_FALLBACK_MAX_CHARS) break;
    chars += text.length;
    if (text.includes(CWD_MARKER)) winner = text;
  }
  return winner === undefined ? null : deriveCwdTail(winner);
}

/**
 * `subagent` — THE `cc_is_subagent` predicate, mirroring
 * `scripts/lib/subagent_flag.py` (`billing_fields_of` + `subagent_flag`) on
 * the decoded text: the LAST `x-anthropic-billing-header:` segment carrying
 * k=v pairs wins (the real system block is serialized after the conversation,
 * so a quoted echo cannot override it); the segment stops where the JSON
 * string ends or escapes — a quote, a backslash, or (decoded) a newline — and
 * so does each value; `cc_is_subagent=true` → true, a header WITHOUT the flag
 * → false (a main turn); no header → the JSON-key fallback form
 * `"cc_is_subagent": true`, else null (no proof — never guessed).
 */
export function deriveSubagentFlag(
  systemText: string | null | undefined,
  fallbackText: string | null | undefined
): boolean | null {
  let pairs: Record<string, string> | null = null;
  if (systemText) {
    for (const seg of systemText.matchAll(/x-anthropic-billing-header:\s*([^"\\\n]*)/g)) {
      const kv: Record<string, string> = {};
      for (const m of seg[1].matchAll(/(\w+)=([^;\n]*)/g)) kv[m[1]] = m[2].trim();
      if (Object.keys(kv).length > 0) pairs = kv;
    }
  }
  if (pairs) return (pairs.cc_is_subagent ?? "").trim() === "true";
  if (fallbackText && /"cc_is_subagent"\s*:\s*true/.test(fallbackText)) return true;
  return null;
}

/** `session8` — first 8 hex chars of `session_id` in `metadata.user_id`. */
export function deriveSession8(uidText: string | null | undefined): string | null {
  if (!uidText) return null;
  const m = uidText.match(/"session_id"\s*:\s*"([0-9a-fA-F]{8})/);
  return m ? m[1].toLowerCase() : null;
}

function baseLine(identity: LedgerIdentity | null): UsageLedgerLine {
  return {
    v: 1,
    ts: null,
    ts_req: identity?.ts_req ?? null,
    instance: getInstanceId(),
    req_n: identity?.req_n ?? null,
    attempt: null,
    final: null,
    machine: identity?.machine ?? null,
    workspace: identity?.workspace ?? null,
    cwd_tail: identity?.cwd_tail ?? null,
    session8: identity?.session8 ?? null,
    device8: identity?.device8 ?? null,
    entrypoint: identity?.entrypoint ?? null,
    workload: identity?.workload ?? null,
    lane: identity?.lane ?? null,
    inbound_key: identity?.inbound_key ?? null,
    subagent: identity?.subagent ?? null,
    model_req: identity?.model_req ?? null,
    role: null,
    provider: null,
    model_served: null,
    parser: null,
    step: null,
    direction: null,
    status: "ok",
    http: null,
    stop_reason: null,
    closed: null,
    in: null,
    cache_read: null,
    cache_create: null,
    out: null,
    ttft_ms: null,
    elapsed_ms: null,
    relay: "hub",
  };
}

/**
 * Retain the ingestion-time identity for a request. Called from `logRequest`
 * — a no-op whenever the ledger is not configured (or kill-switched), so an
 * unconfigured proxy pays one env read and no table.
 */
export function retainIdentity(identity: LedgerIdentity): void {
  if (!usageLedgerConfigured()) return;
  if (!states.has(identity.req_n) && states.size >= MAX_STATES) {
    const oldestKey = states.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = states.get(oldestKey);
      if (evicted) dropped += evicted.lines.length;
      states.delete(oldestKey);
    }
  }
  states.set(identity.req_n, {
    identity,
    routing: null,
    startedAtMs: null,
    endedBefore: 0,
    ended: 0,
    lines: [],
    produced: [],
    handed: false,
    plane: null,
  });
}

/** The cascade loop announces the attempt it is about to serve. */
export function beginAttempt(reqN: number | undefined, routing: LedgerRouting): void {
  if (reqN === undefined) return;
  const st = states.get(reqN);
  if (!st) return;
  st.routing = routing;
  st.startedAtMs = Date.now();
  st.endedBefore = st.ended;
}

function isEventStream(response: Response): boolean {
  const ct = response.headers.get("content-type") ?? "";
  return ct.includes("text/event-stream");
}

function isClientGone(response: Response): boolean {
  return response.headers.get("x-claudish-client-gone") === "1";
}

/**
 * Record every handler return: the route's `answered` needs to know which
 * response the client received, and whether its end point already fired
 * (non-streaming), will fire later (stream), or never fires (an answer the
 * proxy built itself).
 */
export function producedResponse(reqN: number | undefined, response: Response): void {
  if (reqN === undefined) return;
  const st = states.get(reqN);
  if (!st) return;
  const endedDuring = st.ended - st.endedBefore;
  let entry: ProducedEntry;
  if (endedDuring > 0) {
    entry = { response, kind: "ended", ordinal: st.ended - 1 };
  } else if (isClientGone(response)) {
    entry = { response, kind: "gone", ordinal: -1 };
  } else if (isEventStream(response)) {
    entry = { response, kind: "stream", ordinal: -1 };
  } else {
    entry = { response, kind: "local", ordinal: -1 };
  }
  // Bounded: only the responses not yet adjudicated matter, and a request
  // produces at most one per cascade attempt.
  if (st.produced.length < MAX_HELD_LINES) st.produced.push(entry);
}

function routingFields(line: UsageLedgerLine, st: ReqState | null): void {
  const routing = st?.routing ?? null;
  line.role = routing?.role ?? null;
  line.step = routing ? routing.step : null;
  line.direction = routing?.direction ?? null;
}

function flushHeld(st: ReqState, finalFor: number | null): void {
  for (const line of st.lines) {
    enqueueLine({ ...line, final: line.attempt !== null && line.attempt === finalFor }, st.plane);
  }
  st.lines = [];
}

function localLine(st: ReqState, status: UsageLedgerStatus, http: number | null): UsageLedgerLine {
  const line = baseLine(st.identity);
  routingFields(line, st);
  line.attempt = st.ended;
  line.status = status;
  line.http = http;
  line.elapsed_ms = st.startedAtMs !== null ? Math.max(0, Date.now() - st.startedAtMs) : null;
  return line;
}

/**
 * The request's outcome is known (route return or throw). Writes the held
 * lines with their `final` verdict, or records the proxy's own answer.
 */
export function answeredRequest(reqN: number | undefined, response: Response | null): void {
  if (reqN === undefined) return;
  const st = states.get(reqN);
  if (!st) return;
  const entry = response ? st.produced.find((p) => p.response === response) : undefined;

  if (entry && entry.kind === "ended") {
    // The answering attempt's end point fired inside its handler call.
    flushHeld(st, entry.ordinal);
    states.delete(reqN);
    return;
  }

  if (entry && entry.kind === "stream") {
    // The handed stream has not ended yet: its end point writes `final:true`.
    flushHeld(st, null);
    st.handed = true;
    return;
  }

  // Everything else is an answer the proxy built itself: a local refusal
  // (entry.kind "local", or no produced response at all — route/loop-built,
  // or a thrown error), or the client-gone answer.
  flushHeld(st, null);
  const line = localLine(
    st,
    entry?.kind === "gone" ? "client_cancel" : "refused_local",
    response ? response.status : null
  );
  enqueueLine({ ...line, final: true }, st.plane);
  states.delete(reqN);
}

function applyEnd(line: UsageLedgerLine, end: AttemptEnd): void {
  line.parser = end.parser;
  line.model_served = end.model_served;
  line.provider = end.provider;
  line.http = end.http;
  line.status = end.status;
  line.stop_reason = end.stop_reason;
  line.closed = end.closed;
  line.in = end.usage_in;
  line.cache_read = end.usage_cache_read;
  line.cache_create = end.usage_cache_create;
  line.out = end.usage_out;
  line.ttft_ms = end.ttft_ms;
  line.elapsed_ms = end.elapsed_ms;
}

/**
 * End point of one upstream attempt — called by `response-capture` from
 * `done()` (every parser + the native pump), from `appendUpstreamError` (a
 * non-ok upstream refusal) and from `appendConnectionError` (a transport
 * death), and directly on the native JSON path. `attempt` is the 0-based
 * ordinal of the end point within the request: one capture per
 * `handleStream` call, so in-stream retries share one end point.
 *
 * `reqN` comes from `keyedRequestNumberFor` — a request this process logged.
 * `undefined` (no HTTP context) still is a finished attempt: it is written as
 * an orphan, every identity field null and `final` null. Never a borrowed
 * number: the join must not attribute one request's attempt to another.
 */
export function endUpstreamAttempt(reqN: number | undefined, end: AttemptEnd): void {
  if (reqN === undefined) {
    // No request number (no HTTP context): still a finished upstream attempt,
    // but nothing to join it against. Identity stays null — never guessed —
    // and so does `final`.
    const orphan = baseLine(null);
    applyEnd(orphan, end);
    enqueueLine(orphan);
    return;
  }
  const st = states.get(reqN);
  if (!st) {
    const orphan = baseLine(null);
    orphan.req_n = reqN;
    applyEnd(orphan, end);
    enqueueLine(orphan);
    return;
  }
  const ordinal = st.ended;
  st.ended += 1;
  const line = baseLine(st.identity);
  routingFields(line, st);
  line.attempt = ordinal;
  applyEnd(line, end);
  if (st.handed) {
    // The stream the client holds just ended: it IS the final attempt.
    enqueueLine({ ...line, final: true }, st.plane);
    states.delete(reqN);
    return;
  }
  if (st.lines.length >= MAX_HELD_LINES) {
    // Cannot happen under the bounded cascade; never lose a line silently.
    dropped += 1;
    lastError = "held-lines-overflow";
    return;
  }
  st.lines.push(line);
}

/**
 * Coherent-triple usage accumulator (see module doc). Fed one usage block at a
 * time; `snapshot()` returns the winning block WHOLE plus the last `out`.
 */
export class UsageAccumulator {
  private chosen: { in: number; cache_read: number; cache_create: number } | null = null;
  /**
   * #2103 — is `chosen` the PROVIDER's own figure, or the proxy's SEED?
   *
   * The seed (#179/#518, `messageStartUsage`) stands in for a context the proxy
   * cannot know yet: the session's PREVIOUS request, or 100. It is a guess on
   * the wire, never a measurement — a ledger line that carries it must not be
   * priced as fresh input. The parsers declare their synthetic start as a seed
   * (`cap.usageFrame(frame, { seed: true })`); everything else is a
   * measurement, including the provider's own `message_start` (which reports
   * zeros, or the real counters on the few providers that do).
   */
  private chosenMeasured = false;
  private lastOut: number | null = null;
  private sawBlock = false;

  /**
   * `seed` — the block is the proxy's own stand-in, not the provider's
   * measurement. It still wins the "last block stating inputs" rule while it
   * stands, but it is marked so the write can say the size is unknown.
   */
  block(u: unknown, seed = false): void {
    if (!u || typeof u !== "object") return;
    const o = u as Record<string, unknown>;
    const num = (x: unknown): number | null =>
      typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.trunc(x) : null;
    const tin = num(o.input_tokens);
    const cr = num(o.cache_read_input_tokens);
    const cc = num(o.cache_creation_input_tokens);
    const out = num(o.output_tokens);
    this.sawBlock = true;
    if (out !== null) this.lastOut = out;
    const inSum = (tin ?? 0) + (cr ?? 0) + (cc ?? 0);
    if (inSum > 0) {
      this.chosen = { in: tin ?? 0, cache_read: cr ?? 0, cache_create: cc ?? 0 };
      this.chosenMeasured = !seed;
    } else if (this.chosen === null) {
      // A zero-only block (a `message_start` seed): it only stands in when no
      // block stating inputs follows — the reader's zero-seed contract.
      this.chosen = { in: tin ?? 0, cache_read: cr ?? 0, cache_create: cc ?? 0 };
      // A zero-only block states no input: it never MEASURES the context, not
      // even when the provider sent it (a start frame of zeros). The size is
      // then unknown, and the write says so (#2103).
      this.chosenMeasured = false;
    }
  }

  snapshot(): {
    in: number | null;
    cache_read: number | null;
    cache_create: number | null;
    out: number | null;
    /**
     * #2103 — are the input figures the PROVIDER's own? False when the seed
     * stood in (or nothing stated an input): the size is UNKNOWN, and the
     * write must say so instead of pricing the seed as fresh input.
     */
    measured: boolean;
  } {
    if (!this.sawBlock) {
      return { in: null, cache_read: null, cache_create: null, out: null, measured: false };
    }
    return {
      in: this.chosen?.in ?? 0,
      cache_read: this.chosen?.cache_read ?? 0,
      cache_create: this.chosen?.cache_create ?? 0,
      out: this.lastOut ?? 0,
      measured: this.chosenMeasured,
    };
  }
}

/**
 * Apply the frame rule to one emitted Anthropic-shaped frame: `message_start`
 * carries `.message.usage`, `message_delta` carries `.usage`. Anything else
 * is ignored (a content delta never carries usage).
 */
export function usageFrameBlock(frame: unknown): unknown {
  if (!frame || typeof frame !== "object") return null;
  const f = frame as Record<string, unknown>;
  if (f.type === "message_start") {
    const msg = f.message as Record<string, unknown> | undefined;
    return msg && typeof msg === "object" ? msg.usage : null;
  }
  if (f.type === "message_delta") {
    return f.usage ?? null;
  }
  return null;
}
