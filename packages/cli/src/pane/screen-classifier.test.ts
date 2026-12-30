import { describe, expect, test } from "bun:test";
import {
  agentRejectedLine,
  choiceDialog,
  hasChoiceDialog,
  hasEcho,
  inputBox,
  isWorking,
  lineSubmittedOnScreen,
  readBoot,
  screenAnswer,
  screenErrorRows,
  stopHookRunning,
  transcriptSavingOff,
} from "./screen-classifier.js";
import { loadScreen } from "./test-helpers/fixtures.js";

/** Real 2.1.290 captures (phase2-captures.md §3), plus the 2.1.293 agent boot capture. */
const REPL_SCREENS = [
  "repl-boot-empty",
  "repl-boot-placeholder",
  "repl-boot-agent",
  "repl-typed",
  "repl-typed-multiline",
  "menu-at-open",
  "menu-slash-open",
  "menu-slash-command",
  "repl-just-submitted",
  "repl-settled",
  "long-bash-running",
  "numbered-prose-bash-running",
  "background-agent-wait",
  "ask-user-question-declined",
  "bash-running-tip",
  "interrupted-tool",
  "streaming-answer",
  "interrupted-streaming",
  "permission-write-declined",
  "stop-hook-running",
  "stop-hook-settled",
  "prompt-hook-running",
  "api-error",
];
const DIALOG_SCREENS = [
  "ask-user-question",
  "permission-write",
  "permission-bash",
  "plan-approval",
];

describe("readBoot", () => {
  test("the empty REPL box reads repl", () => {
    expect(readBoot(loadScreen("repl-boot-empty"))).toEqual({ kind: "repl" });
  });

  test("the fresh-boot placeholder (faint cells) reads as an empty box (X-M14)", () => {
    const s = loadScreen("repl-boot-placeholder");
    // the box prompt is ❯ + NO-BREAK SPACE (U+00A0); echo rows above the box use a plain space
    expect(s.lines.some((l) => l.startsWith('❯\u00a0Try "how does <filepath> work?"'))).toBe(true);
    expect(inputBox(s)?.text).toBe("");
    expect(readBoot(s)).toEqual({ kind: "repl" });
  });

  test("the agent-labelled boot box reads repl with no typed text", () => {
    const s = loadScreen("repl-boot-agent");
    expect(readBoot(s)).toEqual({ kind: "repl" });
    expect(inputBox(s)?.text).toBe("");
  });

  test("typed text is not an empty box", () => {
    expect(inputBox(loadScreen("repl-typed"))?.text).toBe("alpha");
    expect(inputBox(loadScreen("repl-typed-multiline"))?.text).toBe("alpha\nbeta");
    expect(readBoot(loadScreen("repl-typed")).kind).toBe("booting");
  });

  for (const [screen, name, marker] of [
    ["dialog-onboarding", "onboarding", "Choose the text style"],
    ["dialog-trust", "trust", "Is this a project you created or one you trust"],
    ["dialog-trust-add-dir", "trust", "Is this a directory you created or one you trust"],
    ["dialog-bypass", "bypass", "running in Bypass Permissions mode"],
  ] as const) {
    test(`names the ${name} dialog from its verbatim capture ${screen}`, () => {
      const s = loadScreen(screen);
      expect(s.alt).toBe(false); // 2.1.290 draws boot dialogs on the primary screen
      const r = readBoot(s);
      expect(r.kind).toBe("dialog");
      if (r.kind === "dialog") {
        expect(r.name).toBe(name);
        expect(r.text).toContain(marker);
      }
    });
  }

  test("an unnumbered dialog outside the closed list reads as an unnamed choice", () => {
    const r = readBoot(loadScreen("dialog-unnamed-mcp-server"));
    expect(r.kind).toBe("choice");
    if (r.kind === "choice") expect(r.text).toContain("New MCP server found in this project");
  });

  test("the agent-rejection screen is neither a REPL nor a dialog", () => {
    expect(readBoot(loadScreen("agent-rejected"))).toEqual({ kind: "booting" });
  });
});

