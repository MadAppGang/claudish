/**
 * The accounts table that `claudish usage` and the selector both draw: one
 * header row, then one row per account, columns aligned across rows.
 *
 * ```
 * ACCOUNT              ORGANIZATION  PLAN   5H   RESET 5H  7D   RESET 7D  NAME    STATUS
 * jack@passflow.cloud  Passflow      Max    12%  2h 10m    61%  4d 3h     second
 * i@madappgang.com     Jack Rudenko  Ultra  -    -         31%  4d 20h            active
 * ```
 *
 * Pure and colour-free: a cell carries a style, and each surface paints it.
 * A column with nothing in any row (only blanks and `-`) is left out. A row
 * with no usage puts one note (`usage not available`) across the usage columns.
 */

/**
 * How a cell is painted: the header and secondary text dim, a window at its
 * limit and a status the user must act on warned, the active account ok.
 */
export type CellStyle = "plain" | "dim" | "strong" | "warn" | "ok";

/** The status of an account whose stored login the vendor rejected; painted as a warning. */
export const RELOGIN_REQUIRED = "relogin required";

/** The statuses that ask the user to act. */
const WARNED_STATUSES = new Set([RELOGIN_REQUIRED]);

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
  /** `active`, `relogin required`, `disabled`. */
  status?: string;
}

interface Column {
  header: string;
  /** True for a window's two columns. */
  usage: boolean;
  cell(row: TableRow): { text: string; style: CellStyle };
}

const NONE = "-";

function windowOf(row: TableRow, name: string): TableWindow | undefined {
  return row.windows.find((w) => w.name === name);
}

/** The window names in the order rows first name them, `session` and `week` first. */
function windowNames(rows: readonly TableRow[]): string[] {
  const names: string[] = [];
  for (const row of rows)
    for (const w of row.windows) if (!names.includes(w.name)) names.push(w.name);
  const rank = (n: string) => (n === "session" ? 0 : n === "week" ? 1 : 2);
  return names.sort((a, b) => rank(a) - rank(b));
}

/** A window's column, named by its length: `5H` for the session, `7D` for the week. */
function windowHeader(window: string): string {
  if (window === "session") return "5H";
  if (window === "week") return "7D";
  return window.toUpperCase();
}

/** The reset column of a window: `RESET 5H`, `RESET 7D`. */
function resetHeader(window: string): string {
  return `RESET ${windowHeader(window)}`;
}

function columnsFor(rows: readonly TableRow[]): Column[] {
  const columns: Column[] = [
    {
      header: "ACCOUNT",
      usage: false,
      // The account takes its status colour, so the active one stands out at a glance.
      cell: (r) => {
        const style = statusStyle(r.status);
        return { text: r.account, style: style === "plain" ? "strong" : style };
      },
    },
    { header: "ORGANIZATION", usage: false, cell: (r) => ({ text: r.org ?? "", style: "dim" }) },
    { header: "PLAN", usage: false, cell: (r) => ({ text: r.plan ?? "", style: "plain" }) },
  ];
  for (const name of windowNames(rows)) {
    columns.push(
      {
        header: windowHeader(name),
        usage: true,
        cell: (r) => {
          const w = windowOf(r, name);
          return w
            ? { text: `${w.usedPercent}%`, style: w.overThreshold ? "warn" : "plain" }
            : { text: NONE, style: "dim" };
        },
      },
      {
        header: resetHeader(name),
        usage: true,
        cell: (r) => ({ text: windowOf(r, name)?.resetsIn ?? NONE, style: "dim" }),
      }
    );
  }
  if (columns.every((c) => !c.usage) && rows.some((r) => r.usageNote)) {
    // No row has a window: the notes get a column of their own.
    columns.push({ header: "USAGE", usage: true, cell: () => ({ text: "", style: "dim" }) });
  }
  columns.push(
    { header: "NAME", usage: false, cell: (r) => ({ text: r.name ?? "", style: "dim" }) },
    {
      header: "STATUS",
      usage: false,
      cell: (r) => ({ text: r.status ?? "", style: statusStyle(r.status) }),
    }
  );
  return columns;
}

const GAP = "  ";

/** The table as segments per line: the header first, then one line per row. */
export function accountTable(rows: readonly TableRow[]): TableSegment[][] {
  const all = columnsFor(rows);
  const noted = (r: TableRow) => r.windows.length === 0 && r.usageNote !== undefined;
  const filled = (c: Column) =>
    rows.some((r) => {
      if (c.usage && noted(r)) return true;
      const text = c.cell(r).text;
      return text !== "" && text !== NONE;
    });
  const columns = all.filter(filled);
  const widths = columns.map((c) =>
    Math.max(c.header.length, ...rows.map((r) => (c.usage && noted(r) ? 0 : c.cell(r).text.length)))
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

  type Cell = { text: string; style: CellStyle; width: number; column?: string };
  const line = (cells: Cell[]): TableSegment[] => {
    let end = cells.length - 1;
    while (end >= 0 && cells[end]?.text === "") end--;
    const out: TableSegment[] = [];
    cells.slice(0, end + 1).forEach((cell, j) => {
      if (j > 0) out.push({ text: GAP, style: "plain" });
      out.push({
        text: j === end ? cell.text : cell.text.padEnd(cell.width),
        style: cell.style,
        ...(cell.column ? { column: cell.column } : {}),
      });
    });
    return out;
  };

  const header = line(
    columns.map((c, i) => ({
      text: c.header,
      style: "dim",
      width: widths[i] ?? 0,
      column: c.header,
    }))
  );
  const body = rows.map((r) => {
    const cells: Cell[] = [];
    columns.forEach((c, i) => {
      if (c.usage && noted(r)) {
        if (i === usageAt[0])
          cells.push({ text: r.usageNote ?? "", style: "dim", width: spanWidth });
        return;
      }
      cells.push({ ...c.cell(r), width: widths[i] ?? 0, column: c.header });
    });
    return line(cells);
  });
  return [header, ...body];
}

/** A line's plain text. */
export function segmentsText(segments: readonly TableSegment[]): string {
  return segments.map((s) => s.text).join("");
}
