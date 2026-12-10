/**
 * The panel draws one prediction: the trajectory. The pace forecast (`paceForecast`), the alerts'
 * own gap runs and the report's top-level `accountsNeeded` are a second simulation and draw nothing;
 * a gap and the accounts to add come from `trajectory.gaps` and `trajectory.accountsNeeded`.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import { relayLines } from "./forecast.js";
import { noEvidenceReport, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;

describe("the strip's gaps come from the trajectory alone", () => {
  const base = noEvidenceReport();
  const at = Date.parse(base.generatedAt);

  test("a pace gap and a top-level accountsNeeded draw nothing", () => {
    const view = viewOfReport(
      {
        ...base,
        accountsNeeded: { add: 2, at: "week", pace: "long" },
        paceForecast: {
          slowerFactor: 2 / 3,
          gaps: [{ kind: "7d", start: iso(at + 45 * H), end: iso(at + 63 * H) }],
          slowerGaps: [{ kind: "7d", start: iso(at + 70 * H), end: iso(at + 75 * H) }],
        },
      },
      { vendor: "Claude" }
    );
    expect(view.gaps).toEqual([]);
    expect(view.accountsNeeded).toBeNull();
  });

  test("an alert with no trajectory gap draws no gap", () => {
    const warn = warnReport();
    delete (warn.trajectory as { gaps?: unknown }).gaps;
    expect(warn.alerts.length).toBeGreaterThan(0);
    expect(viewOfReport(warn, { vendor: "Claude" }).gaps).toEqual([]);
  });

  test("a trajectory gap is a gap of the view, and the strip draws ╳ there", () => {
    const warn = warnReport();
    const now = Date.parse(warn.generatedAt);
    (warn.trajectory as { gaps?: unknown }).gaps = [
      {
        start: iso(now + 20 * H),
        end: iso(now + 38 * H),
        probability: 0.7,
        level: "warn",
        accountIds: [],
      },
    ];
    const view = viewOfReport(warn, { vendor: "Claude" });
    expect(view.gaps).toHaveLength(1);
    expect(view.gaps[0]).toMatchObject({ startAt: now + 20 * H, endAt: now + 38 * H, hours: 18 });
    expect(relayLines(view, now, 200, ALLOWANCE_DARK).map(textOf).join("\n")).toContain("╳");
  });

  test("the trajectory's accountsNeeded is the view's", () => {
    const warn = warnReport();
    (warn.trajectory as { accountsNeeded?: unknown }).accountsNeeded = {
      add: 3,
      at: "5h",
      pace: "short",
    };
    expect(viewOfReport(warn, { vendor: "Claude" }).accountsNeeded).toEqual({
      add: 3,
      at: "5h",
      pace: "short",
    });
  });
});
