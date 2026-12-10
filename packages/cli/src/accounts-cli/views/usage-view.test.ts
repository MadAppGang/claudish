/**
 * The STATUS cell of `claudish usage`: an account whose stored login the
 * vendor rejected says `log in again`, painted as a warning. Claude Code's
 * item and config file naming different accounts is never a reason to log in:
 * that row says `checking Claude Code's login`.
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

test("a row that needs a login says log in again in the warning style", () => {
  const r = tableRowOf(row("claudish"), view("needs-login"), undefined);
  expect(r.status).toBe("log in again");
  expect(statusCell(r)).toEqual({ text: "log in again", style: "warn" });
});

test("the account Claude Code holds stays active even when claudish's copy is dead", () => {
  const r = tableRowOf(row("claude-code"), view("needs-login"), undefined);
  expect(r.status).toBe("active");
  expect(statusCell(r)).toEqual({ text: "active", style: "ok" });
});

test("Claude Code naming another account than its login holds: checking, never log in again", () => {
  const shown = { accountUuid: "u-2", organizationUuid: "o-2" };
  const r = tableRowOf(row("claude-code"), view("ok"), undefined, shown as never);
  expect(statusCell(r)).toEqual({ text: "checking Claude Code's login", style: "plain" });
});

test("the config file naming a row claudish holds: checking, never log in again", () => {
  const shown = { accountUuid: "u-1", organizationUuid: "o-1" };
  const r = tableRowOf(row("claudish"), view("ok"), undefined, shown as never);
  expect(r.status).toBe("checking Claude Code's login");
});

test("a disagreement on a row whose own stored login was rejected says log in again", () => {
  const shown = { accountUuid: "u-1", organizationUuid: "o-1" };
  const r = tableRowOf(row("claudish"), view("needs-login"), undefined, shown as never);
  expect(r.status).toBe("log in again");
});

test("no line under a log in again row repeats the status", () => {
  const v = { ...view("needs-login"), loginCommand: "claudish login claude second" } as View;
  expect(rowProblem(v, tableRowOf(row("claudish"), v, undefined))).toBeUndefined();
});

test("the ACCOUNT cell takes the status colour: active ok, log in again warn", () => {
  const accountCell = (r: ReturnType<typeof tableRowOf>) => (accountTable([r])[1] ?? [])[0]?.style;
  expect(accountCell(tableRowOf(row("claude-code"), view("ok"), undefined))).toBe("ok");
  expect(accountCell(tableRowOf(row("claudish"), view("needs-login"), undefined))).toBe("warn");
  expect(accountCell(tableRowOf(row("claudish"), view("ok"), undefined))).toBe("strong");
});

test("a rejected login says log in again while the pool's retry window is open", () => {
  // The pool lifts the blocker for one retry; the stored rejection still stands.
  const r = {
    ...row("claudish"),
    state: { needsReauth: { since: 1, attempts: 13, lastReason: "invalid_grant" } },
  } as unknown as Row;
  expect(tableRowOf(r, view("ready"), undefined).status).toBe("log in again");
});

test("a disabled row says disabled, not log in again", () => {
  const r = tableRowOf(row("claudish"), view("needs-login", false), undefined);
  expect(r.status).toBe("disabled");
});

test("a row with a working login has no status", () => {
  const r = tableRowOf(row("claudish"), view("ok"), undefined);
  expect(r.status).toBeUndefined();
});

test("a row carries each window's time to its reset, for the week badge", () => {
  const v = {
    ...view("ok"),
    usage: {
      kind: "windows",
      windows: [
        {
          name: "week",
          usedPercent: 20,
          resetsIn: "1d 6h",
          resetsInMs: 30 * 3_600_000,
          overThreshold: false,
        },
      ],
    },
  } as unknown as View;
  const r = tableRowOf(row("claudish"), v, undefined);
  expect(r.windows[0]?.resetsInMs).toBe(30 * 3_600_000);
  const badge = (accountTable([r])[1] ?? []).find(
    (s) => s.column === "7D USED" && s.text === " 1d 6h "
  );
  expect(badge?.style).toBe("badge-ok");
});

test("the text painter draws a badge with a background colour", async () => {
  const { paintTable } = await import("./usage-view.js");
  const saved = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const [ok = "", warn = ""] = paintTable([
      [{ text: " 1d 6h ", style: "badge-ok" }],
      [{ text: " 4d ", style: "badge-warn" }],
    ]);
    // 40-47 is a classic background colour, 48;2 a truecolor one.
    const ESC = String.fromCharCode(27);
    const sgr = `${ESC}\\[[\\d;]*m`;
    const background = `${ESC}\\[(4[0-7]|48;2;[\\d;]+)m(${sgr})*`;
    expect(ok).toMatch(new RegExp(`${background} 1d 6h `));
    expect(warn).toMatch(new RegExp(`${background} 4d `));
    expect(ok).not.toBe(warn);
  } finally {
    if (saved !== undefined) process.env.NO_COLOR = saved;
  }
});
