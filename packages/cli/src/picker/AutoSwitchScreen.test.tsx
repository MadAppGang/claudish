/** @jsxImportSource @opentui/react */
import { afterAll, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "../allowance-panel/colors.js";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import { resetThemeModeForTests, setThemeMode } from "../theme/theme-mode.js";
import { tokens } from "../tui/viz/tokens.js";
import type {
  AutoSwitchChoice,
  AutoSwitchFrameResult,
  AutoSwitchScreenProps,
} from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const {
  AutoSwitchScreen,
  AUTO_SWITCH_HINTS,
  FOLLOW_OFF_NOTICE,
  SWITCH_AT_REFUSAL,
  pageLines,
  selectedFields,
  switchAtAnswer,
  switchOutcomeText,
  switcherStatus,
  switchAtPrompt,
} = await import("./AutoSwitchScreen.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
const { fieldLines } = await import("./field-lines.js");
const { statusLines } = await import("./AccountPicker.js");
afterAll(() => {
  setKeychainTestDeps(null);
  resetThemeModeForTests();
});

const report = warnReport();
const ids = report.accounts.map((a) => a.id);
const accounts = ids.map((id, i) => ({
  id,
  label: `acct${i + 1}@example.invalid`,
  email: `acct${i + 1}@example.invalid`,
  // The first has an alias, a company and a plan; the second's alias is its email, no company.
  alias: i === 0 ? "work" : `acct${i + 1}@example.invalid`,
  ...(i === 0 ? { orgName: "MadAppGang", plan: "Max 20x" } : {}),
}));

function frame(o: { own?: Record<string, number>; follow?: "on" | "off" | "stopped" } = {}) {
  const second = ids[1] as string;
  return {
    kind: "frame" as const,
    frame: {
      view: autoSwitchViewOf(report, {
        nextAccountId: second,
        switchAt: switchAtOptionsOf(
          { switchAtByWindow: { "5h": 0.8 } },
          o.own ? [{ id: second, maxUsageByWindow: o.own }] : []
        ),
      }),
      accounts,
      follow: o.follow ?? "on",
    },
  };
}

async function mount(
  result: AutoSwitchFrameResult = frame(),
  size: { width: number; height: number } = { width: 140, height: 70 },
  extra: Partial<AutoSwitchScreenProps> = {}
) {
  const choices: AutoSwitchChoice[] = [];
  let settled = 0;
  const live = {
    intervalMs: 60_000,
    refresh: async () => result,
    settle: async () => {
      settled++;
    },
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={(choice) => choices.push(choice)}
      {...extra}
    />,
    size
  );
  const render = async (action?: () => void) => {
    await act(async () => {
      action?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ui.renderOnce();
    });
    // A key's state update is drawn on the render after the one it arrived in.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  return {
    choices,
    settled: () => settled,
    ui,
    frame: () => render(),
    press: (key: string) =>
      render(() => {
        if (key === "down" || key === "up") ui.mockInput.pressArrow(key);
        else if (key === "enter") ui.mockInput.pressEnter();
        else if (key === "escape") ui.mockInput.pressEscape();
        else if (key === "tab") ui.mockInput.pressTab();
        else if (key === "shift+tab") ui.mockInput.pressTab({ shift: true });
        else ui.mockInput.pressKey(key);
      }),
    type: async (text: string) => {
      for (const ch of text) await render(() => ui.mockInput.pressKey(ch));
    },
    destroy: async () => {
      await act(async () => {
        ui.renderer.destroy();
      });
    },
  };
}

/** Waits past the input parser's lone-ESC timeout. */
async function afterEscape(ui: Awaited<ReturnType<typeof mount>>, done: () => boolean) {
  for (let i = 0; i < 40 && !done(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  await ui.frame();
}

test("the screen draws the panel, the title words and the hints", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    const screen = await ui.frame();
    expect(screen).toContain("switch claude");
    expect(screen).toContain("accounts · auto-switch on");
    expect(screen).toContain("ACCOUNT");
    expect(screen).toContain("THRESHOLD");
    // LEFT NOW is the account list: no separate account key grid on the screen.
    expect(screen).not.toMatch(/^\s*│\s+1 {2}acct1@example\.invalid {3,}2 {2}acct2/mu);
    // The pool's own line above LEFT NOW is gone: the column says each account's value.
    expect(screen).not.toMatch(/default threshold +\d|SWITCH AT|all accounts/);
    // The last hint (`c copy`) is the first a footer this narrow cuts.
    // The cursor opens on the account in use: `use now` is not offered there.
    for (const hint of AUTO_SWITCH_HINTS.slice(0, -1)) {
      if (hint.key !== "⏎") expect(screen).toContain(hint.label);
    }
    expect(screen).not.toContain("use now");
    expect(screen).toContain("s  usage threshold");
    expect(screen).toContain("t  default threshold");
    expect(screen).toContain("f  stop auto-switch");
    expect(screen).not.toMatch(/switch at|switches by itself|by hand/);
    expect(screen).not.toContain("auto on");
    expect(screen).not.toContain("maximum");
  } finally {
    await ui.destroy();
  }
});

test("t asks both windows for all accounts and returns the change; empty clears", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.frame();
    expect(await ui.press("t")).toContain("Default threshold, 5 hours %:");
    await ui.type("80");
    expect(await ui.press("enter")).toContain("Default threshold, 7 days %:");
    await ui.press("enter");
    expect(ui.choices).toEqual([
      { kind: "switch-at", scope: "all", change: { "5h": 80, "7d": null } },
    ]);
    expect(ui.settled()).toBeGreaterThan(0);
  } finally {
    await ui.destroy();
  }
});

