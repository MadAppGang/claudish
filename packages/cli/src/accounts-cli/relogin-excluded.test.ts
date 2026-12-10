/**
 * A Claude account whose stored login was rejected (`needsReauth`) says `log in again` in the
 * table, the selector and the auto-switch screen, and is no place to switch to: the follow's
 * target, the forecast's targets and the screen's `next` all pass over it until a new login
 * clears the mark.
 */
import { afterAll, expect, test } from "bun:test";
import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { nextFollowTarget, targetReason } = await import("../auth/accounts/claude-follow.js");
const { claudeForecastTargets } = await import("../auth/accounts/allowance-service.js");
const { tableRowOf } = await import("./views/usage-view.js");
const { autoSwitchSourceFor } = await import("./select.js");
const { forecastLines } = await import("../allowance-panel/forecast.js");
const { viewOfReport } = await import("../allowance-panel/view-of-report.js");
const { ALLOWANCE_DARK } = await import("../allowance-panel/colors.js");
const { GOLDEN_NOW, textOf, warnReport } = await import("../allowance-panel/test-views.js");
afterAll(() => setKeychainTestDeps(null));

const NOW = GOLDEN_NOW;
const HELD = "aaaaaaaaaaaa";
const LOST = "469eca344726";
const SPARE = "cccccccccccc";

const candidate = (
  id: string,
  o: { needsReauth?: boolean; holder?: "claudish" | "claude-code" }
) => ({
  id,
  holder: o.holder ?? ("claudish" as const),
  enabled: true,
  needsReauth: o.needsReauth ?? false,
});

test("the follow never picks it, even first in the priority order", () => {
  const rows = [
    candidate(HELD, { holder: "claude-code" }),
    candidate(LOST, { needsReauth: true }),
    candidate(SPARE, {}),
  ];
  expect(nextFollowTarget(rows, HELD, NOW, {}, [LOST, SPARE, HELD])).toBe(SPARE);
  expect(nextFollowTarget(rows.slice(0, 2), HELD, NOW, {}, [LOST, HELD])).toBeNull();
  const lost = { ...candidate(LOST, { needsReauth: true }), overThreshold: false };
  expect(targetReason(lost, HELD, NOW)).toBe(`${LOST} needs a login`);
});

test("the forecast does not count it as a place to switch to", () => {
  const { targets } = claudeForecastTargets([HELD, LOST, SPARE], {
    holder: (id) => (id === HELD ? { kind: "claude-code", here: true } : { kind: "claudish" }),
    needsLogin: (id) => id === LOST,
  });
  expect([...targets].sort()).toEqual([HELD, SPARE].sort());
});

test("the table and the selector say log in again", () => {
  const row = {
    ref: { provider: "native-anthropic", id: LOST },
    record: { identity: { accountUuid: "u-lost", organizationUuid: "o-1" } },
    holder: { kind: "claudish" },
    state: { needsReauth: { since: 1, attempts: 3, lastReason: "invalid_grant" } },
  } as unknown as Parameters<typeof tableRowOf>[0];
  const view = {
    email: "lost@example.com",
    label: "lost",
    enabled: true,
    status: "ready",
    active: false,
    usage: { kind: "windows", windows: [] },
  } as unknown as Parameters<typeof tableRowOf>[1];
  expect(tableRowOf(row, view, undefined).status).toBe("log in again");
  const shown = { accountUuid: "u-other", organizationUuid: "o-1" };
  expect(tableRowOf(row, view, undefined, shown as never).status).toBe("log in again");
});

test("the auto-switch screen says log in again across its windows", async () => {
  const report = warnReport();
  const view = viewOfReport(report, { vendor: "Claude" });
  const ids = report.accounts.map((a) => a.id);
  const lost = ids[1] as string;
  const source = autoSwitchSourceFor({
    intervalMs: 60_000,
    refresh: async () => ({
      kind: "rows",
      rows: ids.map((id) => ({
        id,
        label: id,
        table: { account: id, windows: [], ...(id === lost ? { status: "log in again" } : {}) },
      })),
      follow: "on",
      events: [],
      panel: { kind: "view", view, ids, computedAt: NOW },
    }),
    drain: () => [],
    settle: async () => {},
    switching: () => false,
  });
  const frame = await source.refresh();
  expect(frame.kind).toBe("frame");
  if (frame.kind !== "frame" || !frame.frame.view) throw new Error("no view");
  expect(frame.frame.view.accounts[1]?.relogin).toBe(true);
  expect(frame.frame.view.accounts[0]?.relogin).toBeUndefined();
  const text = forecastLines({ view: frame.frame.view, now: NOW, columns: 200, c: ALLOWANCE_DARK })
    .map(textOf)
    .join("\n");
  expect(text).toContain("log in again");
});
