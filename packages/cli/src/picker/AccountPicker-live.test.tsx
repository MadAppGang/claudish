/** @jsxImportSource @opentui/react */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AccountPickerChoice, PickerAccountRow, RowSegment } from "./AccountPicker.js";
import type { LiveFrameResult } from "./live-refresh.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AccountPicker, accountDialogWidth } = await import("./AccountPicker.js");
const { hintsWidth } = await import("./chrome.js");
afterAll(() => setKeychainTestDeps(null));

const H = "aaaaaaaaaaaa";
const T = "bbbbbbbbbbbb";
const N = "cccccccccccc";
const seg = (text: string, column?: string): RowSegment => ({
  text,
  dim: false,
  ...(column ? { column } : {}),
});
const space = seg("  ");
const header = [
  seg("ACCOUNT       ", "ACCOUNT"),
  space,
  seg("5H           ", "5H"),
  space,
  seg("7D       ", "7D"),
  space,
  seg("STATUS", "STATUS"),
];
function row(id: string, label: string, status: string): PickerAccountRow {
  return {
    id,
    label,
    columns: [],
    segments: [
      seg(label.padEnd(14), "ACCOUNT"),
      space,
      seg("34% (2h 10m)", "5H"),
      space,
      seg("80% (4d)", "7D"),
      space,
      seg(status, "STATUS"),
    ],
  };
}
const initialRows = [
  { id: H, label: "old-active", columns: ["old-active"] },
  { id: T, label: "old-next", columns: ["old-next"] },
];
const EVENT = "Switched to side. Work reached its 60% switch-at.";
const UPDATED: LiveFrameResult = {
  kind: "frame",
  frame: {
    header,
    rows: [row(T, "side", "active"), row(N, "spare", "next")],
    follow: "on",
    event: EVENT,
  },
};

async function mount(follow: "on" | "off" = "off") {
  const choices: AccountPickerChoice[] = [];
  const copies: string[] = [];
  let reads = 0;
  let deliver!: (result: LiveFrameResult) => void;
  const pending = new Promise<LiveFrameResult>((resolve) => {
    deliver = resolve;
  });
  const live = {
    intervalMs: 60_000,
    refresh: () => {
      reads++;
      return pending;
    },
  };
  const ui = await testRender(
    <AccountPicker
      title="switch claude"
      header={[seg("ACCOUNT", "ACCOUNT")]}
      rows={initialRows}
      live={live}
      follow={follow}
      copy={(text) => {
        copies.push(text);
        return true;
      }}
      onDone={(choice) => choices.push(choice)}
    />,
    { width: 120, height: 24 }
  );
  const render = async (action?: () => void) => {
    await act(async () => {
      action?.();
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  return {
    choices,
    copies,
    reads: () => reads,
    frame: () => render(),
    publish: (result: LiveFrameResult) => render(() => deliver(result)),
    press: (key: string) =>
      render(() => {
        if (key === "down") ui.mockInput.pressArrow("down");
        else if (key === "enter") ui.mockInput.pressEnter();
        else ui.mockInput.pressKey(key);
      }),
    destroy: async () => {
      await act(async () => {
        ui.renderer.destroy();
      });
    },
  };
}

test("REQ-2/REQ-3/REQ-4/REQ-5: new rows, status and notice render as numbers; copy keeps every column", async () => {
  const ui = await mount();
  try {
    expect(await ui.frame()).toContain("old-active");
    await ui.publish(UPDATED);
    const screen = await ui.frame();
    expect(screen).not.toContain("old-active");
    expect(screen).not.toContain("USAGE");
    expect(screen).toContain("34% (2h 10m)");
    expect(screen).toMatch(/\bside\b[^\n]*\bactive\b/);
    expect(screen).toMatch(/\bspare\b[^\n]*\bnext\b/);
    expect(screen).toContain(" · auto-switch on");
    expect(screen).toContain(EVENT);

    await ui.press("c");
    expect(ui.choices).toEqual([]);
    expect(ui.copies).toHaveLength(1);
    const copy = ui.copies[0] ?? "";
    expect(copy.split("\n")[0]).toBe("| ACCOUNT | 5H | 7D | STATUS |");
    expect(copy).toContain("| side | 34% (2h 10m) | 80% (4d) | active |");
    expect(copy).not.toMatch(/[█▀▄┃]/);
  } finally {
    await ui.destroy();
  }
});

test("REQ-1/REQ-6: a failed refresh leaves the previous rows visible and explains the failure", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.publish({ kind: "failed", reason: "rate limited" });
    const screen = await ui.frame();
    expect(screen).toContain("old-active");
    expect(screen).toContain("Usage not refreshed: rate limited");
  } finally {
    await ui.destroy();
  }
});

for (const setting of ["on", "off"] as const) {
  test(`REQ-3: f opens the auto-switch screen from ${setting} while the usage read is pending`, async () => {
    const ui = await mount(setting);
    try {
      const screen = await ui.frame();
      expect(screen).toContain(setting === "on" ? " · auto-switch on" : " · auto-switch off");
      expect(screen).toContain("auto-switch");
      expect(screen).not.toContain("auto on");
      expect(screen).not.toContain("auto off");
      expect(ui.reads()).toBe(1);
      await ui.press("f");
      expect(ui.choices).toEqual([{ kind: "auto" }]);
    } finally {
      await ui.destroy();
    }
  });
}

test("REQ-5: Enter chooses an account from a live frame, not the initial rows", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.publish(UPDATED);
    await ui.press("down");
    await ui.press("enter");
    expect(ui.choices).toEqual([{ kind: "row", id: N }]);
  } finally {
    await ui.destroy();
  }
});

test("REQ-7: m is not a key of the selector and maximum is not offered", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.publish(UPDATED);
    const screen = await ui.press("m");
    expect(ui.choices).toEqual([]);
    expect(screen).not.toContain("maximum");
  } finally {
    await ui.destroy();
  }
});

test("the dialog is as wide as its hint row while the terminal has room, so no hint is cut", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    const screen = await ui.frame();
    // Short rows: before the hints counted, the box was narrower than its hint row.
    expect(screen).toMatch(/f\s+auto-switch\s+c\s+copy table\s+esc\s+cancel/);
  } finally {
    await ui.destroy();
  }
});

test("accountDialogWidth takes the hint row's cells, capped by the terminal", () => {
  const hints = [
    { key: "↑↓", label: "move" },
    { key: "⏎", label: "choose" },
    { key: "a", label: "add" },
    { key: "d", label: "remove" },
    { key: "f", label: "auto-switch" },
    { key: "esc", label: "cancel" },
  ];
  const cells = hintsWidth(hints);
  expect(accountDialogWidth(140, [40], "switch claude", "2 accounts", cells)).toBe(cells + 4);
  // A terminal too narrow for the hints caps the dialog (under 60 columns it takes them all), and the row is cut.
  expect(accountDialogWidth(50, [40], "switch claude", "2 accounts", cells)).toBe(50);
});