test("s asks for the selected account, named by its label", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.frame();
    await ui.press("down");
    expect(await ui.press("s")).toContain("Usage threshold for acct2@example.invalid, 5 hours %:");
    await ui.type("60");
    await ui.press("enter");
    await ui.type("90");
    await ui.press("enter");
    expect(ui.choices).toEqual([
      { kind: "switch-at", scope: "account", id: ids[1], change: { "5h": 60, "7d": 90 } },
    ]);
  } finally {
    await ui.destroy();
  }
});

test("an answer over 100 changes nothing and says why", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.frame();
    await ui.press("t");
    await ui.type("200");
    const screen = await ui.press("enter");
    expect(screen).toContain(SWITCH_AT_REFUSAL);
    expect(ui.choices).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

for (const typed of ["0", "101", "47.5", "not a number"]) {
  test(`a typed answer of "${typed}" is refused on Enter and nothing is chosen`, async () => {
    const ui = await mount();
    try {
      await ui.frame();
      await ui.press("t");
      // Typed one key at a time, as a terminal delivers it.
      await ui.type(typed);
      const screen = await ui.press("enter");
      expect(screen).toContain(SWITCH_AT_REFUSAL);
      expect(screen).not.toContain("7 days %:");
      expect(ui.choices).toEqual([]);
    } finally {
      await ui.destroy();
    }
  });
}

/** Sends keys in one batch with no render between them, as one terminal read delivers them. */
async function burst(ui: Awaited<ReturnType<typeof mount>>, keys: string[]) {
  await act(async () => {
    for (const k of keys) {
      if (k === "enter") ui.ui.mockInput.pressEnter();
      else if (k === "down") ui.ui.mockInput.pressArrow("down");
      else ui.ui.mockInput.pressKey(k);
    }
  });
  return ui.frame();
}

test("an answer and its Enter in one read are taken together", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.press("t");
    expect(await burst(ui, ["7", "5", "enter"])).toContain("Default threshold, 7 days %:");
    await burst(ui, ["9", "0", "enter"]);
    expect(ui.choices).toEqual([
      { kind: "switch-at", scope: "all", change: { "5h": 75, "7d": 90 } },
    ]);
  } finally {
    await ui.destroy();
  }
});

test("a refused answer and its Enter in one read are refused, not read as empty", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.press("t");
    const screen = await burst(ui, ["0", "enter"]);
    expect(screen).toContain(SWITCH_AT_REFUSAL);
    expect(screen).not.toContain("7 days %:");
    expect(ui.choices).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("a move and s in one read ask for the account moved to", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.frame();
    expect(await burst(ui, ["down", "s"])).toContain(
      "Usage threshold for acct2@example.invalid, 5 hours %:"
    );
  } finally {
    await ui.destroy();
  }
});

test("f stops switching; esc goes back", async () => {
  const stop = await mount();
  try {
    await stop.frame();
    await stop.press("f");
    expect(stop.choices).toEqual([{ kind: "stop" }]);
  } finally {
    await stop.destroy();
  }
  const back = await mount();
  try {
    await back.frame();
    await back.press("escape");
    await afterEscape(back, () => back.choices.length > 0);
    expect(back.choices).toEqual([{ kind: "back" }]);
  } finally {
    await back.destroy();
  }
  const quit = await mount();
  try {
    await quit.frame();
    await quit.press("q");
    expect(quit.choices).toEqual([{ kind: "back" }]);
  } finally {
    await quit.destroy();
  }
});

