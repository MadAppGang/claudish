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
const { AutoSwitchScreen } = await import("./AutoSwitchScreen.js");
const { GOLDEN_NOW, warnReport } = await import("../allowance-panel/test-views.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");

const WARNING = "Two logins end soon. Press l to renew.";
const ACTION = "Account switch refused.";
const report = warnReport();
const accounts = report.accounts.map(({ id }, i) => ({ id, label: `account-${i}@example.com` }));
const view = autoSwitchViewOf(report, {
  nextAccountId: null,
  switchAt: { pool: {}, accounts: {} },
});

function frame(loginsEnding?: string, event?: string): AutoSwitchFrameResult {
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
  props: Pick<AutoSwitchScreenProps, "loginsEnding" | "notice" | "noticeFailed"> = {},
  refresh: () => Promise<AutoSwitchFrameResult> = () => new Promise(() => {})
) {
  const chosen: AutoSwitchChoice[] = [];
  const ui = await testRender(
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

test("F: an initial login warning appears and l answers renew", async () => {
  const ui = await mount({ loginsEnding: WARNING });
  try {
    expect(await ui.until((text) => text.includes(WARNING))).toContain(WARNING);
    await ui.press();
    expect(ui.chosen).toEqual([{ kind: "renew" }]);
  } finally {
    await ui.destroy();
  }
});

test("F: l does nothing when no login warning is offered", async () => {
  let first = true;
  const ui = await mount({}, () => {
    if (!first) return new Promise(() => {});
    first = false;
    return Promise.resolve(frame());
  });
  try {
    expect(await ui.until((text) => text.includes("THIS WEEK"))).toContain("THIS WEEK");
    expect(await ui.press()).not.toContain(WARNING);
    expect(ui.chosen).toEqual([]);
  } finally {
    await ui.destroy();
  }
});

test("F: a refresh can offer renewal and a later frame withdraws the offer", async () => {
  const later = Promise.withResolvers<AutoSwitchFrameResult>();
  let refreshes = 0;
  const ui = await mount({}, () => {
    if (++refreshes === 1) return Promise.resolve(frame(WARNING));
    if (refreshes === 2) return later.promise;
    return new Promise(() => {});
  });
  try {
    expect(await ui.until((text) => text.includes(WARNING))).toContain(WARNING);
    await act(async () => later.resolve(frame(undefined, "Usage readings changed.")));
    const updated = await ui.until((text) => text.includes("Usage readings changed."));
    expect(updated).toContain("Usage readings changed.");
    expect(updated).not.toContain(WARNING);
    await ui.press();
    expect(ui.chosen).toEqual([]);
  } finally {
    later.resolve(frame());
    await ui.destroy();
  }
});

test("F: the action's own notice takes precedence over the login warning", async () => {
  const ui = await mount({ loginsEnding: WARNING, notice: ACTION, noticeFailed: true });
  try {
    const output = await ui.until((text) => text.includes(ACTION));
    expect(output).toContain(ACTION);
    expect(output).not.toContain(WARNING);
  } finally {
    await ui.destroy();
  }
});
