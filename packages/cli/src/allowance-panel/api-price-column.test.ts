/**
 * LEFT NOW's API $/WK column: what each account's last 7 days of use would cost on the metered
 * Claude API (the report's `accounts[].apiPriceWeek`, computed by the allowance service). The
 * panel only draws the figure.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { FORECAST_TEXT, forecastPages, leftNowLines } from "./forecast.js";
import { usdText } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf, textOfAll, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

function pricedView(): AllowanceView {
  const view = eightAccountView();
  view.accounts[0]!.usedTokensWeek = 2_400_000_000;
  view.accounts[1]!.usedTokensWeek = 350_000_000;
  view.accounts[0]!.apiPriceWeek = { usd: 1234.4, unpricedTokens: 0 };
  view.accounts[1]!.apiPriceWeek = { usd: 12.5, unpricedTokens: 40 };
  view.accounts[2]!.apiPriceWeek = { usd: null, unpricedTokens: 0 };
  return view;
}

/** The cell of `head`'s column on `line`, read at the heading's offset. */
function cellUnder(lines: string[], head: string, row: number): string {
  const at = lines[0]!.indexOf(head);
  return lines[row]!.slice(at).split(/ {2,}/u)[0]!.trim();
}

describe("dollars", () => {
  test("cents under $100, whole dollars with separators from there", () => {
    expect(usdText(0)).toBe("$0.00");
    expect(usdText(4.2)).toBe("$4.20");
    expect(usdText(99.994)).toBe("$99.99");
    expect(usdText(100)).toBe("$100");
    expect(usdText(1_234_567.8)).toBe("$1,234,568");
  });
});

describe("LEFT NOW's API $/WK column", () => {
  test("headed API $/WK right after USED/WK, each account's own week in dollars", () => {
    const lines = leftNowLines(pricedView(), GOLDEN_NOW, c, 260).map(textOf);
    const head = lines[0]!;
    expect(head).toContain(FORECAST_TEXT.apiPriceWeek);
    expect(FORECAST_TEXT.apiPriceWeek).toBe("API $/WK");
    expect(head.indexOf(FORECAST_TEXT.usedWeek)).toBeLessThan(
      head.indexOf(FORECAST_TEXT.apiPriceWeek)
    );
    expect(head.indexOf(FORECAST_TEXT.apiPriceWeek)).toBeLessThan(
      head.indexOf(FORECAST_TEXT.switchAt)
    );
    expect(cellUnder(lines, FORECAST_TEXT.apiPriceWeek, 1)).toBe("$1,234");
  });

  test("the priced part alone where some tokens have no catalog price; – where nothing was priced or none is sent", () => {
    const lines = leftNowLines(pricedView(), GOLDEN_NOW, c, 260).map(textOf);
    expect(cellUnder(lines, FORECAST_TEXT.apiPriceWeek, 2)).toBe("$12.50");
    expect(cellUnder(lines, FORECAST_TEXT.apiPriceWeek, 3)).toBe("–");
    expect(cellUnder(lines, FORECAST_TEXT.apiPriceWeek, 5)).toBe("–");
  });

  test("no account carries a figure: no column", () => {
    const view = pricedView();
    for (const a of view.accounts) delete a.apiPriceWeek;
    expect(textOf(leftNowLines(view, GOLDEN_NOW, c, 260)[0]!)).not.toContain(
      FORECAST_TEXT.apiPriceWeek
    );
  });

  test("narrower, the column goes first and THRESHOLD stays; never a cut value", () => {
    const view = pricedView();
    const full = leftNowLines(view, GOLDEN_NOW, c, 260).map(textOf);
    let width = Math.max(...full.map((l) => [...l].length));
    // The account column narrows first; the first width that drops a column drops this one.
    let narrower = full;
    while (narrower[0]!.includes(FORECAST_TEXT.apiPriceWeek) && width > 40)
      narrower = leftNowLines(view, GOLDEN_NOW, c, --width).map(textOf);
    expect(narrower[0]).not.toContain(FORECAST_TEXT.apiPriceWeek);
    expect(narrower[0]).toContain(FORECAST_TEXT.usedWeek);
    expect(narrower[0]).toContain(FORECAST_TEXT.switchAt);
    expect(narrower.every((l) => [...l].length <= width)).toBe(true);
    expect(narrower.join("\n")).not.toContain("$1,2");
  });

  test("the view carries each account's apiPriceWeek from the report", () => {
    const report = warnReport();
    Object.assign(report.accounts[0]!, {
      apiPriceWeek: { usd: 7.5, tokens: 1_000_000, unpricedTokens: 3 },
    });
    const view = viewOfReport(report, { vendor: "Claude" });
    const id = report.accounts[0]!.label;
    expect(view.accounts.find((a) => a.label === id)?.apiPriceWeek).toEqual({
      usd: 7.5,
      unpricedTokens: 3,
    });
    expect(view.accounts.find((a) => a.label === id)?.usedTokensWeek).toBe(1_000_000);
    expect(view.accounts.filter((a) => a.apiPriceWeek !== undefined)).toHaveLength(1);
  });
});

describe("no pool-wide API price line", () => {
  test("neither the panel nor the speed page draws `API price`", () => {
    const view = pricedView();
    // A view as an older screen built it, with the pool's figures still on it.
    Object.assign(view, {
      apiPrice: {
        lastWeek: { usd: 4644, tokens: 1, unpricedTokens: 1 },
        lastMonth: { usd: 4644, tokens: 1, unpricedTokens: 1 },
      },
    });
    const out = forecastPages({ view, now: GOLDEN_NOW, columns: 200, c });
    const all = out.pages.flatMap((p) => [...p.lines, ...(p.short ?? [])]);
    expect(textOfAll(all)).not.toContain("API price");
  });
});
