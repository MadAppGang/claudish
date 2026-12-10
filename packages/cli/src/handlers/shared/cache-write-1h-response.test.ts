/**
 * The one-hour cache-write share on proxy `response` rows, as on transcript rows: read from the
 * answer's `usage.cache_creation`, written as `cacheWrite1hTok` only when non-zero, and carried
 * into the model's tokens, so both sources weigh tokens the same way.
 */

import { describe, expect, test } from "bun:test";
import {
  buildResponseRow,
  modelEventOf,
  parseLedgerRow,
} from "../../auth/accounts/ledger/ledger-row.js";
import { type AnthropicUsage, mergeSseUsage } from "./claude-api-usage.js";
import { ledgerTokensOf } from "./native-ledger.js";

const at = Date.parse("2026-12-06T10:00:00Z");

function row(tokens: ReturnType<typeof ledgerTokensOf>) {
  return buildResponseRow({
    provider: "native-anthropic",
    at,
    requestId: "11111111-2222-4333-8444-555555555555",
    attempt: 0,
    accountId: "aaaaaaaaaaaa",
    label: null,
    planClass: null,
    session: null,
    model: "claude-opus-5",
    reason: "sticky",
    outcome: "ok",
    tokens,
    finalInput: null,
  });
}

describe("one-hour cache writes on a proxy response", () => {
  test("a streamed message_start's split is merged into the usage", () => {
    const usage: AnthropicUsage = {};
    mergeSseUsage(
      `data: ${JSON.stringify({
        message: {
          usage: {
            input_tokens: 2,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 120,
            cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 100 },
          },
        },
      })}`,
      usage
    );
    mergeSseUsage(`data: ${JSON.stringify({ usage: { output_tokens: 7 } })}`, usage);
    expect(ledgerTokensOf(usage)).toEqual({
      input: 2,
      cacheRead: 900,
      cacheWrite: 120,
      cacheWrite1h: 100,
      output: 7,
    });
  });

  test("the row carries cacheWrite1hTok only when non-zero, and the model reads it back", () => {
    const withSplit = row({
      input: 2,
      cacheRead: 900,
      cacheWrite: 120,
      cacheWrite1h: 100,
      output: 7,
    });
    expect(withSplit?.cacheWrite1hTok).toBe(100);
    const parsed = parseLedgerRow(JSON.stringify(withSplit));
    const event = parsed ? modelEventOf(parsed) : null;
    expect(event && "tokens" in event ? event.tokens.cacheWrite1h : undefined).toBe(100);

    const without = row({ input: 2, cacheRead: 900, cacheWrite: 120, output: 7 });
    expect(without && "cacheWrite1hTok" in without).toBe(false);
  });
});
