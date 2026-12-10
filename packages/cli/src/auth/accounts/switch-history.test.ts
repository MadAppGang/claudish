import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utcDay } from "./ledger/ledger-row.js";
import { usageRawPath } from "./paths.js";
import {
  historyStart,
  readSwitchHistory,
  switchHistoryOf,
  weightedTokens,
} from "./switch-history.js";
import { _closeUsageStoresForTests } from "./usage-store/usage-store.js";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const ITEM = "0123abcd";
const NOW = new Date(2026, 11, 6, 15, 30).getTime();
const HOUR = 3_600_000;
const W = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, output: 5 };

const usage = (accountId: string, hour: number, source: "proxy" | "harness" = "proxy") => ({
  provider: "native-anthropic",
  accountId,
  hour,
  source,
  requests: 1,
  input: 100,
  cacheRead: 1000,
  cacheWrite: 40,
  cacheWrite1h: 10,
  output: 20,
});
const login = (at: number, accountId: string | null, cause: "read" | "switch" = "read") => ({
  at,
  item: ITEM,
  accountId,
  cause,
});
const outcome = (
  at: number,
  from: string,
  to: string,
  o: { manual?: boolean; why?: "limit" | "threshold" | "return" } = {}
) => ({
  v: 1 as const,
  kind: "outcome" as const,
  at,
  provider: "native-anthropic" as const,
  from,
  to,
  switchKind: o.manual ? ("manual" as const) : ("auto" as const),
  before1h: null,
  before6h: null,
  before24h: null,
  expectedMatched: null,
  ...(o.why ? { why: o.why } : {}),
});

describe("the switch history", () => {
  test("starts at local midnight, the span counting today", () => {
    expect(historyStart(NOW, 7)).toBe(new Date(2026, 10, 30).getTime());
    expect(historyStart(NOW, 14)).toBe(new Date(2026, 10, 23).getTime());
  });

  test("an hour's tokens are weighted as the model weighs them, once each without weights", () => {
    const u = usage(A, 0);
    expect(weightedTokens(u, W)).toBe(100 + 100 + 30 * 1.25 + 10 * 2 + 100);
    expect(weightedTokens(u, null)).toBe(100 + 1000 + 40 + 20);
  });

  test("both sources of one hour are one served cell; hours outside the span are left out", () => {
    const h = Math.floor((NOW - 2 * HOUR) / HOUR) * HOUR;
    const out = switchHistoryOf({
      now: NOW,
      days: 7,
      hourly: [usage(A, h), usage(A, h, "harness"), usage(B, historyStart(NOW, 7) - 2 * HOUR)],
      outcomes: [],
      refusals: [],
      logins: [],
      weights: null,
    });
    expect(out.served).toEqual([{ accountId: A, hour: h, tokens: 2 * 1160 }]);
  });

  test("a move with its outcome row takes the row's cause; without one, claudish's or outside", () => {
    const t1 = NOW - 30 * HOUR;
    const t2 = NOW - 20 * HOUR;
    const t3 = NOW - 10 * HOUR;
    const out = switchHistoryOf({
      now: NOW,
      days: 7,
      hourly: [],
      outcomes: [
        outcome(t1 + 60_000, A, B, { why: "limit" }),
        outcome(NOW - 5 * HOUR, C, A, { why: "return" }),
      ],
      refusals: [
        {
          v: 1,
          kind: "switch-refused",
          at: NOW - HOUR,
          provider: "native-anthropic",
          from: A,
          to: B,
          refusal: "locked",
          why: "threshold",
        },
      ],
      logins: [
        login(t1 - 3 * 86_400_000, A),
        login(t1, B, "switch"),
        login(t2, C, "switch"),
        login(t3, A),
      ],
      weights: null,
    });
    expect(out.switches.map((s) => [s.at, s.from, s.to, s.cause])).toEqual([
      [t1 + 60_000, A, B, "limit"],
      [t2, B, C, "claudish"],
      [t3, C, A, "outside"],
      [NOW - 5 * HOUR, C, A, "return"],
      [NOW - HOUR, A, B, "refused"],
    ]);
    expect(out.switches.at(-1)?.refusal).toBe("locked");
  });

  test("the first observation is no move, and a move before the span is left out", () => {
    const start = historyStart(NOW, 7);
    const out = switchHistoryOf({
      now: NOW,
      days: 7,
      hourly: [],
      outcomes: [],
      refusals: [],
      logins: [login(start - 2 * HOUR, A), login(start - HOUR, B), login(start + HOUR, B)],
      weights: null,
    });
    expect(out.switches).toEqual([]);
  });
});

describe("read from the usage store", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "switch-history-"));
    env = {
      HOME: join(root, "home"),
      CLAUDE_CONFIG_DIR: join(root, "home", ".claude"),
      CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
    };
    mkdirSync(join(root, "accounts", "usage", "raw"), { recursive: true });
  });
  afterEach(() => {
    _closeUsageStoresForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const append = (at: number, row: object) =>
    appendFileSync(usageRawPath(utcDay(at), env), `${JSON.stringify({ v: 1, ...row })}\n`);

  test("served hours, item-login moves and follow outcomes, from the ledger through the store", () => {
    const t = NOW - 6 * HOUR;
    append(t - HOUR, {
      kind: "item-login",
      at: t - HOUR,
      provider: "native-anthropic",
      item: ITEM,
      accountId: A,
      cause: "read",
    });
    append(t - HOUR, {
      kind: "harness-usage",
      at: t - HOUR,
      provider: "native-anthropic",
      id: "h:req_one",
      accountId: A,
      item: ITEM,
      session: null,
      model: "claude-opus-5",
      tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
    });
    append(t, {
      kind: "item-login",
      at: t,
      provider: "native-anthropic",
      item: ITEM,
      accountId: B,
      cause: "switch",
    });
    append(t, outcome(t, A, B, { why: "threshold" }));
    const h = readSwitchHistory(env, { now: NOW, days: 7, weights: null });
    expect(h?.served).toEqual([
      { accountId: A, hour: Math.floor((t - HOUR) / HOUR) * HOUR, tokens: 2 },
    ]);
    expect(h?.switches.map((s) => [s.from, s.to, s.cause])).toEqual([[A, B, "threshold"]]);
  });
});
