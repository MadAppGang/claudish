/**
 * While the last automatic switch was refused and none has gone through since, the panel opens
 * with amber lines: `auto-switch is blocked: <why>`, then what to do. The report carries it
 * (`switchBlocked`), the view maps it by account number, and `forecastLines` draws it, so the
 * auto-switch screen and the mod's render show the same lines.
 */
import { describe, expect, test } from "bun:test";
import { allowanceReportSchema } from "../auth/accounts/allowance-report-schema.js";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { renderedAnswer } from "../mcp/allowance-render.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { forecastLines, forecastPages, switchBlockedLines } from "./forecast.js";
import { GOLDEN_NOW, textOf, warnReport, widthOf } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import { decodeLines } from "./wire.js";

const c = ALLOWANCE_DARK;
type Kind = "facts-mismatch" | "relogin-required" | "locked" | "other";

function blocked(
  kind: Kind,
  reason = "Claude Code at /x does not match: item service"
): AllowanceReport {
  const report = warnReport();
  const [held, next] = report.accounts;
  report.switchBlocked = {
    at: new Date(GOLDEN_NOW - 60_000).toISOString(),
    from: held!.id,
    to: next!.id,
    kind,
    reason,
  };
  return report;
}

const viewOf = (r: AllowanceReport) => viewOfReport(r, { vendor: "Claude" });
const labelAt = (r: AllowanceReport, i: number) => {
  const view = viewOf(r);
  return view.accounts[i]!.label!;
};

describe("the report and the view", () => {
  test("the report's switchBlocked passes the schema and maps to account numbers", () => {
    const report = blocked("relogin-required");
    expect(allowanceReportSchema.safeParse(report).success).toBe(true);
    const view = viewOf(report);
    expect(view.switchBlocked).toMatchObject({
      from: view.accounts[0]!.number,
      to: view.accounts[1]!.number,
      kind: "relogin-required",
      at: GOLDEN_NOW - 60_000,
    });
    // Not blocked: nothing.
    expect(viewOf(warnReport()).switchBlocked ?? null).toBeNull();
  });

  test("a facts-mismatch refusal from an older claudish parses, and blocks nothing", () => {
    const report = blocked("facts-mismatch");
    expect(allowanceReportSchema.safeParse(report).success).toBe(true);
    expect(viewOf(report).switchBlocked ?? null).toBeNull();
  });
});

describe("the amber lines", () => {
  test("facts mismatch: no line at all", () => {
    const report = blocked("facts-mismatch");
    const text = forecastLines({ view: viewOf(report), now: GOLDEN_NOW, columns: 200, c }).map(
      textOf
    );
    expect(text.some((l) => l.includes("auto-switch is blocked"))).toBe(false);
    expect(text.some((l) => l.includes("claudish update"))).toBe(false);
  });

  test("relogin required: the next account's login command", () => {
    const report = blocked("relogin-required");
    const next = labelAt(report, 1);
    const text = switchBlockedLines(viewOf(report), c, 200).map((l) => textOf(l).trim());
    expect(text).toEqual([
      `auto-switch is blocked: ${next} needs a new login`,
      `Run: claudish login claude ${next}`,
    ]);
  });

  test("locked says claudish tries again; other shows the refusal's own text", () => {
    expect(
      switchBlockedLines(viewOf(blocked("locked")), c, 200).map((l) => textOf(l).trim())
    ).toEqual([
      "auto-switch is blocked: Claude Code was saving its login",
      "claudish tries again at its next check",
    ]);
    expect(
      switchBlockedLines(viewOf(blocked("other", "the  account file\\nmoved")), c, 200).map((l) =>
        textOf(l).trim()
      )
    ).toEqual(["auto-switch is blocked: the account file\\nmoved"]);
  });

  test("not blocked: no line", () => {
    expect(switchBlockedLines(viewOf(warnReport()), c, 200)).toEqual([]);
  });

  test.each([80, 120, 200])("every line fits within %i columns", (columns) => {
    for (const kind of ["facts-mismatch", "relogin-required", "locked", "other"] as const) {
      const view = viewOf(blocked(kind, "x".repeat(500)));
      for (const l of forecastLines({ view, now: GOLDEN_NOW, columns, c }))
        expect(widthOf(l)).toBeLessThanOrEqual(columns);
      const paged = forecastPages({ view, now: GOLDEN_NOW, columns, c });
      for (const page of paged.pages)
        for (const l of page.lines) expect(widthOf(l)).toBeLessThanOrEqual(columns);
    }
  });
});

describe("the mod's render", () => {
  test("draws the same amber lines from the same report", () => {
    const report = blocked("relogin-required");
    const next = labelAt(report, 1);
    const answer = renderedAnswer(
      {},
      viewOf(report),
      { part: "panel", columns: 120, appearance: "dark" },
      GOLDEN_NOW
    );
    const text = decodeLines(answer.rendered).map(textOf);
    expect(text.some((l) => l.includes(`auto-switch is blocked: ${next} needs a new login`))).toBe(
      true
    );
    expect(text.some((l) => l.includes(`Run: claudish login claude ${next}`))).toBe(true);
  });
});
