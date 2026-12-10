/** @jsxImportSource @opentui/react */
/**
 * The auto-switch screen's ACCOUNT table fits like the account selector's table: every field of
 * its list (AUTO_SWITCH_FIELDS) is a column after the name and state where it fits, and the field
 * block under the table lists the rest; too wide, the lowest dropOrder goes first. One layout for
 * both screens: layoutFields.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, eightAccountView } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchFrameResult } from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen, AUTO_SWITCH_FIELDS } = await import("./AutoSwitchScreen.js");
const { SELECTOR_FIELDS } = await import("./AccountPicker.js");
const { field, layoutFields } = await import("./field-layout.js");
const { leftNowLines } = await import("../allowance-panel/forecast.js");
const { lineCells } = await import("../allowance-panel/lines.js");
const { ALLOWANCE_DARK } = await import("../allowance-panel/colors.js");
const { DIALOG_FRAME_COLUMNS, LIST_GUTTER, dialogCap } = await import("./chrome.js");
afterAll(() => setKeychainTestDeps(null));

const view = eightAccountView();
const accounts = view.accounts.map((_, i) => ({
  id: `acct${i + 1}`,
  label: `acct${i + 1}@example.invalid`,
  // the third account has no alias of its own
  ...(i === 2 ? {} : { alias: `alias${i + 1}` }),
  email: `acct${i + 1}@example.invalid`,
  orgName: "Passflow Engineering and Research Team",
  plan: "Max 20x",
}));
const result: AutoSwitchFrameResult = {
  kind: "frame",
  frame: { view, accounts, follow: "on" },
};

async function screenAt(
  width: number,
  height = 90,
  tableFields?: Parameters<typeof AutoSwitchScreen>[0]["tableFields"]
): Promise<string[]> {
  const live = {
    intervalMs: 60_000,
    refresh: async () => result,
    settle: async () => {},
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      {...(tableFields ? { tableFields } : {})}
      onDone={() => {}}
    />,
    { width, height }
  );
  try {
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await ui.renderOnce();
      });
    }
    return ui.captureCharFrame().split("\n");
  } finally {
    await act(async () => ui.renderer.destroy());
  }
}

const headOf = (rows: string[]) =>
  rows.find((r) => /\bACCOUNT\b/u.test(r) && /\b5H\b/u.test(r)) ?? "";

/** Every row inside the dialog keeps its right border: nothing was drawn past the frame. */
function framed(rows: string[]) {
  const inside = rows.filter((r) => /^\s*│/u.test(r));
  expect(inside.length).toBeGreaterThan(0);
  for (const r of inside) expect(r.trimEnd()).toMatch(/│$/u);
}

/** The order the auto-switch screen drops its account columns in, and each one's field label. */
const ORDER = ["PLAN", "ORGANIZATION", "NAME", "EMAIL"] as const;
const LABEL: Record<(typeof ORDER)[number], string> = {
  PLAN: "Plan",
  ORGANIZATION: "Organization",
  NAME: "Name",
  EMAIL: "Email",
};

/** What one width draws: the account columns dropped, and the field labels in the block. */
async function stageAt(width: number) {
  const rows = await screenAt(width);
  const head = headOf(rows);
  expect(head).not.toBe("");
  const dropped = ORDER.filter((col) => !new RegExp(`\\b${col}\\b`, "u").test(head));
  const labels = rows.flatMap((r) => {
    const m = /│ {3}(Email|Name|Organization|Plan): /u.exec(r);
    return m ? [m[1]!] : [];
  });
  framed(rows);
  return { rows, head, dropped, labels };
}

test("at 280 columns every field is a column after the name, in the order EMAIL NAME ORGANIZATION PLAN, and no block", async () => {
  const { rows, head, dropped, labels } = await stageAt(280);
  expect(dropped).toEqual([]);
  expect(labels).toEqual([]);
  const at = (word: string) => head.indexOf(word);
  expect(at("ACCOUNT")).toBeLessThan(at("EMAIL"));
  expect(at("EMAIL")).toBeLessThan(at("NAME"));
  expect(at("NAME")).toBeLessThan(at("ORGANIZATION"));
  expect(at("ORGANIZATION")).toBeLessThan(at("PLAN"));
  expect(at("PLAN")).toBeLessThan(at("5H"));
  // The values sit under their headings.
  const first = rows[rows.indexOf(head) + 1] ?? "";
  expect(first.indexOf("acct1@example.invalid", at("EMAIL"))).toBe(at("EMAIL"));
  expect(first.indexOf("alias1")).toBe(at("NAME"));
  expect(first.indexOf("Passflow Engineering and Research Team")).toBe(at("ORGANIZATION"));
  expect(first.indexOf("Max 20x")).toBe(at("PLAN"));
  // No block of fields: only the rule over the notice follows the table.
  const rules = rows.slice(rows.indexOf(head)).filter((r) => /─{20}/u.test(r) && !/╰/u.test(r));
  expect(rules).toHaveLength(1);
});

