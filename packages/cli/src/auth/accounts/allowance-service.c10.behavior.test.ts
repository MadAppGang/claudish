import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ALLOWANCE_CONFIG } from "./allowance/constants.js";
import { closedHours, demandProfile, rateSpans } from "./allowance/profile.js";
import { initialState, observeAll } from "./allowance/state.js";
import type { AllowanceState, Calendar } from "./allowance/types.js";
import { unknownSpans } from "./harness-usage/day-read.js";
import { historyStart, switchHistoryOf } from "./switch-history.js";

const hour = 3_600_000;
const day = 24 * hour;
const midnight = Date.UTC(2026, 11, 26);
const now = midnight + hour;
const missing = { from: midnight - day, to: midnight };
const cal: Calendar = { offsets: [] };
const cfg = { ...DEFAULT_ALLOWANCE_CONFIG, provider: "anthropic" as const };

function scratch(zone = "Etc/UTC") {
  const home = mkdtempSync(join(tmpdir(), "claudish-c10-numbers-"));
  const overrides = {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDISH_ACCOUNTS_DIR: mkdtempSync(join(home, "accounts-")),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    CLAUDISH_DISABLE_BUNDLED_LIST: "1",
    TZ: zone,
  };
  // With TZ deleted, Bun reads the machine's zone, not the UTC the test runner starts in.
  const startZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = Object.keys(overrides).map(
    (key) => [key, process.env[key] ?? (key === "TZ" ? startZone : undefined)] as const
  );
  Object.assign(process.env, overrides);
  onTestFinished(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
}

function usage({ mask = true, spike = 10_000, last = 60, at = now } = {}): AllowanceState {
  const from = at - 7 * day;
  return {
    ...initialState(),
    recordedFrom: from,
    lastAt: at,
    unknown: mask ? [missing] : undefined,
    demand: Array.from({ length: 168 }, (_, i) => {
      const t = from + i * hour;
      return {
        hour: t,
        n: 1,
        censoredMinutes: 0,
        cu: t >= missing.from && t < missing.to ? spike : t === at - hour ? last : 60,
      };
    }),
  };
}

test("unknown hours contribute neither tokens nor elapsed hours to any rate at a UTC day edge", () => {
  scratch();
  const uncensored = usage({ mask: false });
  expect(rateSpans(uncensored, now)).toEqual({
    short: (10_000 + 60) / 2,
    long: (23 * 10_000 + 60) / 24,
    week: (24 * 10_000 + 144 * 60) / 168,
    weekHours: 168,
  });

  const at = midnight + 18 * hour;
  expect(rateSpans(usage({ at, mask: false }), at).long).toBe((6 * 10_000 + 18 * 60) / 24);
  expect(rateSpans(usage({ at }), at).long).toBe(60);
  expect(rateSpans(usage(), now)).toMatchObject({ short: 60, week: 60, weekHours: 144 });
});

test("a real zero-use day still contributes all 24 hours to the denominator", () => {
  scratch();
  const state = usage({ mask: false, spike: 0 });
  state.demand = state.demand.filter((bucket) => bucket.cu !== 0);

  expect(rateSpans(state, now)).toEqual({
    short: 30,
    long: 2.5,
    week: (144 * 60) / 168,
    weekHours: 168,
  });
});

test("a rate with no known hours in its span is null", () => {
  scratch();
  const state = usage({ spike: 60 });
  state.unknown = [{ from: now - day, to: now }];

  expect(rateSpans(state, now)).toEqual({ short: null, long: null, week: 60, weekHours: 144 });
});

test("the profile treats unknown hours like censored hours, not like observed zeros", () => {
  scratch();
  const masked = usage();
  const censored = usage({ mask: false });
  const inMissing = (at: number) => at >= missing.from && at < missing.to;
  for (const bucket of censored.demand) {
    if (inMissing(bucket.hour)) bucket.censoredMinutes = 30;
  }
  const profile = demandProfile(masked, now, cal, cfg);
  expect(
    closedHours(masked, now, cal)
      .filter((point) => inMissing(point.hour))
      .map((point) => point.weight)
  ).toEqual(Array(24).fill(0));
  expect(profile).toEqual(demandProfile(censored, now, cal, cfg));
  expect(profile).not.toEqual(demandProfile(usage({ mask: false, spike: 0 }), now, cal, cfg));
});

async function reportFor(state: AllowanceState, provider: "native-anthropic" | "openai-codex") {
  const { buildReport } = await import("./allowance-service.js");
  const config = {
    ...cfg,
    provider: provider === "native-anthropic" ? ("anthropic" as const) : ("openai-codex" as const),
  };
  const account = "aaaaaaaaaaaa";
  const observed = observeAll(
    state,
    [
      {
        kind: "snapshot",
        at: now,
        account,
        windows: [
          {
            key: "len:10080",
            slot: "7d",
            lengthMinutes: 10080,
            usedFraction: 0.25,
            resetAt: now + day,
            rejected: false,
            quantum: 0.01,
          },
        ],
      },
    ],
    config
  );
  return buildReport({
    provider,
    s: observed,
    now,
    horizonMs: day,
    labels: new Map(),
    cal,
    fc: null,
    poolActive: account,
    cfg: config,
    alerts: { active: [], blockedNow: false, status: "ok" },
  });
}

test("Claude's report describes one missing UTC day as a run in the usage grid", async () => {
  scratch();
  const report = await reportFor(usage(), "native-anthropic");
  expect(report.usage).toBeDefined();
  const grid = report.usage!;
  expect(grid.unknown).toEqual([[(missing.from - Date.parse(grid.start)) / hour, 24]]);
  expect(report.burn.weekHours).toBe(144);
  const { viewOfReport } = await import("../../allowance-panel/view-of-report.js");
  expect(viewOfReport(report, { vendor: "Claude" }).unknownUse).toEqual([missing]);
});

test("Claude's report omits unknown when nothing is missing", async () => {
  scratch();
  const report = await reportFor(usage({ mask: false }), "native-anthropic");

  expect(report.usage).toBeDefined();
  expect(report.usage).not.toHaveProperty("unknown");
  expect(report.burn.weekHours).toBe(168);
});

test("Codex retains its normal report and rates", async () => {
  scratch();
  const state = usage({ mask: false, spike: 120 });
  const report = await reportFor(state, "openai-codex");

  expect(report.usage).toBeDefined();
  expect(report.usage).not.toHaveProperty("unknown");
  expect(report.burn).toMatchObject({ short: 90, weekHours: 168 });
  expect(report.burn.long).toBeCloseTo(117.5, 0);
  expect(report.burn.week).toBeCloseTo((144 * 60 + 24 * 120) / 168, 0);
});

test("history clips UTC spans at a local midnight across the spring clock change", () => {
  scratch("America/New_York");
  const end = Date.parse("2026-03-12T15:00:00Z");
  const expectedStart = Date.parse("2026-03-06T05:00:00Z");
  const from = Date.parse("2026-03-06T00:00:00Z");
  const to = Date.parse("2026-03-09T00:00:00Z");
  const params = {
    now: end,
    days: 7 as const,
    hourly: [],
    outcomes: [],
    refusals: [],
    logins: [],
    weights: null,
  };

  const history = switchHistoryOf({ ...params, unknown: [{ from, to }] });
  expect(historyStart(end, 7)).toBe(expectedStart);
  expect(history.unknown).toEqual([{ from: expectedStart, to }]);
  expect(switchHistoryOf(params)).not.toHaveProperty("unknown");
});

test("a login item that misses the UTC day end by one millisecond makes that whole day unknown", () => {
  scratch("Australia/Sydney");
  const first = "aabbccdd";
  const second = "eeff0011";
  const spans = (to: number) =>
    unknownSpans({
      now,
      firstAt: missing.from + 3 * hour,
      cursor: {
        files: {},
        read: {
          [first]: { from: missing.from, to: now },
          [second]: { from: missing.from, to },
        },
      },
      itemsOf: () => [first, second],
      marked: () => false,
    });

  expect(spans(missing.to - 1).filter((span) => span.from < midnight)).toEqual([
    expect.objectContaining({ from: missing.from, to: expect.any(Number) }),
  ]);
  expect(spans(missing.to - 1)[0]?.to).toBeGreaterThanOrEqual(midnight);
  expect(spans(now)).toEqual([]);
});
