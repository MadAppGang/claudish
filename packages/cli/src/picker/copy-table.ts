/**
 * The account selector's list as a Markdown table, built from the rows' data
 * rather than from the drawn screen: every cell whole, no `…`, no colour, the
 * columns the table drew and no others.
 */

/** A run of a row's text; the fields of `RowSegment` this module reads. */
export interface CopySegment {
  text: string;
  /** The table column the run belongs to; absent on a gap and on a usage note. */
  column?: string;
  /** A badge (`badge-ok`, `badge-warn`) copies as its text in parentheses. */
  tone?: string;
}

const copyText = (s: CopySegment): string =>
  s.tone?.startsWith("badge-") ? `(${s.text.trim()})` : s.text;

/**
 * One line's cells in the header's column order, padding trimmed. The runs of
 * one column join into one cell (`16% (4h 34m)`). A run with
 * no column that is not blank (the usage note spanning the usage columns) goes
 * into the column after the previous cell; a column the line has no run for is
 * an empty cell.
 */
export function tableCells(header: readonly CopySegment[], line: readonly CopySegment[]): string[] {
  const columns = header.flatMap((s) => (s.column ? [s.column] : []));
  const cells = columns.map(() => "");
  let next = 0;
  for (const s of line) {
    if (s.column !== undefined) {
      const at = columns.indexOf(s.column);
      if (at < 0) continue;
      cells[at] = (cells[at] ?? "") + copyText(s);
      next = at + 1;
    } else if (s.text.trim() !== "" && next < cells.length) {
      cells[next] = s.text;
      next += 1;
    }
  }
  return cells.map((cell) => cell.trim());
}

const escapeCell = (cell: string): string => cell.replace(/\\/g, "\\\\").replace(/\|/g, "\\|");

/** A GitHub-flavoured Markdown table: the header, the rule, one line per row. */
export function markdownTable(
  header: readonly string[],
  rows: readonly (readonly string[])[]
): string {
  const line = (cells: readonly string[]) =>
    `|${header.map((_, i) => ` ${escapeCell(cells[i] ?? "")} `).join("|")}|`;
  return [line(header), `|${header.map(() => " --- ").join("|")}|`, ...rows.map(line)].join("\n");
}
