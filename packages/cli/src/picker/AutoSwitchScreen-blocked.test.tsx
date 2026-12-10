/** @jsxImportSource @opentui/react */
/**
 * The auto-switch screen says automatic switching is blocked, in amber at the top of its panel,
 * while the report says the last automatic switch was refused; from the same lines the mod draws.
 */
import { afterAll, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { GOLDEN_NOW, warnReport } from "../allowance-panel/test-views.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchFrameResult } from "./AutoSwitchScreen.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { AutoSwitchScreen } = await import("./AutoSwitchScreen.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { switchAtOptionsOf } = await import("../auth/accounts/switch-at-view.js");
afterAll(() => setKeychainTestDeps(null));

async function screenOf(blocked: "relogin-required" | "facts-mismatch" | null): Promise<string> {
  const report = warnReport();
  if (blocked) {
    report.switchBlocked = {
      at: new Date(GOLDEN_NOW - 60_000).toISOString(),
      from: report.accounts[0]!.id,
      to: report.accounts[1]!.id,
      kind: blocked,
      reason: "Claude Code at /x does not match what claudish relies on: item service.",
    };
  }
  const accounts = report.accounts.map((a, i) => ({ id: a.id, label: `acct${i + 1}` }));
  const result: AutoSwitchFrameResult = {
    kind: "frame",
    frame: {
      view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: switchAtOptionsOf({}, []) }),
      accounts,
      follow: "on",
    },
  };
  const live = {
    intervalMs: 60_000,
    refresh: async () => result,
    settle: async () => {},
    switching: () => false,
  };
  const ui = await testRender(
    <AutoSwitchScreen
      title="switch claude"
      live={live}
      accounts={accounts}
      follow="on"
      now={() => GOLDEN_NOW}
      onDone={() => {}}
    />,
    { width: 140, height: 70 }
  );
  try {
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await ui.renderOnce();
      });
    }
    return ui.captureCharFrame();
  } finally {
    await act(async () => ui.renderer.destroy());
  }
}

test("a refused automatic switch shows as blocked, with what to do, under the title", async () => {
  const screen = await screenOf("relogin-required");
  const rows = screen.split("\n");
  const title = rows.findIndex((r) => r.includes("switch claude"));
  const blocked = rows.findIndex((r) =>
    r.includes("auto-switch is blocked: home needs a new login")
  );
  expect(blocked).toBeGreaterThan(title);
  expect(blocked - title).toBeLessThanOrEqual(2);
  expect(rows[blocked + 1]).toContain("Run: claudish login claude home");
  for (const r of rows.filter((r) => /^\s*│/u.test(r))) expect(r.trimEnd()).toMatch(/│$/u);
});

test("a facts-mismatch refusal from an older claudish: no banner", async () => {
  const screen = await screenOf("facts-mismatch");
  expect(screen).not.toContain("auto-switch is blocked");
  expect(screen).not.toContain("claudish update");
});

test("not blocked: no such line", async () => {
  expect(await screenOf(null)).not.toContain("auto-switch is blocked");
});
