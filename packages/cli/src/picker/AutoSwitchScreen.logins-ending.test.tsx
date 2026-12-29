/** @jsxImportSource @opentui/react */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutoSwitchChoice, AutoSwitchFrameResult } from "../accounts-cli/backend.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AutoSwitchScreenProps } from "./AutoSwitchScreen.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-renewal-test-"));
const saved = new Map<string, string | undefined>();
for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"]) {
  saved.set(key, process.env[key]);
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected network or Keychain access");
}
const fetchBefore = globalThis.fetch;
// The renderer loads its embedded WebAssembly from a data URL without network I/O.
globalThis.fetch = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("data:")) return forbidden();
    return fetchBefore(input, init);
  },
  { preconnect: forbidden }
);
setKeychainTestDeps({
  platform: () => "darwin",
  run: forbidden,
  runAsync: forbidden,
  spawnAsync: forbidden,
});
afterAll(() => {
  setKeychainTestDeps(null);
  globalThis.fetch = fetchBefore;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
const { AutoSwitchScreen, autoSwitchHints } = await import("./AutoSwitchScreen.js");
const { GOLDEN_NOW, warnReport } = await import("../allowance-panel/test-views.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");

const RENEW_HINT = /(?:^| )l +log in again\b/mu;
const BOTTOM_NOTICE = /\blogins? ends? soon\b|\blogins? ended\. Press l\b/iu;
const report = warnReport();
const accounts = report.accounts.map(({ id }, i) => ({ id, label: `account-${i}@example.com` }));
const view = autoSwitchViewOf(report, {
  nextAccountId: null,
  switchAt: { pool: {}, accounts: {} },
});

function frame(loginsEnding?: true, event?: string): AutoSwitchFrameResult {
  return {
    kind: "frame",
    frame: {
      view,
      accounts,
      follow: "on",
      ...(loginsEnding === undefined ? {} : { loginsEnding }),
      ...(event === undefined ? {} : { event }),
    },
  };
}

async function mount(
  props: Pick<AutoSwitchScreenProps, "loginsEnding"> = {},
  refresh: () => Promise<AutoSwitchFrameResult> = () => new Promise(() => {})
) {
  const chosen: AutoSwitchChoice[] = [];
  let ui!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    ui = await testRender(
      <AutoSwitchScreen
        title="switch claude"
        live={{ intervalMs: 20, refresh, settle: async () => {}, switching: () => false }}
        accounts={accounts}
        follow="on"
        now={() => GOLDEN_NOW}
        onDone={(choice) => chosen.push(choice)}
        {...props}
      />,
      { width: 160, height: 70 }
    );
  });
  const draw = async () => {
    await act(async () => {
      await Bun.sleep(10);
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  return {
    chosen,
    until: async (ready: (screen: string) => boolean) => {
      let screen = "";
      for (let i = 0; i < 150; i++) {
        screen = await draw();
        if (ready(screen)) return screen;
      }
      return screen;
    },
    press: async () => {
      await act(async () => {
        ui.mockInput.pressKey("l");
      });
      return draw();
    },
    destroy: () => act(async () => ui.renderer.destroy()),
  };
}

test("the renewal hint follows the account arrows only when renewal is offered", () => {
  const offered = autoSwitchHints("on", false, false, { loginsEnding: true });
  const arrows = offered.findIndex((hint) => hint.key === "↑↓");
  expect(arrows).toBeGreaterThanOrEqual(0);
  expect(offered[arrows + 1]).toEqual({ key: "l", label: "log in again" });
  expect(autoSwitchHints("on").map((hint) => hint.key)).not.toContain("l");
});

test.each(["prop", "frame"] as const)(
  "the %s offers l to renew without a bottom notice",
  async (source) => {
    const initial = Promise.withResolvers<AutoSwitchFrameResult>();
    const ui =
      source === "prop"
        ? await mount({ loginsEnding: true })
        : await mount({}, () => initial.promise);
    try {
      if (source === "frame") await act(async () => initial.resolve(frame(true)));
      const drawn = await ui.until((text) => RENEW_HINT.test(text));
      expect(drawn).toMatch(RENEW_HINT);
      expect(drawn).not.toMatch(BOTTOM_NOTICE);
      await ui.press();
      expect(ui.chosen).toEqual([{ kind: "renew" }]);
    } finally {
      await ui.destroy();
    }
  }
);

test("without an offer the hint is absent and l does nothing", async () => {
  const initial = Promise.withResolvers<AutoSwitchFrameResult>();
  const ui = await mount({ loginsEnding: false }, () => initial.promise);
  try {
    await act(async () => initial.resolve(frame()));
    const drawn = await ui.until((text) => text.includes("THIS WEEK"));
    expect(drawn).toContain("THIS WEEK");
    expect(drawn).not.toMatch(RENEW_HINT);
    expect(drawn).not.toMatch(BOTTOM_NOTICE);
    await ui.press();
    expect(ui.chosen).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("a later frame withdraws the initial renewal hint and key action", async () => {
  const later = Promise.withResolvers<AutoSwitchFrameResult>();
  const ui = await mount({ loginsEnding: true }, () => later.promise);
  try {
    expect(await ui.until((text) => RENEW_HINT.test(text))).toMatch(RENEW_HINT);
    await act(async () => later.resolve(frame(undefined, "Usage readings changed.")));
    const updated = await ui.until((text) => text.includes("Usage readings changed."));
    expect(updated).toContain("Usage readings changed.");
    expect(updated).not.toMatch(RENEW_HINT);
    expect(updated).not.toMatch(BOTTOM_NOTICE);
    await ui.press();
    expect(ui.chosen).toEqual([]);
  } finally {
    later.resolve(frame());
    await ui.destroy();
  }
});
