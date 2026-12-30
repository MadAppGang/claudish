/**
 * Codex session affinity — one stable, opaque id per Claude Code session, sent
 * to the ChatGPT Codex backend both as the `session-id` / `thread-id` headers
 * and as the Responses API `prompt_cache_key`.
 *
 * Why: the ChatGPT backend routes a request to a cache-affinity target from
 * its `session-id` header (openai/codex `codex-rs/core/src/client.rs`: "ChatGPT
 * derives cache affinity from the Responses session-id header"; the header
 * names are `session-id` and `thread-id`, `codex-rs/codex-api/src/requests/
 * headers.rs`), and the Responses API documents `prompt_cache_key` as the
 * routing hint for requests sharing a prefix. Before this module the fork sent
 * neither: no `prompt_cache_key`, and `x-session-id` / `x-conversation-id` set
 * to a FRESH UUID on every request (#66, 2026-08-27). Measured on the hub
 * captures of 2026-11-05, the gpt-6.1-sol lane read 26.6 % of its input from
 * the cache (416 responses), where the native Anthropic and DeepSeek lanes
 * read 98 % — and at the published Sol credit rates (50 input / 2.5 cached /
 * 250 output per 1M) uncached input was 96 % of what the lane spent.
 *
 * Granularity is the CONVERSATION (Claude Code's `metadata.user_id` →
 * `session_id`), as upstream MadAppGang #113 chose for `prompt_cache_key`:
 * stable for every turn, survives a proxy restart, never shared between two
 * sessions — so #66's concern (one backend drawer shared by every session on
 * the account, the old constant "claudish-session") stays structurally ruled
 * out. The id is a one-way digest shaped as a UUID (the shape Codex itself
 * sends), never the raw session id.
 *
 * SESSION affinity comes only from a real Claude Code `session_id` (the
 * JSON-string or object form of `metadata.user_id`). A RAW-STRING `user_id`
 * (the OpenAI ingress maps its `user` field there,
 * `openai-request-to-anthropic.ts`) is an end-user handle, not a conversation
 * (review 6662979923), and `codexSessionId` returns null for it.
 *
 * PREFIX affinity (#2112) covers the request that has no session. Before it,
 * such a request kept the pre-#886 wire — a fresh `x-` UUID, no `session-id`,
 * no key — and so never met its own cached prefix: on 2026-12-29, 3 % of the
 * 2 069 sessionless answers read the cache, against 98 % with a session,
 * and they were 35 % of the fresh input of the plan. The id is a digest of the
 * request's OWN beginning (`codexPrefixAffinityId`): two requests share it only
 * when they start with the same text, which is exactly when the cache can serve
 * both. #66 point 3 (one drawer for every caller is "structurally wrong") still
 * holds: there is no process-wide id here, and a prompt too short to be cached
 * keeps the old wire.
 *
 * Sub-agents share their parent's `session_id` (the session-budget counter
 * measured one parent plus 230 sub-agent requests under a single sid), so a
 * parent and its sub-agents share one affinity id with different prefixes.
 * Affinity only routes, it never merges state — do not read a
 * lower-than-expected "after" cache ratio on such a session as a regression.
 *
 * Kill switches, both read per request, both ON when unset or empty (compose
 * injects ""): `CLAUDISH_CODEX_SESSION_AFFINITY=0` (also `false`/`off`)
 * restores the pre-#886 wire for every request (fresh UUID per request, no
 * `prompt_cache_key`); `CLAUDISH_CODEX_PREFIX_AFFINITY=0` restores it for the
 * sessionless ones only.
 */

import { createHash } from "node:crypto";

/**
 * How much of a sessionless request's beginning names its drawer. The backend
 * caches no prompt under 1 024 tokens, so a request shorter than this has
 * nothing to gain. Longer keys were measured too (#2112, 1 259 requests of
 * 2026-12-29): 2 048 to 16 384 characters all keep 54–55 % of the input
 * re-readable, so the value is not a tuned one.
 */
