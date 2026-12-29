import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { AllowanceViewAccount } from "./view.js";

const scratch = mkdtempSync(join(tmpdir(), "claudish-login-ends-"));
const keys = ["HOME", "CLAUDE_CONFIG_DIR", "CLAUDISH_ACCOUNTS_DIR"] as const;
const previous = keys.map((key) => process.env[key]);
for (const key of keys) {
  const dir = join(scratch, key);
  mkdirSync(dir);
  process.env[key] = dir;
}
function forbidden(): never {
  throw new Error("unexpected Keychain access");
}
setKeychainTestDeps({
  platform: () => "darwin",
  run: forbidden,
  runAsync: forbidden,
  spawnAsync: forbidden,
});
afterAll(() => {
  setKeychainTestDeps(null);
  for (const [index, key] of keys.entries()) {
    const value = previous[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const { ALLOWANCE_DARK: c } = await import("./colors.js");
const { leftNowLines } = await import("./forecast.js");
const { GOLDEN_NOW: now, eightAccountView, textOf } = await import("./test-views.js");

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const base = eightAccountView();
const accounts = ["North", "West", "East"].map(
  (label, i): AllowanceViewAccount => ({
    ...base.accounts[0]!,
    label,
    number: i + 1,
    active: i === 0,
  })
);
const view = { ...base, accounts, nextAccount: 2 };

function rows(patches: Partial<AllowanceViewAccount>[] = [], columns = 160) {
  return leftNowLines(
    { ...view, accounts: accounts.map((a, i) => ({ ...a, ...patches[i] })) },
    now,
    c,
    columns
  );
}

function inkForEnd(parts: ReturnType<typeof rows>[number], label: string) {
  const ink = parts.find((p) => typeof p !== "string" && p.text.includes(label));
  return typeof ink === "string" ? undefined : ink?.color;
}

test.each([
  [2 * D + 23 * H, "ends in 2d", c.warn],
  [23 * H + 59 * M, "ends in 23h", c.warn],
  [59 * M, "ends in 59m", c.warn],
  [1, "ends in 1m", c.warn],
  [0, "login ended", c.bad],
  [-M, "login ended", c.bad],
])("an end offset of %i ms shows %s beside the name", (offset, label, ink) => {
  const east = rows([{}, {}, { loginEndsAt: now + offset }])[3]!;
  expect(textOf(east)).toMatch(new RegExp(`East +${label} +`, "u"));
  expect(inkForEnd(east, label)).toBe(ink);
});

test("active and next keep their state before the countdown", () => {
  const loginEndsAt = now + 2 * D;
  const drawn = rows([{ loginEndsAt }, { loginEndsAt }]);
  expect(textOf(drawn[1]!)).toMatch(/North +active · ends in 2d +/u);
  expect(textOf(drawn[2]!)).toMatch(/West +next · ends in 2d +/u);
});

test("a row that already says log in again ignores its end time", () => {
  const relogin = { relogin: true } as const;
  const before = rows([{}, {}, relogin]);
  expect(textOf(before[3]!)).toContain("log in again");
  expect(rows([{}, {}, { ...relogin, loginEndsAt: now }])).toEqual(before);
});

test("no end time preserves all the original account states", () => {
  const [, north, west, east] = rows().map(textOf);
  expect(north).toMatch(/North +active +/u);
  expect(west).toMatch(/West +next +/u);
  expect(east).toMatch(/East +45%/u);
  for (const row of [north, west, east]) expect(row).not.toMatch(/ends in|login ended/u);
});

test("the renderer uses the supplied end time without adding a warning horizon", () => {
  expect(textOf(rows([{}, {}, { loginEndsAt: now + 30 * D }])[3]!)).toContain("ends in 30d");
});

test.each([160, 120, 80])("the next column stays aligned within %i cells", (columns) => {
  const rendered = rows(
    [{ loginEndsAt: now + D }, { loginEndsAt: now }, { loginEndsAt: now + 2 * D }],
    columns
  ).map(textOf);
  for (const line of rendered) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
  const starts = rendered.slice(1).map((line) => {
    const at = line.indexOf("45%");
    expect(at).toBeGreaterThan(-1);
    return Bun.stringWidth(line.slice(0, at));
  });
  expect(starts).toEqual([starts[0], starts[0], starts[0]]);
});
