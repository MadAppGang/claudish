/**
 * The usage-ledger rows of one native request the Claude account pool signs:
 * one per account attempt, owned by that request alone.
 *
 * A send's attempt opens when its response arrives (`observe`). An attempt that
 * billed nothing (a quota rejection, a refused stored login) is written at once
 * (`closeOpen`), before a retry opens the next one; the answer's attempt is
 * written when its body ends (`finish`), with the tokens the answer reported.
 * A request the pool did not take part in opens no attempt and writes nothing.
 *
 * A row names the account by id only: no label, no bearer, no header text
 * except the window readings `snapshotFromAnthropicHeaders` already reduced to
 * numbers. Every method is synchronous and never throws: the ledger can never
 * change a response.
 */

import { randomUUID } from "node:crypto";
import {
  type UsageHistoryRecord,
  getAllowanceService,
} from "../../auth/accounts/allowance-service.js";
import type { ResponseOutcome, TokenCounts } from "../../auth/accounts/allowance/types.js";
import type { SelectReason } from "../../auth/accounts/policy.js";
import type { UsageSnapshot } from "../../auth/accounts/types.js";
import { snapshotFromAnthropicHeaders } from "../../auth/accounts/usage/anthropic.js";
import type { AnthropicUsage } from "./claude-api-usage.js";
import type { NativeAccountUse } from "./native-account-swap.js";

interface NativeAttempt {
  accountId: string;
  reason: SelectReason;
  at: number;
  usage?: UsageSnapshot;
  written: boolean;
}

function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The answer's reported usage as ledger tokens; null when it reported none. */
function tokensOf(usage: AnthropicUsage | undefined): TokenCounts | null {
  if (!usage) return null;
  const tokens = {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
  };
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output > 0 ? tokens : null;
}

export class NativeLedger {
  private readonly requestId = randomUUID();
  private readonly attempts: NativeAttempt[] = [];

  constructor(
    private readonly session: string | null,
    private readonly model: string,
    private readonly record: (row: UsageHistoryRecord) => void = (row) =>
      getAllowanceService().recordHistory(row)
  ) {}

  /** True once the pool signed a send of this request. */
  get pooled(): boolean {
    return this.attempts.length > 0;
  }

  /** A response to a pooled send arrived: it opens that send's attempt. */
  observe(use: NativeAccountUse, response: Response): void {
    try {
      const now = Date.now();
      this.attempts.push({
        accountId: use.lease.account.id,
        reason: use.lease.reason,
        at: now,
        usage: snapshotFromAnthropicHeaders(response.headers, now) ?? undefined,
        written: false,
      });
    } catch {
      // The ledger is observational.
    }
  }

  /** The open attempt ended billing nothing: a quota rejection or a refused login. */
  closeOpen(outcome: ResponseOutcome): void {
    this.write(outcome, null);
  }

  /** The answer ended: its attempt carries the usage it reported. Once. */
  finish(outcome: ResponseOutcome, usage?: AnthropicUsage): void {
    this.write(outcome, tokensOf(usage));
  }

  private write(outcome: ResponseOutcome, tokens: TokenCounts | null): void {
    try {
      const n = this.attempts.length - 1;
      const attempt = this.attempts[n];
      if (!attempt || attempt.written) return;
      attempt.written = true;
      this.record({
        provider: "native-anthropic",
        accountId: attempt.accountId,
        requestId: this.requestId,
        attempt: n,
        at: attempt.at,
        session: this.session,
        model: this.model,
        reason: attempt.reason,
        outcome,
        tokens,
        finalInput: tokens ? tokens.input + tokens.cacheRead + tokens.cacheWrite : null,
        usage: attempt.usage,
      });
    } catch {
      // The ledger is observational.
    }
  }
}
