/**
 * The accounts table that `claudish usage` and the selector both draw: one
 * header row, then one row per account, columns aligned across rows.
 *
 * ```
 * ACCOUNT              ORGANIZATION  PLAN   5H            7D            NAME    STATUS
 * jack@passflow.cloud  Passflow      Max    12% (2h 10m)  61% (4d 3h)   second
 * i@madappgang.com     Jack Rudenko  Ultra  -             31% (4d 20h)          active
 * ```
 *
 * A window's cell is its percent used, then the time to its reset in
 * parentheses, dim; a window with no known reset shows the percent alone.
 * The week's reset is drawn as a badge instead when the account's week
 * should be used first (little used, resetting soon: `badge-ok`) or will run
 * out before it resets (mostly used, far from its reset: `badge-warn`).
 *
 * Pure and colour-free: a cell is one or more runs, each with a style, and
 * each surface paints them. Every run of a cell carries the cell's column.
 * A column with nothing in any row (only blanks and `-`) is left out. A row
 * with no usage puts one note (`usage not available`) across the usage columns.
 */

/**
 * How a cell is painted: the header and secondary text dim, a window at its
 * limit and a status the user must act on warned, the active account ok. A
 * badge is drawn on a background colour: `badge-ok` green, `badge-warn` amber.
 */
export type CellStyle = "plain" | "dim" | "strong" | "warn" | "ok" | "badge-ok" | "badge-warn";

/** The status of the account the live view's automatic switch would move to. */
export const NEXT_STATUS = "next";

/** Below this percent of the week used, a week resetting soon is left to waste. */
export const WEEK_UNDERUSED_PERCENT = 30;
/** Above this percent of the week used, a week far from its reset will run out first. */
export const WEEK_OVERUSED_PERCENT = 70;
/** A week's reset within this many milliseconds (48 h) is soon; beyond it, far. */
export const WEEK_RESET_SOON_MS = 48 * 3_600_000;

/** The status of an account whose own stored login the vendor rejected; painted as a warning. */
export const LOG_IN_AGAIN = "log in again";

/**
 * The status of a Claude account where Claude Code's login item and its config file name
 * different accounts: the next read of the item settles it. Never a reason to log in.
 */
export const CHECKING_LOGIN = "checking Claude Code's login";

/** The statuses that ask the user to act. */
const WARNED_STATUSES = new Set([LOG_IN_AGAIN]);

function statusStyle(status: string | undefined): CellStyle {
  if (status === "active") return "ok";
  return status !== undefined && WARNED_STATUSES.has(status) ? "warn" : "plain";
}

export interface TableSegment {
  text: string;
  style: CellStyle;
  /** The header of the column a cell belongs to; absent on the gap between cells. */
  column?: string;
}

export interface TableWindow {
  /** `session`, `week`, or a window's own short name. */
  name: string;
  usedPercent: number;
  resetsIn?: string;
  /** Milliseconds until the reset; the week's badge needs it. */
  resetsInMs?: number;
  /** At or past the account's switch threshold. */
  overThreshold?: boolean;
}

export interface TableRow {
  /** The email, else the label. */
  account: string;
  org?: string;
  plan?: string;
  windows: readonly TableWindow[];
  /** Said across the usage columns when the row has no window, e.g. `usage not available`. */
  usageNote?: string;
  /** The label, only when it is not the email. */
  name?: string;
  /** `active`, `log in again`, `checking Claude Code's login`, `disabled`, `next`. */
  status?: string;
}

/** A run of a cell's text in one style. */
interface Run {
  text: string;
  style: CellStyle;
}

interface Column {
  header: string;
  /** True for a window's column. */
  usage: boolean;
  cell(row: TableRow): Run[];
}

const runsText = (runs: readonly Run[]): string => runs.map((r) => r.text).join("");

const NONE = "-";

function windowOf(row: TableRow, name: string): TableWindow | undefined {
  return row.windows.find((w) => w.name === name);
}

/** The window names in the order rows first name them, `session` and `week` first. */
function windowNames(rows: readonly TableRow[]): string[] {
  const names: string[] = [];
  for (const row of rows)
    for (const w of row.windows) if (!names.includes(w.name)) names.push(w.name);
  // With no reading for any row, the session and week columns still stand, and
  // each row's note spans them: there is never a column of notes alone.
  if (names.length === 0 && rows.some((r) => r.usageNote !== undefined)) return ["session", "week"];
  const rank = (n: string) => (n === "session" ? 0 : n === "week" ? 1 : 2);
  return names.sort((a, b) => rank(a) - rank(b));
}

/** A window's column, named by its length: `5H` for the session, `7D` for the week. */
/**
 * A window's column heading, saying which way its percent counts: the share USED (the auto-switch
 * panel's LEFT NOW says `5H LEFT` / `7D LEFT` for the share left).
 */
function windowHeader(window: string): string {
  if (window === "session") return "5H USED";
  if (window === "week") return "7D USED";
  return window.toUpperCase();
}

/**
 * The badge of a week's reset, or undefined: green when less than
 * {@link WEEK_UNDERUSED_PERCENT} is used and it resets within
 * {@link WEEK_RESET_SOON_MS}, amber when more than {@link WEEK_OVERUSED_PERCENT}
 * is used and the reset is further away. Only the week is badged.
 */
function weekBadge(w: TableWindow): "badge-ok" | "badge-warn" | undefined {
  if (w.name !== "week" || w.resetsInMs === undefined) return undefined;
  const soon = w.resetsInMs <= WEEK_RESET_SOON_MS;
  if (soon && w.usedPercent < WEEK_UNDERUSED_PERCENT) return "badge-ok";
  if (!soon && w.usedPercent > WEEK_OVERUSED_PERCENT) return "badge-warn";
  return undefined;
}

