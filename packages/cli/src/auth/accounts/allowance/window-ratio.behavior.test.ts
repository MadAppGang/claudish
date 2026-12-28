import { expect, test } from "bun:test";
import { calibration } from "./calibrate.js";
import { accountView } from "./capacity.js";
import { HOUR, MINUTE, UTC, WEEK, cfg } from "./percent-pool.test-data.js";
import { initialState, observeAll } from "./state.js";
import { trajectory } from "./trajectory.js";
import type { AllowanceConfig, AllowanceEvent, WindowReading } from "./types.js";

const START = Date.UTC(2026, 10, 30);
const account = "a";
const percent: AllowanceConfig = {
  ...cfg,
  CAL_MIN_DELTA: 0.02,
  KAPPA_MIN_LONG: 0.02,
  thresholds: { switchAt: 0.6 },
};
const codex: AllowanceConfig = { ...percent, provider: "openai-codex" };

interface Reading {
  minute: number;
  short: number;
  week?: number;
  shortReset?: number;
}

function input(rows: readonly Reading[], config: AllowanceConfig) {
  const events: AllowanceEvent[] = [
    {
      kind: "accounts",
      at: START,
      accounts: [{ id: account, order: 0, enabled: true, planClass: null }],
      active: account,
    },
  ];
  for (const row of rows) {
    const windows: WindowReading[] = [
      {
        key: "5h",
        slot: "5h",
        lengthMinutes: 300,
        usedFraction: row.short,
        resetAt: START + (row.shortReset ?? 300) * MINUTE,
        rejected: false,
        quantum: 0,
      },
    ];
    if (row.week !== undefined) {
      windows.push({
        key: "7d",
        slot: "7d",
        lengthMinutes: 10_080,
        usedFraction: row.week,
        resetAt: START + WEEK,
        rejected: false,
        quantum: 0,
      });
    }
    events.push({ kind: "snapshot", at: START + row.minute * MINUTE, account, windows });
  }
  return {
    state: observeAll(initialState(), events, config),
    now: START + rows.at(-1)!.minute * MINUTE,
  };
}

function plateau(total = 0.52) {
  // 121 readings, one every two minutes over 4 h. The first weekly change
  // comes after 2 h, followed by seven more steps of .01.
  const weeklySteps = [120, 136, 152, 168, 184, 200, 216, 240];
  return Array.from(
    { length: 121 },
    (_, i): Reading => ({
      minute: 2 * i,
      week: weeklySteps.filter((step) => step <= 2 * i).length / 100,
      short: (total * i) / 120,
    })
  );
}

for (const config of [percent, codex]) {
  test(`S3: ${config.provider} counts short-window rises during weekly plateaus`, () => {
    const { state, now } = input(plateau(), config);
    const ratio = calibration(state, account, config).kappa["5h"];
    // .52/.08 = 6.5. One short-window reading step contributes (.52/120)/.08.
    const tolerance = 0.52 / 120 / 0.08;
    expect(ratio?.quality).toBe("calibrated");
    expect(ratio?.value).toBeGreaterThanOrEqual(6.5 - tolerance);
    expect(ratio?.value).toBeLessThanOrEqual(6.5 + tolerance);
    expect(accountView(state, account, now, config).kappa["5h"]?.value).toBeCloseTo(
      ratio!.value,
      12
    );
  });
}

test("S3: a short-window refill between readings contributes no cross-refill delta", () => {
  const { state } = input(
    [
      { minute: 0, short: 0, week: 0, shortReset: 90 },
      { minute: 60, short: 0.2, week: 0.1, shortReset: 90 },
      { minute: 120, short: 0.5, week: 0.2, shortReset: 390 },
      { minute: 180, short: 0.7, week: 0.3, shortReset: 390 },
    ],
    percent
  );
  // The apparent .30/.10 rise crosses the 90-minute refill. The two valid pairs total .40/.20.
  expect(calibration(state, account, percent).kappa["5h"]?.value).toBeCloseTo(2, 10);
});

test("S3: skips a pair when the weekly value lies between different known readings", () => {
  const { state } = input(
    [
      { minute: 0, short: 0, week: 0, shortReset: 150 },
      { minute: 60, short: 0.2, week: 0.1, shortReset: 150 },
      { minute: 120, short: 0.6, shortReset: 150 },
      { minute: 180, short: 0.1, week: 0.2, shortReset: 450 },
      { minute: 240, short: 0.3, week: 0.3, shortReset: 450 },
    ],
    percent
  );
  // The .40 short rise ending at minute 120 has no weekly endpoint. The refill
  // prevents bridging to minute 180. The two exact pairs total .40/.20 = 2.
  expect(calibration(state, account, percent).kappa["5h"]?.value).toBeCloseTo(2, 10);
});

test("S3: readings that always change together retain their ratio of total rises", () => {
  const { state } = input(
    [
      { minute: 0, short: 0, week: 0 },
      { minute: 30, short: 0.1, week: 0.03 },
      { minute: 60, short: 0.4, week: 0.05 },
      { minute: 90, short: 0.5, week: 0.1 },
    ],
    percent
  );
  // Sum the separate deltas before dividing: (.1 + .3 + .1)/(.03 + .02 + .05) = 5.
  expect(calibration(state, account, percent).kappa["5h"]?.value).toBeCloseTo(5, 10);
});

test("S3: the trajectory can show a short-window gap before the short window refills", () => {
  const { state, now } = input(plateau(0.9), percent);
  const result = trajectory(state, now, HOUR, UTC, percent);
  // The ratio is .90/.08 = 11.25, so the weekly pace of .08/4 = .02/h is .225/h in the short window.
  // The short window has 1 − .90 = .10 left, full after .10/.225 = .44 h; it refills after 1 h.
  // The week has 1 − .08 = .92 left.
  expect(result.pace?.level).toBeCloseTo(0.02, 10);
  expect(result.gaps?.map((gap) => gap.kind)).toEqual(["5h"]);
});
