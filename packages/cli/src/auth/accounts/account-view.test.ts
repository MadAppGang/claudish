import { describe, expect, test } from "bun:test";
import { type AccountView, accountView } from "./account-view.js";
import type { AccountDescription, PoolDescription } from "./pool.js";

const NOW = Date.parse("2026-09-12T12:00:00.000Z");

function row(overrides: Partial<AccountDescription> = {}): AccountDescription {
  const ref = { provider: "openai-codex" as const, id: "acct_1", label: "work" };
  return {
    ref,
    record: {
      id: "acct_1",
      label: "work",
      provider: "openai-codex",
      identity: { email: "me@example.com", chatgptAccountId: "chatgpt-1", plan: "pro" },
      store: "keychain",
      enabled: true,
      addedAt: "2026-09-01T00:00:00.000Z",
      legacy: false,
    },
    state: {},
    stateFailed: false,
    isActive: false,
    pressure: null,
    eligible: true,
    blocker: null,
    store: "macOS Keychain (claudish-accounts)",
    ...overrides,
  };
}

const pool: PoolDescription = {
  provider: "openai-codex",
  accounts: [],
  switchAt: 0.9,
  switchAtByWindow: {},
  strategy: "sticky",
  poolEnabled: true,
  dropped: [],
  sources: {} as PoolDescription["sources"],
};

function view(overrides: Partial<AccountDescription> = {}): AccountView {
  return accountView(row(overrides), pool, NOW);
}

describe("accountView", () => {
  test("a healthy account that is not in use is ready, with its email and plan", () => {
    const v = view();
    expect(v.status).toBe("ready");
    expect(v.label).toBe("work");
    expect(v.identity).toBe("me@example.com");
    expect(v.plan).toBe("pro");
    expect(v.usage).toEqual({ kind: "unknown", text: "usage unknown" });
    expect(v.lastSeen).toBe("not used yet");
    expect(v.loginCommand).toBe("claudish login codex work");
  });

  test("the account in use is active", () => {
    expect(view({ isActive: true }).status).toBe("active");
  });

  test("the identity is hidden when the label already is the email", () => {
    const r = row();
    r.record.label = "ME@example.com";
    expect(accountView(r, pool, NOW).identity).toBeNull();
  });

  test("a Claude account's uuid stands in when no email is known", () => {
    const r = row();
    r.record.identity = { accountUuid: "11111111-2222-3333-4444-555555555555" };
    expect(accountView(r, pool, NOW).identity).toBe("11111111-2222-3333-4444-555555555555");
  });

  test("the ChatGPT account id stands in when no email is known", () => {
    const r = row();
    r.record.identity = { chatgptAccountId: "chatgpt-1" };
    expect(accountView(r, pool, NOW).identity).toBe("chatgpt-1");
  });

  test("a needs-reauth blocker reads as needs-login with the account's login command", () => {
    const v = view({
      blocker: { kind: "needs-reauth", ref: row().ref },
      state: {
        needsReauth: {
          since: NOW,
          attempts: 2,
          lastReason: "invalid_grant",
          failedGeneration: 1,
          failedFingerprint: "fp",
        } as NonNullable<AccountDescription["state"]["needsReauth"]>,
      },
    });
    expect(v.status).toBe("needs-login");
    expect(v.needsLoginReason).toBe("invalid_grant");
  });

  test("an exhausted account carries its reset text", () => {
    const v = view({ blocker: { kind: "exhausted", ref: row().ref, resetAt: NOW + 3_600_000 } });
    expect(v.status).toBe("exhausted");
    expect(v.resetText).toContain("1h");
  });

  test("a disabled account is disabled", () => {
    const r = row({ blocker: { kind: "disabled", ref: row().ref } });
    r.record.enabled = false;
    expect(accountView(r, pool, NOW).status).toBe("disabled");
  });

  test("live windows past their threshold are flagged; expired ones read as refilled", () => {
    const v = view({
      state: {
        usage: {
          observedAt: NOW - 1000,
          windows: [
            { slot: "primary", displayId: "5h", usedFraction: 0.95, resetAt: NOW + 1000 },
            { slot: "secondary", displayId: "7d", usedFraction: 0.2 },
          ],
        },
      },
    });
    expect(v.usage).toEqual({
      kind: "windows",
      windows: [
        {
          name: "session",
          usedPercent: 95,
          resetsIn: "1m",
          resetsInMs: 1000,
          text: "session 95% used, resets in 1m",
          overThreshold: true,
          detail: expect.stringMatching(/^session 95% used, resets in 1m \(\d\d:\d\d\)$/),
        },
        {
          name: "week",
          usedPercent: 20,
          text: "week 20% used",
          overThreshold: false,
          detail: "week 20% used",
        },
      ],
    });
    const refilled = view({
      state: {
        usage: {
          observedAt: NOW - 10_000,
          windows: [{ slot: "primary", displayId: "5h", usedFraction: 0.95, resetAt: NOW - 1 }],
        },
      },
    });
    expect(refilled.usage).toEqual({ kind: "unknown", text: "refilled since last seen" });
  });

  test("control characters in vendor-supplied identity are removed", () => {
    const r = row();
    r.record.identity = { email: "a\u001b[31m@b.c", plan: "pro\u0007" };
    const v = accountView(r, pool, NOW);
    expect(v.identity).toBe("a[31m@b.c");
    expect(v.plan).toBe("pro");
  });

  test("last used is minutes since the last outcome; the store is never named", () => {
    expect(view({ state: { lastSeenAt: NOW - 5 * 60_000 } }).lastSeen).toBe("last used 5 min ago");
  });
});

describe("accountView of a Claude row", () => {
  function claudeRow(identity: AccountDescription["record"]["identity"]): AccountDescription {
    const base = row();
    return {
      ...base,
      ref: { provider: "native-anthropic", id: "acct_1", label: "work" },
      record: { ...base.record, provider: "native-anthropic", identity },
    };
  }

  test("the plan is the saved plan name", () => {
    const v = accountView(
      claudeRow({ accountUuid: "u", plan: "claude_max", planName: "Ultra" }),
      pool,
      NOW
    );
    expect(v.plan).toBe("Ultra");
  });

  test("with no plan name saved the plan is empty, never the subscription type's name", () => {
    const v = accountView(claudeRow({ accountUuid: "u", plan: "claude_max" }), pool, NOW);
    expect(v.plan).toBeNull();
  });
});
