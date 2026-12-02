/**
 * Claude Code's login output as the login dialog shows it: escape sequences
 * gone (the URL comes wrapped in an OSC 8 link), the code prompt that ends
 * with no newline recognised, the line after it on a line of its own, and
 * anything token-shaped redacted.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { LoginOutput, cleanLine } = await import("./login-output.js");

const URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile&state=xyz";
const LINKED = `\x1b]8;;${URL}\x07${URL}\x1b]8;;\x07`;

test("the login's lines in order, the URL whole and without its link escapes", () => {
  const out = new LoginOutput();
  out.feed("stdout", "Opening browser to sign in…\n");
  out.feed("stdout", `If the browser didn't open, visit:\n${LINKED}\n`);
  expect(out.lines()).toEqual([
    "Opening browser to sign in…",
    "If the browser didn't open, visit:",
    URL,
  ]);
  expect(out.prompt()).toBeNull();
});

test("the code prompt, written with no newline, is the prompt", () => {
  const out = new LoginOutput();
  out.feed("stdout", "Opening browser to sign in…\nPaste code here if prompted > ");
  expect(out.prompt()).toBe("Paste code here if prompted >");
  expect(out.lines()).toEqual(["Opening browser to sign in…", "Paste code here if prompted >"]);
});

test("a line written after the prompt starts a line of its own", () => {
  const out = new LoginOutput();
  out.feed("stdout", "Paste code here if prompted > ");
  out.feed("stdout", "Login successful.\n");
  expect(out.lines()).toEqual(["Paste code here if prompted >", "Login successful."]);
  expect(out.prompt()).toBeNull();
});

test("an answered prompt shows the answer masked", () => {
  const out = new LoginOutput();
  out.feed("stdout", "Paste code here if prompted > ");
  out.answer(5);
  expect(out.lines()).toEqual(["Paste code here if prompted > *****"]);
  expect(out.prompt()).toBeNull();
});

test("a line split across chunks, and an escape split across chunks, come out whole", () => {
  const out = new LoginOutput();
  out.feed("stdout", "Logged \x1b[1");
  out.feed("stdout", "min\x1b[0m\n");
  expect(out.lines()).toEqual(["Logged in"]);
});

test("stderr lines join the same list; a carriage return keeps what was written after it", () => {
  const out = new LoginOutput();
  out.feed("stdout", "one\n");
  out.feed("stderr", "OAuth error: denied\r\n");
  out.feed("stdout", "spinner\rdone\n");
  expect(out.lines()).toEqual(["one", "OAuth error: denied", "done"]);
});

test("a token-shaped value is redacted before it is shown", () => {
  const line = cleanLine("token sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ");
  expect(line).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
});
