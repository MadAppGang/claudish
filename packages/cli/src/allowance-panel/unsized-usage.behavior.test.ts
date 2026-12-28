import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { ALLOWANCE_DARK } from "./colors.js";
import { forecastLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const HOUR = 3_600_000;
const now = GOLDEN_NOW;
const unsized = "The accounts' sizes are not measured yet; the forecast returns when they are.";
const unread = "Claude Code's usage is not read yet; the forecast returns when it is.";
const forecastTerms =
  /\b(?:slow|fine|safe)\b|a bit fast|too fast|runs out|more accounts|switch in/giu;

type UsageView = AllowanceView & { usageSized?: boolean; usageReadTo?: number | null };

function viewWithForecast(): UsageView {
  return {
    ...eightAccountView(),
    vendor: "Claude",
    rate: { short: 140e6, long: 100e6, week: 110e6, safe: 100e6, weekHours: 168 },
    gaps: [
      {
        level: "warn",
        startAt: now + 3 * HOUR,
        endAt: now + 5 * HOUR,
        hours: 2,
        pGap: 0.8,
        remedy: "Run fewer requests",
        accounts: [1, 2],
      },
    ],
    nextAccount: 2,
  };
}

function draw(view: UsageView): string[] {
  return forecastLines({ view, now, columns: 160, c: ALLOWANCE_DARK }).map(textOf);
}

const notices = (lines: string[]) =>
  lines.map((line) => line.trim()).filter((line) => line.includes("forecast returns"));

test("read usage without measured sizes keeps the rates and drops the forecast", () => {
  const view = { ...viewWithForecast(), usageSized: false, usageReadTo: now };

  const lines = draw(view);
  const output = lines.join("\n");
  expect(output).toMatch(/last 2 hours[^\n]*140M tok\/h/u);
  expect(output).toMatch(/last day[^\n]*100M tok\/h/u);
  expect(output).toMatch(/last 7 days[^\n]*110M tok\/h/u);
  expect({
    notices: notices(lines),
    forecastTerms: output.match(forecastTerms) ?? [],
    timedNext: lines
      .filter((line) => /^\s*next\b/iu.test(line))
      .flatMap((line) => line.match(/\b\d+\s*[dhm](?=\d|\b)|<1m/gu) ?? []),
    speedBars: lines
      .filter((line) => /^(?:last 2 hours|last day|last 7 days)\b/u.test(line))
      .flatMap((line) => line.match(/[█░]{2,}/gu) ?? []),
  }).toEqual({ notices: [unsized], forecastTerms: [], timedNext: [], speedBars: [] });
});

test("unread usage takes precedence over the missing size notice", () => {
  const lines = draw({ ...viewWithForecast(), usageSized: false, usageReadTo: null });

  expect({
    notices: notices(lines),
    forecastTerms: lines.join("\n").match(forecastTerms) ?? [],
    rates: lines.filter((line) => line.includes("tok/h")),
  }).toEqual({ notices: [unread], forecastTerms: [], rates: [] });
});

test("measured sizes keep the same forecast as an older report with no size field", () => {
  const view = viewWithForecast();
  const legacy = draw(view);
  const measured = draw({ ...view, usageSized: true, usageReadTo: now });

  const output = legacy.join("\n");
  expect(output).toContain("Claude runs out in 3h 0m");
  expect(output).toContain("switch in");
  expect(output).toContain("safe 100M");
  expect(output).toContain("too fast");
  expect(notices(legacy)).toEqual([]);
  expect(measured).toEqual(legacy);
});

test("the panel view keeps the report's measured size flag even when false", () => {
  const report = { ...warnReport(), provider: "native-anthropic" as const };
  const sized = (value: boolean) => {
    const withSize = { ...report, burn: { ...report.burn, sized: value } };
    return (viewOfReport(withSize, { vendor: "Claude" }) as UsageView).usageSized;
  };

  expect([sized(false), sized(true)]).toEqual([false, true]);
});

test("use without an account reaches the hourly pool chart but no account share", () => {
  const home = mkdtempSync(join(tmpdir(), "claudish-pool-chart-"));
  let result: {
    pastUse: AllowanceView["pastUse"];
    ownUse: number[] | undefined;
    short: AllowanceReport["burn"]["short"];
  };
  try {
    const fromHere = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        const { buildReport } = await import(${fromHere("../auth/accounts/allowance-service.ts")});
        const { DEFAULT_ALLOWANCE_CONFIG, initialState, observeAll } =
          await import(${fromHere("../auth/accounts/allowance/index.ts")});
        const { modelEventOf, parseLedgerRow } =
          await import(${fromHere("../auth/accounts/ledger/ledger-row.ts")});
        const { viewOfReport } = await import(${fromHere("./view-of-report.ts")});
        const now = ${Date.UTC(2026, 11, 26, 12)};
        const hour = ${HOUR};
        const start = now - 48 * hour;
        const account = "aaaaaaaaaaaa";
        const item = "aabbccdd";
        const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" };
        const tokens = (input) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
        const spend = (at, id, input, accountId) => {
          const row = parseLedgerRow(JSON.stringify({
            v: 1, kind: "harness-usage", provider: "native-anthropic",
            at, id: "h:req_" + id, accountId, item, session: null,
            model: "chart-test-model", tokens: tokens(input),
          }));
          return row === null ? [] : [modelEventOf(row)].filter(Boolean);
        };
        const login = (at) => ({ kind: "item-login", at, item, account, cause: "read" });
        const reading = (at, usedFraction) => ({
          kind: "snapshot", at, account, windows: [{
            key: "7d", slot: "7d", lengthMinutes: 10080, usedFraction,
            resetAt: now + 48 * hour, rejected: false, quantum: 0.01,
          }],
        });
        const events = [
          login(start), reading(start, 0),
          ...spend(start + hour / 2, "size", 12e6, account),
          login(start + hour), reading(start + hour, 0.12),
          ...spend(now - 1.5 * hour, "known", 3e6, account),
          ...spend(now - 1.25 * hour, "unknown1", 5e6, null),
          ...spend(now - 0.5 * hour, "unknown2", 2e6, null),
        ];
        const s = {
          ...observeAll(initialState(), events, cfg),
          readIntervals: { [item]: { from: start, to: now } },
        };
        const report = buildReport({
          provider: "native-anthropic", s, now, cfg, horizonMs: 24 * hour,
          cal: { offsets: [] }, fc: null, labels: new Map(), poolActive: account,
          alerts: { active: [], blockedNow: false, status: "ok" },
        });
        const view = viewOfReport(report, { vendor: "Claude" });
        const own = report.usage?.accounts.find((row) => row.accountId === account);
        console.log(JSON.stringify({ pastUse: view.pastUse, ownUse: own?.cu, short: report.burn.short }));
        `,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      }
    );
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    result = JSON.parse(child.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // At the hour boundary, the last cell is the new (empty) hour.
  const chart = result.pastUse?.used.slice(-3, -1);
  expect({
    chart,
    own: result.ownUse?.slice(-3, -1),
    tokensBehindRate: result.short === null ? null : 2 * result.short,
  }).toEqual({ chart: [8e6, 2e6], own: [3e6, 0], tokensBehindRate: 10e6 });
  expect(chart?.reduce((sum, tokens) => sum + tokens, 0)).toBe(2 * result.short!);
});