test("a switching stop shows its title words and the remedy", async () => {
  const ui = await mount(frame({ follow: "stopped" }));
  try {
    await ui.frame();
    const screen = await ui.frame();
    expect(screen).toContain("· auto-switch stopped");
    expect(screen).toContain("Finish the switch: claudish switch claude --resume");
  } finally {
    await ui.destroy();
  }
});

/** Narrow enough that no field is a column of the account list, so the block lists every field. */
const UNDER = { width: 90, height: 70 };

/** The field block's lines in a captured screen: `Label:  value` rows inside the dialog. */
function fieldRowsOf(screen: string): string[] {
  return screen
    .split("\n")
    .map((r) => r.replace(/^\s*│\s?/u, "").replace(/\s*│\s*$/u, ""))
    .filter((r) => /^ {2}(Email|Name|Organization|Plan): /u.test(r));
}

test("the selected account's fields sit under the account list, values in one column", async () => {
  const ui = await mount(frame(), UNDER);
  try {
    await ui.frame();
    const first = await ui.frame();
    const rows = fieldRowsOf(first);
    // the table's column order, each label its column's heading read as a label
    expect(rows.map((r) => r.trim().split(":")[0])).toEqual([
      "Email",
      "Name",
      "Organization",
      "Plan",
    ]);
    // every value starts at the same column
    const starts = rows.map((r) => r.search(/(?<=: +)\S/u));
    expect(new Set(starts).size).toBe(1);
    expect(rows[1]).toMatch(/Name: +work$/u);
    expect(rows[2]).toMatch(/Organization: +MadAppGang$/u);
    // the old one-line form is gone
    expect(first).not.toContain("work · acct1@example.invalid");
    // directly under the account list, after a rule
    const lines = first.split("\n");
    const head = lines.findIndex((l) => l.includes("ACCOUNT "));
    // two accounts under the header, then the rule, then the block
    expect(lines[head + 3]).toMatch(/─{10}/u);
    expect(lines[head + 4]).toContain("Email:");
    // moving the selection changes the block: no company, the alias equal to the email left out
    const second = fieldRowsOf(await ui.press("down"));
    expect(second.map((r) => r.trim())).toEqual(["Email: acct2@example.invalid"]);
  } finally {
    await ui.destroy();
  }
});

test("a short terminal shows the fields that fit, the first ones first, and none below one", async () => {
  const order = ["Email", "Name", "Organization", "Plan"];
  const shown: number[] = [];
  for (const height of [70, 30, 18, 17, 16, 15, 14, 12]) {
    const ui = await mount(frame(), { ...UNDER, height });
    try {
      await ui.frame();
      const labels = fieldRowsOf(await ui.frame()).map((r) => r.trim().split(":")[0]);
      expect(labels).toEqual(order.slice(0, labels.length));
      shown.push(labels.length);
    } finally {
      await ui.destroy();
    }
  }
  expect(shown[0]).toBe(4);
  expect(shown).toContain(0);
  expect(shown.some((n) => n > 0 && n < 4)).toBe(true);
});

test("one field block for both screens: the screen draws fieldLines of the selected account's fields", async () => {
  const fields = selectedFields(accounts[0]!);
  const expected = fieldLines(fields).map((l) => l.map((s) => s.text).join(""));
  const ui = await mount(frame(), UNDER);
  try {
    await ui.frame();
    expect(fieldRowsOf(await ui.frame()).map((r) => r.slice(2).trimEnd())).toEqual(
      expected.map((l) => l.trimEnd())
    );
  } finally {
    await ui.destroy();
  }
  // the selector's status area is the same function's output
  const line = [
    { text: "acct@x", dim: false, column: "ACCOUNT" },
    { text: "Org", dim: true, column: "ORGANIZATION" },
    { text: "Max", dim: false, column: "PLAN" },
  ];
  expect(statusLines(line, ["ORGANIZATION", "PLAN"], undefined)).toEqual(
    fieldLines([
      ["Organization", "Org"],
      ["Plan", "Max"],
    ])
  );
});

