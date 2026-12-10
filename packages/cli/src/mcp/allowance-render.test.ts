import { describe, expect, test } from "bun:test";
import { warnReport } from "../allowance-panel/test-views.js";
import { viewOfReport } from "../allowance-panel/view-of-report.js";
import { decodeLines } from "../allowance-panel/wire.js";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { ContractErrorException } from "../pane/contract.js";
import {
  NO_POOL_SESSION_REASON,
  RENDER_ANSWER_MAX_BYTES,
  poolForSession,
  renderArg,
  renderedAnswer,
  reportHeader,
} from "./allowance-render.js";

const H = 3_600_000;
const NOW = Date.parse("2026-10-26T09:00:00.000Z");
const iso = (t: number) => new Date(t).toISOString();
const BASE = { contract_version: 1, capabilities: ["allowance", "allowance-render"] };

/** Six accounts with 40-character labels, both windows, and every section the panel draws. */
function sixAccountReport(): AllowanceReport {
  const r = warnReport();
  const ids = Array.from({ length: 6 }, (_, i) => `${"abcdef"[i]!.repeat(12)}`);
  const labels = ids.map((_, i) => `${"account-label-".padEnd(39, "x")}${i}`);
  r.accounts = ids.map((id, i) => ({
    label: labels[i]!,
    id,
    planClass: "max-20x-with-a-long-plan-class-name-here",
    deliverable: 0.5,
    binding: "len:10080",
    windows: [
      {
        key: "len:300",
        displayId: "5h",
        usedFraction: 0.1 * i,
        resetAt: iso(NOW + (i + 1) * H),
        provenance: "observed",
        semantics: "sliding",
      },
      {
        key: "len:10080",
        displayId: "7d",
        usedFraction: 0.15 * i,
        resetAt: iso(NOW + (24 * (i + 1) + 3) * H),
        provenance: "observed",
        semantics: "fixed-start",
      },
    ],
    lambda: null,
    calibration: { beta: "calibrated", kappa: null },
    active: i === 0,
    order: i,
    lostAtReset: { at: iso(NOW + (24 * (i + 1) + 3) * H), p10: 0, p50: 0.05 * i, p90: 0.4 },
  }));
  r.alerts = [0, 1].map((k) => ({
    ...r.alerts[0]!,
    level: k === 0 ? ("warn" as const) : ("critical" as const),
    gapStartEpoch: NOW + (40 + 50 * k) * H,
    binding: labels.slice(0, 3).map((account) => ({ account, window: "7d" })),
  }));
  const switches = ids.slice(1).map((accountId, i) => ({
    accountId,
    soonest: iso(NOW + (10 + 20 * i) * H),
    usual: iso(NOW + (14 + 20 * i) * H),
    latest: iso(NOW + (20 + 20 * i) * H),
    probability: 0.9,
    likelihood: {
      start: iso(NOW + (10 + 20 * i) * H),
      stepHours: 1 as const,
      p: Array.from(
        { length: 11 },
        (_, j) => Math.round(1000 * Math.exp(-((j - 4) ** 2) / 8)) / 1000
      ),
    },
  }));
  r.trajectory.switches = switches;
  r.trajectory.slower = { factor: 0.667, switches: switches.slice(0, 3), blocked: [] };
  r.trajectory.resets = ids.flatMap((_, i) => [
    { at: iso(NOW + (i + 1) * H), account: labels[i]!, window: "5h", projected: false },
    { at: iso(NOW + (24 * (i + 1) + 3) * H), account: labels[i]!, window: "7d", projected: false },
  ]);
  r.trajectory.historyByAccount = ids.map((accountId) => ({
    accountId,
    history: Array.from({ length: 25 }, (_, h) => ({
      at: iso(NOW - (24 - h) * H),
      remaining: 1 - h * 0.01,
      provenance: "observed" as const,
    })),
  }));
  return r;
}

describe("renderArg", () => {
  test("absent is undefined; a full argument is returned", () => {
    expect(renderArg(undefined)).toBeUndefined();
    expect(renderArg({ part: "panel", columns: 100, appearance: "dark", session: "cx@x" })).toEqual(
      { part: "panel", columns: 100, appearance: "dark", session: "cx@x" }
    );
  });

  for (const bad of [
    null,
    "panel",
    { part: "band", columns: 100, appearance: "dark" },
    { part: "row", columns: 19, appearance: "dark" },
    { part: "row", columns: 401, appearance: "dark" },
    { part: "row", columns: 100.5, appearance: "dark" },
    { part: "row", columns: "100", appearance: "dark" },
    { part: "row", columns: 100, appearance: "dim" },
    { part: "row", columns: 100, appearance: "dark", session: 3 },
  ])
    test(`invalid_args for ${JSON.stringify(bad)}`, () => {
      try {
        renderArg(bad);
        throw new Error("no error");
      } catch (e) {
        expect(e).toBeInstanceOf(ContractErrorException);
        expect((e as ContractErrorException).code).toBe("invalid_args");
      }
    });
});

