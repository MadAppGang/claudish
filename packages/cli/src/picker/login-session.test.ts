/**
 * One login program run under the login dialog, over a fake child: its output
 * becomes the dialog's lines, a code typed in the dialog goes to its stdin and
 * shows masked, esc stops it, and its exit code ends the session.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { EventEmitter } = await import("node:events");
const { PassThrough } = await import("node:stream");
const { LoginSession } = await import("./login-session.js");

function fakeChild() {
  const child = new EventEmitter() as InstanceType<typeof EventEmitter> & {
    stdout: InstanceType<typeof PassThrough>;
    stderr: InstanceType<typeof PassThrough>;
    stdin: InstanceType<typeof PassThrough>;
    kill: (signal?: NodeJS.Signals) => boolean;
    killed: NodeJS.Signals[];
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = [];
  child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
    child.killed.push(signal);
    return true;
  };
  const written: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  return { child, written };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the child's output becomes the session's lines and prompt", async () => {
  const { child } = fakeChild();
  const session = new LoginSession(child);
  let updates = 0;
  session.subscribe(() => updates++);
  child.stdout.write("Opening browser to sign in…\nPaste code here if prompted > ");
  await tick();
  expect(session.state().lines).toEqual([
    "Opening browser to sign in…",
    "Paste code here if prompted >",
  ]);
  expect(session.state().prompt).toBe("Paste code here if prompted >");
  expect(updates).toBeGreaterThan(0);
});

test("a submitted code goes to the child's stdin and shows masked", async () => {
  const { child, written } = fakeChild();
  const session = new LoginSession(child);
  child.stdout.write("Paste code here if prompted > ");
  await tick();
  session.submit("abc#def");
  await tick();
  expect(written.join("")).toBe("abc#def\n");
  expect(session.state().lines).toEqual(["Paste code here if prompted > *******"]);
  expect(session.state().prompt).toBeNull();
});

test("the exit code ends the session", async () => {
  const { child } = fakeChild();
  const session = new LoginSession(child);
  child.stdout.write("Login successful.\n");
  child.emit("exit", 0, null);
  expect(await session.done).toBe(0);
  expect(session.state().exit).toBe(0);
});

test("a child ended by a signal ends the session with 1", async () => {
  const { child } = fakeChild();
  const session = new LoginSession(child);
  child.emit("exit", null, "SIGTERM");
  expect(await session.done).toBe(1);
});

test("cancel stops the child", async () => {
  const { child } = fakeChild();
  const session = new LoginSession(child);
  expect(session.cancelled).toBe(false);
  session.cancel();
  expect(child.killed).toEqual(["SIGTERM"]);
  expect(session.cancelled).toBe(true);
});

test("a child that cannot start rejects", async () => {
  const { child } = fakeChild();
  const session = new LoginSession(child);
  child.emit("error", new Error("spawn claude ENOENT"));
  await expect(session.done).rejects.toThrow("ENOENT");
});
