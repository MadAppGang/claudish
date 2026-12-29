/**
 * Web search tool call detector.
 *
 * Warns when a model calls a web search tool by name. The call reaches Claude
 * Code as is: claudish runs no search.
 */

import { log, logStderr } from "../../logger.js";

const WEB_SEARCH_NAMES = new Set(["web_search", "brave_web_search", "tavily_search"]);

/**
 * Check if a parsed tool call name indicates a web search request.
 */
export function isWebSearchToolCall(toolName: string): boolean {
  return WEB_SEARCH_NAMES.has(toolName);
}

/**
 * Warn that the model called a web search tool, which claudish does not run.
 */
export function warnWebSearchUnsupported(toolName: string, modelName: string): void {
  log(
    `[WebSearch] Tool call '${toolName}' from model '${modelName}' passed to Claude Code as is — claudish runs no search`
  );
  logStderr(
    `Warning: Model called a web search tool ('${toolName}'). claudish runs no search; the call reaches Claude Code as is.`
  );
}
