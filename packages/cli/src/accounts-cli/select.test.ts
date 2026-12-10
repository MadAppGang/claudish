/**
 * What the account selector shows for a verb: pure, with no renderer.
 */
import { describe, expect, test } from "bun:test";
import type { AllowanceView } from "../allowance-panel/view.js";
import type { AccountRow, LiveRefresh } from "./backend.js";
import { resolveProvider } from "./capabilities.js";
import {
  accountPickerFor,
  autoSwitchSourceFor,
  autoSwitchTitle,
  pickerRowsFor,
  providerRowsFor,
} from "./select.js";

const claude = resolveProvider("claude");
if (!claude) throw new Error("the claude row is missing from the table");

const ROWS: AccountRow[] = [
  {
    id: "a1",
    label: "work",
    email: "w@example.com",
    orgName: "Passflow",
    plan: "Claude Max",
    table: {
      account: "w@example.com",
      org: "Passflow",
      plan: "Claude Max",
      windows: [
        { name: "session", usedPercent: 40, resetsIn: "2h 10m" },
        { name: "week", usedPercent: 61, resetsIn: "4d 3h" },
      ],
      name: "work",
    },
    enabled: true,
  },
  {
    id: "a2",
    label: "side",
    table: { account: "side", windows: [], usageNote: "usage not available", status: "active" },
    notSwitchable: "already active",
    problem: "Log in again: claudish login claude side",
    enabled: true,
  },
  {
    id: "a3",
    label: "old",
    table: { account: "old", windows: [], status: "disabled" },
    enabled: false,
  },
];

const textOf = (segments: readonly { text: string }[] | undefined) =>
  (segments ?? []).map((s) => s.text).join("");

describe("accountPickerFor", () => {
  test("the same table as claudish usage: one header, then aligned rows", () => {
    const table = accountPickerFor("login", ROWS);
    expect(textOf(table.header)).toBe(
      "ACCOUNT        ORGANIZATION  PLAN        5H USED       7D USED      NAME  STATUS"
    );
    expect(table.rows.map((row) => textOf(row.segments))).toEqual([
      "w@example.com  Passflow      Claude Max  40% (2h 10m)  61% (4d 3h)  work",
      "side                                     usage not available              active",
      "old                                      -             -                  disabled",
    ]);
    expect(table.header.every((s) => s.dim || s.text.trim() === "")).toBe(true);
  });

  test("switch dims a row it cannot take, and a disabled one", () => {
    const rows = pickerRowsFor("switch", ROWS);
    expect(rows.map((r) => r.disabledReason)).toEqual([undefined, "already active", "disabled"]);
    expect(rows[0]).toMatchObject({ id: "a1", label: "work" });
  });

  test("what the user must do shows under the list for the focused row", () => {
    expect(pickerRowsFor("login", ROWS)[1]?.detail).toBe(
      "Log in again: claudish login claude side"
    );
  });

  test("no row uses internal words", () => {
    for (const row of pickerRowsFor("login", ROWS)) {
      expect(textOf(row.segments)).not.toMatch(/held by|holder|owner|↻|●/);
    }
  });

  test("login, remove, usage and stats take every row", () => {
    for (const verb of ["login", "remove", "usage", "stats"] as const) {
      expect(pickerRowsFor(verb, ROWS).every((r) => r.disabledReason === undefined)).toBe(true);
    }
  });
});

describe("providerRowsFor", () => {
  test("one row per provider, its key and name", () => {
    const rows = providerRowsFor([claude]);
    expect(rows).toEqual([{ id: "claude", label: "claude", columns: ["claude", "Claude"] }]);
  });
});

test("the selector keeps the STATUS colours: active ok, log in again warn", () => {
  const rows: AccountRow[] = [
    {
      id: "aaaaaaaaaaaa",
      label: "work",
      enabled: true,
      table: { account: "a@example.com", windows: [], status: "active" },
    },
    {
      id: "bbbbbbbbbbbb",
      label: "side",
      enabled: true,
      table: { account: "b@example.com", windows: [], status: "log in again" },
    },
  ] as AccountRow[];
  const picker = accountPickerFor("login", rows);
  const toneOf = (i: number, text: string) =>
    picker.rows[i]?.segments?.find((s) => s.text.trim() === text)?.tone;
  expect(toneOf(0, "active")).toBe("ok");
  expect(toneOf(1, "log in again")).toBe("warn");
  expect(picker.rows[0]?.segments?.find((s) => s.text.trim() === "a@example.com")?.column).toBe(
    "ACCOUNT"
  );
});

test("the auto-switch screen has a title of its own, never the selector's `switch <provider>`", () => {
  expect(autoSwitchTitle("claude")).toBe("autoswitch claude");
  expect(autoSwitchTitle("claude")).not.toBe("switch claude");
});

test("the auto-switch screen's source passes on the step the live view's refresh is at", () => {
  const base = {
    intervalMs: 60_000,
    refresh: async () => ({ kind: "failed" as const, reason: "x" }),
    settle: async () => {},
    switching: () => false,
    drain: () => [],
  };
  let step: string | null = "Reading usage · 3 of 8 accounts";
  expect(autoSwitchSourceFor({ ...base, progress: () => step }).progress()).toBe(
    "Reading usage · 3 of 8 accounts"
  );
  step = null;
  expect(autoSwitchSourceFor({ ...base, progress: () => step }).progress()).toBeNull();
  // A live view that does not say: unknown, never a made-up step.
  expect(autoSwitchSourceFor(base).progress()).toBeNull();
});

test("a failed panel refresh keeps the last forecast and says why it was not redrawn", async () => {
  const rows = [
    { id: "aaaaaaaaaaaa", label: "work", enabled: true, table: { account: "work", windows: [] } },
  ] as AccountRow[];
  const view = { accounts: [{ number: 1 }] } as unknown as AllowanceView;
  const answers: LiveRefresh[] = [
    {
      kind: "rows",
      rows,
      follow: "on",
      events: [],
      panel: { kind: "view", view, ids: ["aaaaaaaaaaaa"], computedAt: 0 },
    },
    {
      kind: "rows",
      rows,
      follow: "on",
      events: [],
      panel: { kind: "failed", reason: "the report failed" },
    },
  ];
  const source = autoSwitchSourceFor({
    intervalMs: 60_000,
    refresh: async () => answers.shift()!,
    settle: async () => {},
    switching: () => false,
    drain: () => [],
  });
  const first = await source.refresh();
  const second = await source.refresh();
  if (first.kind !== "frame" || second.kind !== "frame") throw new Error("expected frames");
  expect(second.frame.view).not.toBeNull();
  expect(second.frame.panelFailure).toBe("the report failed");
  expect(second.frame.accounts.map((a) => a.id)).toEqual(["aaaaaaaaaaaa"]);
});
