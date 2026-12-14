/**
 * Keys typed while `claudish switch claude` hands the terminal from one screen
 * to the next (the auto-switch screen → the selector → the screen) reach the
 * next screen, and the terminal never echoes them. Driven through a real
 * terminal, with a scratch HOME and no network.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

function scratch() {
  const home = mkdtempSync(join(tmpdir(), "claudish-handover-"));
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir);
  mkdirSync(join(home, ".claudish"));
  // Network refused; the renderer's own `data:` WebAssembly load still works.
  const guard = join(home, "no-network.ts");
  writeFileSync(
    guard,
    `const real = globalThis.fetch;
globalThis.fetch = (u, i) => {
  if (String(u).startsWith("data:")) return real(u, i);
  throw new Error("no network in this test");
};`
  );
  const config = join(home, ".claudish", "config.json");
  const addedAt = "2026-11-30T12:00:00Z";
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          enabled: true,
          generation: 1,
          follow: "off",
          accounts: [
            { id: "account00001", label: "first", store: "file", addedAt },
            { id: "account00002", label: "second", store: "file", addedAt },
          ],
        },
      },
    })
  );
  return {
    home,
    follow: () =>
      JSON.parse(readFileSync(config, "utf8")).subscriptionAccounts["native-anthropic"].follow,
    command: [process.execPath, "--no-env-file", "--preload", guard, entry],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      TERM: "xterm-256color",
      NO_COLOR: "1",
    },
  };
}

/** The full auto-switch screen: its hint line is drawn last. */
const SCREEN = /f\s+stop auto-switch/u;
/** The full selector. */
const SELECTOR = /f\s+auto-switch\s+c\s+copy table/u;
/**
 * The title both screens draw while switching is on. After `f` on the
 * selector it shows again at once, while the terminal passes from the
 * selector to the screen: a key sent then is typed during the handover.
 */
const TITLE_ON = /2 accounts\s+·\s+auto-switch on/u;
/** The full auto-switch screen with switching off: `f` there turns it back on. */
const SCREEN_OFF = /2 accounts\s+·\s+auto-switch off[\s\S]*f\s+start auto-switch/u;

test("a key sent as soon as the next screen's title appears is handled, and never echoed", async () => {
  const s = scratch();
  const decoder = new TextDecoder();
  let captured = "";
  let mark = 0;
  // The selector, whose `f` opens the auto-switch screen and whose esc there comes back
  // (`claudish autoswitch` is a screen of its own that esc leaves).
  const proc = Bun.spawn([...s.command, "switch", "claude"], {
    cwd: s.home,
    env: s.env,
    terminal: {
      cols: 140,
      rows: 55,
      data(_t, bytes) {
        captured += decoder.decode(bytes, { stream: true });
      },
    },
  });
  const since = () => Bun.stripANSI(captured.slice(mark));
  const see = async (pattern: RegExp) => {
    const deadline = performance.now() + 5_000;
    while (!pattern.test(since()) && proc.exitCode === null && performance.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(since()).toMatch(pattern);
  };
  const key = (bytes: string) => {
    mark = captured.length;
    proc.terminal?.write(bytes);
  };
  /** No bare echoed key ahead of what the screens drew after it. */
  const notEchoed = () => {
    expect(since().trimStart().startsWith("f")).toBe(false);
  };
  try {
    await see(SELECTOR);
    for (let round = 0; round < 3; round++) {
      key("f"); // open the screen
      await see(TITLE_ON);
      key("f"); // at once: the screen's `f` stops switching and the screen opens again
      await see(SCREEN_OFF);
      notEchoed();
      expect(s.follow()).toBe("off");
      key("f"); // on again, still on the screen
      await see(SCREEN);
      notEchoed();
      key("\u001b");
      await see(SELECTOR);
      notEchoed();
    }
    expect(s.follow()).toBe("on");
    key("\u001b");
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(5_000).then(() => false),
    ]);
    expect(exited).toBe(true);
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
    proc.terminal?.close();
    rmSync(s.home, { recursive: true, force: true });
  }
}, 60_000);