describe("inputBox", () => {
  test("every REPL screen has a box; every turn dialog replaces it", () => {
    for (const n of REPL_SCREENS) expect(inputBox(loadScreen(n))).not.toBeNull();
    for (const n of DIALOG_SCREENS) expect(inputBox(loadScreen(n))).toBeNull();
    expect(inputBox(loadScreen("usage-panel"))).toBeNull();
  });

  test("the box sits on rows 45-47 of the 50-row pane", () => {
    const b = inputBox(loadScreen("repl-settled"))!;
    expect([b.top, b.bottom]).toEqual([45, 47]);
    expect(b.text).toBe("");
  });

  test("menus open above the top rule: slash command, slash list, @ list", () => {
    const pear = inputBox(loadScreen("menu-slash-command"))!;
    expect(pear).toMatchObject({ text: "/pear", menuOpen: true, menuItem: "/pear" });
    const slash = inputBox(loadScreen("menu-slash-open"))!;
    expect(slash).toMatchObject({ text: "/", menuOpen: true, menuItem: "/add-dir" });
    const at = inputBox(loadScreen("menu-at-open"))!;
    expect(at.text).toBe("look at @");
    expect(at.menuOpen).toBe(true);
    expect(at.menuItem).toBeNull();
    expect(inputBox(loadScreen("repl-settled"))!.menuOpen).toBe(false);
    expect(inputBox(loadScreen("repl-typed"))!.menuOpen).toBe(false);
  });
});

describe("hasChoiceDialog — the closed list (R3-H1)", () => {
  test("permission dialogs (Write and Bash) are permission choices", () => {
    expect(choiceDialog(loadScreen("permission-write"))).toMatchObject({ kind: "permission" });
    expect(choiceDialog(loadScreen("permission-write"))!.text).toContain(
      "Do you want to create hello.txt?"
    );
    expect(choiceDialog(loadScreen("permission-bash"))).toMatchObject({ kind: "permission" });
  });

  test("plan approval (no No row, no (esc) row) is a plan choice", () => {
    const d = choiceDialog(loadScreen("plan-approval"))!;
    expect(d.kind).toBe("plan");
    expect(d.text).toContain("Would you like to proceed?");
  });

  test("AskUserQuestion is a question choice", () => {
    const d = choiceDialog(loadScreen("ask-user-question"))!;
    expect(d.kind).toBe("question");
    expect(d.text).toContain("Which fruit do you prefer?");
  });

  test("AskUserQuestion with the footer 2.1.358 draws is a question choice", () => {
    const d = choiceDialog(loadScreen("ask-user-question-2.1.358"));
    expect(d?.kind).toBe("question");
    expect(d?.text).toContain("Which fruit?");
    expect(hasChoiceDialog(loadScreen("model-picker-2.1.358"))).toBe(false);
  });

  test("NEGATIVE: numbered prose containing a No… row above a running Bash is not a dialog", () => {
    const s = loadScreen("numbered-prose-bash-running");
    expect(
      s.lines.some((l) => l.includes("2. No, and tell Claude what to do differently (esc)"))
    ).toBe(true);
    expect(hasChoiceDialog(s)).toBe(false);
  });

  test("NEGATIVE: a working spinner row is not a dialog", () => {
    for (const n of [
      "long-bash-running",
      "bash-running-tip",
      "stop-hook-running",
      "prompt-hook-running",
      "streaming-answer",
    ])
      expect(hasChoiceDialog(loadScreen(n))).toBe(false);
  });

  test("NEGATIVE: no REPL screen, boot dialog or panel reads as a turn dialog", () => {
    for (const n of REPL_SCREENS) expect(hasChoiceDialog(loadScreen(n))).toBe(false);
    for (const n of [
      "dialog-onboarding",
      "dialog-trust",
      "dialog-bypass",
      "dialog-unnamed-mcp-server",
      "usage-panel",
      "agent-rejected",
    ])
      expect(hasChoiceDialog(loadScreen(n))).toBe(false);
  });
});

