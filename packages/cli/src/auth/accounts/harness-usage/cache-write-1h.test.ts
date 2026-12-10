import { describe, expect, test } from "bun:test";
import { DEFAULT_ALLOWANCE_CONFIG } from "../allowance/constants.js";
import { initialState, observeAll } from "../allowance/state.js";
import { buildHarnessUsageRow, modelEventOf, parseLedgerRow } from "../ledger/ledger-row.js";
import { transcriptUsageOf } from "./transcript-record.js";

const at = Date.parse("2026-12-02T10:00:00Z");

function record(cacheCreation: Record<string, number> | undefined): string {
  return JSON.stringify({
    type: "assistant",
    requestId: "req_abc123",
    timestamp: new Date(at).toISOString(),
    sessionId: "3f2a9c1e-0000-4000-8000-000000000001",
    message: {
      model: "claude-opus-5",
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 120,
        output_tokens: 7,
        ...(cacheCreation ? { cache_creation: cacheCreation } : {}),
      },
    },
  });
}

describe("the one-hour cache-write share", () => {
  test("a record's one-hour cache writes are kept as cacheWrite1h, a part of cacheWrite", () => {
    const usage = transcriptUsageOf(
      record({ ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 100 })
    );
    expect(usage?.tokens).toEqual({
      input: 2,
      cacheRead: 900,
      cacheWrite: 120,
      cacheWrite1h: 100,
      output: 7,
    });
  });

  test("no one-hour writes: the key is absent, so the row is the one older readers parse", () => {
    for (const split of [
      undefined,
      { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 0 },
    ]) {
      expect(transcriptUsageOf(record(split))?.tokens).toEqual({
        input: 2,
        cacheRead: 900,
        cacheWrite: 120,
        output: 7,
      });
    }
  });

  test("a one-hour share larger than the cache writes is capped at them", () => {
    const usage = transcriptUsageOf(record({ ephemeral_1h_input_tokens: 500 }));
    expect(usage?.tokens.cacheWrite1h).toBe(120);
  });

  test("the harness row carries it through the ledger into the model's token totals", () => {
    const usage = transcriptUsageOf(record({ ephemeral_1h_input_tokens: 100 }));
    const row = buildHarnessUsageRow({
      at,
      requestId: "req_abc123",
      accountId: "aaaaaaaaaaaa",
      item: "0123abcd",
      session: usage?.sessionId ?? null,
      model: "claude-opus-5",
      tokens: usage!.tokens,
    });
    expect(row?.tokens.cacheWrite1h).toBe(100);
    const parsed = parseLedgerRow(JSON.stringify(row));
    expect(parsed).not.toBeNull();
    const event = modelEventOf(parsed!);
    expect(event).not.toBeNull();
    const state = observeAll(initialState(), [event!], {
      ...DEFAULT_ALLOWANCE_CONFIG,
      provider: "anthropic",
    });
    expect(state.sessions["3f2a9c1e-0000-4000-8000-000000000001"]?.tokens.cacheWrite1h).toBe(100);
  });
});