test("at 120 columns no field is a column and the block lists all four", async () => {
  const { dropped, labels } = await stageAt(120);
  expect(dropped).toEqual([...ORDER]);
  expect(labels).toEqual(["Email", "Name", "Organization", "Plan"]);
});

/**
 * The first terminal width, from 120 up, at which the screen's own layout (layoutFields over its
 * fields, the table's width without them, the panel's width) drops exactly `n` fields. Pure: no
 * render, so the sweep is cheap and each stage is drawn once.
 */
function widthDropping(n: number): number {
  const base = Math.max(...leftNowLines(view, GOLDEN_NOW, ALLOWANCE_DARK).map(lineCells));
  for (let width = 120; width <= 320; width++) {
    const columns = Math.max(1, dialogCap(width) - DIALOG_FRAME_COLUMNS - LIST_GUTTER);
    if (layoutFields(AUTO_SWITCH_FIELDS, accounts, base, columns).below.length === n) return width;
  }
  throw new Error(`no width drops ${n} fields`);
}

test("every stage, dropping 4 to 0 fields, exists at widths in rising order", () => {
  // The layout alone, no render.
  const widths = [4, 3, 2, 1, 0].map(widthDropping);
  expect([...widths].sort((x, y) => x - y)).toEqual(widths);
});

// Drawn once per middle stage, one test each; none and all have their own (280 and 120 columns).
test.each([3, 2, 1])(
  "in between, %i dropped: the first of PLAN, ORGANIZATION, NAME, EMAIL, and the block lists them",
  async (n) => {
    const { dropped, labels } = await stageAt(widthDropping(n));
    // What dropped is the first n of the order...
    expect(dropped).toEqual(ORDER.slice(0, n));
    // ...and exactly those are in the block.
    expect([...labels].sort()).toEqual(dropped.map((col) => LABEL[col]).sort());
  }
);

test("an account with no alias shows a dim – in NAME", async () => {
  const { rows, head } = await stageAt(280);
  const at = head.indexOf("NAME");
  // eight accounts: the first has an alias; give the check the row of an account without one.
  const noAlias = rows.find((r) => r.includes("acct3@example.invalid"));
  expect(noAlias?.slice(at, at + 1)).toBe("–");
});

describe("one layout for both tables", () => {
  const dropFirst = (fs: readonly { key: string; dropOrder: number }[]) =>
    [...fs].sort((x, y) => x.dropOrder - y.dropOrder).map((f) => f.key);

  test("the selector keeps ORGANIZATION then PLAN, dropping PLAN first", () => {
    expect(SELECTOR_FIELDS.map((f) => f.key)).toEqual(["ORGANIZATION", "PLAN"]);
    expect(dropFirst(SELECTOR_FIELDS)).toEqual(["PLAN", "ORGANIZATION"]);
  });

  test("the screen lists EMAIL NAME ORGANIZATION PLAN, dropping PLAN, ORGANIZATION, NAME, EMAIL", () => {
    expect(AUTO_SWITCH_FIELDS.map((f) => f.key)).toEqual(["EMAIL", "NAME", "ORGANIZATION", "PLAN"]);
    expect(dropFirst(AUTO_SWITCH_FIELDS)).toEqual(["PLAN", "ORGANIZATION", "NAME", "EMAIL"]);
    expect(AUTO_SWITCH_FIELDS.map((f) => f.label)).toEqual([
      "Email",
      "Name",
      "Organization",
      "Plan",
    ]);
  });

  test("a field added to the list is a column where it fits, and in the block where it does not", async () => {
    const withRegion = [
      ...AUTO_SWITCH_FIELDS,
      field("REGION", () => "eu-west-1", { dropOrder: -1 }),
    ];
    const wide = await screenAt(320, 90, withRegion);
    const head = headOf(wide);
    expect(head.indexOf("REGION")).toBeGreaterThan(head.indexOf("PLAN"));
    expect(head.indexOf("REGION")).toBeLessThan(head.indexOf("5H"));
    expect(wide.some((r) => r.includes("Region:"))).toBe(false);
    framed(wide);
    // At 190 the four fit and the new field does not: dropped first, it goes to the block alone.
    const tight = await screenAt(190, 90, withRegion);
    expect(headOf(tight)).not.toContain("REGION");
    expect(headOf(tight)).toContain("PLAN");
    expect(tight.some((r) => /Region: +eu-west-1/u.test(r))).toBe(true);
    framed(tight);
  });
});
