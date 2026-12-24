/**
 * Text the allowance panel draws on a background of its own reads there: WCAG 4.5:1 or more, in both
 * themes, for every account colour. Measured on the drawn cells of
 * - the lost-share badge (kBadgeCells) and the NEXT SWITCH card's badges (switchCardLines);
 * - the account in use's two rows, its week chart lane and its ACCOUNT row, on their tint of the
 *   account colour, in each state that changes what they say;
 * - the same two rows while the spend light passes, in each colour the light takes;
 * - the 5H/7D gauge (windowGauge) at every level, and the auto-switch screen's tab strip (tabBar).
 *
 * Only text is held to the ratio, the `·` between a THRESHOLD cell's two values included. Marks (box,
 * block and geometric glyphs, the lane's idle `·`) are drawings whose colour carries the meaning, so
 * on the tinted rows they keep the colours they are drawn in, and the tint, the number chips and the
 * gauge's cells keep their backgrounds.
 */
import { describe, expect, test } from "bun:test";
import { tabBar } from "../picker/AutoSwitchScreen.js";
import { SWEEP_CELLS, spendStep, spendSweepHead } from "./active-sweep.js";
import {
  ALLOWANCE_DARK,
  ALLOWANCE_LIGHT,
  type AllowanceColors,
  PROFILE_COUNT,
  tint,
} from "./colors.js";
import {
  NO_WINDOW_MARK,
  activeRowColor,
  forecastLines,
  switchCardLines,
  windowGauge,
} from "./forecast.js";
import type { PaneLine, PaneSegment } from "./lines.js";
import { MINUS, kBadgeCells, profileColor } from "./row.js";
import { EIGHT_LABELS, GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";
import type { AllowanceView } from "./view.js";

const MIN_CONTRAST = 4.5;
const ACCOUNTS = Array.from({ length: PROFILE_COUNT }, (_, i) => i + 1);

// Written out here, not imported from colors.ts, so the palette cannot agree with a broken formula.
function luminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`Expected #RRGGBB, received ${hex}`);
  const [red, green, blue] = [1, 3, 5].map((at) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/**
 * One drawn run of text: which part it is, its two colours, and the account whose colour it is drawn
 * in (none for the gauge and the tab strip, which take no account colour).
 */
type BadgeText = { account?: number; part: string; color: string; background: string };

function badgeText(account: number | undefined, part: string, s: PaneSegment): BadgeText {
  if (s.color === undefined || s.backgroundColor === undefined)
    throw new Error(`account ${account} ${part}: text drawn without both colours`);
  return { account, part, color: s.color, background: s.backgroundColor };
}

/** Account `n`'s lost-share badge: a cell per character, the number's first. */
function lostShareBadge(n: number, c: AllowanceColors): BadgeText[] {
  const cells = kBadgeCells(n, 0.52, c);
  expect(cells.map((s) => s.text).join("")).toBe(`${n}${MINUS}52%`);
  return cells.map((s, i) => badgeText(n, i < `${n}`.length ? "number" : "lost share", s));
}

/** The palette with account `n`'s colour first, so the views' account 1 is drawn in it. */
function rotatedTo(n: number, c: AllowanceColors): AllowanceColors {
  return { ...c, profiles: [...c.profiles.slice(n - 1), ...c.profiles.slice(0, n - 1)] };
}

const CARD_PARTS = ["number", "name", "window label", "window value", "no-window mark"];

function cardPart(text: string): string {
  if (text === NO_WINDOW_MARK) return "no-window mark";
  if (text === "5h" || text === "7d") return "window label";
  return (EIGHT_LABELS as readonly string[]).includes(text) ? "name" : "window value";
}

/**
 * The card's badges with account `n`'s colour on the account in use and the next colour on the next
 * account, drawn once with 5-hour windows open and once with none. The card always names accounts 1
 * and 2, so the palette is rotated under them. Parts are prefixed with the badge they are on.
 */
function cardBadges(n: number, c: AllowanceColors): BadgeText[] {
  const rotated = rotatedTo(n, c);
  const open = eightAccountView();
  const noneOpen = eightAccountView();
  for (const a of noneOpen.accounts) a.windows = a.windows.filter((w) => w.span === "week");

  const found: BadgeText[] = [];
  for (const line of [open, noneOpen].flatMap((v) =>
    switchCardLines(v, GOLDEN_NOW, 160, rotated)
  )) {
    // A badge starts with its number chip; the badge segments after it are the same account's.
    let badge: { account: number; name: string } | undefined;
    for (const s of line) {
      if (typeof s === "string" || s.backgroundColor === undefined || s.text.trim() === "")
        continue;
      const text = s.text.trim();
      const isNumber = text === "1" || text === "2";
      if (text === "1") badge = { account: n, name: "in use" };
      if (text === "2") badge = { account: (n % PROFILE_COUNT) + 1, name: "next" };
      if (badge === undefined) throw new Error(`"${text}" is on a badge without a number`);
      const part = isNumber ? "number" : cardPart(text);
      found.push(badgeText(badge.account, `${badge.name} ${part}`, s));
    }
  }
  return found;
}

/** The account and part pairs of `parts` that were never drawn, over `accounts`' colours. */
function missing(
  found: readonly BadgeText[],
  parts: readonly string[],
  accounts: readonly number[] = ACCOUNTS
): string[] {
  const drawn = new Set(found.map((t) => `account ${t.account} ${t.part}`));
  return accounts
    .flatMap((n) => parts.map((p) => `account ${n} ${p}`))
    .filter((key) => !drawn.has(key));
}

/** Each account's each part under MIN_CONTRAST, at the lowest it was drawn, as one readable line. */
function unreadable(theme: string, found: readonly BadgeText[]): string[] {
  const lowest = new Map<string, { ratio: number; line: string }>();
  for (const t of found) {
    const ratio = contrast(t.color, t.background);
    const where = `${theme} ${t.account === undefined ? "" : `account ${t.account} `}${t.part}`;
    if (ratio >= MIN_CONTRAST || ratio >= (lowest.get(where)?.ratio ?? MIN_CONTRAST)) continue;
    const line = `${where}: ${t.color} on ${t.background} = ${ratio.toFixed(3)}`;
    lowest.set(where, { ratio, line });
  }
  return [...lowest.values()].map((l) => l.line);
}

describe.each([
  ["dark", ALLOWANCE_DARK],
  ["light", ALLOWANCE_LIGHT],
] as const)("badge text on its own background (%s)", (theme, c) => {
  const lost = () => ACCOUNTS.flatMap((n) => lostShareBadge(n, c));
  const card = () => ACCOUNTS.flatMap((n) => cardBadges(n, c));

  test("the lost-share badge reads at 4.5:1 or more in every account colour", () => {
    const found = lost();
    expect(missing(found, ["number", "lost share"])).toEqual([]);
    expect(unreadable(theme, found)).toEqual([]);
  });

  test("the NEXT SWITCH card's badges read at 4.5:1 or more in every account colour", () => {
    const found = card();
    const parts = ["in use", "next"].flatMap((b) => CARD_PARTS.map((p) => `${b} ${p}`));
    expect(missing(found, parts)).toEqual([]);
    expect(unreadable(theme, found)).toEqual([]);
  });

  test("every number chip stays on the solid account colour", () => {
    const chips = [...lost(), ...card()].filter((t) => t.part.endsWith("number"));
    expect(missing(chips, ["number", "in use number", "next number"])).toEqual([]);
    for (const t of chips) expect(t.background).toBe(profileColor(t.account!, c));
  });
});

/** One drawn character with its look. Every character these rows draw is one cell wide. */
type Cell = { char: string; color?: string; background?: string; bold: boolean };

function cellsOf(line: PaneLine): Cell[] {
  return line.flatMap((s) =>
    typeof s === "string"
      ? [...s].map((char): Cell => ({ char, bold: false }))
      : [...s.text].map(
          (char): Cell => ({
            char,
            color: s.color,
            background: s.backgroundColor,
            bold: s.bold === true,
          })
        )
  );
}

const LANE = "week lane";
const ROW = "ACCOUNT row";

/** A drawn mark: a box, block or geometric glyph, or the lane's idle `·`. */
const isMark = (where: string, char: string) =>
  /^[\u2500-\u25FF]$/u.test(char) || (where === LANE && char === "·");

/** Every kind of text the account in use's two rows hold, by the words it is drawn as. */
const ROW_TEXT: Record<string, readonly (readonly [part: string, words: RegExp])[]> = {
  [LANE]: [
    ["number", /(?<=^ )\d+/gu],
    ["name", /(?<=^ \d+ +)\S+/gu],
    ["log in again", /log in again/gu],
    ["lost tag", new RegExp(`${MINUS}\\d+%(?: lost)?(?: ↻ in \\d+[dh])?`, "gu")],
  ],
  [ROW]: [
    ["number", /(?<=^ )\d+/gu],
    ["name", /(?<=^ \d+ +)\S+/gu],
    ["state", /\bactive\b/gu],
    ["account column", /Max 20x/gu],
    ["dim account column", /Example Org/gu],
    ["log in again", /log in again/gu],
    ["no reading", /no reading/gu],
    ["lost share", new RegExp(`${MINUS}\\d+%`, "gu")],
    ["gauge percent", new RegExp(`(?<![${MINUS}\\d])\\d+%`, "gu")],
    ["no-window mark", new RegExp(NO_WINDOW_MARK, "gu")],
    ["refill note", /↻\S+/gu],
    ["used tokens", /\d+\.\dG/gu],
    ["API price", /\$\d+\.\d+/gu],
    ["threshold", /(?:\d+|--)·\d+/gu],
    ["threshold separator", /(?<=\d|--)·(?=\d)/gu],
  ],
};

const PARTS_OF = new Map<string, string[]>();

/**
 * The part each cell of a row's text belongs to; text no part names is still measured. The palette
 * and the frame leave most of a row's words alone, so each text is read once.
 */
function partsOf(where: string, said: string): string[] {
  const key = `${where}\n${said}`;
  const known = PARTS_OF.get(key);
  if (known !== undefined) return known;
  const parts = [...said].map(() => "other text");
  for (const [part, words] of ROW_TEXT[where]!)
    for (const m of said.matchAll(words)) parts.fill(part, m.index, m.index + m[0].length);
  PARTS_OF.set(key, parts);
  return parts;
}

/**
 * The account in use's week chart lane and ACCOUNT row, as the whole panel draws them: the two lines
 * that start with account 1's number, account 1 taking colour `n`. Two account columns stand for the auto-switch screen's own.
 */
function activeRows(
  n: number,
  c: AllowanceColors,
  view: AllowanceView,
  columns: number,
  frame?: number
): { where: string; cells: Cell[] }[] {
  const lines = forecastLines({
    view,
    now: GOLDEN_NOW,
    columns,
    c: rotatedTo(n, c),
    accountKey: false,
    accountColumns: [
      { head: "PLAN", cells: view.accounts.map(() => "Max 20x") },
      { head: "ORGANIZATION", cells: view.accounts.map(() => "Example Org"), dim: true },
    ],
    ...(frame === undefined ? {} : { spend: { frame } }),
  }).filter((line) => textOf(line).startsWith(" 1 "));
  if (lines.length !== 2) throw new Error(`account 1 has ${lines.length} rows, expected 2`);
  return lines.map((line, i) => ({ where: i === 0 ? LANE : ROW, cells: cellsOf(line) }));
}

/** The text of `rows`, marks and blanks left out, over the cells `within` keeps. */
function rowText(
  n: number,
  rows: readonly { where: string; cells: Cell[] }[],
  suffix: string,
  within: (x: number) => boolean = () => true
): BadgeText[] {
  return rows.flatMap(({ where, cells }) => {
    const parts = partsOf(where, cells.map((cell) => cell.char).join(""));
    return cells.flatMap((cell, x) => {
      if (cell.char === " " || isMark(where, cell.char) || !within(x)) return [];
      const seg = { text: cell.char, color: cell.color, backgroundColor: cell.background };
      return [badgeText(n, `${where} ${parts[x]} (${suffix})`, seg)];
    });
  });
}

const HOUR = 3_600_000;

/** The eight-account view with something in every column of account 1's row, then `change`d. */
function viewWith(change: (first: AllowanceView["accounts"][number]) => void = () => {}) {
  const view = eightAccountView();
  const first = view.accounts[0]!;
  first.usedTokensWeek = 2.4e9;
  first.apiPriceWeek = { usd: 12.5, unpricedTokens: 0 };
  change(first);
  return view;
}

/** What the account in use's rows can say: each state, its view, and the text it must draw. */
const STATES: readonly (readonly [
  state: string,
  view: () => AllowanceView,
  lane: readonly string[],
  row: readonly string[],
])[] = [
  [
    "windows open",
    () => viewWith(),
    ["lost tag"],
    [
      "gauge percent",
      "refill note",
      "lost share",
      "used tokens",
      "API price",
      "threshold",
      "threshold separator",
    ],
  ],
  [
    "login to renew",
    () =>
      viewWith((a) => {
        a.relogin = true;
      }),
    ["log in again", "lost tag"],
    ["log in again", "lost share"],
  ],
  [
    "no reading",
    () =>
      viewWith((a) => {
        a.windows = [];
        a.lostShare = null;
        a.lostAt = null;
      }),
    [],
    ["no reading"],
  ],
  [
    "no 5-hour window",
    () =>
      viewWith((a) => {
        a.windows = a.windows.filter((w) => w.span === "week");
      }),
    ["lost tag"],
    ["no-window mark", "gauge percent", "refill note", "lost share"],
  ],
  [
    "refill past the strip",
    () =>
      viewWith((a) => {
        a.lostAt = GOLDEN_NOW + 12 * 24 * HOUR;
      }),
    ["lost tag"],
    ["lost share", "refill note"],
  ],
];

/** What the ACCOUNT row says in every state. */
const ALWAYS = ["number", "name", "state", "account column", "dim account column"];

/** Wide enough for every column of the ACCOUNT row and the account's whole name. */
const WIDE = 200;
/** Fewer cells for the light to cross, with the name, both gauges, THRESHOLD and LOST still drawn. */
const NARROW = 110;

/** The light's three colours, each with the spend rate (as a multiple of the safe pace) that gives it. */
const LIGHTS = [
  ["account colour", 1, (n: number, c: AllowanceColors) => profileColor(n, c)],
  ["amber", 1.1, (_: number, c: AllowanceColors) => c.warn],
  ["red", 2, (_: number, c: AllowanceColors) => c.bad],
] as const;

/** The states whose rows hold text no open window does, each with that text's parts. */
const LIT_STATES: readonly (readonly [state: string, parts: readonly string[]])[] = [
  ["login to renew", [`${LANE} log in again`, `${ROW} log in again`]],
  ["no reading", [`${ROW} no reading`]],
  ["no 5-hour window", [`${ROW} no-window mark`]],
];
/** Every fourth account colour is enough here: only the text differs from the open windows' rows. */
const LIT_STATE_ACCOUNTS = ACCOUNTS.filter((n) => n % 4 === 2);

/** The eight-account view with account 1's 5-hour gauge amber and its week gauge green. */
const amberView = () =>
  viewWith((a) => {
    for (const w of a.windows) if (w.span === "5h") w.usedFraction = 0.65;
  });

/**
 * `view` spending at `pace` times the safe pace. Two accounts are enough: the light crosses only the
 * account in use, and it is drawn many times.
 */
function spendingView(pace: number, view = amberView()): AllowanceView {
  view.accounts = view.accounts.slice(0, 2);
  view.switches = (view.switches ?? []).filter((s) => s.account === 2);
  view.rate = { ...view.rate, short: 250_000 * pace, safe: 250_000 };
  return view;
}

/**
 * The frames that move the light's head over `columns` cells about `stride` cells at a time, by
 * default as far as it can go and still light every cell. The first is `offset` cells in: accounts
 * that start apart meet each cell at different places of the light.
 */
function framesOver(view: AllowanceView, columns: number, offset = 0, stride?: number): number[] {
  const step = spendStep(view.rate.short, view.rate.safe);
  const by = stride ?? SWEEP_CELLS - Math.ceil(step);
  const cells = columns + 2 * SWEEP_CELLS;
  return Array.from({ length: Math.floor(cells / by) }, (_, i) =>
    Math.ceil((i * by + (offset % by)) / step)
  );
}

/** The light's head at `frame` over the NARROW rows, and which cells it lights. */
function lightAt(view: AllowanceView, frame: number) {
  const head = spendSweepHead(frame, view.rate.short, view.rate.safe, NARROW)!;
  return { head, lit: (x: number) => x <= head && x > head - SWEEP_CELLS };
}

/** The colours each mark of a row is drawn in, sorted. */
function markColors(where: string, cells: readonly Cell[]): Record<string, string[]> {
  const drawn = new Map<string, Set<string>>();
  for (const { char, color } of cells)
    if (isMark(where, char))
      drawn.set(char, (drawn.get(char) ?? new Set()).add(color ?? "no colour"));
  return Object.fromEntries([...drawn].map(([mark, colors]) => [mark, [...colors].sort()]));
}

describe.each([
  ["dark", ALLOWANCE_DARK],
  ["light", ALLOWANCE_LIGHT],
] as const)("the account in use's rows on their tint (%s)", (theme, c) => {
  test.each(STATES)("%s: all text reads at 4.5:1 or more", (state, make, lane, row) => {
    const view = make();
    const found = ACCOUNTS.flatMap((n) => rowText(n, activeRows(n, c, view, WIDE), state));
    const parts = [
      ...["number", "name", ...lane].map((p) => `${LANE} ${p} (${state})`),
      ...[...ALWAYS, ...row].map((p) => `${ROW} ${p} (${state})`),
    ];
    expect(missing(found, parts)).toEqual([]);
    expect(unreadable(theme, found)).toEqual([]);
  });

  test.each(LIGHTS)("text reads while the spend light passes: %s", (name, pace, lightOf) => {
    const view = spendingView(pace);
    const said = `under the light, ${name}`;
    const found: BadgeText[] = [];
    for (const n of ACCOUNTS) {
      const heads = new Set<string | undefined>();
      for (const frame of framesOver(view, NARROW, n)) {
        const { head, lit } = lightAt(view, frame);
        const rows = activeRows(n, c, view, NARROW, frame);
        found.push(...rowText(n, rows, said, lit));
        // Over an idle cell the head is drawn as the light itself, so it shows the light's colour.
        const over = rows[0]!.cells[head];
        if (over?.char === "━" && over.bold) heads.add(over.color);
      }
      expect({ account: n, light: [...heads] }).toEqual({ account: n, light: [lightOf(n, c)] });
    }
    const crossed = [
      "number",
      "name",
      "gauge percent",
      "refill note",
      "lost share",
      "threshold",
      "threshold separator",
    ];
    const parts = [`${LANE} lost tag`, ...crossed.map((p) => `${ROW} ${p}`)];
    expect(
      missing(
        found,
        parts.map((p) => `${p} (${said})`)
      )
    ).toEqual([]);
    expect(unreadable(theme, found)).toEqual([]);
  });

  test.each(LIGHTS)("each state's own text reads while the light passes: %s", (name, pace) => {
    const found: BadgeText[] = [];
    const parts: string[] = [];
    for (const [state, own] of LIT_STATES) {
      const view = spendingView(pace, STATES.find(([s]) => s === state)![1]());
      const said = `${state}, under the light, ${name}`;
      parts.push(...own.map((p) => `${p} (${said})`));
      // Only the frames whose light crosses the state's own text; it is in the same cells for all.
      const ownCells = activeRows(1, c, view, NARROW).flatMap(({ where, cells }) =>
        partsOf(where, cells.map((cell) => cell.char).join("")).flatMap((part, x) =>
          own.includes(`${where} ${part}`) ? [x] : []
        )
      );
      for (const n of LIT_STATE_ACCOUNTS)
        for (const frame of framesOver(view, NARROW, n)) {
          const { lit } = lightAt(view, frame);
          if (ownCells.some(lit))
            found.push(...rowText(n, activeRows(n, c, view, NARROW, frame), said, lit));
        }
    }
    expect(missing(found, parts, LIT_STATE_ACCOUNTS)).toEqual([]);
    expect(unreadable(theme, found)).toEqual([]);
  });

  test("marks keep the colours they are drawn in", () => {
    const view = viewWith();
    view.history = [
      {
        account: 1,
        points: [9, 7, 5, 3, 1].map((h) => ({
          at: GOLDEN_NOW - h * HOUR,
          // Used up to three hours ago, idle since.
          remaining: Math.max(3, h) / 10,
          observed: true,
        })),
      },
    ];
    const spent = viewWith((a) => {
      for (const w of a.windows)
        if (w.span === "week") Object.assign(w, { usedFraction: 1, nearness: 0 });
    });
    for (const n of ACCOUNTS) {
      const hue = profileColor(n, c);
      const [lane, row] = activeRows(n, c, view, WIDE).map((r) => markColors(r.where, r.cells));
      expect({ theme, account: n, lane, row }).toEqual({
        theme,
        account: n,
        lane: {
          "░": [c.track],
          "█": [hue],
          "·": [c.dim],
          "▓": [tint(hue, c, c.tintFaded)],
          "◆": [c.text],
          // The now line, and the weekly refill in the account's colour.
          "┃": [c.text, hue].sort(),
        },
        row: {},
      });
      const bar = markColors(LANE, activeRows(n, c, spent, WIDE)[0]!.cells)["━"];
      expect({ theme, account: n, bar }).toEqual({ theme, account: n, bar: [c.bad] });
    }
  });

  test("the tint, the number chip and the gauge's cells keep their backgrounds", () => {
    const gauge = [c.ok, c.warn, c.bad, c.track, tint(c.track, c, c.tintNoWindow)];
    const spending = spendingView(2);
    const wrong: string[] = [];
    for (const n of ACCOUNTS) {
      const drawn = [
        ...STATES.flatMap(([, make]) => activeRows(n, c, make(), WIDE)),
        ...framesOver(spending, NARROW, 0, 20).flatMap((f) =>
          activeRows(n, c, spending, NARROW, f)
        ),
      ];
      for (const { where, cells } of drawn)
        cells.forEach(({ background }, x) => {
          const allowed =
            x < " 1 ".length
              ? [profileColor(n, c)]
              : [activeRowColor(n, c), ...(where === ROW ? gauge : [])];
          if (background === undefined || !allowed.includes(background))
            wrong.push(`${theme} account ${n} ${where} cell ${x}: ${background}`);
        });
    }
    expect(wrong).toEqual([]);
  });
});

describe.each([
  ["dark", ALLOWANCE_DARK],
  ["light", ALLOWANCE_LIGHT],
] as const)("text on fills that take no account colour (%s)", (theme, c) => {
  test("the 5H/7D gauge's percent reads on lit and unlit cells at every level", () => {
    const levels = new Map([
      [c.ok, "green"],
      [c.warn, "amber"],
      [c.bad, "red"],
    ]);
    const found: BadgeText[] = [];
    for (let used = 0; used <= 100; used++) {
      const w = { span: "week", usedFraction: used / 100, resetAt: null, observed: true } as const;
      const drawn = windowGauge(w, c);
      // The first cell is lit unless nothing is, which is the red level's end.
      const level = levels.get(drawn[0]!.backgroundColor!) ?? "red";
      for (const s of drawn) {
        if (s.text === " ") continue;
        const fill = s.backgroundColor === c.track ? "unlit" : "lit";
        found.push(badgeText(undefined, `gauge percent, ${level}, ${fill} cell`, s));
      }
    }
    // At the red level at most one cell is lit, left of the centred percent.
    const drawn = new Set(found.map((t) => t.part));
    expect([...drawn].sort()).toEqual(
      ["amber, lit", "amber, unlit", "green, lit", "green, unlit", "red, unlit"].map(
        (p) => `gauge percent, ${p} cell`
      )
    );
    expect(unreadable(theme, found)).toEqual([]);
  });

  test("the auto-switch screen's tabs read, shown or not", () => {
    const titles = ["overview", "this week", "history"];
    const found = titles.flatMap((_, current) =>
      tabBar(titles, current, c).flatMap((s) => {
        if (typeof s === "string" || s.backgroundColor === undefined) return [];
        return [badgeText(undefined, s.bold === true ? "tab shown" : "tab not shown", s)];
      })
    );
    expect(new Set(found.map((t) => t.part))).toEqual(new Set(["tab shown", "tab not shown"]));
    expect(unreadable(theme, found)).toEqual([]);
  });
});