export const CODEX_PREFIX_AFFINITY_CHARS = 4096;

function switchedOn(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off");
}

/** Kill switch, read per request. Unset / "" → ON; "0" / "false" / "off" → OFF. */
export function codexSessionAffinityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return switchedOn(env.CLAUDISH_CODEX_SESSION_AFFINITY);
}

/** Kill switch of the sessionless half only (#2112), same reading. */
export function codexPrefixAffinityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return switchedOn(env.CLAUDISH_CODEX_PREFIX_AFFINITY);
}

/**
 * Claude Code's session id from an Anthropic-format request, or null. Mirrors
 * `extractSessionKey` in `fork/failover.ts` (the identity the dwell, the
 * session budget and the stream notices already key on), kept local so a
 * transport does not import the failover module.
 */
function sessionIdOf(claudeRequest: any): string | null {
  try {
    const uid = claudeRequest?.metadata?.user_id;
    if (!uid) return null;
    if (typeof uid === "string") {
      try {
        const p = JSON.parse(uid);
        if (p?.session_id) return String(p.session_id);
      } catch {
        /* not JSON — a raw string is an end-user handle (the OpenAI ingress
         * maps its `user` field here), not a conversation id: no affinity */
      }
      return null;
    }
    if (typeof uid === "object" && (uid as any).session_id) return String((uid as any).session_id);
  } catch {
    /* never throw from an id derivation */
  }
  return null;
}

/**
 * The affinity id for this request: a deterministic UUID-shaped digest of the
 * session id (version nibble 4, RFC 4122 variant — the layout any UUID
 * validator accepts), or NULL when the request carries no real session id —
 * `codexAffinityId` then falls to the prefix id.
 */
export function codexSessionId(claudeRequest: any): string | null {
  const sid = sessionIdOf(claudeRequest);
  return sid ? affinityUuid(`claudish-codex-affinity:${sid}`) : null;
}

/** The text blocks of a `system` or a message content, joined; "" for anything else. */
function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (typeof block === "string") out += block;
    else if (typeof block?.text === "string") out += block.text;
    if (out.length >= CODEX_PREFIX_AFFINITY_CHARS) break;
  }
  return out;
}

/**
 * The affinity id of a request WITHOUT a session (#2112): a digest of its first
 * `CODEX_PREFIX_AFFINITY_CHARS` characters, system text then first message.
 * NULL when that beginning is shorter — nothing to cache, the old wire stands.
 *
 * A raw-string `user_id` is part of the digest: it names an end user, and two
 * end users of one application never share a drawer even on the same template.
 */
export function codexPrefixAffinityId(claudeRequest: any): string | null {
  try {
    const system = textOf(claudeRequest?.system);
    const first = textOf(claudeRequest?.messages?.[0]?.content);
    const prefix = `${system}\u0000${first}`.slice(0, CODEX_PREFIX_AFFINITY_CHARS);
    if (prefix.length < CODEX_PREFIX_AFFINITY_CHARS) return null;
    const uid = claudeRequest?.metadata?.user_id;
    const user = typeof uid === "string" ? uid : "";
    return affinityUuid(`claudish-codex-prefix:${user}\u0000${prefix}`);
  } catch {
    /* never throw from an id derivation */
    return null;
  }
}

/**
 * What the wire carries for this request, or null for the pre-#886 wire: the
 * session's id when there is a session, else the prefix's. The headers and the
 * `prompt_cache_key` both come from here, with one exception: a payload that
 * already names its own `prompt_cache_key` keeps it (`openai-codex.ts`), so the
 * two then differ, on purpose.
 */
export function codexAffinityId(
  claudeRequest: any,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (claudeRequest === undefined || !codexSessionAffinityEnabled(env)) return null;
  return (
    codexSessionId(claudeRequest) ??
    (codexPrefixAffinityEnabled(env) ? codexPrefixAffinityId(claudeRequest) : null)
  );
}

/** One-way digest laid out as an RFC 4122 v4 UUID, the shape Codex itself sends. */
function affinityUuid(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  const variant = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
