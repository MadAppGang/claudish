/**
 * What this week leaves unused, on the week chart:
 * - an idle account whose next refill is past the strip ends its lane with `−NN% lost ↻ in Nd` in
 *   the dim `lost` colour at the strip's right edge;
 * - no summary line under the chart; the view still carries the trajectory's `weekUnused`.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { relayLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport, widthOf } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";

const D = 24 * 3_600_000;

describe("an idle account's loss past the strip", () => {
  test("its lane ends with −NN% lost ↻ in Nd at the right edge, in the lost colour", () => {
    const view = eightAccountView();
    view.accounts[1]!.lostShare = 0.4;
    view.accounts[1]!.lostAt = GOLDEN_NOW + 12 * D;
    const lines = relayLines(view, GOLDEN_NOW, 200, c);
    const lane = lines.find((l) =>
      textOf(l).includes((view.accounts[1]!.label ?? "").slice(0, 6))
    )!;
    const t = textOf(lane).trimEnd();
    expect(t.endsWith("−40% lost ↻ in 12d")).toBe(true);
    const width = Math.max(...lines.map(widthOf));
    expect(widthOf(lane)).toBe(width);
    const tag = lane.filter((p) => typeof p !== "string" && p.color === c.lost);
    expect(tag.map((p) => (typeof p === "string" ? p : p.text)).join("")).toContain("−40% lost");
  });

  test("a refill inside the strip keeps its tag before the refill, not at the edge", () => {
    const view = eightAccountView();
    const lines = relayLines(view, GOLDEN_NOW, 200, c);
    expect(lines.map(textOf).join("\n")).not.toMatch(/↻ in \d+d/u);
  });
});

describe("the week's unused allowance", () => {
  test("the week chart draws no summary line under it", () => {
    const view = eightAccountView();
    view.weekUnused = { inUse: 4, accounts: 8, unusedShare: 0.37, unusedTokens: 2_400_000_000 };
    const relay = relayLines(view, GOLDEN_NOW, 200, c).map(textOf).join("\n");
    expect(relay).not.toContain("this week:");
    expect(relay).not.toContain("goes unused");
  });

  test("view-of-report reads the trajectory's weekUnused", () => {
    const report = warnReport();
    (report.trajectory as { weekUnused?: unknown }).weekUnused = {
      accountsInUse: 3,
      accounts: 5,
      unusedShare: 0.2,
      unusedTokens: 1e9,
    };
    expect(viewOfReport(report, { vendor: "Claude" }).weekUnused).toEqual({
      inUse: 3,
      accounts: 5,
      unusedShare: 0.2,
      unusedTokens: 1e9,
    });
  });
});
