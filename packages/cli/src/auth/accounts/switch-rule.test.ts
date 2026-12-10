import { describe, expect, test } from "bun:test";
import { warnReport } from "../../allowance-panel/test-views.js";
import { viewOfReport } from "../../allowance-panel/view-of-report.js";
import { renderedAnswer } from "../../mcp/allowance-render.js";
import { followCandidatesOf, nextFollowTarget } from "./claude-follow.js";
import { type LedgerRow, buildItemLoginRow, buildSnapshotRow } from "./ledger/ledger-row.js";
import { HELD_OBSERVATION_MAX_AGE_MS, type SwitchRow, switchFactsOf } from "./switch-rule.js";
import type { UsageSnapshot } from "./types.js";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const ITEM = "0a1b2c3d";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
const BINDING = {
  backend: "credentials-file",
  service: "Claude Code-credentials",
  keychainAccount: "x",
  configDir: "/scratch/.claude",
} as const;

function usage(
  fiveHour: number,
  sevenDay: number,
  observedAt = NOW - 60_000,
  weekResetAt = NOW + 86_400_000
): UsageSnapshot {
  return {
    observedAt,
    windows: [
      { slot: "5h", displayId: "5h", usedFraction: fiveHour, resetAt: NOW + 3_600_000 },
      { slot: "7d", displayId: "7d", usedFraction: sevenDay, resetAt: weekResetAt },
    ],
  };
}

function row(
  id: string,
  o: {
    holder?: "claudish" | "claude-code";
    usage?: UsageSnapshot;
    max?: Record<string, number>;
    active?: boolean;
    provider?: "native-anthropic" | "openai-codex";
  } = {}
): SwitchRow {
  const provider = o.provider ?? "native-anthropic";
  return {
    ref: { provider, id, label: id },
    record: { id, ...(o.max ? { maxUsageByWindow: o.max } : {}) },
    state: o.usage ? { usage: o.usage } : {},
    ...(provider === "native-anthropic"
      ? {
          holder:
            o.holder === "claude-code"
              ? { kind: "claude-code", item: BINDING }
              : { kind: o.holder ?? "claudish" },
        }
      : {}),
    isActive: o.active ?? false,
    stateFailed: false,
  } as unknown as SwitchRow;
}

function seen(accountId: string | null, at: number, item = ITEM): LedgerRow {
  const r = buildItemLoginRow({ at, item, accountId, cause: "read" });
  if (!r) throw new Error("item-login row refused");
  return r;
}

const POOL = [
  row(A, { holder: "claude-code", usage: usage(0.95, 0.4) }),
  // B's week resets first: the rule takes it whenever it is usable.
  row(B, { usage: usage(0.5, 0.3, NOW - 60_000, NOW + 12 * 3_600_000) }),
  row(C, { usage: usage(0.2, 0.1) }),
];

function claude(ledger: LedgerRow[], o: { item?: string | null; rows?: SwitchRow[] } = {}) {
  return switchFactsOf({
    provider: "native-anthropic",
    rows: o.rows ?? POOL,
    ledger,
    item: o.item === undefined ? ITEM : o.item,
    shared: {},
    now: NOW,
  });
}

