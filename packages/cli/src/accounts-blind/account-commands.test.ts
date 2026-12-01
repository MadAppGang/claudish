import { setKeychainTestDeps } from "../providers/keychain.js";
setKeychainTestDeps({
  run() {
    throw new Error("unexpected keychain run");
  },
  runAsync() {
    throw new Error("unexpected async keychain run");
  },
  spawnAsync() {
    throw new Error("unexpected keychain spawn");
  },
});
const { installScratch } = await import("./scratch.js");
installScratch();
const { afterAll, expect, test } = await import("bun:test");
const { accountsCli } = await import("../accounts-cli/run.js");
const { isAccountVerbInvocation, parseAccountArgv } = await import("../accounts-cli/grammar.js");
afterAll(() => setKeychainTestDeps(null));

function noActions() {
  const actions: string[] = [];
  function deny(action: string): never {
    actions.push(action);
    throw new Error(`unexpected ${action}`);
  }
  return {
    actions,
    deps: {
      terminal: { stdinTTY: true, stdoutTTY: true },
      backendFor: async () => deny("backend"),
      selectAccount: async () => deny("account selector"),
      selectProvider: async () => deny("provider selector"),
    },
  };
}

for (const [names, verbs] of [
  [
    ["antigravity", "grok", "grok-subscription"],
    ["add", "switch"],
  ],
  [
    ["kimi", "kimi-coding", "muse", "meta-muse-code"],
    ["add", "switch", "usage"],
  ],
] as const) {
  for (const name of names)
    for (const verb of verbs) {
      test(`A.2 REQ-36: ${verb} ${name} reports not supported before any backend or selector`, async () => {
        const { actions, deps } = noActions();
        expect(await accountsCli([verb, name], deps)).toEqual({
          exitCode: 2,
          stdout: [],
          stderr: [`claudish ${verb} ${name}: not supported`],
        });
        expect(actions).toEqual([]);
      });
    }
}

for (const [argv, expected] of [
  [["add", "tests", "for", "x"], false],
  [["switch", "tracks"], false],
  [["add", "claude", "work"], true],
  [["usage", "glm"], true],
  [["switch"], true],
  [["stats", "on"], false],
  [["account", "claude"], false],
  [["logout", "claude"], false],
  [["quota", "claude"], false],
] as const) {
  test(`Q9 REQ-37: ${argv.join(" ")} is ${expected ? "an account command" : "outside account dispatch"}`, () => {
    expect(isAccountVerbInvocation(argv, (name) => ["claude", "glm"].includes(name))).toBe(
      expected
    );
  });
}

for (const verb of ["usage", "switch"]) {
  test(`A.2 REQ-38: ${verb} rejects a provider outside the account table`, async () => {
    const { actions, deps } = noActions();
    expect(await accountsCli([verb, "glm"], deps)).toEqual({
      exitCode: 2,
      stdout: [],
      stderr: [
        `claudish ${verb} glm: unknown provider; accounts are kept for claude, codex, antigravity, grok, kimi, muse.`,
      ],
    });
    expect(actions).toEqual([]);
  });
}

for (const [argv, fields] of [
  [["login", "codex", "work", "--enable"], { enable: true, account: "work" }],
  [["login", "claude", "work", "--rename", "side"], { rename: "side", account: "work" }],
  [["add", "claude", "--from-claude-code"], { fromClaudeCode: true }],
  [["remove", "codex", "work", "--disable"], { disable: true, account: "work" }],
  [["switch", "native-anthropic", "--follow", "off"], { follow: "off" }],
  [["switch", "claude", "--resume"], { resume: true }],
  [["stats", "openai-codex", "--since", "2d", "--json"], { sinceMs: 172800000, json: true }],
  [["usage", "codex", "--forecast", "--horizon", "3h"], { forecast: true, horizonMs: 10800000 }],
] as const) {
  test(`A.1 REQ-39: ${argv.join(" ")} retains its provider and options`, () => {
    expect(parseAccountArgv(argv)).toMatchObject({
      ok: true,
      command: {
        verb: argv[0],
        provider: { typed: argv[1] },
        ...fields,
      },
    });
  });
}
for (const argv of [
  ["login", "codex", "work", "--enable", "--rename", "side"],
  ["switch", "claude", "--follow", "sometimes"],
]) {
  test(`A.1 REQ-39: ${argv.join(" ")} is a usage error`, () => {
    expect(parseAccountArgv(argv)).toMatchObject({ ok: false, exitCode: 2 });
  });
}

test("A.4 REQ-40: cancelling the switch provider list changes nothing", async () => {
  const { actions, deps } = noActions();
  const lists: string[][] = [];
  const result = await accountsCli(["switch"], {
    ...deps,
    selectProvider: async (_verb, entries) => {
      lists.push(entries.map((entry) => entry.key).sort());
      return null;
    },
  });
  expect(lists).toEqual([["claude", "codex"]]);
  expect(result.exitCode).toBe(0);
  expect([...result.stdout, ...result.stderr]).toEqual(["Cancelled; nothing was changed."]);
  expect(actions).toEqual([]);
});