describe("poolForSession", () => {
  test.each([
    [undefined, "native-anthropic"],
    ["", "native-anthropic"],
    ["  ", "native-anthropic"],
    ["cx@gpt-6-astra", "openai-codex"],
    ["CODEX@gpt-6-astra", "openai-codex"],
    ["claude@claude-opus-5", "native-anthropic"],
    ["claude-opus-5", "native-anthropic"],
    ["or@openai/gpt-test", null],
    ["anthropic@claude-opus-5", null],
  ])("%p → %p", (session, pool) => {
    expect(poolForSession(session)).toBe(pool as never);
  });

  test("the reason for a session that spends no pool", () => {
    expect(NO_POOL_SESSION_REASON).toBe("this session does not spend an account pool");
  });
});

describe("renderedAnswer", () => {
  test("six accounts at 200 columns with every section stay under the cap", () => {
    const report = sixAccountReport();
    const view = viewOfReport(report, { vendor: "Claude" });
    const base = { ...BASE, allowance: reportHeader(report, ["accounts", "trajectory"]) };
    for (const appearance of ["dark", "light"] as const) {
      const answer = renderedAnswer(base, view, { part: "panel", columns: 200, appearance }, NOW);
      const bytes = Buffer.byteLength(JSON.stringify(answer), "utf8");
      expect(bytes).toBeLessThanOrEqual(RENDER_ANSWER_MAX_BYTES);
      const text = decodeLines(answer.rendered).map((l) =>
        l.map((p) => (typeof p === "string" ? p : p.text)).join("")
      );
      expect(text.some((l) => l.includes("NEXT SWITCH"))).toBe(true);
      expect(text.some((l) => l.startsWith("ACCOUNT"))).toBe(true);
      expect(answer.rendered.columns).toBe(200);
    }
  });

  test("over the cap: first without the relay strip, then at COMPACT_COLUMNS", () => {
    const view = viewOfReport(sixAccountReport(), { vendor: "Claude" });
    const render = { part: "panel" as const, columns: 200, appearance: "dark" as const };
    const full = renderedAnswer(BASE, view, render, NOW);
    const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    // A base that leaves room for the panel without its relay strip only.
    const relayed = (a: typeof full) =>
      decodeLines(a.rendered).some((l) =>
        l.some((p) => (typeof p === "string" ? p : p.text).includes("predicted"))
      );
    expect(relayed(full)).toBe(true);
    const padTo = (bytes: number) => ({ ...BASE, pad: "x".repeat(Math.max(0, bytes)) });
    const noRelay = renderedAnswer(
      padTo(RENDER_ANSWER_MAX_BYTES - fullBytes + 200),
      view,
      render,
      NOW
    );
    expect(relayed(noRelay)).toBe(false);
    expect(noRelay.rendered.columns).toBe(200);
    const compact = renderedAnswer(padTo(RENDER_ANSWER_MAX_BYTES - 1000), view, render, NOW);
    expect(compact.rendered.columns).toBe(43);
  });

  test("the row is one line of the row's segments, or no line for an insufficient report", () => {
    const view = viewOfReport(warnReport(), { vendor: "Codex" });
    const row = renderedAnswer(BASE, view, { part: "row", columns: 120, appearance: "light" }, NOW);
    expect(row.rendered.lines).toHaveLength(1);
    expect(row.rendered.renderedAt).toBe(iso(NOW));
    const none = renderedAnswer(
      BASE,
      { ...view, status: "insufficient-evidence" },
      { part: "row", columns: 120, appearance: "light" },
      NOW
    );
    expect(none.rendered.lines).toEqual([]);
  });

  test("the report's header keeps every key but the sections", () => {
    const header = reportHeader(warnReport(), [
      "accounts",
      "alerts",
      "burn",
      "combined",
      "trajectory",
      "sessions",
      "usage",
    ]);
    expect(Object.keys(header).sort()).toEqual(
      [
        "schema",
        "generatedAt",
        "forecastAt",
        "provider",
        "strategy",
        "alertModel",
        "evidence",
        "unit",
        "assumption",
        "horizonHours",
        "blockedNow",
        "status",
      ].sort()
    );
  });
});
