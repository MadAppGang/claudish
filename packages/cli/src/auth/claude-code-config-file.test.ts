/**
 * Replacing `oauthAccount` in Claude Code's config file: only that value
 * changes, under `<file>.lock`, and an unreadable file is copied aside before
 * it is replaced. Scratch files only.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, expect, test } = await import("bun:test");
const fs = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const {
  ClaudeCodeConfigLockHeldError,
  readClaudeCodeConfig,
  spliceOauthAccount,
  writeClaudeCodeOauthAccount,
} = await import("./claude-code-config-file.js");

const scratch = fs.mkdtempSync(join(tmpdir(), "claudish-config-file-"));
afterAll(() => {
  setKeychainTestDeps(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

let n = 0;
function file(text: string | null): string {
  const path = join(scratch, `c${n++}`, ".claude.json");
  fs.mkdirSync(join(path, ".."), { recursive: true });
  if (text !== null) fs.writeFileSync(path, text);
  return path;
}

const H_BLOCK = { accountUuid: "h", emailAddress: "h@example.invalid", organizationUuid: "ho" };
const T_BLOCK = { accountUuid: "t", emailAddress: "t@example.invalid", organizationUuid: "to" };

const PRETTY = `{
  "numStartups": 12,
  "oauthAccount": {
    "accountUuid": "h",
    "emailAddress": "h@example.invalid",
    "organizationUuid": "ho"
  },
  "projects": {
    "/x": { "allowedTools": [] }
  },
  "text": "brace } and \\" quote"
}
`;

test("only the oauthAccount value changes; every other byte stays", () => {
  const next = spliceOauthAccount(PRETTY, T_BLOCK);
  expect(JSON.parse(next).oauthAccount).toEqual(T_BLOCK);
  const head = PRETTY.slice(0, PRETTY.indexOf('"oauthAccount": ') + 16);
  const tail = PRETTY.slice(PRETTY.indexOf('  "projects"') - 2);
  expect(next.startsWith(head)).toBe(true);
  expect(next.endsWith(tail)).toBe(true);
  const { oauthAccount: _a, ...rest } = JSON.parse(next);
  const { oauthAccount: _b, ...before } = JSON.parse(PRETTY);
  expect(rest).toEqual(before);
});

test("a file with no oauthAccount gets the key last, at the object's indent", () => {
  const next = spliceOauthAccount('{\n  "numStartups": 1\n}\n', T_BLOCK);
  expect(next.startsWith('{\n  "numStartups": 1,\n  "oauthAccount": {\n    "accountUuid"')).toBe(
    true
  );
  expect(JSON.parse(next)).toEqual({ numStartups: 1, oauthAccount: T_BLOCK });
  expect(JSON.parse(spliceOauthAccount("{}", T_BLOCK))).toEqual({ oauthAccount: T_BLOCK });
  expect(JSON.parse(spliceOauthAccount('{"a":1}', T_BLOCK))).toEqual({
    a: 1,
    oauthAccount: T_BLOCK,
  });
});

test("a nested oauthAccount key is not the top-level one", () => {
  const raw = '{"projects":{"oauthAccount":1},"oauthAccount":{"accountUuid":"h"}}';
  const next = JSON.parse(spliceOauthAccount(raw, T_BLOCK));
  expect(next.projects).toEqual({ oauthAccount: 1 });
  expect(next.oauthAccount).toEqual(T_BLOCK);
});

test("the write replaces the key under the lock, at mode 0600, and releases the lock", async () => {
  const path = file(PRETTY);
  expect(await writeClaudeCodeOauthAccount(path, T_BLOCK, 100)).toEqual({});
  const read = readClaudeCodeConfig(path);
  expect(read.kind === "ok" && read.account).toEqual(T_BLOCK);
  expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(`${path}.lock`)).toBe(false);
});

test("a missing file is created holding only the block", async () => {
  const path = file(null);
  await writeClaudeCodeOauthAccount(path, T_BLOCK, 100);
  expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({ oauthAccount: T_BLOCK });
});

test("an unreadable file is copied aside before it is replaced", async () => {
  const path = file('{"numStartups": 3, "oauthAccount": {');
  const result = await writeClaudeCodeOauthAccount(path, T_BLOCK, 100, { now: () => 42 });
  expect(result.salvagedTo).toBe(`${path}.unreadable-42`);
  expect(fs.readFileSync(`${path}.unreadable-42`, "utf8")).toBe(
    '{"numStartups": 3, "oauthAccount": {'
  );
  expect(fs.statSync(`${path}.unreadable-42`).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({ oauthAccount: T_BLOCK });
});

test("a lock Claude Code holds is waited for, then the write is refused unchanged", async () => {
  const path = file(PRETTY);
  fs.mkdirSync(`${path}.lock`);
  await expect(writeClaudeCodeOauthAccount(path, T_BLOCK, 60)).rejects.toBeInstanceOf(
    ClaudeCodeConfigLockHeldError
  );
  expect(fs.readFileSync(path, "utf8")).toBe(PRETTY);
  expect(fs.existsSync(`${path}.lock`)).toBe(true);
});

test("a lock abandoned for more than 10 s is taken over", async () => {
  const path = file(PRETTY);
  fs.mkdirSync(`${path}.lock`);
  const old = new Date(Date.now() - 11_000);
  fs.utimesSync(`${path}.lock`, old, old);
  await writeClaudeCodeOauthAccount(path, T_BLOCK, 60);
  const read = readClaudeCodeConfig(path);
  expect(read.kind === "ok" && read.account).toEqual(T_BLOCK);
});

test("a symbolic link is written through, and stays a link", async () => {
  const real = file(PRETTY);
  const link = join(scratch, `link${n++}.json`);
  fs.symlinkSync(real, link);
  await writeClaudeCodeOauthAccount(link, T_BLOCK, 100);
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  const read = readClaudeCodeConfig(real);
  expect(read.kind === "ok" && read.account).toEqual(T_BLOCK);
});

test("reading names the account, or says why there is none", () => {
  expect(readClaudeCodeConfig(file(null))).toEqual({ kind: "missing" });
  expect(readClaudeCodeConfig(file("[1]"))).toEqual({ kind: "unreadable" });
  const read = readClaudeCodeConfig(file(JSON.stringify({ oauthAccount: H_BLOCK })));
  expect(read.kind === "ok" && read.account).toEqual(H_BLOCK);
});
