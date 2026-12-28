/** @jsxImportSource @opentui/react */
import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act, useState } = await import("react");
const { tokens } = await import("../tui/viz/tokens.js");

afterAll(() => setKeychainTestDeps(null));

const PATH = `/scratch/${"long-segment-".repeat(8)}/.credentials.json`;
const PREFIX = "Switch refused:";
const REASON = `${PREFIX} ${PATH} holds a Claude login.`;
const EVENT = "Automatic switch recorded.";
const REFRESH = "Usage not refreshed: offline";
const NOTICE_MS = 30;
const compact = (text: string) =>
  text
    .split("\n")
    .join("")
    .replace(/[\s\u2500-\u257f]/gu, "");
const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join();

const { GOLDEN_NOW, warnReport } = await import("../allowance-panel/test-views.js");
const { autoSwitchViewOf } = await import("../accounts-cli/views/auto-switch-view.js");
const { AutoSwitchScreen } = await import("./AutoSwitchScreen.js");
type AutoSwitchFrameResult = import("../accounts-cli/backend.js").AutoSwitchFrameResult;
type PendingSwitch = import("../accounts-cli/backend.js").PendingSwitch;
type ScreenSwitchOutcome = import("../accounts-cli/backend.js").ScreenSwitchOutcome;
type HistoryView = import("../allowance-panel/history.js").HistoryView;

const report = warnReport();
const accounts = report.accounts.map(({ id }, i) => ({ id, label: `account ${i + 1}` }));

function forecast(event?: string): AutoSwitchFrameResult {
  return {
    kind: "frame",
    frame: {
      view: autoSwitchViewOf(report, { nextAccountId: null, switchAt: { pool: {}, accounts: {} } }),
      accounts,
      follow: "on",
      ...(event === undefined ? {} : { event }),
    },
  };
}

