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

const LOGIN = /(?:^| )l +log in(?= +(?:g|⏎|a|s)\b| +⏎| *$)/mu;
const ALL = /(?:^| )g +log in all\b/mu;
const BOTTOM_NOTICE = /\blogins? ends? soon\b|\blogins? ended\. Press l\b/iu;
const report = warnReport();
const accounts = report.accounts.map(({ id }, i) => ({ id, label: `account-${i}@example.com` }));
const view = autoSwitchViewOf(report, {
  nextAccountId: null,
  switchAt: { pool: {}, accounts: {} },
});

const eligible = (ids: readonly string[]) =>
  accounts.map((a) => ({
    ...a,
    ...(ids.includes(a.id) ? { needsLogin: true as const } : {}),
  }));

function frame(ids: readonly string[], event?: string): AutoSwitchFrameResult {
  return {
    kind: "frame",
    frame: {
      view,
      accounts: eligible(ids),
      follow: "on",
      ...(ids.length ? { loginsNeeded: ids.length } : {}),
      ...(event === undefined ? {} : { event }),
    },
  };
}

async function mount(
  props: Pick<AutoSwitchScreenProps, "loginsNeeded" | "accounts"> = { accounts },
  refresh: () => Promise<AutoSwitchFrameResult> = () => new Promise(() => {})
) {
  const chosen: AutoSwitchChoice[] = [];
  let ui!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    ui = await testRender(
      <AutoSwitchScreen
        title="switch claude"
        live={{ intervalMs: 20, refresh, settle: async () => {}, switching: () => false }}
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
    press: async (key: string) => {
      await act(async () => {
        if (key === "down") ui.mockInput.pressArrow("down");
        else ui.mockInput.pressKey(key);
      });
      return draw();
    },
    destroy: () => act(async () => ui.renderer.destroy()),
  };
}

test("footer labels and order for a selected account that needs login", () => {
  expect(
    autoSwitchHints("on", true, true, { add: true, login: true, loginAll: true }).map(
      ({ key, label }) => key + " " + label
    )
  ).toEqual([
    "↑↓ account",
    "l log in",
    "g log in all",
    "⏎ use",
    "a add",
    "s threshold",
    "t default threshold",
    "f stop",
    "esc back",
    "h history",
    "u forecast",
    "[ ] priority",
    "r measured order",
    "c copy",
  ]);
  expect(autoSwitchHints("off")).toContainEqual({ key: "f", label: "start" });
  expect(autoSwitchHints("off").map(({ key }) => key)).not.toContain("g");
});

const first = accounts[0]!.id;
const second = accounts[1]!.id;

test.each(["prop", "frame"] as const)(
  "l signs in to the selected account from the %s",
  async (source) => {
    const initial = Promise.withResolvers<AutoSwitchFrameResult>();
    const ui =
      source === "prop"
        ? await mount({ accounts: eligible([first]), loginsNeeded: 1 })
        : await mount(undefined, () => initial.promise);
    try {
      if (source === "frame") await act(async () => initial.resolve(frame([first])));
      const drawn = await ui.until((s) => LOGIN.test(s));
      expect(drawn).toMatch(LOGIN);
      expect(drawn).not.toMatch(ALL);
      expect(drawn).not.toMatch(BOTTOM_NOTICE);
      await ui.press("g");
      expect(ui.chosen).toEqual([]);
      await ui.press("l");
      expect(ui.chosen).toEqual([{ kind: "login", id: first }]);
    } finally {
      await ui.destroy();
    }
  }
);

test("moving the selection shows l only on the account that needs it", async () => {
  const ui = await mount({ accounts: eligible([second]), loginsNeeded: 1 });
  try {
    const drawn = await ui.until((s) => s.includes("THIS WEEK"));
    expect(drawn).not.toMatch(LOGIN);
    await ui.press("l");
    expect(ui.chosen).toEqual([]);
    expect(await ui.press("down")).toMatch(LOGIN);
    await ui.press("l");
    expect(ui.chosen).toEqual([{ kind: "login", id: second }]);
  } finally {
    await ui.destroy();
  }
});

test("g is offered for two accounts and returns the guided action", async () => {
  const ui = await mount({ accounts: eligible([first, second]), loginsNeeded: 2 });
  try {
    expect(await ui.until((s) => ALL.test(s))).toMatch(ALL);
    await ui.press("g");
    expect(ui.chosen).toEqual([{ kind: "login-all" }]);
  } finally {
    await ui.destroy();
  }
});

test.each([
  { due: [second], absent: LOGIN, key: "l" },
  { due: [first], absent: ALL, key: "g" },
])("a later frame withdraws the $key hint and action", async ({ due, absent, key }) => {
  const later = Promise.withResolvers<AutoSwitchFrameResult>();
  const changed = "Usage readings changed.";
  const ui = await mount(
    { accounts: eligible([first, second]), loginsNeeded: 2 },
    () => later.promise
  );
  try {
    expect(await ui.until((s) => absent.test(s))).toMatch(absent);
    await act(async () => later.resolve(frame(due, changed)));
    const updated = await ui.until((s) => s.includes(changed));
    expect(updated).toContain(changed);
    expect(updated).not.toMatch(absent);
    await ui.press(key);
    expect(ui.chosen).toEqual([]);
  } finally {
    later.resolve(frame([]));
    await ui.destroy();
  }
});