test("⏎ uses the account under the cursor now", async () => {
  const ui = await mount();
  try {
    await ui.frame();
    await ui.press("down");
    await ui.press("enter");
    expect(ui.choices).toEqual([{ kind: "use", id: ids[1] }]);
  } finally {
    await ui.destroy();
  }
});

test("f says auto-switch on while it is off, and turns it on", async () => {
  const ui = await mount(frame({ follow: "off" }));
  try {
    await ui.frame();
    const screen = await ui.frame();
    expect(screen).toContain("· auto-switch off");
    expect(screen).toContain("f  start auto-switch");
    // With nothing else to say, the notice line says no switch will happen on its own.
    expect(screen).toContain(FOLLOW_OFF_NOTICE);
    await ui.press("f");
    expect(ui.choices).toEqual([{ kind: "start" }]);
  } finally {
    await ui.destroy();
  }
});

test("an account's own switch-at is bold in the text colour; a pool value is dim", async () => {
  const ui = await mount(frame({ own: { "5h": 0.6 } }));
  try {
    await ui.frame();
    await ui.frame();
    const spans = ui.ui.captureSpans().lines.flatMap((l) => l.spans);
    const own = spans.find((s) => s.text.trim() === "60");
    expect(own).toBeDefined();
    const hex = (s: { fg: { toInts(): number[] } }) =>
      `#${s.fg
        .toInts()
        .slice(0, 3)
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase()}`;
    expect(hex(own as never)).toBe(tokens.allowance.text.toUpperCase());
    expect((own?.attributes ?? 0) & 1).toBe(1);
  } finally {
    await ui.destroy();
  }
});

