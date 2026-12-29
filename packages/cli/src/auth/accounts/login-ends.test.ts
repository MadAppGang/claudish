/**
 * When an account's login ends: kept in `state.json` as the latest date seen, recorded by a
 * refresh, and said on the account's view only from three days before.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOGIN_ENDS_SOON_MS, loginEndsView } from "./account-view.js";
import { StateStore } from "./state-store.js";
import { TokenManager } from "./token-manager.js";
import { type StoredTokenRecord, type TokenStore, fingerprintOf } from "./token-store.js";
import type { AccountRef } from "./types.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 29, 8, 0);
const REF: AccountRef = { provider: "native-anthropic", id: "aaaaaaaaaaaa", label: "work" };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "claudish-login-ends-"));
  dirs.push(dir);
  const path = join(dir, "state.json");
  const open = () => new StateStore({ path, lockPath: join(dir, "state.lock"), now: () => NOW });
  const onDisk = () =>
    JSON.parse(readFileSync(path, "utf8")).providers["native-anthropic"].accounts[REF.id]
      .loginEndsAt;
  return { dir, open, onDisk };
}

describe("the saved end of a login", () => {
  test("a later date replaces an earlier one, in whichever order the processes write", async () => {
    const s = scratch();
    const older = s.open();
    const newer = s.open();
    older.noteLoginEnds(REF, NOW + 2 * DAY);
    newer.noteLoginEnds(REF, NOW + 30 * DAY);
    await newer.flush();
    await older.flush();
    expect(s.onDisk()).toBe(NOW + 30 * DAY);
    expect(s.open().stateFor(REF).state.loginEndsAt).toBe(NOW + 30 * DAY);
  });

  test("a value that is no date is not kept, and a known date leaves nothing to write", async () => {
    const s = scratch();
    const store = s.open();
    store.noteLoginEnds(REF, NOW + 2 * DAY);
    await store.flush();
    const before = readFileSync(store.path(), "utf8");
    store.noteLoginEnds(REF, undefined);
    store.noteLoginEnds(REF, Number.NaN);
    store.noteLoginEnds(REF, NOW + 2 * DAY);
    await store.flush();
    expect(readFileSync(store.path(), "utf8")).toBe(before);
  });

  test("a refresh records the date of the login it refreshed", async () => {
    const s = scratch();
    const state = s.open();
    let record: StoredTokenRecord = {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: NOW - 1,
      generation: 1,
      fingerprint: fingerprintOf("old-refresh"),
      journal: null,
      updatedAt: NOW,
      harness: { refreshTokenExpiresAt: NOW + 2 * DAY },
    };
    const store = {
      kind: "file",
      read: async () => record,
      write: async (_ref: AccountRef, next: StoredTokenRecord) => {
        record = next;
      },
      delete: async () => {},
    } as unknown as TokenStore;
    const manager = new TokenManager({
      store,
      state,
      now: () => NOW,
      env: {},
      lockPathFor: () => join(s.dir, "gate.lock"),
      exchange: {
        refresh: async () => ({
          accessToken: "new-access",
          refreshToken: "new-refresh",
          expiresAt: NOW + 8 * 3_600_000,
          refreshTokenExpiresAt: NOW + 2 * DAY + 900,
        }),
      },
    });
    expect((await manager.getAccessToken(REF)).refreshed).toBe(true);
    expect(state.stateFor(REF).state.loginEndsAt).toBe(NOW + 2 * DAY);
  });
});

describe("loginEndsView", () => {
  test("is absent without a date and until three days before", () => {
    expect(loginEndsView(undefined, NOW)).toBeUndefined();
    expect(loginEndsView(NOW + LOGIN_ENDS_SOON_MS + 60_000, NOW)).toBeUndefined();
    expect(LOGIN_ENDS_SOON_MS).toBe(3 * DAY);
  });
  test("names the time left and the local time, then that it ended", () => {
    expect(loginEndsView(NOW + 2 * DAY + 3_600_000, NOW, "Australia/Sydney")).toEqual({
      at: NOW + 2 * DAY + 3_600_000,
      text: "Login ends in 2d 1h (Thu 20:00)",
    });
    expect(loginEndsView(NOW - 1, NOW)).toEqual({ at: NOW - 1, text: "Login ended" });
  });
});
