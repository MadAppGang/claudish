/**
 * Which screens claudish may send an Escape to as a slash command's panel
 * (`dismissablePanel`, over every captured screen), and when the one further Escape a panel can
 * need is sent (`PaneSessionImpl.panelStep`). The session is never started: its screen, gate
 * reading, session record and clock are set by hand, and each Escape is recorded instead of sent.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaneSessionImpl } from "./pane-session.js";
import { choiceDialog, dismissablePanel } from "./screen-classifier.js";
import type { ScreenState } from "./screen-model.js";
import { FIXTURES, loadScreen } from "./test-helpers/fixtures.js";

/** Every captured panel or picker a slash command opens, with its footer. */
const PANELS: Record<string, string> = {
  "usage-panel": "Esc to cancel",
  "usage-panel-2.1.358": "←/→ to switch · esc to close",
  "cost-panel-2.1.358": "←/→ to switch · esc to close",
  "config-panel-2.1.358": "↓ to navigate · ↑ to switch tabs · esc to go back",
  "config-panel-2.1.358-esc1": "↑/↓ to navigate · space to toggle · / to search · esc to close",
  "model-picker-2.1.358":
    "↑/↓ to navigate · s to use this session only · enter to save · esc to cancel",
};
const OTHERS = readdirSync(join(FIXTURES, "screens"))
  .map((f) => f.replace(/\.json$/, ""))
  .filter((name) => !(name in PANELS));

/** A screen holding only `rows` from the top, on a pane `cols` wide. */
function screenOf(rows: readonly string[], cols = 80): ScreenState {
  const lines = [...rows, ...Array.from({ length: Math.max(0, 24 - rows.length) }, () => "")];
  return {
    seq: 1,
    cols,
    rows: lines.length,
    cursor: { x: 0, y: 0 },
    lines,
    spans: lines.map(() => []),
    alt: true,
    changedAt: 0,
    aboveBoxChangedAt: 0,
    boxChangedAt: 0,
  };
}

/** `screen` with its last non-empty row word-wrapped at `cols`, as a narrow pane draws it. */
function footerWrapped(screen: ScreenState, cols: number): ScreenState {
  const last = screen.lines.findLastIndex((l) => l.trim());
  const rows = [""];
  for (const word of (screen.lines[last] ?? "").trim().split(" ")) {
    const row = rows[rows.length - 1] as string;
    if (row && row.length + 1 + word.length > cols - 2) rows.push(word);
    else rows[rows.length - 1] = row ? `${row} ${word}` : word;
  }
  return screenOf([...screen.lines.slice(0, last), ...rows.map((r) => `  ${r}`)], cols);
}

describe("dismissablePanel", () => {
  for (const [name, footer] of Object.entries(PANELS)) {
    test(`${name} is a panel, known by its footer`, () => {
      expect(dismissablePanel(loadScreen(name), false)).toBe(footer);
      expect(dismissablePanel(loadScreen(name), true)).toBe(footer);
    });
    for (const cols of [40, 28])
      test(`${name} with its footer wrapped at ${cols} columns`, () => {
        expect(dismissablePanel(footerWrapped(loadScreen(name), cols), false)).toBe(footer);
      });
  }

  for (const name of OTHERS)
    test(`${name} is not a panel`, () => {
      expect(dismissablePanel(loadScreen(name), false)).toBeNull();
    });

  test("the captures that must be refused are among those read", () => {
    for (const name of [
      "permission-bash",
      "permission-write",
      "plan-approval",
      "ask-user-question",
      "permission-bash-2.1.358",
      "permission-write-2.1.358",
      "plan-approval-2.1.358",
      "ask-user-question-2.1.358",
      "dialog-autocompact",
      "dialog-bypass",
      "dialog-onboarding",
      "dialog-trust",
      "dialog-unnamed-mcp-server",
      "long-bash-running",
      "repl-boot-empty",
      "repl-settled",
    ])
      expect(OTHERS).toContain(name);
  });

  test("a named first-run dialog or a turn's choice dialog is refused under a select gate too", () => {
    for (const name of OTHERS.filter((n) =>
      /^dialog-(bypass|onboarding|trust)|^(permission-(bash|write)|ask-user-question|plan-approval)(-2\.1\.358)?$/.test(
        n
      )
    ))
      expect([name, dismissablePanel(loadScreen(name), true)]).toEqual([name, null]);
  });

  test("a question is refused under a select gate on a narrow pane too", () => {
    for (const cols of [40, 28])
      expect(
        dismissablePanel(footerWrapped(loadScreen("ask-user-question-2.1.358"), cols), true)
      ).toBeNull();
  });

  test("a picker that Enter confirms counts only when the gate says select", () => {
    const picker = screenOf([
      "  Select model",
      "",
      "  ❯ Haiku",
      "",
      "  Enter to confirm · Esc to cancel",
    ]);
    expect(dismissablePanel(picker, true)).toBe("Enter to confirm · Esc to cancel");
    expect(dismissablePanel(picker, false)).toBeNull();
  });

  test("a dialog Claude Code opens on its own, with no name here, is neither a question nor a panel", () => {
    for (const footer of [
      "",
      "  Enter to confirm · Esc to cancel",
      "  enter to confirm · esc to cancel",
    ]) {
      const offer = screenOf([
        "  Install this LSP plugin?",
        "",
        "  ❯ 1. Yes, install it",
        "    2. No, not now",
        "",
        footer,
      ]);
      expect(choiceDialog(offer)).toBeNull();
      expect(dismissablePanel(offer, false)).toBeNull();
    }
  });

  test("the words above the bottom rows, or inside a sentence, are not a footer", () => {
    for (const rows of [
      ["⏺ Press esc to close the panel.", "", "  Settings"],
      ["  ←/→ to switch · esc to close", "", "✻ Simmering… (3s)"],
      ["⏺ To leave the list, press esc to close"],
      ["  ⏸ manual mode on · esc to interrupt"],
      ["  esc to close · tab to amend"],
      ["  tab to amend · esc to cancel"],
    ])
      expect(dismissablePanel(screenOf(rows), false)).toBeNull();
  });
});

