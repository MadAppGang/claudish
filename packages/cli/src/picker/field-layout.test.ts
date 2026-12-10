import { describe, expect, test } from "bun:test";
import { FIELD_GAP, columnLabel, field, fieldWidth, layoutFields } from "./field-layout.js";

type Row = { email: string; name?: string; org: string; plan: string };
const rows: Row[] = [
  { email: "a@example.invalid", name: "work", org: "Example Org", plan: "Max" },
  { email: "bb@example.invalid", org: "", plan: "Pro" },
];
// List order is the column order; dropOrder: lowest goes first.
const FIELDS = [
  field<Row>("EMAIL", (r) => r.email, { dropOrder: 3 }),
  field<Row>("NAME", (r) => r.name ?? "", { dropOrder: 2, dim: true, blank: "–" }),
  field<Row>("ORGANIZATION", (r) => r.org, { dropOrder: 1, dim: true }),
  field<Row>("PLAN", (r) => r.plan, { dropOrder: 0 }),
];
const keys = (fs: readonly { key: string }[]) => fs.map((f) => f.key);
// EMAIL 18+2, NAME 4+2, ORGANIZATION 12+2, PLAN 4+2
const ALL = 20 + 6 + 14 + 6;

test("a field is its heading or widest value wide, plus the gap", () => {
  expect(FIELD_GAP).toBe(2);
  expect(FIELDS.map((f) => fieldWidth(f, rows))).toEqual([20, 6, 14, 6]);
  expect(FIELDS.map((f) => f.label)).toEqual(["Email", "Name", "Organization", "Plan"]);
  expect(columnLabel("ORGANIZATION")).toBe("Organization");
});

describe("layoutFields", () => {
  test("all fit: every field a column, in list order, nothing below", () => {
    const out = layoutFields(FIELDS, rows, 50, 50 + ALL);
    expect(keys(out.columns)).toEqual(["EMAIL", "NAME", "ORGANIZATION", "PLAN"]);
    expect(out.below).toEqual([]);
  });

  test("too wide: the lowest dropOrder goes first, one at a time, only until it fits", () => {
    const at = (max: number) => layoutFields(FIELDS, rows, 50, max);
    expect(keys(at(50 + ALL - 1).below)).toEqual(["PLAN"]);
    expect(keys(at(50 + ALL - 6).below)).toEqual(["PLAN"]);
    expect(keys(at(50 + ALL - 7).below)).toEqual(["ORGANIZATION", "PLAN"]);
    expect(keys(at(50 + 20).columns)).toEqual(["EMAIL"]);
    expect(keys(at(50 + 20).below)).toEqual(["NAME", "ORGANIZATION", "PLAN"]);
  });

  test("none fit: everything below, in list order", () => {
    const out = layoutFields(FIELDS, rows, 50, 60);
    expect(out.columns).toEqual([]);
    expect(keys(out.below)).toEqual(["EMAIL", "NAME", "ORGANIZATION", "PLAN"]);
    // A table too wide on its own keeps none either.
    expect(layoutFields(FIELDS, rows, 100, 60).columns).toEqual([]);
  });

  test("a long value widens its field and can push it below", () => {
    const long = [...rows, { email: "c@x", org: "A".repeat(60), plan: "" }];
    expect(fieldWidth(FIELDS[2]!, long)).toBe(62);
    const out = layoutFields(FIELDS, long, 50, 50 + 20 + 6 + 30);
    expect(keys(out.columns)).toEqual(["EMAIL", "NAME"]);
    expect(keys(out.below)).toEqual(["ORGANIZATION", "PLAN"]);
  });

  test("a field no row has a value for is never a column", () => {
    const empty = rows.map((r) => ({ ...r, org: "" }));
    const out = layoutFields(FIELDS, empty, 0, 1_000);
    expect(keys(out.columns)).toEqual(["EMAIL", "NAME", "PLAN"]);
    expect(keys(out.below)).toEqual(["ORGANIZATION"]);
  });

  test("a new field is one more entry: a column when it fits, below when it does not", () => {
    const withRegion = [...FIELDS, field<Row>("REGION", () => "eu-west", { dropOrder: -1 })];
    expect(keys(layoutFields(withRegion, rows, 50, 1_000).columns)).toContain("REGION");
    const tight = layoutFields(withRegion, rows, 50, 50 + ALL);
    expect(keys(tight.below)).toEqual(["REGION"]);
    expect(keys(tight.columns)).toEqual(["EMAIL", "NAME", "ORGANIZATION", "PLAN"]);
  });
});
