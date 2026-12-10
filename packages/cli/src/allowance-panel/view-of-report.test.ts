import { describe, expect, test } from "bun:test";
import { warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

describe("viewOfReport", () => {
  test("the golden WARN report: numbers, spans, epoch times, rates, takeovers", () => {
    const view = viewOfReport(warnReport(), { vendor: "Codex" });
    expect(view.vendor).toBe("Codex");
    expect(view.generatedAt).toBe(Date.parse("2026-10-26T09:00:00.000Z"));
    expect(view.rate).toEqual({
      short: 520000,
      long: 410000,
      week: null,
      weekHours: null,
      safe: 246000,
    });
    expect(view.accounts.map((a) => [a.number, a.label, a.active])).toEqual([
      [1, "work", true],
      [2, "home", false],
    ]);
    expect(view.accounts[1]!.windows.map((w) => w.span)).toEqual(["week", "5h"]);
    expect(view.accounts[1]!.windows[1]!.resetAt).toBe(Date.parse("2026-10-26T11:00:00.000Z"));
    expect(view.gaps).toHaveLength(1);
    expect(view.gaps[0]!.accounts).toEqual([1, 2]);
    expect(view.switches?.map((s) => s.account)).toEqual([2, 1]);
    expect(view.refills.map((r) => [r.account, r.span])).toEqual([
      [1, "week"],
      [2, "week"],
    ]);
    expect(view.nextAccount).toBeNull();
    expect(view.switchAt).toBeUndefined();
  });

  test("an account's number is order + 1, disabled accounts counted", () => {
    const report = warnReport();
    report.accounts[1]!.order = 3;
    const view = viewOfReport(report, { vendor: "Claude" });
    expect(view.accounts.map((a) => a.number)).toEqual([1, 4]);
    expect(view.switches?.[0]?.account).toBe(4);
  });

  test("other window keys are dropped; labels and plans cut to 40, remedies to 160", () => {
    const report = warnReport();
    report.accounts[0]!.windows.push({
      key: "len:60",
      displayId: "1h",
      usedFraction: 0.1,
      resetAt: null,
      provenance: "observed",
      semantics: "sliding",
    });
    report.accounts[0]!.label = `${"a".repeat(50)}\u001b[31m`;
    report.accounts[0]!.planClass = "p".repeat(60);
    (report.trajectory as unknown as { gaps: { remedy: string }[] }).gaps[0]!.remedy = "r".repeat(
      300
    );
    const view = viewOfReport(report, { vendor: "Codex" });
    expect(view.accounts[0]!.windows.map((w) => w.span)).toEqual(["week"]);
    expect(view.accounts[0]!.label).toBe("a".repeat(40));
    expect(view.accounts[0]!.plan).toBe("p".repeat(40));
    expect(view.gaps[0]!.remedy).toBe("r".repeat(160));
  });

  test("nextAccount is the number of nextAccountId, null for an unknown id", () => {
    expect(
      viewOfReport(warnReport(), { vendor: "Claude", nextAccountId: "bbbbbbbbbbbb" }).nextAccount
    ).toBe(2);
    expect(
      viewOfReport(warnReport(), { vendor: "Claude", nextAccountId: "zzzz" }).nextAccount
    ).toBeNull();
  });

  test("switch-at keys 5h and 7d map to 5h and week, accounts by number, other keys dropped", () => {
    const view = viewOfReport(warnReport(), {
      vendor: "Claude",
      switchAt: {
        pool: { "5h": 0.9, "7d": 0.95, primary: 0.5 },
        accounts: { bbbbbbbbbbbb: { "7d": 0.6 }, aaaaaaaaaaaa: {}, unknown: { "5h": 0.1 } },
      },
    });
    expect(view.switchAt).toEqual({
      pool: { "5h": 0.9, week: 0.95 },
      accounts: { 2: { week: 0.6 } },
    });
  });
});
