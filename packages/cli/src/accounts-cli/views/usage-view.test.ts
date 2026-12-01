/**
 * The STATUS cell of `claudish usage`: an account whose stored login the
 * vendor rejected says `relogin required`, painted as a warning.
 */
import { setKeychainTestDeps } from "../../providers/keychain.js";

const refuse = () => {
  throw new Error("this test must not reach the keychain");
};
setKeychainTestDeps({ run: refuse, runAsync: refuse, spawnAsync: refuse });

const { expect, test } = await import("bun:test");
const { rowProblem, tableRowOf } = await import("./usage-view.js");
const { accountTable } = await import("./account-table.js");

type Row = Parameters<typeof tableRowOf>[0];
type View = Parameters<typeof tableRowOf>[1];

function row(holder?: "claude-code" | "claudish"): Row {
  return {
    ref: { provider: "native-anthropic", id: "65b4305ef926" },
    record: { identity: { accountUuid: "u-1", organizationUuid: "o-1" } },
    ...(holder ? { holder: { kind: holder } } : {}),
  } as unknown as Row;
}

function view(status: string, enabled = true): View {
  return {
    email: "a@example.com",
    label: "second",
    enabled,
    status,
    active: false,
    usage: { kind: "windows", windows: [] },
  } as unknown as View;
}

function statusCell(r: ReturnType<typeof tableRowOf>) {
  const lines = accountTable([r]);
  const body = lines[1] ?? [];
  const cell = body[body.length - 1];
  return cell ? { text: cell.text, style: cell.style } : undefined;
}

test("a row that needs a login says relogin required in the warning style", () => {
  const r = tableRowOf(row("claudish"), view("needs-login"), undefined);
  expect(r.status).toBe("relogin required");
  expect(statusCell(r)).toEqual({ text: "relogin required", style: "warn" });
});

test("the account Claude Code holds stays active even when claudish's copy is dead", () => {
  const r = tableRowOf(row("claude-code"), view("needs-login"), undefined);
  expect(r.status).toBe("active");
  expect(statusCell(r)).toEqual({ text: "active", style: "ok" });
});

test("Claude Code naming another account than its login holds says relogin required", () => {
  const shown = { accountUuid: "u-2", organizationUuid: "o-2" };
  const r = tableRowOf(row("claude-code"), view("ok"), undefined, shown as never);
  expect(statusCell(r)).toEqual({ text: "relogin required", style: "warn" });
});

test("no line under a relogin required row repeats the status", () => {
  const v = { ...view("needs-login"), loginCommand: "claudish login claude second" } as View;
  expect(rowProblem(v, tableRowOf(row("claudish"), v, undefined))).toBeUndefined();
});

test("the ACCOUNT cell takes the status colour: active ok, relogin required warn", () => {
  const accountCell = (r: ReturnType<typeof tableRowOf>) => (accountTable([r])[1] ?? [])[0]?.style;
  expect(accountCell(tableRowOf(row("claude-code"), view("ok"), undefined))).toBe("ok");
  expect(accountCell(tableRowOf(row("claudish"), view("needs-login"), undefined))).toBe("warn");
  expect(accountCell(tableRowOf(row("claudish"), view("ok"), undefined))).toBe("strong");
});

test("a rejected login says relogin required while the pool's retry window is open", () => {
  // The pool lifts the blocker for one retry; the stored rejection still stands.
  const r = {
    ...row("claudish"),
    state: { needsReauth: { since: 1, attempts: 13, lastReason: "invalid_grant" } },
  } as unknown as Row;
  expect(tableRowOf(r, view("ready"), undefined).status).toBe("relogin required");
});

test("a disabled row says disabled, not relogin required", () => {
  const r = tableRowOf(row("claudish"), view("needs-login", false), undefined);
  expect(r.status).toBe("disabled");
});

test("a row with a working login has no status", () => {
  const r = tableRowOf(row("claudish"), view("ok"), undefined);
  expect(r.status).toBeUndefined();
});
