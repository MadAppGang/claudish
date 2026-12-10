import { expect, test } from "bun:test";
import { accountHelp } from "./help.js";

test("switch and autoswitch help: no review key; claudish approves the account moves", () => {
  for (const verb of ["switch", "autoswitch"] as const) {
    const text = accountHelp(verb).replace(/\s+/gu, " ");
    expect(text).not.toMatch(/\ba reviews\b|approve all/u);
    expect(text).toContain(
      "While auto-switch is on, claudish tells Claude Code not to ask before a session continues in another of your accounts"
    );
  }
});

test("usage help names the columns as the share used", () => {
  expect(accountHelp("usage")).toContain("5H USED, 7D USED = percent");
});
