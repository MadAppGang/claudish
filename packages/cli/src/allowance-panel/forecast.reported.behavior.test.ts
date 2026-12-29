import { beforeEach, expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { setKeychainTestDeps } from "../providers/keychain.js";

function forbidden(): never {
  throw new Error("unexpected Keychain access");
}

beforeEach(() => {
  setKeychainTestDeps({
    platform: () => "darwin",
    run: forbidden,
    runAsync: forbidden,
    spawnAsync: forbidden,
  });
  const home = mkdtempSync(join(tmpdir(), "claudish-reported-home-"));
  const accounts = mkdtempSync(join(tmpdir(), "claudish-reported-accounts-"));
  const keys = ["HOME", "CLAUDISH_ACCOUNTS_DIR", "CLAUDE_CONFIG_DIR", "USER", "TZ"] as const;
  // With TZ deleted, Bun reads the machine's zone, not the UTC the test runner starts in.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const previous = keys.map((key) => process.env[key] ?? (key === "TZ" ? zone : undefined));
  process.env.HOME = home;
  process.env.CLAUDISH_ACCOUNTS_DIR = accounts;
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  delete process.env.USER;
  process.env.TZ = "UTC";
  onTestFinished(() => {
    setKeychainTestDeps(null);
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(accounts, { recursive: true, force: true });
  });
});

const H = 3_600_000;
const UNIT = "This Mac's tokens. Safe leaves your other devices their usual share.";
const VERDICT = /\b(?:slow|fine|a bit fast|too fast)\b/u;
const TAG = "(this week's pace needs 2 more accounts)";
const HIDDEN =
  /The last 7 days may be up to (\S+) tok\/h higher: claudish did not see all the use\./u;

type Pool = {
  day: number | null;
  week: number | null;
  safe: number | null;
  hiddenUpTo: number | null;
};
type Report = AllowanceReport & { burn: AllowanceReport["burn"] & { pool?: Pool } };

async function draw(
  options: {
    pool?: Partial<Pool> | false;
    short?: number | null;
    readTo?: string | null;
    columns?: number;
    unknownDays?: number;
    stale?: boolean;
  } = {}
) {
  const { ALLOWANCE_DARK: c } = await import("./colors.js");
  const { forecastLines, forecastPages, speedLines } = await import("./forecast.js");
  const { lineCells, lineText } = await import("./lines.js");
  const { GOLDEN_NOW: now, warnReport } = await import("./test-views.js");
  const { viewOfReport } = await import("./view-of-report.js");
  const seed = warnReport();
  const freshStamp = new Date(now).toISOString();
  const observedStamp = options.stale ? new Date(now - 48 * H).toISOString() : freshStamp;
  const days = options.unknownDays ?? 0;
  const today = Math.floor(now / (24 * H)) * (24 * H);
  const usageStart = now - 335 * H;
  const unknown: [number, number][] = Array.from({ length: days }, (_, i) => [
    (today - (3 - 2 * i) * 24 * H - usageStart) / H,
    24,
  ]);
  const report: Report = {
    ...seed,
    provider: "native-anthropic",
    generatedAt: freshStamp,
    forecastAt: observedStamp,
    accountsNeeded: { add: 2, at: "week", pace: "long" },
    burn: {
      short: options.short === undefined ? 8_200_000 : options.short,
      long: 4_000_000,
      week: 6_000_000,
      weekHours: 168 - days * 24,
      sustainable: options.pool === false ? 6_000_000 : null,
      unit: seed.burn.unit,
      reportedTo: observedStamp,
      ...(options.stale ? { readTo: freshStamp } : {}),
      ...(options.readTo === undefined ? {} : { readTo: options.readTo }),
      ...(options.pool === false
        ? {}
        : {
            pool: { day: 0.58, week: 1.26, safe: 0.84, hiddenUpTo: 0, ...options.pool },
          }),
    },
    trajectory: {
      ...seed.trajectory,
      accountsNeeded: { add: 2, at: "week", pace: "long" }, // The panel reads the trajectory's copy.
      history: [
        { at: observedStamp, remaining: 0.5 * seed.accounts.length, provenance: "observed" },
      ],
      historyByAccount: seed.accounts.map(({ id }) => ({
        accountId: id,
        history: [{ at: observedStamp, remaining: 0.5, provenance: "observed" }],
      })),
    },
  };
  if (days) {
    report.usage = {
      start: new Date(usageStart).toISOString(),
      stepHours: 1,
      hours: 336,
      unit: "tok",
      coveredFrom: new Date(usageStart).toISOString(),
      accounts: seed.accounts.map(({ id }) => ({ accountId: id, cu: Array<number>(336).fill(0) })),
      censored: [],
      unknown,
    };
  }
  const view = viewOfReport(report, { vendor: "Claude" });
  const columns = options.columns ?? 160;
  const input = { view, now, columns, c };
  const all = forecastLines(input);
  const speed = speedLines(view, now, columns, c);
  const pages = forecastPages(input).pages;
  return { c, all, speed, pages, lineCells, lineText, lines: speed.map(lineText) };
}

function row(lines: string[], label: string): string {
  const line = lines.find((line) => line.trimStart().startsWith(label));
  if (!line) throw new Error(`Missing ${label} row:\n${lines.join("\n")}`);
  return line;
}

test("pool rows display this Mac's tokens against a safe pace in them, the last 2 hours dim", async () => {
  const { lines, all, speed, c, lineText } = await draw();
  const text = all.map(lineText).join("\n");
  const day = row(lines, "last day");
  const week = row(lines, "last 7 days");
  const mac = row(lines, "last 2 hours");

  // 6M tok/h is a week of 1.26, so a safe 0.84 is 6M / 1.26 × 0.84 = 4M: the day at 4M is at it.
  expect(day).toMatch(/4\.0M tok\/h.*safe 4\.0M tok\/h.*\bfine\b/u);
  expect(week).toMatch(/6\.0M tok\/h.*safe 4\.0M tok\/h.*\btoo fast\b/u);
  expect(lines.join("\n")).not.toContain("%");
  expect(week).toContain(TAG); // This report calls for two additional accounts.
  expect(day).not.toContain("pace needs");
  expect(text).not.toContain(UNIT);
  expect(lines.join("\n")).not.toContain(UNIT);
  expect(mac).toContain("8.2M tok/h"); // 8,200,000 / 1,000,000 = 8.2.
  expect(mac).not.toMatch(/[█░]|\bsafe\b/u);
  expect(mac).not.toMatch(VERDICT);
  const styledMac = speed.find((line) => lineText(line) === mac)!;
  const ink = styledMac.filter(
    (segment) => (typeof segment === "string" ? segment : segment.text).trim() !== ""
  );
  expect(ink.every((segment) => typeof segment !== "string" && segment.color === c.dim)).toBe(true);
});

test("without a safe pace the heading is SPEED alone and the legend is absent", async () => {
  const { lines, all, pages, lineText } = await draw({ pool: { safe: null } });
  expect(lines[0]).toBe("SPEED");
  const rendered = [...all, ...pages.flatMap((page) => [...page.lines, ...(page.short ?? [])])];
  expect(rendered.map(lineText).join("\n")).not.toContain(UNIT);
});

test("the last 2 hours' row is omitted when there is no short token rate", async () => {
  const { lines } = await draw({ short: null });
  expect(lines.some((line) => line.trimStart().startsWith("last 2 hours"))).toBe(false);
  expect(row(lines, "last 7 days")).toContain("6.0M tok/h");
});

for (const [value, shown] of [
  [0.049, false],
  [0.05, true],
  [0.09, true],
] as const) {
  test(`hidden use ${value} is shown only at or above five percent`, async () => {
    const { all, lineText, c } = await draw({ pool: { hiddenUpTo: value } });
    const line = all.find((parts) => HIDDEN.test(lineText(parts)));
    if (!shown) {
      // 4.9% rounds to 5%, but the unrounded share is below the threshold.
      expect(line).toBeUndefined();
    } else {
      // 6M / 1.26 × 0.05 = 238k; × 0.09 = 429k.
      if (!line) throw new Error("Expected a hidden-use line");
      expect(lineText(line).trim()).toBe(
        `The last 7 days may be up to ${value === 0.05 ? 238 : 429}k tok/h higher: claudish did not see all the use.`
      );
      expect(line.some((part) => typeof part !== "string" && part.color === c.dim)).toBe(true);
    }
  });
}

for (const days of [1, 2]) {
  test(`names ${days} missing local chart day(s), not missing pool usage`, async () => {
    const { all, lineText } = await draw({ unknownDays: days });
    // The test clock is 26 Oct UTC. Three days and one day before it are 23 and 25 Oct.
    const notice =
      days === 1
        ? "No data from this Mac for 23 Oct; the 7-day figure leaves it out."
        : "No data from this Mac for 23 Oct and 25 Oct; the 7-day figure leaves them out.";
    const text = all.map(lineText).join("\n");
    expect(text).toContain(notice);
    expect(text).toMatch(/last 7 days[^\n]*6\.0M tok\/h/u);
  });
}

test("a report without pool burn keeps the previous token speed rows", async () => {
  const { lines } = await draw({ pool: false });
  // Token inputs 8.2M, 4M and 6M per hour; the week equals the legacy safe rate of 6M.
  expect(row(lines, "last 2 hours")).toContain("8.2M tok/h");
  expect(row(lines, "last day")).toContain("4.0M tok/h");
  expect(row(lines, "last 7 days")).toMatch(/6\.0M tok\/h.*safe 6\.0M tok\/h.*\bfine\b/u);
  expect(lines.join("\n")).not.toContain(UNIT);
});

for (const [week, verdict] of [
  [0.42, "slow"],
  [0.84, "fine"],
] as const) {
  test(`no needs-accounts tag accompanies a pool week scored ${verdict}`, async () => {
    const { lines, all, pages, lineText } = await draw({ pool: { week } });
    // 0.42 / 0.84 = half the safe pace; 0.84 / 0.84 equals safe.
    expect(row(lines, "last 7 days")).toMatch(new RegExp(`\\b${verdict}\\b`, "u"));
    const rendered = [...all, ...pages.flatMap((page) => [...page.lines, ...(page.short ?? [])])];
    expect(rendered.map(lineText).join("\n")).not.toContain("pace needs");
  });
}

test("unread local transcripts do not hide a forecast with fresh percentages", async () => {
  const { all, lineText } = await draw({ readTo: null });
  const text = all.map(lineText).join("\n");

  expect(text).toContain("runs out"); // The source report has a projected outage.
  expect(text).toContain("this Mac's use is not read yet");
  expect(text).not.toContain("forecast returns when");
});

test("stale percentages hide the forecast even though the report has pool burn", async () => {
  const { all, lineText } = await draw({ stale: true });
  const text = all.map(lineText).join("\n");

  expect(text).toContain("ACCOUNT");
  expect(text).not.toContain("runs out");
  expect(text).not.toMatch(/safe \d/u);
  expect(text).not.toContain("pace needs");
});

test("the narrow panel keeps the week's tokens and drops the verdict before it overflows", async () => {
  const columns = 44;
  const { all, lines, lineCells } = await draw({ columns });
  const week = row(lines, "last 7 days");

  expect(week).toContain("6.0M");
  // The verdict is the first column a narrow row drops, and it is back where it fits.
  expect(week).not.toMatch(VERDICT);
  expect(row((await draw({ columns: 120 })).lines, "last 7 days")).toContain("too fast");
  expect(all.every((line) => lineCells(line) <= columns)).toBe(true);
});
