import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EFFORT_LEVELS } from "./adapters/base-api-format.js";
import { CLAUDE_CODE_EFFORT_LEVELS, childFlagsWithEffort } from "./child-effort-flags.js";
import { parseArgs } from "./cli.js";

/** The `--effort` lines of `claude --help`, as Claude Code 2.1.358 prints them. */
const HELP_FILE = join(import.meta.dir, "test-fixtures/claude-code/effort-help-2.1.358.txt");

/** The levels in the parentheses of the help text. */
function levelsInHelp(): string[] {
  const list = /\(([^)]+)\)/.exec(readFileSync(HELP_FILE, "utf8"));
  if (!list) throw new Error(`no level list in ${HELP_FILE}`);
  return list[1].split(",").map((level) => level.trim());
}

/** What a native start model gets: the pin for mapped models, then Claude Code's own flag. */
const bothFlags = (level: string) => ["--effort-override", level, "--effort", level];

const refusedLevels = EFFORT_LEVELS.filter((level) => !levelsInHelp().includes(level));

describe("the levels Claude Code's --effort accepts", () => {
  test("equal the list claude --help prints", () => {
    expect([...CLAUDE_CODE_EFFORT_LEVELS]).toEqual(levelsInHelp() as never);
  });
});

describe("a native Claude start model", () => {
  test.each([
    "claude-haiku-5-5",
    "claude-opus-5-5[1m]",
    "opus",
    "sonnet",
    "haiku",
    "internal",
    "default",
    "claude@claude-opus-5-5",
    // A trailing separator names no second model.
    "opus+",
  ])("%s gets --effort-override and --effort", (spec) => {
    expect(childFlagsWithEffort([], spec, "low")).toEqual(bothFlags("low"));
  });

  test.each(levelsInHelp())("level %s is passed as given", (level) => {
    expect(childFlagsWithEffort([], "claude-haiku-5-5", level as never)).toEqual(bothFlags(level));
  });

  test("claudish has levels Claude Code does not take", () => {
    expect(refusedLevels).toEqual(["none", "minimal"]);
  });

  test.each(refusedLevels)("level %s is refused, with the accepted levels named", (level) => {
    let message = "";
    try {
      childFlagsWithEffort([], "claude-haiku-5-5", level);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toStartWith("invalid_args:");
    expect(message).toContain(`"${level}"`);
    expect(message).toContain("claude-haiku-5-5");
    expect(message).toContain(levelsInHelp().join(", "));
    // A role mapping can send some requests elsewhere, so only the start is claimed.
    expect(message).toContain("the session starts on Claude Code");
    expect(message).not.toContain("runs this model");
  });

  test.each([
    ["--effort low", ["--effort", "low"]],
    ["--effort=low", ["--effort=low"]],
  ])("the argument replaces %s", (_spelling, flags) => {
    expect(childFlagsWithEffort(flags, "claude-haiku-5-5", "high")).toEqual(bothFlags("high"));
  });

  test("the argument replaces every --effort and keeps the other flags in order", () => {
    const flags = ["--effort", "high", "--permission-mode", "plan", "--effort=max", "--verbose"];
    expect(childFlagsWithEffort(flags, "claude-haiku-5-5", "low")).toEqual([
      "--permission-mode",
      "plan",
      "--verbose",
      ...bothFlags("low"),
    ]);
  });

  test.each([
    ["the value of --profile, --effort=high", ["--profile", "--effort=high"]],
    ["the value of --profile, --effort", ["--profile", "--effort", "--verbose"]],
    ["what follows --", ["--verbose", "--", "--effort", "high", "--effort=max"]],
  ])("%s stays", (_what, flags) => {
    expect(childFlagsWithEffort(flags, "claude-haiku-5-5", "low")).toEqual([
      ...flags,
      ...bothFlags("low"),
    ]);
  });

  test("a real --effort after a --profile whose value looks like one is removed", () => {
    const flags = ["--profile", "--effort", "--effort", "high"];
    expect(childFlagsWithEffort(flags, "claude-haiku-5-5", "low")).toEqual([
      "--profile",
      "--effort",
      ...bothFlags("low"),
    ]);
  });

  test("the argument wins over both effort flags of the caller when the child reads them", async () => {
    const flags = ["--effort-override", "high", "--effort", "max"];
    const child = await parseArgs(["-i", ...childFlagsWithEffort(flags, "haiku", "low")]);
    expect(child.effortOverride).toBe("low");
    expect(child.claudeArgs).toEqual(["--effort", "low"]);
  });

  test("an --effort with no value does not take the flag after it", () => {
    expect(childFlagsWithEffort(["--effort", "--verbose"], "opus", "low")).toEqual([
      "--verbose",
      ...bothFlags("low"),
    ]);
  });

  test("a last --effort with no value is replaced", () => {
    expect(childFlagsWithEffort(["--verbose", "--effort"], "opus", "low")).toEqual([
      "--verbose",
      ...bothFlags("low"),
    ]);
  });
});

describe("a model claudish serves", () => {
  const specs = [
    "gpt-6-luna",
    "anthropic@claude-haiku-5-5",
    "a@claude-haiku-5-5",
    "api@claude-haiku-5-5",
    "or@claude-opus-5-5",
    "anthropic/claude-opus-5-5",
    // Claude names inside a chain are served by claudish's own chain, not by Claude Code.
    "claude-opus-5+kimi-k3",
    "opus+sonnet",
  ];

  test.each(specs)("%s gets only --effort-override at every level", (spec) => {
    for (const level of EFFORT_LEVELS) {
      expect(childFlagsWithEffort([], spec, level)).toEqual(["--effort-override", level]);
    }
  });

  test.each([
    ["--effort high", ["--effort", "high"]],
    ["--effort=high", ["--effort=high"]],
  ])("%s in the caller's flags stays", (_spelling, flags) => {
    expect(childFlagsWithEffort(flags, "gpt-6-luna", "low")).toEqual([
      ...flags,
      "--effort-override",
      "low",
    ]);
  });
});

describe("the caller's flags", () => {
  test.each(["claude-haiku-5-5", "gpt-6-luna"])(
    "are unchanged for %s when no effort is given",
    (spec) => {
      const flags = ["--effort", "high", "--effort=max", "--verbose"];
      expect(childFlagsWithEffort(flags, spec, undefined)).toEqual(flags);
      expect(childFlagsWithEffort(flags, spec)).toEqual(flags);
    }
  );

  test.each(["claude-haiku-5-5", "gpt-6-luna"])("are not mutated for %s", (spec) => {
    const flags = ["--effort", "high", "--verbose"];
    const result = childFlagsWithEffort(flags, spec, "low");
    expect(result).not.toBe(flags);
    expect(flags).toEqual(["--effort", "high", "--verbose"]);
  });
});
