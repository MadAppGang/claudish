// Boot dialog parsing and the closed list for automatic default selection.
import { describe, expect, test } from "bun:test";
import * as sc from "./screen-classifier.js";
import { loadScreen } from "./test-helpers/fixtures.js";

const select = { reason: "dialog:select", dialog: "select" } as const;
const starting = { reason: "starting", dialog: null } as const;
const trust = { reason: "dialog:trust", dialog: "trust" } as const;

describe("boot dialog classification", () => {
  test("recognizes the autocompact announcement and reads its default", () => {
    const screen = loadScreen("dialog-autocompact");
    const dialog = sc.readBootDialog(screen);

    expect(dialog).toMatchObject({
      header: "Autocompact now defaults to 400k tokens",
      options: ["Apply (all models)", "Apply (Fable 5.2 only)", "Keep 300k"],
      defaultIndex: 0,
    });
    const textRows: string[] | undefined = dialog?.text.split("\n");
    expect(textRows?.map((row) => row.trim())).toEqual(
      screen.lines.map((row) => row.trim()).filter(Boolean)
    );
    expect(dialog).not.toBeNull();
    if (!dialog) throw new Error("Expected an autocompact boot dialog");
    expect(sc.classifyBootDialog(select, screen)).toEqual({
      class: "safe",
      name: "autocompact_default",
      dialog,
    });
  });

  test("recognizes the autocompact announcement with a kindless starting gate", () => {
    expect(sc.classifyBootDialog(starting, loadScreen("dialog-autocompact"))).toMatchObject({
      class: "safe",
      name: "autocompact_default",
    });
  });

  test("does not auto-accept the announcement when the gate reports trust", () => {
    expect(sc.classifyBootDialog(trust, loadScreen("dialog-autocompact")).class).toBe("proxy");
  });

  test("proxies the workspace trust dialog with both choices", () => {
    expect(sc.classifyBootDialog(trust, loadScreen("dialog-trust"))).toMatchObject({
      class: "proxy",
      dialog: { options: ["No, exit", "Yes, I trust this folder"], defaultIndex: 0 },
    });
  });

  test("proxies the unnamed MCP server dialog with its third choice selected", () => {
    expect(sc.classifyBootDialog(starting, loadScreen("dialog-unnamed-mcp-server"))).toMatchObject({
      class: "proxy",
      dialog: {
        options: [
          "Use this MCP server",
          "Use this and all future MCP servers in this project",
          "Continue without using this MCP server",
        ],
        defaultIndex: 2,
      },
    });
  });

  for (const [name, rows] of [
    [
      "the highlighted label is unrecognized",
      ["❯ Unrecognized action", "  Apply (Fable 5.2 only)", "  Keep 300k"],
    ],
    [
      "an extra option is unrecognized",
      ["❯ Apply (all models)", "  Apply (Fable 5.2 only)", "  Keep 300k", "  Enable telemetry"],
    ],
    [
      "Keep is highlighted instead of Apply (all models)",
      ["  Apply (all models)", "  Apply (Fable 5.2 only)", "❯ Keep 300k"],
    ],
  ] as const) {
    test(`proxies the autocompact header when ${name}`, () => {
      const screen = loadScreen("dialog-autocompact");
      screen.lines.splice(4, 3, ...rows);
      screen.lines.length = screen.rows;

      expect(sc.classifyBootDialog(select, screen)).toMatchObject({
        class: "proxy",
        dialog: { options: rows.map((row) => row.replace("❯", "").trim()) },
      });
    });
  }

  test("proxies an unknown select dialog even when it has a default", () => {
    const screen = loadScreen("dialog-autocompact");
    screen.lines[0] = "Try the new model picker";

    expect(sc.classifyBootDialog(select, screen).class).toBe("proxy");
  });
});