describe("switchFactsOf: Claude", () => {
  test("the next account is the switch screen's follow pick for the same rows and config", () => {
    const shared = { switchAtByWindow: { "5h": 0.6 } };
    const facts = switchFactsOf({
      provider: "native-anthropic",
      rows: POOL,
      ledger: [seen(A, NOW - 120_000)],
      item: ITEM,
      shared,
      now: NOW,
    });
    // What the screen's follow computes: nextFollowTarget over the pool rows, H excluded.
    const screen = nextFollowTarget(followCandidatesOf(POOL), A, NOW, shared);
    expect(facts.nextAccountId).toBe(screen);
    // B is at 50% of a 60% 5h switch-at, and its week resets first.
    expect(facts.nextAccountId).toBe(B);
    expect(facts.held).toEqual({ accountId: A, observedAt: NOW - 120_000 });
  });

  test("the switching order: neither the active account nor its activeAt decides the next one", () => {
    // B is state.json's active account (week resets in 100 h), C's week resets in 20 h; A, held
    // by Claude Code, is spent.
    const rows = [
      row(A, { holder: "claude-code", usage: usage(0.99, 0.4) }),
      row(B, { usage: usage(0.3, 0.3, NOW - 60_000, NOW + 100 * 3_600_000), active: true }),
      row(C, { usage: usage(0.2, 0.2, NOW - 60_000, NOW + 20 * 3_600_000) }),
    ];
    const facts = (activeAt: number, priority?: string[]) =>
      switchFactsOf({
        provider: "native-anthropic",
        rows,
        ledger: [seen(A, NOW - 60_000)],
        item: ITEM,
        shared: {},
        now: NOW,
        activeAt,
        ...(priority ? { priority } : {}),
      });
    // Fresh or stale, the first usable account of the order: C, whose week refills first, in config
    // order and pinned alike.
    for (const at of [NOW - 10 * 60_000, NOW - 3 * 3_600_000]) {
      expect(facts(at).nextAccountId).toBe(C);
      expect(facts(at, [B, C, A]).nextAccountId).toBe(C);
    }
  });

  test("the newest observation decides who is held", () => {
    const facts = claude([seen(B, NOW - 600_000), seen(A, NOW - 60_000)]);
    expect(facts.held?.accountId).toBe(A);
    expect(facts.nextAccountId).toBe(B);
  });

  test("no item-login row: held unknown, no next account", () => {
    const facts = claude([]);
    expect(facts.held).toBeNull();
    expect(facts.nextAccountId).toBeNull();
  });

  test("an observation older than the limit: held unknown, no next account", () => {
    const facts = claude([seen(A, NOW - HELD_OBSERVATION_MAX_AGE_MS - 1)]);
    expect(facts.held).toBeNull();
    expect(facts.nextAccountId).toBeNull();
    // At the limit it still counts.
    expect(claude([seen(A, NOW - HELD_OBSERVATION_MAX_AGE_MS)]).held?.accountId).toBe(A);
  });

  test("a login claudish does not know, another item, or no item: no next account", () => {
    expect(claude([seen(null, NOW - 1_000)]).nextAccountId).toBeNull();
    expect(claude([seen(A, NOW - 1_000, "ffffffff")]).nextAccountId).toBeNull();
    expect(claude([seen(A, NOW - 1_000)], { item: null }).nextAccountId).toBeNull();
    expect(claude([seen("dddddddddddd", NOW - 1_000)]).held).toBeNull();
  });

  test("a snapshot row newer than state.json's reading is the account's reading", () => {
    const snap = buildSnapshotRow({
      provider: "native-anthropic",
      at: NOW - 10_000,
      accountId: B,
      usage: usage(1, 0.5, NOW - 10_000),
    });
    expect(snap).not.toBeNull();
    // B is spent by the newer reading, so the rule moves past it to C.
    expect(claude([seen(A, NOW - 1_000), snap!]).nextAccountId).toBe(C);
    // An older snapshot does not replace state.json's reading.
    const old = buildSnapshotRow({
      provider: "native-anthropic",
      at: NOW - 3_600_000,
      accountId: B,
      usage: usage(1, 0.5, NOW - 3_600_000, NOW + 12 * 3_600_000),
    });
    expect(claude([seen(A, NOW - 1_000), old!]).nextAccountId).toBe(B);
  });

  test("switch-at values: the pool's by window, each account's own maximum first", () => {
    const rows = [POOL[0]!, row(B, { usage: usage(0.5, 0.3), max: { "7d": 0.8 } }), POOL[2]!];
    const facts = switchFactsOf({
      provider: "native-anthropic",
      rows,
      ledger: [],
      item: ITEM,
      shared: { switchAt: 0.9, switchAtByWindow: { "5h": 0.7 } },
      now: NOW,
    });
    expect(facts.switchAt.pool).toEqual({ "5h": 0.7, "7d": 0.9 });
    expect(facts.switchAt.accounts[B]).toEqual({ "5h": 0.7, "7d": 0.8 });
    expect(facts.switchAt.accounts[A]).toEqual({ "5h": 0.7, "7d": 0.9 });
    // Own values only: the panel draws a value that follows all accounts dim.
    expect(facts.switchAt.own).toEqual({ [B]: { "7d": 0.8 } });
  });

  test("no pool value: the default switch-at of 99%", () => {
    expect(claude([]).switchAt.pool).toEqual({ "5h": 0.99, "7d": 0.99 });
  });

  test("the panel view numbers the next account and carries the switch-at", () => {
    const report = warnReport();
    const ids = report.accounts.map((a) => a.id);
    const rows = ids.map((id, i) =>
      row(id, { holder: i === 0 ? "claude-code" : "claudish", usage: usage(0.1, 0.1) })
    );
    const facts = switchFactsOf({
      provider: "native-anthropic",
      rows,
      ledger: [seen(ids[0]!, NOW - 1_000)],
      item: ITEM,
      shared: { switchAtByWindow: { "5h": 0.8 } },
      now: NOW,
    });
    const view = viewOfReport(report, {
      vendor: "Claude",
      nextAccountId: facts.nextAccountId,
      switchAt: facts.switchAt,
    });
    expect(facts.nextAccountId).toBe(ids[1]!);
    expect(view.nextAccount).toBe(2);
    expect(view.switchAt?.pool).toBeDefined();
    const answer = renderedAnswer(
      {},
      view,
      { part: "panel", columns: 160, appearance: "dark" },
      NOW
    );
    const text = answer.rendered.lines
      .map((line) => line.map((part) => (typeof part === "string" ? part : part[0])).join(""))
      .join("\n");
    // The switch-at column: the pool's 5h value and the 7d default, 99 % shown as 100.
    expect(text).toMatch(/80%? ?· ?100%?/);
  });
});

describe("switchFactsOf: Codex", () => {
  const codex = (id: string, used: number, active = false) =>
    row(id, {
      provider: "openai-codex",
      active,
      usage: {
        observedAt: NOW,
        windows: [
          { slot: "primary", displayId: "7d", lengthMinutes: 10080, usedFraction: used },
          { slot: "secondary", displayId: "5h", lengthMinutes: 300, usedFraction: used },
        ],
      },
    });

  test("the next account is selection's first under its switch-at, the active one excluded", () => {
    const facts = switchFactsOf({
      provider: "openai-codex",
      rows: [codex(A, 0.2, true), codex(B, 0.95), codex(C, 0.1)],
      ledger: [],
      item: null,
      shared: { switchAt: 0.9 },
      now: NOW,
    });
    expect(facts.held).toEqual({ accountId: A, observedAt: null });
    expect(facts.nextAccountId).toBe(C);
  });

  test("windows are named by length: secondary is 5h, primary is 7d", () => {
    const facts = switchFactsOf({
      provider: "openai-codex",
      rows: [codex(A, 0.2, true)],
      ledger: [],
      item: null,
      shared: { switchAtByWindow: { secondary: 0.6, primary: 0.85 } },
      now: NOW,
    });
    expect(facts.switchAt.pool).toEqual({ "5h": 0.6, "7d": 0.85 });
  });
});
