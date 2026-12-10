import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllAccountsExhaustedError } from "./errors.js";
import { AccountPool } from "./pool.js";
import { AccountRegistry } from "./registry.js";
import { StateStore } from "./state-store.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const H = 3_600_000;
const [A, B] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("the rule choosing none names every account it held back: an exhausted error, not an empty one", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-none-blockers-"));
  dirs.push(dir);
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "openai-codex": {
          generation: 1,
          accounts: [A, B].map((id, i) => ({
            id,
            label: `acct${i}`,
            store: "file",
            addedAt: "2026-12-01T00:00:00Z",
          })),
        },
      },
    })
  );
  // Every account at 100 % of its week; A in use: nothing usable, and A cannot serve.
  const reading = (used: number) => ({
    observedAt: NOW - 60_000,
    windows: [{ slot: "secondary", displayId: "7d", usedFraction: used, resetAt: NOW + 10 * H }],
  });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "openai-codex": {
          active: A,
          accounts: { [A]: { usage: reading(1) }, [B]: { usage: reading(0.995) } },
        },
      },
    })
  );
  const env = { CLAUDISH_DISABLE_KEYCHAIN: "1" };
  const pool = new AccountPool("openai-codex", {
    registry: new AccountRegistry({ configPath: () => config, env }),
    state: new StateStore({ path: join(dir, "state.json"), lockPath: join(dir, "state.lock") }),
    env,
    now: () => NOW,
    storeFactory: () =>
      ({
        kind: "file",
        read: async () => null,
        write: async () => {},
        delete: async () => {},
        describe: () => "test",
      }) as never,
  });
  const err = pool.errorIfNoEligible();
  expect(err).toBeInstanceOf(AllAccountsExhaustedError);
  const blockers = (err as AllAccountsExhaustedError).blockers;
  expect(blockers.map((b) => b.ref.id).sort()).toEqual([A, B]);
});