async function mount({
  width = 100,
  height = 30,
  failed = true,
  notice = REASON,
  refresh = forecast(),
  pending,
  waitMs,
  history,
  noticeMs = NOTICE_MS,
}: {
  width?: number;
  height?: number;
  failed?: boolean;
  notice?: string;
  refresh?: AutoSwitchFrameResult;
  pending?: PendingSwitch;
  waitMs?: number;
  history?: () => Promise<HistoryView>;
  noticeMs?: number;
} = {}) {
  const live = { intervalMs: 60_000, refresh: async () => refresh, history };
  let mounted: Awaited<ReturnType<typeof testRender>> | undefined;
  let setShownFor = (_ms: number) => {};
  function Host() {
    const [shownFor, setMs] = useState(noticeMs);
    setShownFor = setMs;
    return (
      <AutoSwitchScreen
        title="switch claude"
        live={live}
        accounts={accounts}
        follow="on"
        notice={notice}
        {...(failed ? { noticeFailed: true } : {})}
        {...(pending === undefined ? {} : { pending })}
        {...(waitMs === undefined ? {} : { waitMs })}
        pollMs={5}
        noticeMs={shownFor}
        copy={() => true}
        now={() => GOLDEN_NOW}
        onDone={() => {}}
      />
    );
  }
  await act(async () => {
    mounted = await testRender(<Host />, { width, height });
  });
  if (!mounted) throw new Error("could not mount AutoSwitchScreen");
  const ui = mounted;
  const render = async (action?: () => void, delay = 0) => {
    await act(async () => {
      action?.();
      await Bun.sleep(delay);
      await ui.renderOnce();
    });
    await act(async () => {
      await Bun.sleep(0);
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  return {
    render,
    showNoticeFor: (ms: number) => render(() => setShownFor(ms)),
    down: () => render(() => ui.mockInput.pressArrow("down")),
    copy: () => render(() => ui.mockInput.pressKey("c")),
    key: (key: string) => render(() => ui.mockInput.pressKey(key)),
    color: (text: string) =>
      ui
        .captureSpans()
        .lines.flatMap((row) => row.spans)
        .find((span) => span.text.includes(text))
        ?.fg.toInts()
        .slice(0, 3)
        .join(),
    destroy: () => act(async () => ui.renderer.destroy()),
  };
}

test.each([
  [100, 30],
  [60, 30],
  [60, 14],
])("wraps a failed notice and keeps the hints at %i × %i", async (width, height) => {
  const ui = await mount({ width, height });
  try {
    const frame = await ui.render();
    expect(compact(frame)).toContain(compact(REASON));
    expect(compact(frame)).toContain(compact("↑↓ account"));
  } finally {
    await ui.destroy();
  }
});

test("draws the failed notice in the error color", async () => {
  const ui = await mount();
  try {
    expect(await ui.render()).toContain(PREFIX);
    expect(ui.color(PREFIX)).toBe(rgb(tokens.error));
  } finally {
    await ui.destroy();
  }
});

test("keeps the failed notice past noticeMs and clears it at the next arrow key", async () => {
  const ui = await mount();
  try {
    expect(await ui.render(undefined, NOTICE_MS * 3)).toContain(PREFIX);
    expect(await ui.down()).not.toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});

test.each([
  ["a failed live refresh", { kind: "failed", reason: "offline" }, REFRESH],
  ["an automatic switch event", forecast(EVENT), EVENT],
] satisfies [string, AutoSwitchFrameResult, string][])(
  "gives the failed notice priority over %s",
  async (_label, refresh, other) => {
    const ui = await mount({ refresh });
    try {
      const frame = await ui.render();
      expect(frame).toContain(PREFIX);
      expect(frame).not.toContain(other);
    } finally {
      await ui.destroy();
    }
  }
);

test("copy is the next key: the failed notice does not return after the copy notice", async () => {
  // The copy notice stays until the test ends it, however long a draw takes.
  const ui = await mount({ noticeMs: 60_000 });
  try {
    expect(await ui.render()).toContain(PREFIX);
    expect(await ui.copy()).toContain("copied ");
    await ui.showNoticeFor(NOTICE_MS);
    const afterCopy = await ui.render(undefined, NOTICE_MS * 3);
    expect(afterCopy).not.toContain("copied ");
    expect(afterCopy).not.toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});

test("without noticeFailed the notice stays dim and on one row", async () => {
  const ui = await mount({ failed: false, width: 60 });
  try {
    const frame = await ui.render(undefined, NOTICE_MS * 3);
    expect(frame).toContain(PREFIX);
    expect(frame).not.toContain(".credentials.json");
    expect(ui.color(PREFIX)).toBe(rgb(tokens.subtle));
    expect(await ui.down()).not.toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});

test.each([
  ["local action", true, PREFIX, REASON],
  ["owner request", false, "pane 7 did not switch:", `pane 7 did not switch: ${REASON}`],
] as const)(
  "a refused %s shows its full result as a failed notice",
  async (_label, local, prefix, reason) => {
    const ui = await mount({
      width: 60,
      height: 14,
      failed: false,
      notice: "Waiting for the switch…",
      pending: {
        id: "request",
        owner: "pane 7",
        kind: "use",
        name: "side",
        ...(local ? { local: true } : {}),
        outcome: async () =>
          local ? { outcome: "refused", notice: REASON } : { outcome: "refused", reason: REASON },
      },
    });
    try {
      let frame = await ui.render();
      for (let i = 0; i < 40 && !frame.includes(prefix); i++)
        frame = await ui.render(undefined, 10);
      expect(frame).toContain(prefix);
      expect(compact(frame)).toContain(compact(reason));
      expect(compact(frame)).toContain(compact("↑↓ account"));
      expect(ui.color(prefix)).toBe(rgb(tokens.error));
      expect(await ui.down()).not.toContain(prefix);
    } finally {
      await ui.destroy();
    }
  }
);

test("shows the full pending refusal and key hints when history fills the screen", async () => {
  const hour = 3_600_000;
  const history: HistoryView = {
    start: GOLDEN_NOW - 7 * 24 * hour,
    end: GOLDEN_NOW,
    days: 7,
    accounts: accounts.map(({ label }, i) => ({ number: i + 1, label })),
    served: [{ number: 1, hour: GOLDEN_NOW - hour, tokens: 1_000 }],
    switches: [],
  };
  let answer: ScreenSwitchOutcome | null = null;
  const ui = await mount({
    width: 60,
    // History's two account sections and the screen chrome fit before the refusal.
    height: 15 + 2 * accounts.length,
    history: async () => history,
    failed: false,
    notice: "Waiting for the switch…",
    pending: {
      id: "request",
      owner: "pane 7",
      kind: "use",
      outcome: async () => answer,
    },
  });
  try {
    const before = await ui.key("h");
    expect(compact(before)).toContain(compact("HISTORY last 7 days"));
    expect(before).toContain("TOKENS A DAY");
    expect(compact(before)).toContain(compact("esc forecast"));

    answer = { outcome: "refused", reason: REASON };
    const prefix = "pane 7 did not switch:";
    let frame = await ui.render();
    for (let i = 0; i < 40 && !frame.includes(prefix); i++) frame = await ui.render(undefined, 10);
    const drawn = compact(frame);
    expect(drawn).toContain(compact("HISTORY last 7 days"));
    expect({
      fullReason: drawn.includes(compact(`${prefix} ${REASON}`)),
      keyHints: drawn.includes(compact("d 14 days esc forecast c copy")),
    }).toEqual({ fullReason: true, keyHints: true });
  } finally {
    await ui.destroy();
  }
});

test("shows the full failed notice and key hints on a short paged forecast", async () => {
  const ui = await mount({ width: 110, height: 14 });
  try {
    const frame = compact(await ui.render());
    expect(frame).toContain(compact("1 overview"));
    expect(frame).toContain(compact("2 this week"));
    expect(frame).toContain(compact(REASON));
    expect(frame).toContain(compact("↑↓ account"));
    expect(frame).toContain(compact("esc back"));
  } finally {
    await ui.destroy();
  }
});

test.each(["expired", "timed out"] as const)(
  "an owner request that %s uses the error color",
  async (state) => {
    const notice = "pane 7 did not answer.";
    const ui = await mount({
      failed: false,
      notice: "Waiting for the switch…",
      ...(state === "timed out" ? { waitMs: 20 } : {}),
      pending: {
        id: "request",
        owner: "pane 7",
        kind: "use",
        outcome: async () => (state === "expired" ? { outcome: "expired" } : null),
      },
    });
    try {
      let frame = await ui.render();
      for (let i = 0; i < 40 && !frame.includes(notice); i++)
        frame = await ui.render(undefined, 10);
      expect(frame).toContain(notice);
      expect(ui.color(notice)).toBe(rgb(tokens.error));
    } finally {
      await ui.destroy();
    }
  }
);
