/**
 * The forecast's first stretch is drawn from the trajectory's own start account (the report's
 * `trajectory.startAccountId`, the view's `pathStart`), never from the account Claude Code holds
 * (`accounts[].active`). The panel says nothing about the two differing: it shows one account in
 * use everywhere, and a difference that lasts is a state the switch resolves, not text.
 */
import { describe, expect, test } from "bun:test";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { ALLOWANCE_DARK as c, tint } from "./colors.js";
import { forecastLines, nextLines, relayLines } from "./forecast.js";
import { profileColor } from "./row.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;

/** Claude Code holds 8; the forecast starts on 3 and hands over to 2 in 6 hours. */
function heldEightStartsThree(): AllowanceView {
  const view = eightAccountView();
  for (const a of view.accounts) a.active = a.number === 8;
  const template = view.switches![0]!;
  const at = GOLDEN_NOW + 6 * H;
  view.switches = [{ ...template, account: 2, at, soonest: at, latest: at }];
  view.takeovers = [{ account: 2, at }];
  view.gaps = [];
  view.exhausted = [];
  view.pathStart = 3;
  return view;
}

/** Lane `n`'s cells right after now: how many show predicted use (`▓` in its faded colour). */
function useAfterNow(view: AllowanceView, n: number, columns = 200): number {
  const lines = relayLines(view, GOLDEN_NOW, columns, c);
  const nowAt = textOf(lines.find((l) => textOf(l).includes("┃"))!).indexOf("┃");
  const faded = tint(profileColor(n, c), c, c.tintFaded);
  const label = (view.accounts.find((a) => a.number === n)!.label ?? "").slice(0, 6);
  const lane = lines.find((l) => textOf(l).includes(label) && textOf(l).includes("·"));
  if (!lane) return 0;
  let at = 0;
  let count = 0;
  for (const p of lane) {
    const t = typeof p === "string" ? p : p.text;
    for (const ch of [...t]) {
      if (at > nowAt && at <= nowAt + 3 && typeof p !== "string" && ch === "▓" && p.color === faded)
        count++;
      at++;
    }
  }
  return count;
}

describe("the forecast starts where its paths start", () => {
  test("lane 3 shows use from now; lane 8 (held) does not", () => {
    const view = heldEightStartsThree();
    expect(useAfterNow(view, 3)).toBeGreaterThan(0);
    expect(useAfterNow(view, 8)).toBe(0);
  });

  test("the next line starts on 3", () => {
    const line = nextLines(heldEightStartsThree(), GOLDEN_NOW, c, 200)[0] ?? [];
    const first = line.find((p) => typeof p !== "string" && /^ \d+ $/u.test(p.text));
    expect(typeof first === "object" && first !== null ? first.text : "").toBe(" 3 ");
  });

  test("no line names the two accounts when they differ", () => {
    const text = forecastLines({ view: heldEightStartsThree(), now: GOLDEN_NOW, columns: 200, c })
      .map(textOf)
      .join("\n");
    expect(text).not.toContain("forecast starts on");
    expect(text).not.toContain("Claude Code holds");
  });

  test("view-of-report reads trajectory.startAccountId as the account's number", () => {
    const report = warnReport() as AllowanceReport & {
      trajectory: { startAccountId?: string | null };
    };
    const second = report.accounts[1]!;
    report.trajectory.startAccountId = second.id;
    const view = viewOfReport(report, { vendor: "Claude" });
    expect(view.pathStart).toBe(view.accounts[1]!.number);
    report.trajectory.startAccountId = "unknown-id";
    expect(viewOfReport(report, { vendor: "Claude" }).pathStart).toBeUndefined();
  });
});
