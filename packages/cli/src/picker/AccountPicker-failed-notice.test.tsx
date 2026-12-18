/** @jsxImportSource @opentui/react */
import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, test } = await import("bun:test");
const { testRender } = await import("@opentui/react/test-utils");
const { act } = await import("react");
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

const { AccountPicker } = await import("./AccountPicker.js");
type LiveFrameResult = import("./live-refresh.js").LiveFrameResult;

const ROWS = ["work", "side"].map((id) => ({ id, label: id, columns: [] }));

async function mount({
  width = 100,
  height = 30,
  failed = true,
  notice = REASON,
  refresh,
  rows = ROWS,
}: {
  width?: number;
  height?: number;
  failed?: boolean;
  notice?: string;
  refresh?: LiveFrameResult;
  rows?: readonly import("./AccountPicker.js").PickerAccountRow[];
} = {}) {
  const live = refresh ? { intervalMs: 60_000, refresh: async () => refresh } : undefined;
  let mounted: Awaited<ReturnType<typeof testRender>> | undefined;
  await act(async () => {
    mounted = await testRender(
      <AccountPicker
        title="switch claude"
        rows={rows}
        notice={notice}
        {...(failed ? { noticeFailed: true } : {})}
        noticeMs={NOTICE_MS}
        {...(live ? { live } : {})}
        onDone={() => {}}
      />,
      { width, height }
    );
  });
  if (!mounted) throw new Error("could not mount AccountPicker");
  const ui = mounted;
  const render = async (action?: () => void, delay = 0) => {
    await act(async () => {
      action?.();
      await Bun.sleep(delay);
      await ui.renderOnce();
    });
    await act(async () => {
      await ui.renderOnce();
    });
    return ui.captureCharFrame();
  };
  return {
    render,
    down: () => render(() => ui.mockInput.pressArrow("down")),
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
  [60, 12],
])("wraps a failed notice and keeps the hints at %i × %i", async (width, height) => {
  const ui = await mount({ width, height });
  try {
    const frame = await ui.render();
    expect(compact(frame)).toContain(compact(REASON));
    expect(compact(frame)).toContain(compact("↑↓ move"));
    expect(compact(frame)).toContain(compact("esc cancel"));
  } finally {
    await ui.destroy();
  }
});

test("keeps a clipped failed notice and the key hints below ten accounts", async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: `account-${i + 1}`,
    label: `account ${i + 1}`,
    columns: [`account ${i + 1}`],
  }));
  const ui = await mount({ rows, width: 60, height: 16 });
  try {
    const frame = await ui.render();
    expect(frame).toContain("account 10");
    expect(frame).toContain(PREFIX);
    expect(compact(frame)).toContain(compact("↑↓ move"));
    expect(compact(frame)).toContain(compact("esc cancel"));
    expect(compact(frame)).not.toContain(compact(REASON));
    expect(frame).toMatch(/Switch refused:[^\n]*… *│/u);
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

test("keeps a failed notice after noticeMs elapses", async () => {
  const ui = await mount();
  try {
    expect(await ui.render()).toContain(PREFIX);
    expect(await ui.render(undefined, NOTICE_MS * 3)).toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});

test.each([
  ["a failed live refresh", { kind: "failed", reason: "offline" }, REFRESH],
  [
    "an automatic switch event",
    { kind: "frame", frame: { rows: ROWS, header: [], follow: "on", event: EVENT } },
    EVENT,
  ],
] satisfies [string, LiveFrameResult, string][])(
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

test("clears the failed notice at the next key", async () => {
  const ui = await mount();
  try {
    expect(await ui.render()).toContain(PREFIX);
    expect(await ui.down()).not.toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});

test("without noticeFailed the notice stays dim, one row, and timed", async () => {
  const ui = await mount({ failed: false, width: 60 });
  try {
    const before = await ui.render();
    expect(before).toContain(PREFIX);
    expect(before).not.toContain(".credentials.json");
    expect(ui.color(PREFIX)).toBe(rgb(tokens.subtle));
    expect(await ui.render(undefined, NOTICE_MS * 3)).not.toContain(PREFIX);
  } finally {
    await ui.destroy();
  }
});
