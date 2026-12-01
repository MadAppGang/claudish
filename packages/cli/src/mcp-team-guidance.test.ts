// The MCP team tool text states that every slot shares the caller's checkout.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TEAM_CHECKOUT_NOTE,
  TEAM_TASK_TYPE_CHECKOUT_NOTE,
  enabledToolDefinitions,
  listedTool,
  resolveToolGroups,
} from "./mcp-server.js";
import { SessionManager } from "./mcp-session/session-manager.js";

const CLI_ROOT = join(import.meta.dir, "..");
const MCP_SERVER_DOC = join(CLI_ROOT, "..", "..", "docs", "usage", "mcp-server.md");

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

  test("team carries the checkout note and the task_type note", () => {
    expect(tool("team").description).toContain(TEAM_CHECKOUT_NOTE);
    expect(propertyDescription("team", "task_type")).toContain(TEAM_TASK_TYPE_CHECKOUT_NOTE);
  });

  test("create_session's task_type does not carry the team checkout note", () => {
    const description = propertyDescription("create_session", "task_type");
    expect(description.length).toBeGreaterThan(0);
    expect(description).not.toContain(TEAM_TASK_TYPE_CHECKOUT_NOTE);
  });
});

describe("team docs", () => {
  test("docs/usage/mcp-server.md carries the checkout rule and task_type", () => {
    const doc = readFileSync(MCP_SERVER_DOC, "utf8");
    expect(doc).toContain("git worktree add --detach");
    expect(doc).toContain("never creates a git worktree");
    expect(doc).toContain("session tool group");
    expect(doc).toContain("task_type");
    expect(doc).toContain("a label only");
  });
});
