import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { renderedAnswer } from "../mcp/allowance-render.js";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "./colors.js";
import {
  COMPACT_COLUMNS,
  drawnMarks,
  forecastLines,
  gapLines,
  leftNowLines,
  legendLines,
  relayLines,
} from "./forecast.js";
import type { PaneLine } from "./lines.js";
import { allowanceRow } from "./row.js";
import type { AllowanceView } from "./view.js";
import { decodeLines, encodeLines } from "./wire.js";

const now = Date.UTC(2026, 10, 30, 12);
const relayHeading = /^[ \t]*THIS WEEK\b/mu;
const hour = 3_600_000;
const c = ALLOWANCE_DARK;
const text = (line: PaneLine) =>
  line.map((part) => (typeof part === "string" ? part : part.text)).join("");
const linesText = (lines: PaneLine[]) => lines.map(text).join("\n");

function windowOnly(): AllowanceView {
  return {
    generatedAt: now,
    status: "ok",
    evidence: "window-only",
    unit: "account-fraction",
    accountsNeeded: null,
    switcher: null,
    vendor: "Claude",
    rate: { short: null, long: null, safe: null },
    accounts: [
      {
        number: 1,
        label: "Held",
        plan: null,
        windows: [
          { span: "5h", usedFraction: 0.82, resetAt: now + hour, observed: true },
          { span: "week", usedFraction: 0.45, resetAt: now + 40 * hour, observed: true },
        ],
        active: true,
        lostShare: null,
      },
      {
        number: 2,
        label: "Reserve",
        plan: null,
        windows: [{ span: "5h", usedFraction: 0.25, resetAt: now + 2 * hour, observed: true }],
        active: false,
        lostShare: null,
      },
    ],
    pool: { remaining: null, capacity: null },
    gaps: [],
    blockedNow: false,
    refills: [],
    forecast: [],
    switches: null,
    nextAccount: 2,
  };
}

function forecastView(): AllowanceView {
  return {
    ...windowOnly(),
    evidence: "full",
    unit: "tok",
    rate: { short: 140, long: 110, safe: 100 },
    pool: { remaining: 480, capacity: 800 },
    gaps: [
      {
        level: "critical",
        startAt: now + 3 * hour,
        endAt: now + 5 * hour,
        hours: 2,
        pGap: 0.8,
        remedy: "Run fewer requests",
        accounts: [1, 2],
      },
    ],
    refills: [
      { at: now + hour, account: 1, span: "5h", projected: false },
      { at: now + 40 * hour, account: 1, span: "week", projected: false },
    ],
    forecast: [
      { at: now + hour, p10: 300, p50: 400, p90: 440, pBlocked: 0 },
      { at: now + 3 * hour, p10: 0, p50: 0, p90: 80, pBlocked: 0.8 },
    ],
    switches: [
      {
        account: 2,
        at: now + hour,
        soonest: now + hour / 2,
        latest: now + 2 * hour,
      },
    ],
    history: [{ account: 1, points: [{ at: now - hour, remaining: 0.5, observed: true }] }],
  };
}

test.each([
  [ALLOWANCE_DARK, "#FF4D5E"],
  [ALLOWANCE_LIGHT, "#B91C1C"],
] as const)(
  "R4 R6 R16: forecast uses the supplied palette and presents the target in order (%p)",
  (palette, bad) => {
    const lines = forecastLines({ view: forecastView(), now, columns: 120, c: palette });
    const output = linesText(lines);
    expect(output).toContain("Claude runs out in 3h 0m, and stays out for 2h 0m.");
    expect(output).toContain("●●●●●●●●○○");
    expect(output).toContain("Run fewer requests");
    let previous = -1;
    for (const heading of ["NEXT SWITCH", "switch in", "THIS WEEK", "SPEED", "ACCOUNT"]) {
      const at = output.indexOf(heading, previous + 1);
      expect(at).toBeGreaterThan(previous);
      previous = at;
    }
    const startOfRelay = output.search(relayHeading);
    expect(startOfRelay).toBeGreaterThanOrEqual(0);
    const endOfRelay = output.indexOf("\n\n", startOfRelay);
    expect(endOfRelay).toBeGreaterThan(startOfRelay);
    // At this width the one-hour-old reading need not occupy a separate history cell.
    const relay = output.slice(startOfRelay, endOfRelay);
    expect(relay).toContain("▶ predicted");
    expect(relay).toMatch(/[┃◆]/u);
    expect(output).toMatch(/Reserve[^\n]*\bnext\b/u);
    expect(lines.flat()).toContainEqual(
      expect.objectContaining({
        color: bad,
        text: expect.stringContaining("Claude runs out"),
      })
    );
  }
);

