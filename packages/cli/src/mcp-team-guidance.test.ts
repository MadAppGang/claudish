// The MCP team tool text states that every slot shares the caller's checkout, and how a
// require_pattern tolerates Markdown emphasis around a mandated word.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REQUIRE_PATTERN_EMPHASIS_EXAMPLE,
  REQUIRE_PATTERN_EMPHASIS_NOTE,
  TEAM_CHECKOUT_NOTE,
  TEAM_TASK_TYPE_CHECKOUT_NOTE,
  enabledToolDefinitions,
  listedTool,
  resolveToolGroups,
} from "./mcp-server.js";
import { SessionManager } from "./mcp-session/session-manager.js";

const CLI_ROOT = join(import.meta.dir, "..");
const TEAM_CAPTURE_DOC = join(CLI_ROOT, "..", "..", "ai-docs", "architecture", "team-capture.md");
const MCP_SERVER_DOC = join(CLI_ROOT, "..", "..", "docs", "usage", "mcp-server.md");

const STRICT_PATTERN = "\\*\\*Verdict\\*\\*: (PASS|CONDITIONAL|FAIL)";
const EMPHASISED_ANSWER = "**Verdict**: **FAIL**";

describe("require_pattern emphasis example", () => {
  const tolerant = new RegExp(REQUIRE_PATTERN_EMPHASIS_EXAMPLE);

  test("matches emphasis around the word and bold around the colon; group 1 is the verdict", () => {
    for (const [answer, verdict] of [
      [EMPHASISED_ANSWER, "FAIL"],
      ["**Verdict**: FAIL", "FAIL"],
      ["**Verdict**: *CONDITIONAL*", "CONDITIONAL"],
      ["**Verdict**:PASS", "PASS"],
      ["**Verdict:** FAIL", "FAIL"],
      ["**Verdict:** **PASS**", "PASS"],
    ] as const)
      expect(tolerant.exec(answer)?.[1], answer).toBe(verdict);
  });

  test("does not match a longer word that starts with a verdict", () => {
    for (const answer of ["**Verdict**: **FAILURE**", "**Verdict**: PASSED"])
      expect(tolerant.test(answer), answer).toBe(false);
  });

  test("the strict pattern misses the bold verdict", () => {
    expect(new RegExp(STRICT_PATTERN).test(EMPHASISED_ANSWER)).toBe(false);
  });

  test("REQUIRE_PATTERN_EMPHASIS_NOTE names the trap, both forms, the outcome and the fix", () => {
    for (const phrase of [
      REQUIRE_PATTERN_EMPHASIS_EXAMPLE,
      STRICT_PATTERN,
      EMPHASISED_ANSWER,
      "**Verdict:**",
      "SHAPE_MISMATCH",
    ])
      expect(REQUIRE_PATTERN_EMPHASIS_NOTE).toContain(phrase);
  });
});

describe("team checkout notes", () => {
  test("TEAM_CHECKOUT_NOTE says slots share the caller's checkout and how to separate them", () => {
    for (const phrase of [
      "checkout",
      "never creates a git worktree",
      "git worktree add --detach",
      "create_session",
      "work_dir",
      "session tool group",
      "CLAUDISH_MCP_TOOLS",
    ])
      expect(TEAM_CHECKOUT_NOTE).toContain(phrase);
  });

  test("TEAM_TASK_TYPE_CHECKOUT_NOTE says implement and test still share the checkout", () => {
    for (const phrase of ["implement", "test", "checkout"])
      expect(TEAM_TASK_TYPE_CHECKOUT_NOTE).toContain(phrase);
  });
});

describe("rendered tool descriptions", () => {
  const sessionsDir = mkdtempSync(join(tmpdir(), "claudish-team-guidance-"));
  afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

  const listed = enabledToolDefinitions(
    new SessionManager({ hostPid: 1, sessionsDir }),
    false,
    resolveToolGroups("all")
  ).map(listedTool);
  const tool = (name: string) => {
    const found = listed.find((t) => t.name === name);
    if (!found) throw new Error(`tools/list has no ${name}`);
    return found;
  };
  const propertyDescription = (name: string, property: string): string => {
    const schema = tool(name).inputSchema.properties?.[property] as
      | { description?: string }
      | undefined;
    return schema?.description ?? "";
  };

  test("team carries the checkout note, the emphasis note and the task_type note", () => {
    expect(tool("team").description).toContain(TEAM_CHECKOUT_NOTE);
    expect(propertyDescription("team", "require_pattern")).toContain(REQUIRE_PATTERN_EMPHASIS_NOTE);
    expect(propertyDescription("team", "task_type")).toContain(TEAM_TASK_TYPE_CHECKOUT_NOTE);
  });

  test("create_session's task_type does not carry the team checkout note", () => {
    const description = propertyDescription("create_session", "task_type");
    expect(description.length).toBeGreaterThan(0);
    expect(description).not.toContain(TEAM_TASK_TYPE_CHECKOUT_NOTE);
  });

  test("docs/usage/mcp-server.md lists every team mode the tool accepts", () => {
    const modes = (tool("team").inputSchema.properties?.mode as { enum?: string[] } | undefined)
      ?.enum;
    expect(modes?.length ?? 0).toBeGreaterThan(0);
    const line =
      readFileSync(MCP_SERVER_DOC, "utf8")
        .split("\n")
        .find((l) => l.startsWith("- `mode` (required)")) ?? "";
    expect(line.length, "the team mode line is missing").toBeGreaterThan(0);
    for (const mode of modes ?? []) expect(line, mode).toContain(`\`${mode}\``);
  });
});

describe("team docs", () => {
  test("team-capture.md carries the emphasis example, the measured answer and both forms", () => {
    const doc = readFileSync(TEAM_CAPTURE_DOC, "utf8");
    expect(doc).toContain(REQUIRE_PATTERN_EMPHASIS_EXAMPLE);
    expect(doc).toContain(EMPHASISED_ANSWER);
    expect(doc).toContain("**Verdict:**");
    expect(doc).toContain("word boundary");
  });

  test("docs/usage/mcp-server.md carries the example, the checkout rule and task_type", () => {
    const doc = readFileSync(MCP_SERVER_DOC, "utf8");
    expect(doc).toContain(REQUIRE_PATTERN_EMPHASIS_EXAMPLE);
    expect(doc).toContain("git worktree add --detach");
    expect(doc).toContain("never creates a git worktree");
    expect(doc).toContain("session tool group");
    expect(doc).toContain("task_type");
    expect(doc).toContain("a label only");
  });
});