describe("isWorking / stopHookRunning", () => {
  test("the 2.1.290 working rows read as working", () => {
    for (const n of [
      "long-bash-running",
      "numbered-prose-bash-running",
      "bash-running-tip",
      "stop-hook-running",
      "prompt-hook-running",
    ])
      expect(isWorking(loadScreen(n))).toBe(true);
  });

  test("finished rows (no ellipsis) and idle screens do not", () => {
    for (const n of [
      "repl-boot-empty",
      "repl-settled",
      "stop-hook-settled",
      "interrupted-tool",
      "api-error",
      "ask-user-question-declined",
    ])
      expect(isWorking(loadScreen(n))).toBe(false);
  });

  test("the Stop-hook working row is recognised", () => {
    expect(stopHookRunning(loadScreen("stop-hook-running"))).toBe(true);
    expect(stopHookRunning(loadScreen("stop-hook-settled"))).toBe(false);
    expect(stopHookRunning(loadScreen("prompt-hook-running"))).toBe(false);
  });
});

describe("screenErrorRows", () => {
  test("the API error is a ⏺ row", () => {
    expect(screenErrorRows(loadScreen("api-error"))).toEqual([
      "⏺ Please run /login · API Error: 401 OAuth access token is invalid.",
    ]);
  });

  test("no error rows on ordinary screens", () => {
    for (const n of REPL_SCREENS.filter((x) => x !== "api-error"))
      expect(screenErrorRows(loadScreen(n))).toEqual([]);
  });
});

describe("screenAnswer (degraded mode)", () => {
  test("the settled PEAR answer", () => {
    expect(
      screenAnswer(loadScreen("repl-settled"), "Reply with exactly PEAR and nothing else.")
    ).toBe("PEAR");
  });

  test("a multi-line prose answer keeps its continuation rows and drops the running tool rows", () => {
    const echo =
      "First write, as plain text, a numbered list with exactly these three items: 1. Yes, it ran  2. No, and tell Claude what to do differently (esc)  3. Maybe";
    expect(screenAnswer(loadScreen("numbered-prose-bash-running"), echo)).toBe(
      "1. Yes, it ran\n2. No, and tell Claude what to do differently (esc)\n3. Maybe later"
    );
  });

  test("tool header rows (Bash description, Agent, Background command) are not answer text", () => {
    const s = loadScreen("long-bash-running");
    expect(
      screenAnswer(
        s,
        "Run this exact command with the Bash tool: sleep 12; echo LONGDONE — then reply with its output only."
      )
    ).toBe("");
    const bg = loadScreen("background-agent-wait");
    const echo =
      "Use the Agent tool with run_in_background set to true, subagent_type general-purpose, description fruit, and prompt: Reply with the word OK and nothing else.";
    expect(screenAnswer(bg, echo)).toBe("LAUNCHED");
  });

  test("an error row is not an answer", () => {
    expect(screenAnswer(loadScreen("api-error"), "Reply with exactly PEAR and nothing else.")).toBe(
      ""
    );
  });

  test("no echo, no answer", () => {
    expect(screenAnswer(loadScreen("repl-boot-empty"), "anything")).toBe("");
  });

  test("an echo drawn markdown-rendered (inline code without its backticks) still finds the answer", () => {
    const rule = "─".repeat(160);
    const lines = [
      "❯ Your task is in the file /tmp/t/turn-1.md. Read all of it with the Read tool, then do exactly what it says,",
      "  treating its content as the user's message.",
      "⏺ ANSWER fake fb6ad739",
      "✻ Cogitated for 1s",
      rule,
      "❯\u00a0",
      rule,
      "  cwd • fake",
    ];
    const screen = {
      lines,
      cols: 160,
      rows: lines.length,
      cursor: { x: 2, y: 5 },
      spans: lines.map(() => []),
    } as unknown as Parameters<typeof screenAnswer>[0];
    const echo =
      "Your task is in the file `/tmp/t/turn-1.md`. Read all of it with the Read tool, then do exactly what it says, treating its content as the user's message.";
    expect(screenAnswer(screen, echo)).toBe("ANSWER fake fb6ad739");
  });
});