/**
 * A window's cell: `16% (4h 34m)`, `16%` with no reset, `-` with no window.
 * A badged reset is ` 1d 21h ` on its colour, as wide as `(1d 21h)`.
 */
/**
 * A window the usage read did not return while it returned another: the
 * window opens with the account's next request, so none of it is used yet.
 */
const UNUSED = "∞";

function windowCell(w: TableWindow | undefined, usageRead: boolean): Run[] {
  if (!w) return usageRead ? [{ text: UNUSED, style: "dim" }] : [{ text: NONE, style: "dim" }];
  const used: Run = { text: `${w.usedPercent}%`, style: w.overThreshold ? "warn" : "plain" };
  if (!w.resetsIn) return [used];
  const badge = weekBadge(w);
  const reset: Run = badge
    ? { text: ` ${w.resetsIn} `, style: badge }
    : { text: `(${w.resetsIn})`, style: "dim" };
  return [used, { text: " ", style: "plain" }, reset];
}

function columnsFor(rows: readonly TableRow[]): Column[] {
  const columns: Column[] = [
    {
      header: "ACCOUNT",
      usage: false,
      // The account takes its status colour, so the active one stands out at a glance.
      cell: (r) => {
        const style = statusStyle(r.status);
        return [{ text: r.account, style: style === "plain" ? "strong" : style }];
      },
    },
    { header: "ORGANIZATION", usage: false, cell: (r) => [{ text: r.org ?? "", style: "dim" }] },
    { header: "PLAN", usage: false, cell: (r) => [{ text: r.plan ?? "", style: "plain" }] },
  ];
  for (const name of windowNames(rows)) {
    columns.push({
      header: windowHeader(name),
      usage: true,
      cell: (r) => windowCell(windowOf(r, name), r.windows.length > 0),
    });
  }
  columns.push(
    { header: "NAME", usage: false, cell: (r) => [{ text: r.name ?? "", style: "dim" }] },
    {
      header: "STATUS",
      usage: false,
      cell: (r) => [{ text: r.status ?? "", style: statusStyle(r.status) }],
    }
  );
  return columns;
}

const GAP = "  ";

/**
 * A cell's runs as segments, each carrying the cell's column, padded by `pad`
 * spaces. A cell of several runs pads in a run of its own, so no run's style
 * reaches into the padding.
 */
function cellSegments(runs: readonly Run[], pad: number, column?: string): TableSegment[] {
  const at = column ? { column } : {};
  const spaces = " ".repeat(Math.max(0, pad));
  const [only] = runs;
  if (runs.length <= 1)
    return [{ text: (only?.text ?? "") + spaces, style: only?.style ?? "plain", ...at }];
  const out: TableSegment[] = runs.map((run) => ({ text: run.text, style: run.style, ...at }));
  if (spaces !== "") out.push({ text: spaces, style: "plain", ...at });
  return out;
}

/** The table as segments per line: the header first, then one line per row. */
export function accountTable(rows: readonly TableRow[]): TableSegment[][] {
  const all = columnsFor(rows);
  const noted = (r: TableRow) => r.windows.length === 0 && r.usageNote !== undefined;
  const filled = (c: Column) =>
    rows.some((r) => {
      if (c.usage && noted(r)) return true;
      const text = runsText(c.cell(r));
      return text !== "" && text !== NONE;
    });
  const columns = all.filter(filled);
  const widths = columns.map((c) =>
    Math.max(
      c.header.length,
      ...rows.map((r) => (c.usage && noted(r) ? 0 : runsText(c.cell(r)).length))
    )
  );
  // A note spans the usage columns; the last of them widens when it is longer.
  const usageAt = columns.flatMap((c, i) => (c.usage ? [i] : []));
  const noteWidth = Math.max(0, ...rows.filter(noted).map((r) => (r.usageNote ?? "").length));
  if (usageAt.length > 0) {
    const span =
      usageAt.reduce((n, i) => n + (widths[i] ?? 0), 0) + GAP.length * (usageAt.length - 1);
    const last = usageAt[usageAt.length - 1] as number;
    if (noteWidth > span) widths[last] = (widths[last] ?? 0) + noteWidth - span;
  }
  const spanWidth =
    usageAt.reduce((n, i) => n + (widths[i] ?? 0), 0) +
    GAP.length * Math.max(0, usageAt.length - 1);

  type Cell = { runs: Run[]; width: number; column?: string };
  const line = (cells: Cell[]): TableSegment[] => {
    let end = cells.length - 1;
    while (end >= 0 && runsText(cells[end]?.runs ?? []) === "") end--;
    const out: TableSegment[] = [];
    cells.slice(0, end + 1).forEach((cell, j) => {
      if (j > 0) out.push({ text: GAP, style: "plain" });
      const pad = j === end ? 0 : cell.width - runsText(cell.runs).length;
      out.push(...cellSegments(cell.runs, pad, cell.column));
    });
    return out;
  };

  const header = line(
    columns.map((c, i) => ({
      runs: [{ text: c.header, style: "dim" }],
      width: widths[i] ?? 0,
      column: c.header,
    }))
  );
  const body = rows.map((r) => {
    const cells: Cell[] = [];
    columns.forEach((c, i) => {
      if (c.usage && noted(r)) {
        if (i === usageAt[0])
          cells.push({ runs: [{ text: r.usageNote ?? "", style: "dim" }], width: spanWidth });
        return;
      }
      cells.push({ runs: c.cell(r), width: widths[i] ?? 0, column: c.header });
    });
    return line(cells);
  });
  return [header, ...body];
}

/** A line's plain text. */
export function segmentsText(segments: readonly TableSegment[]): string {
  return segments.map((s) => s.text).join("");
}
