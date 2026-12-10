/**
 * The auto-switch screen's side of the one switcher: `f` off releases the lease with `stop`, and
 * `f` on claims it again in the same screen, so a stopped switcher must not be the one that claims.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
const { screenSwitcher } = await import("./pool-claude.js");
const { StateStore } = await import("../../auth/accounts/state-store.js");
const { readSwitcher } = await import("../../auth/accounts/switcher.js");
afterAll(() => setKeychainTestDeps(null));

const PID = 4242;
const ident = { alive: (pid: number) => pid === PID, start: () => "start-4242" };
let dir: string;
const store = () =>
  new StateStore({ path: join(dir, "state.json"), lockPath: join(dir, "state.lock") });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "screen-switcher-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("after stop releases the switching, claim takes it again", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: claim and stop never reach the backend's deps
  const sw = screenSwitcher({} as any, { state: store(), ident, pid: PID, timers: false });
  expect(await sw.claim()).toBe(true);
  expect(readSwitcher({ state: store(), ident, pid: PID })?.self).toBe(true);
  await sw.stop();
  expect(readSwitcher({ state: store(), ident })).toBeNull();
  expect(await sw.claim()).toBe(true);
  expect(readSwitcher({ state: store(), ident, pid: PID })?.self).toBe(true);
  await sw.stop();
});

test("a request and its outcome use the switcher's own state, never the process's state.json", async () => {
  const owner = screenSwitcher({} as never, { state: store(), ident, pid: PID, timers: false });
  expect(await owner.claim()).toBe(true);
  // Another screen asks the owner through the same injected state.
  const asker = screenSwitcher({} as never, { state: store(), ident, pid: PID + 1, timers: false });
  const asked = await asker.request("follow-on");
  expect(asked.kind).toBe("queued");
  if (asked.kind === "queued") expect(await asker.outcome(asked.id)).toBeNull();
  const pending = store().switcherSnapshot({ force: true }).switchRequests ?? [];
  expect(pending.some((r) => r.kind === "follow-on")).toBe(true);
  await owner.stop();
});