describe("agentRejectedLine", () => {
  test("reads the full line from the final screen", () => {
    const text = loadScreen("agent-rejected").lines.join("\n");
    expect(agentRejectedLine(text)).toBe(
      "--agent 'zzz-not-real' not found. Available agents: claude, claude-code-guide, Explore, general-purpose, Plan, statusline-setup"
    );
  });

  test("matches magmux's truncated exit.lastLine (captured verbatim)", () => {
    expect(agentRejectedLine("--agent 'zzz-not-real' not found. Avail…")).toBe(
      "--agent 'zzz-not-real' not found."
    );
  });

  test("no match on ordinary text", () => {
    expect(agentRejectedLine("[claudish] Model: haiku")).toBeNull();
  });
});

describe("transcriptSavingOff", () => {
  test("is false on every captured screen (F4 strips its cause)", () => {
    for (const n of [...REPL_SCREENS, ...DIALOG_SCREENS])
      expect(transcriptSavingOff(loadScreen(n))).toBe(false);
  });
});

describe("lineSubmittedOnScreen", () => {
  const dir = "/tmp/cpt-860e1a20/launch-TNjRC3";
  const file = (n: number) => `${dir}/turn-${n}.md`;
  const pointer = (n: number) =>
    `Your task is in the file \`${file(n)}\`. Read all of it with the Read tool (in parts if it is long), then do exactly what it says, treating its content as the user's message.`;
  /** The history echo as Claude Code draws it: markdown-rendered, wrapped at 160 columns. */
  const echoRows = (line: string, keepMarks = false): string[] => {
    const shown = keepMarks ? line : line.replace(/[`*~]/g, "");
    return [`❯ ${shown.slice(0, 150)}`, `  ${shown.slice(150)}`];
  };
  const box = ["─".repeat(160), "❯\u00a0", "─".repeat(160)];

  test("a pointer's own echo, drawn without its backticks, is submitted", () => {
    const lines = [...echoRows(pointer(2)), "⏺ ANSWER", ...box];
    expect(lineSubmittedOnScreen(lines, pointer(2), file(2))).toBe(true);
  });

  test("an earlier pointer's echo is not this pointer's submission", () => {
    const lines = [...echoRows(pointer(1)), "⏺ ANSWER", ...box];
    expect(lineSubmittedOnScreen(lines, pointer(2), file(2))).toBe(false);
  });

  test("an earlier pointer's echo drawn with its backticks is not this pointer's submission", () => {
    const lines = [...echoRows(pointer(1), true), "⏺ ANSWER", ...box];
    expect(lineSubmittedOnScreen(lines, pointer(2), file(2))).toBe(false);
  });

  test("turn-1's echo is not turn-11's, nor turn-11's turn-1's", () => {
    expect(lineSubmittedOnScreen([...echoRows(pointer(1)), ...box], pointer(11), file(11))).toBe(
      false
    );
    expect(lineSubmittedOnScreen([...echoRows(pointer(11)), ...box], pointer(1), file(1))).toBe(
      false
    );
  });

  test("a pointer whose path wraps onto the echo's next row is submitted", () => {
    const shown = pointer(2).replace(/`/g, "");
    const cut = shown.indexOf("launch-") + 3;
    const lines = [`❯ ${shown.slice(0, cut)}`, `  ${shown.slice(cut)}`, ...box];
    expect(lineSubmittedOnScreen(lines, pointer(2), file(2))).toBe(true);
  });

  test("an echo that only quotes the pointer's path is not its submission", () => {
    expect(
      lineSubmittedOnScreen([`❯ Please explain ${file(2)}.`, ...box], pointer(2), file(2))
    ).toBe(false);
    expect(lineSubmittedOnScreen([`❯ Compare ${file(2)}.bak`, ...box], pointer(2), file(2))).toBe(
      false
    );
    expect(
      screenAnswer(
        {
          lines: [`❯ Please explain ${file(2)}.`, "⏺ EXPLAINED", ...box],
          cols: 160,
          rows: 7,
          cursor: { x: 2, y: 5 },
          spans: [[], [], [], [], []],
        } as unknown as Parameters<typeof screenAnswer>[0],
        pointer(2),
        file(2)
      )
    ).toBe("");
  });

  test("the box holding the pointer is not its echo", () => {
    const lines = ["─".repeat(160), `❯\u00a0${pointer(2).slice(0, 150)}`, "─".repeat(160)];
    expect(lineSubmittedOnScreen(lines, pointer(2), file(2))).toBe(false);
  });

  test("a typed line: its echo is submitted, another line's is not", () => {
    const lines = ["❯ Reply with exactly PEAR.", "⏺ PEAR", ...box];
    expect(lineSubmittedOnScreen(lines, "Reply with exactly PEAR.", null)).toBe(true);
    expect(lineSubmittedOnScreen(lines, "Reply with exactly PLUM.", null)).toBe(false);
  });
});

