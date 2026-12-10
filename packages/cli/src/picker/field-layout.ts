/**
 * Which of a table's optional fields are columns and which go to the field block under it: one
 * list of fields, one pure layout. The account selector and the auto-switch screen both describe
 * their optional fields as a {@link FieldSpec} list and draw the columns and the block from
 * {@link layoutFields}; adding a field is one more entry in a list.
 *
 * A field's width is measured from the real values: its heading or its widest value (or its
 * `blank` where a row has none), whichever is wider, plus the gap before the next column. While
 * the table would be wider than it may be, the field with the lowest `dropOrder` goes first.
 */

import { displayWidth } from "../tui/viz/text.js";

/** The run between two columns of a table. */
export const FIELD_GAP = 2;

/** A column heading as a field label: `ORGANIZATION` reads `Organization`. */
export function columnLabel(column: string): string {
  return column.charAt(0).toUpperCase() + column.slice(1).toLowerCase();
}

/** One optional field of a table, about each row `R`. */
export interface FieldSpec<R> {
  /** The column's heading; its label in the block is `columnLabel(key)`. */
  key: string;
  /** The label in the field block: `columnLabel(key)`. */
  label: string;
  /** The row's value; `""` when it has none. */
  value(row: R): string;
  /** Drawn dim, as a secondary value. */
  dim: boolean;
  /** Drawn (dim) in the column where a row has no value; the block leaves an empty value out. */
  blank?: string;
  /** When the table is too wide, the lowest goes first. */
  dropOrder: number;
}

/** A field, its label read from its heading. */
export function field<R>(
  key: string,
  value: (row: R) => string,
  o: { dropOrder: number; dim?: boolean; blank?: string }
): FieldSpec<R> {
  return {
    key,
    label: columnLabel(key),
    value,
    dim: o.dim ?? false,
    dropOrder: o.dropOrder,
    ...(o.blank === undefined ? {} : { blank: o.blank }),
  };
}

/** The cells a field takes as a column of `rows`, gap included; 0 when no row has a value. */
export function fieldWidth<R>(f: FieldSpec<R>, rows: readonly R[]): number {
  const values = rows.map((r) => f.value(r).trim());
  if (values.every((v) => v === "")) return 0;
  const widest = Math.max(
    displayWidth(f.key),
    ...values.map((v) => displayWidth(v === "" ? (f.blank ?? "") : v))
  );
  return widest + FIELD_GAP;
}

/**
 * The fields as columns of a table `baseWidth` cells wide without them, within `maxWidth`: all
 * that fit, the lowest `dropOrder` dropped first until the table fits. `columns` and `below` keep
 * the list's order; a field no row has a value for is never a column, and goes below (where its
 * empty value shows nothing). A table too wide even with every field dropped keeps none.
 */
export function layoutFields<R>(
  fields: readonly FieldSpec<R>[],
  rows: readonly R[],
  baseWidth: number,
  maxWidth: number
): { columns: FieldSpec<R>[]; below: FieldSpec<R>[] } {
  const widths = new Map(fields.map((f) => [f, fieldWidth(f, rows)] as const));
  const kept = new Set(fields.filter((f) => (widths.get(f) ?? 0) > 0));
  const total = () => baseWidth + [...kept].reduce((n, f) => n + (widths.get(f) ?? 0), 0);
  // Lowest dropOrder first; among equals, the later in the list first.
  const dropFirst = [...kept].sort(
    (a, b) => a.dropOrder - b.dropOrder || fields.indexOf(b) - fields.indexOf(a)
  );
  for (const f of dropFirst) {
    if (total() <= maxWidth) break;
    kept.delete(f);
  }
  return {
    columns: fields.filter((f) => kept.has(f)),
    below: fields.filter((f) => !kept.has(f)),
  };
}
