import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountDescription, PoolDescription } from "../auth/accounts/pool.js";
import { setKeychainTestDeps } from "../providers/keychain.js";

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
globalThis.fetch = Object.assign(forbidden, { preconnect: forbidden });
setKeychainTestDeps({ run: forbidden, runAsync: forbidden, spawnAsync: forbidden });
afterAll(() => {
  setKeychainTestDeps(null);
  globalThis.fetch = fetchBefore;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { accountView } = await import("../auth/accounts/account-view.js");
const { poolJson, renderPoolLines, rowProblem, tableRowOf } = await import("./views/usage-view.js");

const NOW = Date.UTC(2026, 11, 29, 8);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SOON = NOW + 2 * DAY + HOUR;
const COMMAND = "claudish login claude --ending";
const provider = "native-anthropic";

function row(
  label: string,
  id: string,
  o: {
    at?: number;
    active?: boolean;
    disabled?: boolean;
    rejected?: boolean;
  } = {}
): AccountDescription {
  const ref = { provider, id, label } as const;
  return {
    ref,
    record: {
      ...ref,
      identity: { email: `${label}@example.com`, accountUuid: `${id}-uuid` },
      store: "file",
      enabled: !o.disabled,
      addedAt: "2026-12-01T00:00:00.000Z",
      legacy: false,
    },
    state: {
      ...(o.at === undefined ? {} : { loginEndsAt: o.at }),
      ...(o.rejected
        ? {
            needsReauth: {
              since: NOW - DAY,
              attempts: 1,
              lastReason: "invalid_grant",
              failedGeneration: 1,
              failedFingerprint: "test-fingerprint",
            },
          }
        : {}),
    },
    ...(o.active
      ? {
          holder: {
            kind: "claude-code",
            item: {
              backend: "credentials-file",
              service: "Claude Code-credentials",
              keychainAccount: "tester",
              configDir: join(scratch, "CLAUDE_CONFIG_DIR"),
            },
          },
        }
      : {}),
    stateFailed: false,
    isActive: o.active ?? false,
    eligible: !(o.disabled || o.rejected),
    blocker: null,
    pressure: null,
    store: "test file",
  };
}

function report(...accounts: AccountDescription[]) {
  const pool: PoolDescription = {
    provider,
    accounts,
    switchAt: 0.9,
    switchAtByWindow: {},
    strategy: "sticky",
    poolEnabled: true,
    dropped: [],
    sources: {} as PoolDescription["sources"],
  };
  return { provider, pool } as const;
}

function lines(...accounts: AccountDescription[]) {
  return renderPoolLines(report(...accounts), { now: NOW, verbose: false }).map((line) =>
    Bun.stripANSI(line).trim()
  );
}

test.each([{ active: false }, { active: true }])(
  "D: puts the dated warning directly below its row (active: $active)",
  ({ active }) => {
    const account = row("linden", "aaaaaaaaaaaa", { at: SOON, active });
    const output = lines(account);
    const index = output.findIndex((line) => line.includes("linden@example.com"));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(output[index + 1]).toMatch(
      /^Login ends \w{3} \d{2}:\d{2}\. Log in again: claudish login claude --ending$/
    );
  }
);

test("D: says when the login has ended", () => {
  expect(lines(row("linden", "aaaaaaaaaaaa", { at: NOW - HOUR }))).toContain(
    `Login ended. Log in again: ${COMMAND}`
  );
});

test.each([
  { name: "too far away", options: { at: NOW + 3 * DAY + HOUR } },
  { name: "undated", options: {} },
  { name: "disabled", options: { at: SOON, disabled: true } },
  { name: "already says log in again", options: { at: SOON, rejected: true } },
])("D: no renewal line when $name", ({ options }) => {
  const account = row("linden", "aaaaaaaaaaaa", options);
  const view = accountView(account, report(account).pool, NOW);
  const table = tableRowOf(account, view, undefined);
  if ("rejected" in options) expect(table.status).toBe("log in again");
  expect(rowProblem(view, table)).toBeUndefined();
  expect(lines(account).some((line) => line.includes(COMMAND))).toBe(false);
});

test("D: JSON includes the exact saved date only on the dated account", () => {
  const data = poolJson(
    report(row("linden", "aaaaaaaaaaaa", { at: SOON }), row("rowan", "bbbbbbbbbbbb"))
  );
  const { accounts } = data as { accounts: Record<string, unknown>[] };
  expect(accounts).toHaveLength(2);
  expect(accounts[0]?.loginEndsAt).toBe(SOON);
  expect(accounts[1]).not.toHaveProperty("loginEndsAt");
});