test("R4 R5: a compact panel keeps the next switch and fits without the strip or speed row", () => {
  const lines = forecastLines({ view: forecastView(), now, columns: 42, c });
  const output = linesText(lines);
  expect(output).toContain("NEXT SWITCH");
  expect(output).toContain("ACCOUNT");
  expect(output).not.toContain("SPEED");
  expect(output).not.toContain("◀");
  for (const line of lines) expect([...text(line)].length).toBeLessThanOrEqual(42);
});

test("R13: omitting the relay preserves the wide panel and leaves a drawable compact candidate", () => {
  const view: AllowanceView = forecastView();
  const wide = { view, now, columns: 400, c };
  const withRelay = linesText(forecastLines(wide));
  const withoutRelay = linesText(forecastLines({ ...wide, relay: false }));
  const compact = forecastLines({ ...wide, columns: COMPACT_COLUMNS, relay: false });

  expect(withRelay).toMatch(relayHeading);
  expect(withRelay).toContain("real ◀");
  expect(withRelay).toContain("▶ predicted");
  expect(withoutRelay).not.toMatch(relayHeading);
  for (const heading of ["NEXT SWITCH", "SPEED", "ACCOUNT"]) {
    expect(withoutRelay).toContain(heading);
  }
  expect(linesText(compact)).toContain("ACCOUNT");
  expect(linesText(compact)).not.toMatch(relayHeading);
  for (const line of compact) expect([...text(line)].length).toBeLessThanOrEqual(COMPACT_COLUMNS);
});

function fullPanel(accountCount: number): AllowanceView {
  const view = forecastView();
  const template = view.accounts[0];
  if (!template) throw new Error("Missing account test data");
  return {
    ...view,
    accounts: Array.from({ length: accountCount }, (_, i): AllowanceView["accounts"][number] => ({
      ...template,
      number: i + 1,
      label: `${i + 1} ${"é".repeat(40)}`.slice(0, 40),
      plan: "Long subscription plan name",
      active: i === 0,
      lostShare: 0.4,
      lostAt: now + hour,
      binding: "5h",
    })),
    switchAt: { pool: { "5h": 0.85, week: 0.9 }, accounts: { 2: { week: 0.95 } } },
  };
}

const answerCap = 24_000;
const wide = { part: "panel", columns: 400, appearance: "dark" } as const;
type RenderBase = { status: "ok"; detail?: string };
type RenderAnswer = ReturnType<typeof renderedAnswer<RenderBase>>;
const bytes = (answer: object) => Buffer.byteLength(JSON.stringify(answer), "utf8");

function panelCandidate(
  base: RenderBase,
  view: AllowanceView,
  columns: number,
  relay: boolean
): RenderAnswer {
  return {
    ...base,
    rendered: {
      part: "panel",
      columns,
      renderedAt: new Date(now).toISOString(),
      ...encodeLines(forecastLines({ view, columns, relay, now, c })),
    },
  };
}

