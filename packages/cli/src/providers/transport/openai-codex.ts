/**
 * OpenAI Codex ProviderTransport
 *
 * Extends OpenAI transport with OAuth token support for ChatGPT Plus/Pro subscriptions.
 *
 * On each request, checks for OAuth credentials (~/.claudish/codex-oauth.json).
 * If found, uses the OAuth access_token + ChatGPT-Account-ID header.
 * Falls back to API key (OPENAI_CODEX_API_KEY) if no OAuth credentials.
 *
 * IMPORTANT: When using OAuth tokens, requests go to chatgpt.com/backend-api, NOT api.openai.com
 * The OAuth token only works with ChatGPT's internal API.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../../logger.js";
import { OpenAIProviderTransport } from "./openai.js";
import { CodexOAuth } from "../../auth/codex-oauth.js";
import { normalizeCodexModel } from "../../adapters/codex-api-format.js";
import { codexAffinityId } from "./codex-session-affinity.js";
import { codexUsageAccountDigest, recordCodexUsage } from "./codex-usage-watch.js";

/**
 * `affinityId` — the id from `codexAffinityId()` (the session's, or the
 * prefix's when there is no session, #2112), or undefined when a kill switch is
 * off, the prompt is too short to be cached, or no request is in hand (a probe).
 */
export function buildOAuthHeaders(
  token: string,
  accountId?: string,
  affinityId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    accept: "text/event-stream",
  };
  if (accountId) {
    headers["chatgpt-account-id"] = accountId;
    if (affinityId) {
      // Stable for the whole Claude Code session, distinct between sessions;
      // without one, stable for the requests that begin with the same text
      // (codex-session-affinity.ts). `session-id` / `thread-id` are the names
      // Codex itself sends and the one the backend derives cache affinity
      // from; the x- pair is kept, set to the same value.
      headers["session-id"] = affinityId;
      headers["thread-id"] = affinityId;
      headers["x-conversation-id"] = affinityId;
      headers["x-session-id"] = affinityId;
    } else {
      // Pre-affinity wire (#66, 2026-08-27): unique per request. These headers
      // were previously the CONSTANT "claudish-session" for every session on
      // the account; a per-call value made sharing impossible — and, measured
      // 05/11, also left the lane without any cache affinity (26.6 % cache
      // read). Kept as the kill-switch path.
      const convId = `claudish-${crypto.randomUUID()}`;
      headers["x-conversation-id"] = convId;
      headers["x-session-id"] = convId;
    }
  }
  return headers;
}

/** Base URL for ChatGPT Codex backend API (used with OAuth tokens) */
const CHATGPT_API_URL = "https://chatgpt.com/backend-api/codex";

export class OpenAICodexTransport extends OpenAIProviderTransport {
  /**
   * #1667 — the bucket this transport's usage readings belong to, as a DIGEST
   * (codex-usage-watch.ts): the account id itself never enters the watcher.
   *
   * A handler — and so its transport — is cached per model (proxy-server.ts),
   * which means every request of a model SHARES this field. It is therefore
   * written only when the credential the requests authenticate with changes
   * (`useCredential`): the first request, a re-login under another account,
   * the API-key fallback. Across such a change, a reading still in flight can
   * be filed under the credential a sibling request just chose — a handful of
   * readings, whose numbers stay true.
   */
  private usageAccount = codexUsageAccountDigest(null, "api-key");

  private useCredential(accountId: string | undefined, credential: "oauth" | "api-key"): void {
    const digest = codexUsageAccountDigest(accountId, credential);
    if (digest !== this.usageAccount) this.usageAccount = digest;
  }

  /**
   * #1667 — every upstream response of a `cx@` request hands its usage
   * headers to the watcher. The FETCH is wrapped, not the ladder's return:
   * that is what makes it every response — a 429 the ladder retries carries
   * the same headers as the 200 it finally serves, and a wall is exactly when
   * the weekly bucket is worth reading. The wrap reads headers only, before
   * any Response is rebuilt around the body, and cannot fail the request:
   * the watcher never throws, and neither does the read of `headers`.
   */
  private withUsageWatch(fetchFn: () => Promise<Response>): () => Promise<Response> {
    return async () => {
      const response = await fetchFn();
      try {
        recordCodexUsage(response.headers, this.usageAccount);
      } catch {
        // Never reached: the watcher fails open. Here so that "cannot fail the
        // request" is true of this wrap by construction, not by delegation.
      }
      return response;
    };
  }

  override enqueueRequest(
    ...args: Parameters<OpenAIProviderTransport["enqueueRequest"]>
  ): ReturnType<OpenAIProviderTransport["enqueueRequest"]> {
    return super.enqueueRequest(this.withUsageWatch(args[0]), args[1]);
  }

