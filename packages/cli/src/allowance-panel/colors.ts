/**
 * The allowance row's and the forecast panel's colours (row.ts, forecast.ts), raw, as the
 * 2026-10-27 allowance band design chose them (`ai-docs/reports/2026-10-27-allowance-band-design/`).
 * Moved from the magus claudish mod (`hooks/status/palette.ts`); the rest of that file (the run
 * band's palette, the timeline colours, the theme reading) stays in the mod.
 *
 * profiles: one vivid hue per account number, clear of the meaning colours (green, amber, red);
 * under / over: the pace gauge's heat, two to four steps below and above safe pace; track: a mini
 * meter's unlit cells; rule: the ruler's line; chipInk: the text on a filled chip. page is only the
 * base the tints mix toward: the row paints no background of its own. tintGauge / tintBadge: how
 * far an unlit gauge cell and a badge's quiet half travel toward the page. tintFaded: how far a
 * predicted cell of the relay strip travels toward the page.
 */

/**
 * How many account colours each palette has: twenty, account 21 taking account 1's again. They were
 * chosen by greedy max-min CIEDE2000 selection over the whole hue wheel, account 1's violet fixed,
 * so the first are the most distinct: the nearest pair among the first 8 is 27.4 apart (dark) and
 * 29.6 (light), among all 20 15.8 (dark) and 20.9 (light). The account colours may sit near the
 * meters' amber: they colour chips and names, never a gauge. A chip's text takes whichever ink
 * reads better on its colour ({@link chipInkFor}, 4.5:1 or more on every colour); text on a tint of
 * the colour, a badge's or the active row's, takes an ink that reads on that tint
 * ({@link badgeInk}); a name drawn in its colour on the page falls back to the text colour where
 * that colour reads under 3:1 ({@link readsOnPage}).
 */
export const PROFILE_COUNT = 20;

export type AllowanceColors = {
  /** PROFILE_COUNT colours, one per account number; account PROFILE_COUNT + 1 takes the first again. */
  profiles: readonly string[];
  ok: string;
  warn: string;
  bad: string;
  under: readonly [string, string, string];
  over: readonly [string, string, string];
  text: string;
  dim: string;
  track: string;
  rule: string;
  chipInk: string;
  page: string;
  tintGauge: number;
  tintBadge: number;
  tintFaded: number;
  /**
   * The NEXT SWITCH card's account badge: the account's number on the solid profile colour, then two
   * steps of that colour toward the page: its name and each window's label on the first, each
   * window's value on the second, each written in the ink {@link badgeInk} picks for it.
   */
  tintSegment: readonly [first: number, rest: number];
  /** How far the active account's row background travels from its profile colour toward the page. */
  tintActiveRow: number;
  /** How far a 5H gauge's cells travel from the track colour toward the page while no window is open. */
  tintNoWindow: number;
  /**
   * The speed bar's zone well under the safe pace (allowance will expire unused): a blue that is
   * no account colour.
   */
  slow: string;
  /**
   * The share a refill throws away (LOST, `−52% lost` on the week chart): a dim reddish text
   * colour, no fill, clearly quieter than the exhausted bars' reds (`bad` and its tints).
   */
  lost: string;
};

type Rgb = readonly [number, number, number];

function rgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function hex([r, g, b]: Rgb): string {
  return `#${[r, g, b]
    .map((v) => Math.round(v).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
}

/** The colour `t` of the way from `a` to `b` (0 = a, 1 = b). */
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return hex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** A colour moved toward the allowance page by k (0 = the colour, 1 = the page): an unlit or quiet cell. */
export function tint(color: string, c: AllowanceColors, k: number): string {
  return mix(color, c.page, k);
}

/** The ruler's line: the text a quarter of the way to the page, as the design draws it. */
const ALLOWANCE_RULE_TINT = 0.25;

function allowanceColors(base: Omit<AllowanceColors, "rule">): AllowanceColors {
  return { ...base, rule: mix(base.text, base.page, ALLOWANCE_RULE_TINT) };
}

export const ALLOWANCE_DARK: AllowanceColors = allowanceColors({
  profiles: [
    "#B07CFF",
    "#80F906",
    "#F98006",
    "#06E4F9",
    "#F90657",
    "#F4D7DA",
    "#808080",
    "#F9D006",
    "#0694F9",
    "#EDF4D7",
    "#39C697",
    "#DD88AB",
    "#CDE1FE",
    "#DF20AF",
    "#FCCC9C",
    "#EC8C79",
    "#F92F06",
    "#C69739",
    "#CCB0E8",
    "#B3B3B3",
  ],
  ok: "#22E06B",
  warn: "#FFB454",
  bad: "#FF4D5E",
  under: ["#FFD166", "#FFB454", "#FF9A3C"],
  over: ["#FACC15", "#FB923C", "#FF4D5E"],
  text: "#D8DAE5",
  dim: "#9AA0BC",
  track: "#3A3D4E",
  chipInk: "#0B0B12",
  page: "#16171D",
  tintGauge: 0.72,
  tintBadge: 0.72,
  tintFaded: 0.5,
  tintSegment: [0.6, 0.8],
  tintActiveRow: 0.86,
  tintNoWindow: 0.5,
  slow: "#60A5FA",
  lost: "#B5767C",
});

export const ALLOWANCE_LIGHT: AllowanceColors = allowanceColors({
  profiles: [
    "#7C3AED",
    "#8CF91F",
    "#F97A1F",
    "#1D633A",
    "#1FD5F9",
    "#701010",
    "#E29CBF",
    "#9C9116",
    "#34B288",
    "#0685E0",
    "#E00661",
    "#705010",
    "#8C8C8C",
    "#631D57",
    "#1D3A63",
    "#FBDE51",
    "#03727C",
    "#F91FE7",
    "#9F8FEF",
    "#E01806",
  ],
  ok: "#16A34A",
  warn: "#B45309",
  bad: "#B91C1C",
  under: ["#A16207", "#B45309", "#C2410C"],
  over: ["#CA8A04", "#EA580C", "#B91C1C"],
  text: "#0B0B12",
  dim: "#4B5068",
  track: "#D4D6E0",
  chipInk: "#FFFFFF",
  page: "#FFFFFF",
  tintGauge: 0.78,
  tintBadge: 0.84,
  tintFaded: 0.5,
  tintSegment: [0.55, 0.84],
  tintActiveRow: 0.9,
  tintNoWindow: 0.5,
  slow: "#2563EB",
  lost: "#B98589",
});

/** The two inks a chip's text may take: the darkest and the lightest the palettes use. */
export const CHIP_INKS = ["#0B0B12", "#FFFFFF"] as const;

/** WCAG relative luminance of a `#RRGGBB` colour. */
function luminance(color: string): number {
  const [r, g, b] = rgb(color).map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two `#RRGGBB` colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The ink a chip of `color` writes its text in: whichever of CHIP_INKS has the higher contrast. */
export function chipInkFor(color: string): string {
  const [dark, light] = CHIP_INKS;
  return contrastRatio(color, dark) >= contrastRatio(color, light) ? dark : light;
}

/** The least contrast text must have on a background the panel draws under it (WCAG AA). */
export const BADGE_MIN_CONTRAST = 4.5;

/**
 * The ink of text on a `background` the panel draws under it (a badge's tint, the active row's, a
 * gauge cell, a tab): `preferred` where it reads there (BADGE_MIN_CONTRAST or more), else the text
 * colour where that reads, else chipInkFor's.
 */
export function badgeInk(background: string, c: AllowanceColors, preferred = c.text): string {
  for (const ink of [preferred, c.text])
    if (contrastRatio(ink, background) >= BADGE_MIN_CONTRAST) return ink;
  return chipInkFor(background);
}

/** The least contrast a name drawn in its own colour on the page must have, else it takes the text colour. */
export const NAME_MIN_CONTRAST = 3;

/** Whether text in `color` reads on the allowance page: NAME_MIN_CONTRAST or more. */
export function readsOnPage(color: string, c: AllowanceColors): boolean {
  return contrastRatio(color, c.page) >= NAME_MIN_CONTRAST;
}