function renderAnswers(cases: { base: RenderBase; view: AllowanceView }[]): RenderAnswer[] {
  const home = mkdtempSync(join(tmpdir(), "claudish-render-test-"));
  const entry = new URL("../mcp/allowance-render.ts", import.meta.url).href;
  try {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
       const { renderedAnswer } = await import(${JSON.stringify(entry)});
       const cases = JSON.parse(await Bun.stdin.text());
       console.log(JSON.stringify(cases.map(({ base, view }) =>
         renderedAnswer(base, view, ${JSON.stringify(wide)}, ${now}))));`,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          // The week strip uses calendar time. Match the process that drew the candidates.
          TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdin: Buffer.from(JSON.stringify(cases)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      }
    );
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return JSON.parse(proc.stdout.toString()) as RenderAnswer[];
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("R13: renderedAnswer drops relay before reducing width and reports the width drawn", () => {
  const base = { status: "ok" } as const;
  const small = fullPanel(2);
  const smallFull = panelCandidate(base, small, wide.columns, true);
  expect(bytes(smallFull)).toBeLessThanOrEqual(answerCap);
  expect(linesText(decodeLines(smallFull.rendered))).toMatch(/◀[\s\S]*▶/u);

  // Bring the envelope to the cap with the relay omitted, without changing the panel.
  const withoutRelay = panelCandidate({ ...base, detail: "" }, small, wide.columns, false);
  const relayBase = { ...base, detail: "x".repeat(answerCap - bytes(withoutRelay)) };
  const relayOnly = panelCandidate(relayBase, small, wide.columns, false);
  expect(bytes(relayOnly)).toBe(answerCap);
  expect(bytes(panelCandidate(relayBase, small, wide.columns, true))).toBeGreaterThan(answerCap);

  // Find a populated panel whose two wide draws exceed the cap but whose compact draw fits.
  let large: AllowanceView | undefined;
  for (let count = 16; count <= 256; count += 4) {
    const view = fullPanel(count);
    if (
      bytes(panelCandidate(base, view, wide.columns, false)) > answerCap &&
      bytes(panelCandidate(base, view, COMPACT_COLUMNS, false)) <= answerCap
    ) {
      large = view;
      break;
    }
  }
  if (!large) throw new Error("No large panel exceeded the byte cap only at wide widths");
  const largeFull = panelCandidate(base, large, wide.columns, true);
  expect(bytes(largeFull)).toBeGreaterThan(answerCap);
  const fullText = linesText(decodeLines(largeFull.rendered));
  for (const section of [
    "Claude runs out",
    "NEXT SWITCH",
    "◀",
    "▶",
    "SPEED",
    "THRESHOLD",
    "ACCOUNT",
  ]) {
    expect(fullText).toContain(section);
  }

  const answers = renderAnswers([
    { base, view: small },
    { base: relayBase, view: small },
    { base, view: large },
  ]);
  const expected = [smallFull, relayOnly, panelCandidate(base, large, COMPACT_COLUMNS, false)];
  expect(answers).toHaveLength(expected.length);
  for (const [i, wanted] of expected.entries()) {
    const actual = answers[i];
    if (!actual) throw new Error(`Missing render answer for case ${i}`);
    const { rendered: actualRendered, ...actualBase } = actual;
    const { rendered: wantedRendered, ...wantedBase } = wanted;
    expect(actualBase).toEqual(wantedBase);
    expect(actualRendered.part).toBe("panel");
    expect(actualRendered.renderedAt).toBe(new Date(now).toISOString());
    expect(actualRendered.columns).toBe(wantedRendered.columns);
    expect(bytes(actual)).toBeLessThanOrEqual(answerCap);
    const decoded = decodeLines(actualRendered);
    expect(decoded).toEqual(decodeLines(wantedRendered));
    expect(relayHeading.test(linesText(decoded))).toBe(i === 0);
    for (const line of decoded)
      expect([...text(line)].length).toBeLessThanOrEqual(actualRendered.columns);
  }
});

test("R5: window-only evidence shows actual account usage without a timed forecast or fabricated rate", () => {
  const output = linesText(forecastLines({ view: windowOnly(), now, columns: 120, c }));
  expect(output).toContain("ACCOUNT");
  expect(output).toMatch(/NEXT SWITCH[^\n]*Held/u);
  expect(output).toContain("not enough data to forecast yet");
  expect(output).toMatch(/Held[^\n]*active/u);
  expect(output).toMatch(/Reserve[^\n]*\bnext\b/u);
  expect(output).not.toMatch(/switch in|likely|safe |SPEED|UNUSED AT REFILL|THRESHOLD|◀|▶/u);
});

test("R5: insufficient evidence produces a single dim notice and no band row", () => {
  const view: AllowanceView = {
    ...windowOnly(),
    status: "insufficient-evidence",
    evidence: "none",
    accounts: [],
  };
  expect(forecastLines({ view, now, columns: 80, c })).toEqual([
    [{ text: "Not enough usage recorded yet", color: c.dim }],
  ]);
  expect(allowanceRow(view, now, 80, c)).toBeNull();
  expect(allowanceRow(windowOnly(), now, 19, c)).toBeNull();
});

test("R7 R8 R9 R10: LEFT NOW shows each account's threshold in force and an account can override one window", () => {
  const view = {
    ...windowOnly(),
    switchAt: { pool: { "5h": 0.8 }, accounts: { 2: { week: 0.65 } } },
  };

  const rows = leftNowLines(view, now, c, 120);
  const held = rows.find((line) => text(line).includes("Held")) ?? [];
  const reserve = rows.find((line) => text(line).includes("Reserve")) ?? [];
  expect(text(held)).toContain("80·100");
  expect(text(reserve)).toContain("80·65");
  expect(held).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("80"), color: c.dim })
  );
  expect(reserve).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("65"), color: c.text, bold: true })
  );

  const output = linesText(forecastLines({ view, now, columns: 120, c }));
  expect(output).toMatch(/ACCOUNT[^\n]*THRESHOLD/u);
  expect(output).not.toMatch(/all accounts|SWITCH AT/u);
  expect(output).not.toMatch(/maximum|auto (?:on|off)/iu);
});

test("R4 R16: the blocked headline and relay use the published glyphs and palette", () => {
  for (const palette of [ALLOWANCE_DARK, ALLOWANCE_LIGHT]) {
    const view = { ...forecastView(), blockedNow: true };
    const headline = gapLines(view, now, palette, 120);
    expect(text(headline[0] ?? [])).toContain("╳");
    const futureGap = headline.findIndex((line) => text(line).includes("Claude runs out"));
    expect(futureGap).toBeGreaterThan(0);
    const blocked = headline.slice(0, futureGap);
    expect(linesText(blocked)).toMatch(/╳[\s\S]*Claude has nothing left now/u);
    expect(blocked.flat()).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining("Claude has nothing left now"),
        color: palette.bad,
      })
    );

    const relay = linesText(relayLines(view, now, 120, palette));
    expect(relay).toMatch(relayHeading);
    expect(relay).toContain("▶ predicted");
    const lines = forecastLines({ view, now, columns: 120, c: palette });
    const lastAccount = lines.findIndex(
      (line) => text(line).includes("Reserve") && /\bnext\b/u.test(text(line))
    );
    expect(lastAccount).toBeGreaterThanOrEqual(0);
    const marks = drawnMarks(lines.slice(0, lastAccount + 1));
    expect(marks.has("╳")).toBe(true);
    expect(marks.has("┃")).toBe(true);
    const expectedLegend = linesText(legendLines(new Set(["╳"]), palette, 120));
    expect(expectedLegend).toContain("╳");
    const relayStart = lines.findIndex((line) => relayHeading.test(text(line)));
    const leftNowStart = lines.findIndex((line) => /^\s*ACCOUNT\b/u.test(text(line)));
    expect(relayStart).toBeGreaterThanOrEqual(0);
    expect(leftNowStart).toBeGreaterThan(relayStart);
    expect(linesText(lines.slice(relayStart, leftNowStart))).toMatch(/╳\s+nothing left/u);
  }
});

test("R6: LEFT NOW marks the forecast target, or the untimed target when there is no forecast", () => {
  const base = forecastView();
  const view: AllowanceView = {
    ...base,
    accounts: [
      ...base.accounts,
      {
        number: 3,
        label: "Alternate",
        plan: null,
        active: false,
        lostShare: null,
        windows: [{ span: "5h", usedFraction: 0.35, resetAt: now + hour, observed: true }],
      },
    ],
    nextAccount: 3,
  };
  const marked = (input: AllowanceView) =>
    leftNowLines(input, now, c, 120)
      .map(text)
      .filter((line) => /\bnext\b/u.test(line));
  expect(marked(view)).toEqual([expect.stringContaining("Reserve")]);
  expect(marked({ ...view, switches: null })).toEqual([expect.stringContaining("Alternate")]);
  expect(marked({ ...view, switches: null, nextAccount: null })).toEqual([]);
});
