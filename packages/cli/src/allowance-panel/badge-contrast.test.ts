/**
 * Every badge's text reads on the badge's own background: WCAG 4.5:1 or more, in both themes, for
 * every account colour. Measured on the drawn segments of the lost-share badge (kBadgeCells) and of
 * the NEXT SWITCH card's badges (switchCardLines).
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT, type AllowanceColors, PROFILE_COUNT } from "./colors.js";
import { NO_WINDOW_MARK, switchCardLines } from "./forecast.js";
import type { PaneSegment } from "./lines.js";
import { MINUS, kBadgeCells, profileColor } from "./row.js";
import { EIGHT_LABELS, GOLDEN_NOW, eightAccountView } from "./test-views.js";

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

/** One drawn run of badge text: the account whose colour it is drawn in, and which part it is. */
type BadgeText = { account: number; part: string; color: string; background: string };

function badgeText(account: number, part: string, s: PaneSegment): BadgeText {
  if (s.color === undefined || s.backgroundColor === undefined)
    throw new Error(`account ${account} ${part}: a badge segment without both colours`);
  return { account, part, color: s.color, background: s.backgroundColor };
}

/** Account `n`'s lost-share badge: a cell per character, the number's first. */
function lostShareBadge(n: number, c: AllowanceColors): BadgeText[] {
  const cells = kBadgeCells(n, 0.52, c);
  expect(cells.map((s) => s.text).join("")).toBe(`${n}${MINUS}52%`);
  return cells.map((s, i) => badgeText(n, i < `${n}`.length ? "number" : "lost share", s));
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
  const rotated = { ...c, profiles: [...c.profiles.slice(n - 1), ...c.profiles.slice(0, n - 1)] };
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

/** The account and part pairs of `parts` that were never drawn, over every account colour. */
function missing(found: readonly BadgeText[], parts: readonly string[]): string[] {
  const drawn = new Set(found.map((t) => `account ${t.account} ${t.part}`));
  return ACCOUNTS.flatMap((n) => parts.map((p) => `account ${n} ${p}`)).filter(
    (key) => !drawn.has(key)
  );
}

/** Each distinct badge text under MIN_CONTRAST, as one readable line. */
function unreadable(theme: string, found: readonly BadgeText[]): string[] {
  const lines = found
    .filter((t) => contrast(t.color, t.background) < MIN_CONTRAST)
    .map(
      (t) =>
        `${theme} account ${t.account} ${t.part}: ${t.color} on ${t.background} = ${contrast(t.color, t.background).toFixed(2)}`
    );
  return [...new Set(lines)];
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
    for (const t of chips) expect(t.background).toBe(profileColor(t.account, c));
  });
});
