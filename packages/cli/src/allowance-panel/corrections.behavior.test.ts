import { expect, test } from "bun:test";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { USAGE_READ_FRESH_MS, forecastLines, forecastPages } from "./forecast.js";
import { lineText } from "./lines.js";
import { GOLDEN_NOW, warnView } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const now = GOLDEN_NOW;
const hour = 3_600_000;

function view(age: number, lostShare: number | null, hiddenUpTo = 0): AllowanceView {
  const source = warnView({ vendor: "Claude" });
  return {
    ...source,
    accounts: source.accounts.map((account, index) => ({
      ...account,
      label: index === 0 ? "Test account one" : "Test account " + (index + 1),
      lostShare: index === 0 ? lostShare : null,
      lostAt: index === 0 && lostShare !== null ? now + hour : null,
    })),
    // 600k tok/h is a week of 1.26, so a safe 0.84 is 400k.
    rate: { ...source.rate, week: 600_000, weekHours: 168 },
    paceShare: { day: 0.58, week: 1.26, safe: 0.84, hiddenUpTo },
    percentReadAt: now - age,
    usageReadTo: now,
  };
}

function render(value: AllowanceView) {
  const input = { view: value, now, columns: 160, c };
  return {
    main: forecastLines(input).map(lineText).join("\n"),
    pages: Object.fromEntries(
      forecastPages(input).pages.map(({ id, lines, short }) => [
        id,
        [...lines, ...(short ?? [])].map(lineText).join("\n"),
      ])
    ),
  };
}

test.each([
  ["main", (output: ReturnType<typeof render>) => output.main],
  ["pages", (output: ReturnType<typeof render>) => JSON.stringify(output.pages)],
] as const)(
  "R7 %s ignores projected account loss while percentages are stale",
  (surface, select) => {
    // 0.37 × 100 = 37% projected loss; the freshness boundary is 10 minutes, inclusive.
    const atBoundary = select(render(view(USAGE_READ_FRESH_MS, 0.37)));
    expect(atBoundary).toMatch(/safe 400k|\baccounts\b/u);
    if (surface === "main") {
      expect(atBoundary).toContain("37%");
      expect(atBoundary).not.toBe(select(render(view(USAGE_READ_FRESH_MS, null))));
    }

    const stale = select(render(view(USAGE_READ_FRESH_MS + 1, 0.37)));
    const staleWithoutProjection = select(render(view(USAGE_READ_FRESH_MS + 1, null)));
    if (surface === "main") expect(stale).toContain("Test account one");
    expect(stale).toContain("forecast returns");
    expect(stale).not.toContain("safe 400k");
    expect(stale).not.toContain("runs out");
    expect(stale, "a stale forecast must not affect the account table or any page").toBe(
      staleWithoutProjection
    );
  }
);

test("R11 an unseen-use notice still gives the bound without claiming claudish stopped", () => {
  const notice = (hidden: number) =>
    render(view(0, null, hidden))
      .main.split("\n")
      .filter((line) => /up to \S+ tok\/h higher/u.test(line));

  // 0.049 is below the 5% it is said from; 600k / 1.26 × 0.09 = 43k.
  expect(notice(0.049)).toEqual([]);
  const atNine = notice(0.09);
  expect(atNine).toEqual([expect.stringContaining("up to 43k tok/h higher")]);
  expect(atNine[0]).not.toMatch(/while claudish was not running|while claudish was off/iu);
});
