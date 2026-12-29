/**
 * The answer to Claude Code's WebSearch on a route that cannot run it.
 *
 * WebSearch is a nested `/v1/messages` request whose only tool is Anthropic's
 * `web_search` server tool. Anthropic's servers run that tool; any other
 * upstream sees a function nobody executes, and the main model then reads an
 * empty result that looks like a search with no hits. A 400 is the one answer
 * Claude Code marks as a tool error without inviting a retry.
 */

import { wrapAnthropicError } from "./shared/anthropic-error.js";

/** `web_search_20250305` and every other dated version. */
const WEB_SEARCH_SERVER_TOOL = /^web_search_\d+$/;

/**
 * True for Claude Code's nested WebSearch request: its only tool is Anthropic's
 * web_search server tool, any dated version. With other tools beside it the
 * request is a conversation, which a refusal would end.
 */
export function isWebSearchRequest(payload: unknown): boolean {
  const tools = (payload as { tools?: unknown } | null | undefined)?.tools;
  if (!Array.isArray(tools) || tools.length !== 1) return false;
  const type = (tools[0] as { type?: unknown } | null)?.type;
  return typeof type === "string" && WEB_SEARCH_SERVER_TOOL.test(type);
}

/**
 * The text the model reads. A routing chain must stop at this answer, so the
 * wording avoids every phrase `isRetryableError` and `isProtocolMismatch` match.
 */
export function webSearchRefusalMessage(modelName: string): string {
  return (
    `WebSearch is not available for ${modelName} through claudish: Anthropic's servers run ` +
    "that search, and this model is not served by them. Use a search MCP tool from your tool " +
    "list instead (Exa or Firecrawl, for example; find deferred tools with ToolSearch), or " +
    "WebFetch on a URL you already know."
  );
}

/** HTTP 400, application/json, Anthropic error envelope, type invalid_request_error. */
export function webSearchRefusalResponse(modelName: string): Response {
  const body = wrapAnthropicError(400, webSearchRefusalMessage(modelName), "invalid_request_error");
  return new Response(JSON.stringify(body), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}