const realNow = Date.now;
const roots: string[] = [];
afterEach(() => {
  Date.now = realNow;
});
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("panelStep", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the session's private state is set by hand
  let s: any;
  // biome-ignore lint/suspicious/noExplicitAny: a hand-made admission
  let adm: any;
  let now = 0;
  let escapes = 0;
  let root = "";

  beforeEach(() => {
    now = realNow();
    Date.now = () => now;
    escapes = 0;
    root = mkdtempSync(join(tmpdir(), "panel-dismiss-"));
    roots.push(root);
    const dirs = { ctlDir: join(root, "ctl"), turnDir: join(root, "turn") };
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    s = new PaneSessionImpl(
      {
        kind: "s",
        label: "panel-dismiss-test",
        callerFlags: [],
        spawnModel: "panel-dismiss-test",
        cwd: root,
        sessionUuid: crypto.randomUUID(),
        transcriptPath: join(root, "transcript.jsonl"),
        slotEnv: {},
        shape: "interactive",
        readAvailable: false,
        parentEnv: { HOME: root, CLAUDE_CONFIG_DIR: root },
        decide: () => "continue",
        onBlocked: () => "wait",
      },
      { paneId: "panel-dismiss", sockPath: join(root, "m.sock"), root, ...dirs }
    );
    s.client = {};
    s.gateTrusted = true;
    s.keys = async (ks: string[]) => {
      expect(ks).toEqual(["escape"]);
      escapes++;
      return true;
    };
    adm = {
      text: "/config",
      startedAt: now,
      deadline: now + 30_000,
      panel: { showingSince: null, escaped: false, enteredAt: now, keysAtEnter: 0 },
    };
  });

  /** One evaluation `ms` later, with a gate reading received now unless `gate` is false. */
  async function step(ms: number, o: { gate?: boolean; dialog?: string } = {}): Promise<void> {
    now += ms;
    if (o.gate !== false)
      s.gate = {
        ready: false,
        reason: o.dialog ? `dialog:${o.dialog}` : "no_input_box",
        dialog: o.dialog ?? null,
        detail: null,
        receivedAt: now,
      };
    s.panelStep(adm);
    await Promise.resolve();
    await Promise.resolve();
  }

  /** Claude Code's own record of the session, last changed at `at`; this process stands for it. */
  function record(waitingFor: string | null, at: number | null = now, status = "waiting"): void {
    const dir = join(root, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: s.o.sessionUuid,
        status,
        waitingFor: waitingFor ?? undefined,
        statusUpdatedAt: at ?? undefined,
      })
    );
  }

  /** Six seconds of evaluations under one gate reading. */
  async function watch(dialog?: string): Promise<void> {
    for (let i = 0; i < 20; i++) await step(300, { dialog });
  }

  for (const name of Object.keys(PANELS))
    test(`${name}: Escape under gate question once the session record says dialog open`, async () => {
      s.screen = loadScreen(name);
      record("dialog open");
      await step(0, { dialog: "question" });
      await step(499, { dialog: "question" });
      expect(escapes).toBe(0);
      await step(1, { dialog: "question" });
      expect(escapes).toBe(1);
      expect(s.snapshot().anomalies).toContain("panel_dismissed");
    });

  test("under gate question the second Escape follows the same rules", async () => {
    s.screen = loadScreen("config-panel-2.1.358");
    record("dialog open");
    await watch("question");
    expect(escapes).toBe(1);
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    await watch("question");
    expect(escapes).toBe(2);
  });

  for (const [name, write] of [
    ["no session record", () => {}],
    ["a record from before the command", () => record("dialog open", now - 1)],
    ["a record with no time", () => record("dialog open", null)],
    ["a record that is not waiting", () => record("dialog open", now, "idle")],
    ["a record that waits for a permission", () => record("permission prompt")],
    ["a record that waits for input", () => record("input needed")],
    ["a record that gives no reason", () => record(null)],
  ] as const)
    test(`no Escape to a panel under gate question with ${name}`, async () => {
      s.screen = loadScreen("config-panel-2.1.358");
      write();
      await watch("question");
      expect(escapes).toBe(0);
    });

  // A permission or plan dialog writes `permission prompt`, AskUserQuestion `input needed`
  // (measured on 2.1.358); `dialog open` leaves only the screen to tell them from a panel.
  for (const name of OTHERS.filter((n) =>
    /permission-|plan-approval|ask-user-question|^dialog-/.test(n)
  ))
    for (const waitingFor of ["dialog open", "permission prompt", "input needed"])
      test(`${name} gets no Escape, record ${waitingFor}`, async () => {
        s.screen = loadScreen(name);
        record(waitingFor);
        await watch("question");
        await watch();
        expect(escapes).toBe(0);
      });

  test("a turn's dialog in the session record refuses a panel under every gate reading", async () => {
    s.screen = loadScreen("model-picker-2.1.358");
    record("permission prompt");
    await watch();
    await watch("select");
    expect(escapes).toBe(0);
  });

  for (const name of Object.keys(PANELS))
    test(`${name} gets no Escape while the session record says busy`, async () => {
      s.screen = loadScreen(name);
      record(null, now, "busy");
      await watch();
      await watch("select");
      await watch("question");
      expect(escapes).toBe(0);
    });

  test("a turn that starts after the first Escape refuses the second", async () => {
    await firstEscape();
    record(null, now, "busy");
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    await watch();
    expect(escapes).toBe(1);
  });

  test("a record that says idle leaves the first Escape to the screen and the gate", async () => {
    record(null, now, "idle");
    await firstEscape(false);
  });

  test("a session with no record gets the first Escape and not the second", async () => {
    await firstEscape(false);
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    await watch();
    expect(escapes).toBe(1);
  });

  async function firstEscape(recorded = true): Promise<void> {
    if (recorded) record("dialog open");
    s.screen = loadScreen("config-panel-2.1.358");
    await step(0);
    await step(499);
    expect(escapes).toBe(0);
    await step(1);
    expect(escapes).toBe(1);
  }

  test("a redrawn panel gets its second Escape only after it settled again, and never a third", async () => {
    await firstEscape();
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    await step(300);
    await step(499);
    expect(escapes).toBe(1);
    await step(1);
    expect(escapes).toBe(2);
    s.screen = loadScreen("usage-panel-2.1.358");
    for (let i = 0; i < 8; i++) await step(300);
    expect(escapes).toBe(2);
    expect(s.snapshot().anomalies.filter((a: string) => /dismissed/.test(a))).toEqual([
      "panel_dismissed",
    ]);
  });

  test("a panel whose footer is unchanged gets no second Escape, even when another row ticks", async () => {
    await firstEscape();
    for (let i = 0; i < 8; i++) {
      const screen = loadScreen("config-panel-2.1.358");
      s.screen = { ...screen, changedAt: now, lines: [`tick ${i}`, ...screen.lines.slice(1)] };
      await step(300);
    }
    expect(escapes).toBe(1);
  });

  test("a gate reading from before the first Escape does not allow a second", async () => {
    await firstEscape();
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    await step(450, { gate: false });
    await step(500, { gate: false });
    expect(escapes).toBe(1);
  });

  test("no second Escape past the deadline or while keys are withheld", async () => {
    await firstEscape();
    s.screen = loadScreen("config-panel-2.1.358-esc1");
    s.unreadCopy = "text";
    for (let i = 0; i < 4; i++) await step(300);
    expect(escapes).toBe(1);
    s.unreadCopy = null;
    adm.deadline = now;
    for (let i = 0; i < 4; i++) await step(300);
    expect(escapes).toBe(1);
  });

  test("a select gate still dismisses a picker, and records it as one", async () => {
    s.screen = loadScreen("model-picker-2.1.358");
    await step(0, { dialog: "select" });
    await step(500, { dialog: "select" });
    expect(escapes).toBe(1);
    expect(s.snapshot().anomalies).toContain("picker_dismissed");
  });

  for (const [name, write] of [
    ["another panel in its place", () => record("dialog open")],
    ["no session record any more", () => rmSync(join(root, "sessions"), { recursive: true })],
    ["a record that lost its time", () => record("dialog open", null)],
    ["a record that no longer waits", () => record(null, adm.startedAt, "idle")],
  ] as const)
    test(`with ${name} after the first Escape there is no second`, async () => {
      await firstEscape();
      now++;
      write();
      s.screen = loadScreen("config-panel-2.1.358-esc1");
      await watch();
      expect(escapes).toBe(1);
    });

  describe("while the user has the pane", () => {
    const GATES = ["question", "select", undefined];
    beforeEach(() => {
      s.paneAttached = true;
      s.screen = loadScreen("config-panel-2.1.358");
      record("dialog open", now + 1);
    });

    const both = async (dialog?: string) => {
      await watch(dialog);
      s.screen = loadScreen("config-panel-2.1.358-esc1");
      await watch(dialog);
    };

    for (const gate of GATES) {
      const under = `gate ${gate ?? "no_input_box"}`;
      test(`claudish's own panel, untouched, gets both Escapes, ${under}`, async () => {
        await both(gate);
        expect(escapes).toBe(2);
        expect(adm.waitsForUser).toBeFalsy();
      });

      for (const [name, change] of [
        ["whose command had no Enter", () => Object.assign(adm.panel, { enteredAt: null })],
        ["the user pressed a key in", () => Object.assign(s.userKeys, { count: 1 })],
        ["while a key is on its way", () => Object.assign(s.userKeys, { writing: 1 })],
        [
          "with a key on its way at the Enter",
          () => Object.assign(adm.panel, { keysAtEnter: null }),
        ],
        ["open since before the Enter", () => record("dialog open", now - 1)],
        ["with no time in the record", () => record("dialog open", null)],
      ] as const)
        test(`a panel ${name} gets no Escape and is waited for, ${under}`, async () => {
          change();
          const { deadline } = adm;
          await both(gate);
          expect(escapes).toBe(0);
          expect(adm.waitsForUser).toBe(true);
          // 40 steps of 300 ms, the first of which begins the wait
          expect(adm.deadline).toBe(deadline + 39 * 300);
        });

      for (const [name, change] of [
        ["a key of the user's", () => Object.assign(s.userKeys, { count: 1 })],
        ["another panel", () => record("dialog open", now)],
      ] as const)
        test(`${name} after the first Escape keeps back the second, ${under}`, async () => {
          await watch(gate);
          expect(escapes).toBe(1);
          change();
          s.screen = loadScreen("config-panel-2.1.358-esc1");
          await watch(gate);
          expect(escapes).toBe(1);
          expect(adm.waitsForUser).toBe(true);
        });
    }

    for (const reads of [1, 2, 3])
      test(`a panel that takes its place as the first Escape goes gets none, after ${reads} reads`, async () => {
        const own = s.registry.read();
        const other = { ...own, statusUpdatedAt: own.statusUpdatedAt + 1_000 };
        await step(0);
        await step(499);
        let left = reads;
        s.registry.read = () => (left-- > 0 ? own : other);
        await step(1);
        expect(escapes).toBe(1);
        left = 0;
        s.screen = loadScreen("config-panel-2.1.358-esc1");
        await watch();
        expect(escapes).toBe(1);
      });

    test("the pane gone, the rules of a session nobody sees close the same panel", async () => {
      s.userKeys.count = 1;
      await watch("question");
      expect(escapes).toBe(0);
      s.paneAttached = false;
      await both("question");
      expect(escapes).toBe(2);
    });

    test("a box missing for less than the settle time is not named a panel", async () => {
      adm.panel.enteredAt = null;
      await step(0);
      await step(499);
      expect(adm.waitsForUser).toBeFalsy();
      await step(1);
      expect(adm.waitsForUser).toBe(true);
    });
  });
});
