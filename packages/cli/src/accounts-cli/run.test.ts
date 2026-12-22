/**
 * `accountsCli` with its own login runner: a login started from the selector reaches the login
 * dialog with every argument the login gave the runner, the note included. Only the dialog's
 * entry point is replaced; no program runs and nothing is drawn.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, expect, spyOn, test } = await import("bun:test");
const dialog = await import("../picker/login-dialog-run.js");
const { accountsCli } = await import("./run.js");
type AccountBackend = import("./backend.js").AccountBackend;
type LoginRunner = import("./backend.js").LoginRunner;

const shown = spyOn(dialog, "runLoginDialog").mockImplementation(async () => 0);
afterAll(() => {
  shown.mockRestore();
  setKeychainTestDeps(null);
});

test("a login chosen in the selector hands every argument, the note too, to the dialog", async () => {
  const call: Required<Parameters<LoginRunner>> = [
    "/opt/claude/bin/claude",
    ["auth", "login"],
    { HOME: "/nowhere" },
    "Current login not saved.",
  ];
  const backend: AccountBackend = {
    loginDecidesAccount: true,
    rows: async () => [],
    signIn: async (_target, { runLogin }) => [`exit ${await runLogin?.(...call)}`],
    remove: async () => [],
    stats: async () => [],
  };
  const result = await accountsCli(["login"], {
    backendFor: async () => backend,
    selectProvider: async (_verb, entries) => entries.find((e) => e.key === "claude") ?? null,
    terminal: { stdinTTY: true, stdoutTTY: true },
  });

  expect(result.stdout).toEqual(["exit 0"]);
  expect(shown.mock.calls).toEqual([["login claude", ...call]]);
});
