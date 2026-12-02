/** @jsxImportSource @opentui/react */
/**
 * `c` copies the account list as a Markdown table, built from the rows' data
 * (never from the drawn screen), through an injected clipboard writer so no
 * test touches the real clipboard.
 */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { AccountPicker, type PickerAccountRow, type RowSegment } from "./AccountPicker.js";
import { markdownTable, tableCells } from "./copy-table.js";

const seg = (text: string, column?: string): RowSegment => ({
  text,
  dim: false,
  ...(column ? { column } : {}),
});

const HEADER: RowSegment[] = [
  seg("ACCOUNT              ", "ACCOUNT"),
  seg("  "),
  seg("ORGANIZATION                ", "ORGANIZATION"),
  seg("  "),
  seg("PLAN  ", "PLAN"),
  seg("  "),
  seg("STATUS", "STATUS"),
];

const ROWS: PickerAccountRow[] = [
  {
    id: "a1",
    label: "work",
    columns: [],
    segments: [
      seg("jack@passflow.cloud  ", "ACCOUNT"),
      seg("  "),
      seg("Passflow | Engineering Team", "ORGANIZATION"),
      seg("  "),
      seg("Max   ", "PLAN"),
      seg("  "),
      seg("active", "STATUS"),
    ],
  },
  {
    id: "a2",
    label: "i@madappgang.com",
    columns: [],
    segments: [
      seg("i@madappgang.com     ", "ACCOUNT"),
      seg("  "),
      seg("                            ", "ORGANIZATION"),
      seg("  "),
      seg("Ultra", "PLAN"),
    ],
  },
];

test("markdownTable escapes pipes and keeps empty cells empty", () => {
  expect(
    markdownTable(
      ["ACCOUNT", "ORGANIZATION"],
      [
        ["a@b.c", "A | B"],
        ["d@e.f", ""],
      ]
    )
  ).toBe(
    ["| ACCOUNT | ORGANIZATION |", "| --- | --- |", "| a@b.c | A \\| B |", "| d@e.f |  |"].join(
      "\n"
    )
  );
});

test("tableCells reads each cell by its column, untrimmed of nothing but padding", () => {
  expect(tableCells(HEADER, HEADER)).toEqual(["ACCOUNT", "ORGANIZATION", "PLAN", "STATUS"]);
  expect(tableCells(HEADER, ROWS[1]?.segments ?? [])).toEqual([
    "i@madappgang.com",
    "",
    "Ultra",
    "",
  ]);
});

test("a note with no column lands in the column after the previous cell", () => {
  const header = [
    seg("ACCOUNT", "ACCOUNT"),
    seg("  "),
    seg("5H", "5H"),
    seg("  "),
    seg("7D", "7D"),
  ];
  const line = [seg("a@b.c  ", "ACCOUNT"), seg("  "), seg("usage not available")];
  expect(tableCells(header, line)).toEqual(["a@b.c", "usage not available", ""]);
});

test("a column the table left out stays out", () => {
  const header = [seg("ACCOUNT", "ACCOUNT"), seg("  "), seg("STATUS", "STATUS")];
  const text = markdownTable(tableCells(header, header), [
    tableCells(header, [seg("a@b.c  ", "ACCOUNT"), seg("  "), seg("active", "STATUS")]),
  ]);
  expect(text).not.toContain("PLAN");
  expect(text.split("\n")[0]).toBe("| ACCOUNT | STATUS |");
});

async function mount(copied: string[], options: { newAccount?: boolean; width?: number } = {}) {
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={HEADER}
      rows={ROWS}
      copy={(text) => {
        copied.push(text);
        return true;
      }}
      {...(options.newAccount ? { newAccount: { validate: () => null } } : {})}
      onDone={() => {}}
    />,
    { width: options.width ?? 120, height: 24 }
  );
  const frame = async () => {
    await act(async () => {
      await setup.renderOnce();
    });
    return setup.captureCharFrame();
  };
  const press = async (key: string) => {
    await act(async () => {
      if (key === "enter") setup.mockInput.pressEnter();
      else if (key === "up") setup.mockInput.pressArrow("up");
      else setup.mockInput.pressKey(key);
      await setup.renderOnce();
    });
  };
  const destroy = async () => {
    await act(async () => {
      setup.renderer.destroy();
    });
  };
  return { setup, frame, press, destroy };
}

test("c copies every row as a Markdown table, untruncated, and says so", async () => {
  const copied: string[] = [];
  // Narrow enough that the drawn rows lose cells; the copy keeps them all.
  const ui = await mount(copied, { width: 50 });
  try {
    expect(await ui.frame()).toContain(" c  copy table ");
    await ui.press("c");
    expect(copied).toEqual([
      [
        "| ACCOUNT | ORGANIZATION | PLAN | STATUS |",
        "| --- | --- | --- | --- |",
        "| jack@passflow.cloud | Passflow \\| Engineering Team | Max | active |",
        "| i@madappgang.com |  | Ultra |  |",
      ].join("\n"),
    ]);
    expect(await ui.frame()).toContain("Copied 2 accounts as a Markdown table.");
    await ui.press("up");
    expect(await ui.frame()).not.toContain("Copied 2 accounts");
  } finally {
    await ui.destroy();
  }
});

test("a terminal that refuses the copy is told so", async () => {
  const setup = await testRender(
    <AccountPicker
      title="switch claude"
      header={HEADER}
      rows={ROWS}
      copy={() => false}
      onDone={() => {}}
    />,
    { width: 120, height: 24 }
  );
  try {
    await act(async () => {
      setup.mockInput.pressKey("c");
      await setup.renderOnce();
    });
    expect(setup.captureCharFrame()).toContain("Could not copy");
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("c in the new-account name input types a c and copies nothing", async () => {
  const copied: string[] = [];
  const ui = await mount(copied, { newAccount: true });
  try {
    await ui.frame();
    // The cursor starts on the first row; move to "New account…" and open it.
    await act(async () => {
      ui.setup.mockInput.pressArrow("down");
      ui.setup.mockInput.pressArrow("down");
      await ui.setup.renderOnce();
    });
    await ui.press("enter");
    await ui.press("c");
    expect(copied).toEqual([]);
    expect(await ui.frame()).toContain("› c");
  } finally {
    await ui.destroy();
  }
});

test("a mouse drag over a row copies the selected text on release", async () => {
  const copied: string[] = [];
  const ui = await mount(copied);
  try {
    const lines = (await ui.frame()).split("\n");
    const y = lines.findIndex((l) => l.includes("jack@passflow.cloud"));
    const x = lines[y]?.indexOf("jack@passflow.cloud") ?? -1;
    expect(y).toBeGreaterThan(0);
    await act(async () => {
      await ui.setup.mockMouse.drag(x, y, x + "jack@passflow.cloud".length, y);
      await ui.setup.renderOnce();
    });
    expect(copied).toEqual(["jack@passflow.cloud"]);
    expect(await ui.frame()).toContain("Copied the selection.");
  } finally {
    await ui.destroy();
  }
});
