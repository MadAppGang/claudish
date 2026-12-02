/**
 * The account selector's renderer settings. The selector draws inline on the
 * main screen, and a command it hands over to (Claude Code's login, a switch)
 * prints on the same terminal right after it closes. With `clearOnShutdown`
 * the renderer ends with `ESC[H ESC[J` (measured on @opentui/core 0.1.107
 * under a pty), so that output starts on a clean screen; without it the last
 * frame stays and the next lines are written over it.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");

test("the account selector clears its screen when it closes", async () => {
  const { ACCOUNT_SELECTOR_RENDERER_CONFIG } = await import("./account-picker-run.js");
  expect(ACCOUNT_SELECTOR_RENDERER_CONFIG.clearOnShutdown).toBe(true);
});

test("the account selector stays inline and keeps Ctrl+C as cancel", async () => {
  const { ACCOUNT_SELECTOR_RENDERER_CONFIG } = await import("./account-picker-run.js");
  expect(ACCOUNT_SELECTOR_RENDERER_CONFIG.screenMode).toBe("main-screen");
  expect(ACCOUNT_SELECTOR_RENDERER_CONFIG.exitOnCtrlC).toBe(false);
});