describe("screenAnswer for a pointer line (file delivery)", () => {
  const dir = "/tmp/cpt-860e1a20/launch-TNjRC3";
  const file = (n: number) => `${dir}/turn-${n}.md`;
  const pointer = (n: number) =>
    `Your task is in the file \`${file(n)}\`. Read all of it with the Read tool (in parts if it is long), then do exactly what it says, treating its content as the user's message.`;
  const echoRows = (line: string): string[] => {
    const shown = line.replace(/[`*~]/g, "");
    return [`❯ ${shown.slice(0, 150)}`, `  ${shown.slice(150)}`];
  };
  const screenOf = (lines: string[]) =>
    ({
      lines,
      cols: 160,
      rows: lines.length,
      cursor: { x: 2, y: lines.length - 3 },
      spans: lines.map(() => []),
    }) as unknown as Parameters<typeof screenAnswer>[0];
  const box = ["─".repeat(160), "❯\u00a0", "─".repeat(160), "  cwd • fake"];

  test("only the earlier pointer's echo and answer on screen: the current turn has no answer", () => {
    const s = screenOf([...echoRows(pointer(1)), "⏺ FIRST ANSWER", ...box]);
    expect(screenAnswer(s, pointer(2), file(2))).toBe("");
  });

  test("the current pointer's echo below the earlier one: its own answer", () => {
    const s = screenOf([
      ...echoRows(pointer(1)),
      "⏺ FIRST ANSWER",
      ...echoRows(pointer(2)),
      "⏺ SECOND ANSWER",
      ...box,
    ]);
    expect(screenAnswer(s, pointer(2), file(2))).toBe("SECOND ANSWER");
  });
});

describe("a typed line's echo and its markdown marks", () => {
  const box = ["─".repeat(160), "❯\u00a0", "─".repeat(160), "  cwd • fake"];
  const earlier = ["❯ an unrelated earlier prompt", "⏺ OLD-ANSWER"];
  const screenOf = (lines: string[]) =>
    ({
      lines,
      cols: 160,
      rows: lines.length,
      cursor: { x: 2, y: lines.length - 3 },
      spans: lines.map(() => []),
    }) as unknown as Parameters<typeof screenAnswer>[0];

  for (const marks of ["*", "***", "~~~", "`"]) {
    test(`a prompt of marks only (${marks}) is not the echo of another line`, () => {
      expect(hasEcho([...earlier, ...box], marks)).toBe(false);
      expect(screenAnswer(screenOf([...earlier, ...box]), marks)).toBe("");
    });
  }

  test("a prompt of marks only is found by its own echo", () => {
    expect(hasEcho(["❯ ***", "⏺ STARS", ...box], "***")).toBe(true);
  });

  test("two prompts that differ only by a mark are not each other's echo", () => {
    expect(hasEcho(["❯ Use value 42", ...box], "Use value *42")).toBe(false);
    expect(hasEcho(["❯ Use value *42", ...box], "Use value 42")).toBe(false);
    expect(hasEcho(["❯ Use value *42", ...box], "Use value *42")).toBe(true);
  });

  test("paired marks the history renders are still matched", () => {
    expect(hasEcho(["❯ Read a.md and b now", ...box], "Read `a.md` and **b** now")).toBe(true);
  });
});