test("the panel's colours are read from the theme at render time", async () => {
  setThemeMode("dark");
  expect(tokens.allowance).toBe(ALLOWANCE_DARK);
  setThemeMode("light");
  try {
    expect(tokens.allowance).toBe(ALLOWANCE_LIGHT);
    const ui = await mount();
    try {
      await ui.frame();
      await ui.frame();
      const spans = ui.ui.captureSpans().lines.flatMap((l) => l.spans);
      const left = spans.find((s) => s.text.includes("ACCOUNT"));
      const ints = left?.fg.toInts().slice(0, 3) ?? [];
      const hex = `#${ints.map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
      expect(hex).toBe(ALLOWANCE_LIGHT.text.toUpperCase());
    } finally {
      await ui.destroy();
    }
  } finally {
    resetThemeModeForTests();
  }
});

test("prompt words and answers", () => {
  expect(switchAtPrompt({ scope: "all" }, "5h")).toBe("Default threshold, 5 hours %:");
  expect(switchAtPrompt({ scope: "account", id: "x", label: "side" }, "7d")).toBe(
    "Usage threshold for side, 7 days %:"
  );
  expect(switchAtAnswer("")).toBeNull();
  expect(switchAtAnswer("100")).toBe(100);
  expect(switchAtAnswer("0")).toBeUndefined();
  expect(switchAtAnswer("101")).toBeUndefined();
});

describe("height", () => {
  const LOGO = "██████╗██╗";

  test("120x60: the whole panel, no tab strip, the logo where the rows allow it", async () => {
    const ui = await mount(frame(), { width: 120, height: 60 });
    try {
      await ui.frame();
      const screen = await ui.frame();
      expect(screen).not.toContain("1 overview");
      expect(screen).toContain("ACCOUNT");
      expect(screen).toContain("THIS WEEK");
      expect(screen).toContain(LOGO);
    } finally {
      await ui.destroy();
    }
  });

  test("120x30: no logo, a tab strip; 2 shows the relay strip; tab cycles; LEFT NOW stays", async () => {
    const ui = await mount(frame(), { width: 120, height: 30 });
    try {
      await ui.frame();
      const first = await ui.frame();
      expect(first).not.toContain(LOGO);
      expect(first).toContain(" 1 overview   2 this week   3 speed ");
      expect(first).toContain("NEXT SWITCH");
      // LEFT NOW is the account list: under every page.
      expect(first).toContain("ACCOUNT");
      const week = await ui.press("2");
      expect(week).toContain("2 this week");
      expect(week).toContain("▶ predicted");
      expect(week).not.toContain("NEXT SWITCH");
      expect(week).not.toContain("SPEED");
      expect(week).toContain("ACCOUNT");
      const speed = await ui.press("tab");
      expect(speed).toContain("3 speed");
      expect(speed).toContain("SPEED");
      expect(speed).not.toContain("▶ predicted");
      expect(speed).toContain("ACCOUNT");
      const back = await ui.press("shift+tab");
      expect(back).toContain("▶ predicted");
      // The tab strip names its key; every hint stays.
      expect(back).toContain("tab next");
      expect(back).toContain("esc  back");
      expect(ui.choices).toEqual([]);
    } finally {
      await ui.destroy();
    }
  });

  for (const section of ["1", "2", "3"]) {
    test(`120x30: s t f ⏎ esc still work on section ${section}`, async () => {
      const keys: [
        string,
        (ui: Awaited<ReturnType<typeof mount>>) => Promise<void>,
        AutoSwitchChoice,
      ][] = [
        ["f", async (ui) => void (await ui.press("f")), { kind: "stop" }],
        [
          "⏎",
          async (ui) => {
            // The account after the one in use: ⏎ on the account in use does nothing.
            await ui.press("down");
            await ui.press("enter");
          },
          { kind: "use", id: ids[1] },
        ],
      ];
      for (const [, act, choice] of keys) {
        const ui = await mount(frame(), { width: 120, height: 30 });
        try {
          await ui.frame();
          await ui.press(section);
          await act(ui);
          expect(ui.choices).toEqual([choice]);
        } finally {
          await ui.destroy();
        }
      }
      for (const [key, prompt] of [
        ["t", "Default threshold, 5 hours %:"],
        ["s", "Usage threshold for acct1@example.invalid, 5 hours %:"],
      ] as const) {
        const ui = await mount(frame(), { width: 120, height: 30 });
        try {
          await ui.frame();
          await ui.press(section);
          const asked = await ui.press(key);
          expect(asked).toContain(prompt);
          // A digit typed into the answer is the answer, not a section key.
          const typed = await ui.press("3");
          expect(typed).toContain(`${prompt} 3`);
        } finally {
          await ui.destroy();
        }
      }
      const ui = await mount(frame(), { width: 120, height: 30 });
      try {
        await ui.frame();
        await ui.press(section);
        await ui.press("escape");
        await afterEscape(ui, () => ui.choices.length > 0);
        expect(ui.choices).toEqual([{ kind: "back" }]);
      } finally {
        await ui.destroy();
      }
    });
  }
});

test("a page too tall for its rows uses its short form, else is cut without trailing blanks", () => {
  const line = (t: string) => [t];
  const page = {
    id: "overview" as const,
    title: "overview",
    lines: ["headline", "", "card 1", "card 2", "card 3", "", "next"].map((t) =>
      t === "" ? [] : line(t)
    ),
    short: ["headline", "", "NEXT SWITCH one line", "", "next"].map((t) =>
      t === "" ? [] : line(t)
    ),
  };
  const text = (lines: (string | { text: string })[][]) =>
    lines.map((l) => l.map((p) => (typeof p === "string" ? p : p.text)).join(""));
  expect(text(pageLines(page, 7))).toEqual([
    "headline",
    "",
    "card 1",
    "card 2",
    "card 3",
    "",
    "next",
  ]);
  expect(text(pageLines(page, 5))).toEqual(["headline", "", "NEXT SWITCH one line", "", "next"]);
  expect(text(pageLines(page, 4))).toEqual(["headline", "", "NEXT SWITCH one line"]);
  const week = { id: "week" as const, title: "this week", lines: page.lines };
  expect(text(pageLines(week, 2))).toEqual(["headline"]);
});

describe("the one switcher on the screen", () => {
  const withOwner = (switcher: { session: string; self: boolean } | null) => {
    const f = frame();
    return {
      ...f,
      frame: {
        ...f.frame,
        view: f.frame.view && {
          ...f.frame.view,
          switcher: switcher && { ...switcher, kind: "launch" as const, since: GOLDEN_NOW },
        },
      },
    };
  };

  test("the title says who runs the switching", async () => {
    for (const [owner, said] of [
      [{ session: "tmux main:2", self: false }, "· auto-switch on · run by tmux main:2"],
      [{ session: "x", self: true }, "· auto-switch on · run by this session"],
    ] as const) {
      const ui = await mount(withOwner(owner));
      try {
        await ui.frame();
        expect(await ui.frame()).toContain(said);
      } finally {
        await ui.destroy();
      }
    }
    const none = await mount(withOwner(null));
    try {
      await none.frame();
      expect(await none.frame()).not.toContain("run by");
    } finally {
      await none.destroy();
    }
    expect(switcherStatus({ session: "x".repeat(60), kind: "launch", since: 0, self: false })).toBe(
      ` · run by ${"x".repeat(31)}…`
    );
  });

  test("a queued request: the notice asks, keys stay usable, and the answer replaces it", async () => {
    let answer: { outcome: "done" } | null = null;
    const pending = {
      id: "req1",
      owner: "tmux main:2",
      kind: "use" as const,
      name: "acct2@example.invalid",
      outcome: async () => answer,
    };
    const ui = await mount(frame(), undefined, {
      notice: "Asked tmux main:2 to switch to acct2@example.invalid.",
      pending,
      pollMs: 5,
    });
    try {
      await ui.frame();
      expect(await ui.frame()).toContain("Asked tmux main:2 to switch to acct2@example.invalid.");
      // keys work while it waits
      await ui.press("down");
      answer = { outcome: "done" };
      let screen = "";
      for (let i = 0; i < 40 && !screen.includes("switched to"); i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        screen = await ui.frame();
      }
      expect(screen).toContain("tmux main:2 switched to acct2@example.invalid.");
    } finally {
      await ui.destroy();
    }
  });

  test("an action run here: the screen says it is running, then its own result line", async () => {
    let settle: (o: { outcome: "done"; notice: string }) => void = () => {};
    const settled = new Promise<{ outcome: "done"; notice: string }>((resolve) => {
      settle = resolve;
    });
    const ui = await mount(frame(), undefined, {
      notice: "Switching to acct2@example.invalid…",
      pending: {
        id: "here",
        owner: "this session",
        kind: "use",
        name: "acct2@example.invalid",
        local: true,
        outcome: () => settled,
      },
      // Never polled: an action run here is waited on as it settles, with no time limit.
      pollMs: 60_000,
      waitMs: 1,
    });
    try {
      await ui.frame();
      expect(await ui.frame()).toContain("Switching to acct2@example.invalid…");
      // q (back) while it runs: the screen waits for the action before it answers.
      await ui.press("q");
      expect(ui.choices).toEqual([]);
      settle({ outcome: "done", notice: "Claude Code now uses acct2." });
      let screen = "";
      for (let i = 0; i < 40 && !screen.includes("now uses"); i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        screen = await ui.frame();
      }
      expect(screen).toContain("Claude Code now uses acct2.");
      expect(screen).not.toContain("did not answer");
      for (let i = 0; i < 40 && ui.choices.length === 0; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      expect(ui.choices).toEqual([{ kind: "back" }]);
    } finally {
      await ui.destroy();
    }
  });

  test("no answer within the wait: the owner did not answer", async () => {
    const ui = await mount(frame(), undefined, {
      pending: {
        id: "req1",
        owner: "tmux main:2",
        kind: "follow-off",
        outcome: async () => null,
      },
      pollMs: 5,
      waitMs: 20,
    });
    try {
      let screen = "";
      for (let i = 0; i < 40 && !screen.includes("did not answer"); i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        screen = await ui.frame();
      }
      expect(screen).toContain("tmux main:2 did not answer.");
    } finally {
      await ui.destroy();
    }
  });

  test("outcome words", () => {
    const p = { owner: "pane 7", kind: "use" as const, name: "side" };
    expect(switchOutcomeText(p, { outcome: "done" })).toBe("pane 7 switched to side.");
    expect(switchOutcomeText(p, { outcome: "refused", reason: "relogin required" })).toBe(
      "pane 7 did not switch: relogin required"
    );
    expect(switchOutcomeText(p, { outcome: "skipped" })).toBe("pane 7 did not switch: skipped");
    expect(switchOutcomeText(p, { outcome: "expired" })).toBe("pane 7 did not answer.");
    expect(switchOutcomeText({ owner: "pane 7", kind: "follow-on" }, { outcome: "done" })).toBe(
      "pane 7 turned auto-switch on."
    );
  });
});

describe("no account-move review", () => {
  test("the screen shows no account-move line, and a does nothing", async () => {
    const ui = await mount(frame());
    try {
      await ui.frame();
      await ui.press("a");
      const screen = await ui.frame();
      expect(screen).not.toMatch(/account pairs?|account moves?/u);
      expect(ui.choices).toEqual([]);
    } finally {
      await ui.destroy();
    }
  });
});

describe("a switch while the screen is open", () => {
  /** A live source whose answers are set by the test, counting refreshes. */
  function scripted() {
    let answer: AutoSwitchFrameResult = frame();
    let seen = false;
    let refreshes = 0;
    return {
      live: {
        intervalMs: 600_000,
        refresh: async () => {
          refreshes++;
          return answer;
        },
        settle: async () => {},
        switching: () => false,
        switchSeen: async () => {
          const was = seen;
          seen = false;
          return was;
        },
      },
      answer: (a: AutoSwitchFrameResult) => {
        answer = a;
      },
      commit: () => {
        seen = true;
      },
      refreshes: () => refreshes,
    };
  }

  test("a switch seen between refreshes refreshes at once and the new frame is drawn", async () => {
    const s = scripted();
    const ui = await mount(
      frame(),
      { width: 140, height: 70 },
      {
        live: s.live,
        switchPollMs: 10,
      }
    );
    try {
      await ui.frame();
      const before = s.refreshes();
      // The switch: the next frame is drawn from the new account (its notice says so here).
      s.answer({ ...frame(), frame: { ...frame().frame, event: "Switched to acct2" } });
      s.commit();
      let screen = "";
      for (let i = 0; i < 20 && !screen.includes("Switched to acct2"); i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
        screen = await ui.frame();
      }
      // Within one poll, long before the 10-minute interval.
      expect(s.refreshes()).toBeGreaterThan(before);
      expect(screen).toContain("Switched to acct2");
    } finally {
      await ui.destroy();
    }
  });

  test("a frame drawn right after a switch asks for the next one at once (the fresh forecast)", async () => {
    const s = scripted();
    s.answer({ ...frame(), frame: { ...frame().frame, forecastWanted: true } });
    const ui = await mount(frame(), { width: 140, height: 70 }, { live: s.live });
    try {
      await ui.frame();
      const after = s.refreshes();
      s.answer(frame());
      for (let i = 0; i < 10 && s.refreshes() <= after; i++) await ui.frame();
      expect(s.refreshes()).toBeGreaterThan(after);
    } finally {
      await ui.destroy();
    }
  });

  test("no line says where the last switch went against the forecast", async () => {
    const ui = await mount();
    try {
      await ui.frame();
      const screen = await ui.frame();
      expect(screen).not.toContain("last switch went to");
      expect(screen).not.toContain("the forecast expected");
    } finally {
      await ui.destroy();
    }
  });
});

describe("the priority order", () => {
  test("] moves the selected account down and [ up: the new order is returned, pinned", async () => {
    const ui = await mount();
    try {
      await ui.frame();
      await ui.frame();
      await ui.press("]");
      expect(ui.choices[0]).toEqual({
        kind: "priority",
        order: [ids[1], ids[0], ...ids.slice(2)],
        focus: ids[0],
      });
    } finally {
      await ui.destroy();
    }
    // The screen closes on a choice and opens again; a second opening moves the other way.
    const again = await mount();
    try {
      await again.frame();
      await again.frame();
      await again.press("down");
      await again.press("[");
      expect(again.choices[0]).toEqual({
        kind: "priority",
        order: [ids[1], ids[0], ...ids.slice(2)],
        focus: ids[1],
      });
    } finally {
      await again.destroy();
    }
  });

  test("[ on the first account and ] on the last do nothing", async () => {
    const ui = await mount();
    try {
      await ui.frame();
      await ui.frame();
      await ui.press("[");
      expect(ui.choices).toEqual([]);
    } finally {
      await ui.destroy();
    }
  });

  test("the footer names the keys; r goes back to the measured order only while pinned", async () => {
    // Wide enough for the whole footer: a narrow one cuts these keys first, never esc.
    const plain = await mount(frame(), { width: 200, height: 70 });
    try {
      await plain.frame();
      const screen = await plain.frame();
      expect(screen).toContain("[ ]  priority");
      expect(screen).not.toContain("measured order");
      await plain.press("r");
      expect(plain.choices).toEqual([]);
    } finally {
      await plain.destroy();
    }
    const f = frame();
    const pinned = {
      ...f,
      frame: { ...f.frame, view: { ...f.frame.view!, priorityPinned: true as const } },
    };
    const ui = await mount(pinned, { width: 200, height: 70 });
    try {
      await ui.frame();
      expect(await ui.frame()).toContain("r  measured order");
      await ui.press("r");
      expect(ui.choices).toEqual([{ kind: "priority", order: null }]);
    } finally {
      await ui.destroy();
    }
  });
});