  override gateRequest(
    ...args: Parameters<OpenAIProviderTransport["gateRequest"]>
  ): ReturnType<OpenAIProviderTransport["gateRequest"]> {
    return super.gateRequest(this.withUsageWatch(args[0]));
  }

  /**
   * `claudeRequest` — the original Anthropic-format body, from which the
   * affinity id is derived: the session's, or the prefix's when there is no
   * session (#2112). Absent (a probe, an internal call) or too short to be
   * cached, `codexAffinityId` yields null and the headers take the
   * pre-affinity per-request wire: fresh `x-` id, no `session-id`, no key.
   */
  override async getHeaders(claudeRequest?: any): Promise<Record<string, string>> {
    const affinityId = codexAffinityId(claudeRequest) ?? undefined;
    const oauthHeaders = await this.tryOAuthHeaders(affinityId);
    if (oauthHeaders) {
      // #1667 — the account is the one THIS request authenticates as, read
      // off the very header that names it (buildOAuthHeaders) — never off a
      // file read of the watcher's own.
      this.useCredential(oauthHeaders["chatgpt-account-id"], "oauth");
      return oauthHeaders;
    }
    // Fall back to API key auth
    this.useCredential(undefined, "api-key");
    return super.getHeaders();
  }

  /**
   * Override endpoint to use ChatGPT API when OAuth credentials exist.
   * OAuth tokens only work with chatgpt.com/backend-api, not api.openai.com.
   * API keys use the standard OpenAI API endpoint.
   */
  getEndpoint(): string {
    // Check if OAuth credentials exist (synchronous check)
    const credPath = join(homedir(), ".claudish", "codex-oauth.json");
    if (existsSync(credPath)) {
      try {
        const creds = JSON.parse(readFileSync(credPath, "utf-8"));
        if (creds.access_token && creds.refresh_token) {
          // OAuth tokens work with chatgpt.com/backend-api
          return `${CHATGPT_API_URL}/responses`;
        }
      } catch {
        // Fall through to API key
      }
    }
    // API keys use the standard OpenAI API endpoint
    return `${this.provider.baseUrl}${this.provider.apiPath}`;
  }

  /**
   * Attempt to load OAuth credentials and return headers.
   * Returns null if no valid OAuth credentials are available.
   */
  private async tryOAuthHeaders(affinityId?: string): Promise<Record<string, string> | null> {
    const credPath = join(homedir(), ".claudish", "codex-oauth.json");
    if (!existsSync(credPath)) return null;

    try {
      const creds = JSON.parse(readFileSync(credPath, "utf-8"));
      if (!creds.access_token || !creds.refresh_token) return null;

      // Check if token needs refresh
      const buffer = 5 * 60 * 1000;
      if (creds.expires_at && Date.now() > creds.expires_at - buffer) {
        const oauth = CodexOAuth.getInstance();
        const token = await oauth.getAccessToken();
        log("[OpenAI Codex] Using refreshed OAuth token");
        return buildOAuthHeaders(token, oauth.getAccountId(), affinityId);
      }

      // Token still valid
      log("[OpenAI Codex] Using OAuth token (subscription)");
      return buildOAuthHeaders(creds.access_token, creds.account_id, affinityId);
    } catch (e) {
      log(`[OpenAI Codex] OAuth credential read failed: ${e}, falling back to API key`);
      return null;
    }
  }

  /**
   * Transform the request payload to normalize the model name for ChatGPT backend.
   * The ChatGPT backend doesn't recognize OpenAI model names like "gpt-4.5" -
   * it only knows ChatGPT-specific model names like "gpt-5.1", "gpt-5.2-codex", etc.
   *
   * Also attaches the `prompt_cache_key` (codex-session-affinity.ts) — the same
   * id as the `session-id` header — unless a kill switch is off, no request is
   * in hand, the prompt is too short to be cached, or the payload already
   * carries a key (it wins).
   */
  transformPayload(payload: any, claudeRequest?: any): any {
    log(`[OpenAI Codex] transformPayload called - payload.model: "${payload?.model}"`);
    if (payload?.model) {
      const normalized = normalizeCodexModel(payload.model);
      if (normalized !== payload.model) {
        log(`[OpenAI Codex] Normalized model: ${payload.model} → ${normalized}`);
        payload = { ...payload, model: normalized };
      }
    }
    const affinity =
      payload && typeof payload === "object" && payload.prompt_cache_key === undefined
        ? codexAffinityId(claudeRequest)
        : null;
    const keyed = affinity ? { ...payload, prompt_cache_key: affinity } : payload;
    // Add Codex-specific fields that the opencode reference implementation uses
    // store: false = stateless operation (required by ChatGPT backend for Codex)
    // include: reasoning.encrypted_content = for reasoning continuity across turns
    return {
      ...keyed,
      store: false,
      include: ["reasoning.encrypted_content"],
    };
  }
}
