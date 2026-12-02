/**
 * The account grammar: the capability table, the strict argv parser, and the
 * predicate that decides whether a verb word is a command or a prompt.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { describe, expect, test } = await import("bun:test");
const { ACCOUNT_PROVIDERS_TABLE, ACCOUNT_VERBS, notSupportedLine, resolveProvider } = await import(
  "./capabilities.js"
);
const { isAccountVerbInvocation, parseAccountArgv } = await import("./grammar.js");

const known = (name: string) => resolveProvider(name) !== null || name === "glm";

describe("the capability table", () => {
  test("lists every provider claudish login serves, by key, in order", () => {
    expect(ACCOUNT_PROVIDERS_TABLE.map((p) => p.key)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "grok",
      "kimi",
      "muse",
    ]);
  });

  test("resolves each entry by every one of its names", () => {
    for (const entry of ACCOUNT_PROVIDERS_TABLE) {
      for (const name of entry.names) expect(resolveProvider(name)?.key).toBe(entry.key);
      expect(entry.names).toContain(entry.provider);
    }
    expect(resolveProvider("CLAUDE")?.key).toBe("claude");
    expect(resolveProvider("glm")).toBeNull();
  });

  test("only pools switch or add, and every provider removes", () => {
    for (const entry of ACCOUNT_PROVIDERS_TABLE) {
      expect(entry.verbs.has("remove")).toBe(true);
      expect(entry.verbs.has("login")).toBe(true);
      expect(entry.verbs.has("stats")).toBe(true);
      expect(entry.verbs.has("switch")).toBe(entry.accounts === "pool");
      expect(entry.verbs.has("add")).toBe(entry.accounts === "pool");
    }
  });
});

describe("an unsupported (verb, provider) pair", () => {
  const excluded: Array<[string, string]> = [];
  for (const entry of ACCOUNT_PROVIDERS_TABLE) {
    for (const verb of ACCOUNT_VERBS) {
      if (entry.verbs.has(verb)) continue;
      for (const name of entry.names) excluded.push([verb, name]);
    }
  }

  test("the table excludes the pairs the design names", () => {
    const keys = new Set(excluded.map(([v, n]) => `${v} ${n}`));
    for (const pair of [
      "switch kimi",
      "add grok-subscription",
      "usage kimi",
      "usage muse",
      "switch antigravity",
      "add muse",
    ]) {
      expect(keys.has(pair)).toBe(true);
    }
  });

  for (const [verb, name] of excluded) {
    test(`claudish ${verb} ${name} prints exactly one line and exits 2`, () => {
      for (const extra of [[], ["acct"], ["--yes"], ["--json"]]) {
        const parsed = parseAccountArgv([verb, name, ...extra]);
        expect(parsed).toEqual({
          ok: false,
          stderr: `claudish ${verb} ${name}: not supported`,
          exitCode: 2,
        });
      }
      expect(notSupportedLine(verb, name)).toBe(`claudish ${verb} ${name}: not supported`);
    });
  }
});

describe("parseAccountArgv", () => {
  test("an unknown provider is its own refusal, exit 2", () => {
    expect(parseAccountArgv(["usage", "glm"])).toEqual({
      ok: false,
      stderr:
        "claudish usage glm: unknown provider; accounts are kept for claude, codex, antigravity, grok, kimi, muse.",
      exitCode: 2,
    });
  });

  test("add and login are one verb with two names", () => {
    const add = parseAccountArgv(["add", "claude", "side"]);
    const login = parseAccountArgv(["login", "claude", "side"]);
    if (!add.ok || !login.ok) throw new Error("expected both to parse");
    expect(add.command.verb).toBe("add");
    expect(login.command.verb).toBe("login");
    expect({ ...add.command, verb: "login" }).toEqual(login.command);
  });

  test("parses each verb's flags", () => {
    const parsed = (argv: string[]) => {
      const r = parseAccountArgv(argv);
      if (!r.ok) throw new Error(r.stderr);
      return r.command;
    };
    expect(parsed(["login", "codex", "work", "--enable"]).enable).toBe(true);
    expect(parsed(["login", "codex", "work", "--rename", "home"]).rename).toBe("home");
    expect(parsed(["add", "claude", "--from-claude-code"]).fromClaudeCode).toBe(true);
    const remove = parsed(["remove", "codex", "default", "--yes", "--delete-file"]);
    expect([remove.yes, remove.deleteFile, remove.disable]).toEqual([true, true, false]);
    expect(parsed(["remove", "claude", "work", "--disable"]).disable).toBe(true);
    expect(parsed(["switch", "claude", "--resume"]).resume).toBe(true);
    expect(parsed(["switch", "claude", "--follow", "off"]).follow).toBe("off");
    const follow = parsed([
      "switch",
      "claude",
      "--id",
      "aaaaaaaaaaaa",
      "--if-exhausted",
      "bbbbbbbbbbbb",
      "--item",
      "k",
    ]);
    expect([follow.id, follow.ifExhausted, follow.item]).toEqual([
      "aaaaaaaaaaaa",
      "bbbbbbbbbbbb",
      "k",
    ]);
    const usage = parsed(["usage", "codex", "--forecast", "--horizon", "36h", "--json"]);
    expect([usage.forecast, usage.horizonMs, usage.json]).toEqual([true, 36 * 3_600_000, true]);
    expect(parsed(["usage", "--refresh"]).refresh).toBe(true);
    expect(parsed(["usage"]).provider).toBeUndefined();
    expect(parsed(["stats", "claude", "work", "--since", "7d"]).sinceMs).toBe(7 * 86_400_000);
    expect(parsed(["switch", "claude", "side"]).account).toBe("side");
    expect(parsed(["remove", "kimi"]).provider?.entry.key).toBe("kimi");
    expect(parsed(["usage", "claude", "--help"]).help).toBe(true);
  });

  const refused: Array<[string[], string]> = [
    [["switch", "claude", "a", "b"], "names one account"],
    [["switch", "claude", "a", "--resume"], "--resume takes nothing else"],
    [["switch", "claude", "--follow", "maybe"], "--follow takes on or off"],
    [["switch", "codex", "--follow", "on"], "--follow applies to claude only"],
    [["switch", "claude", "a", "--follow", "on"], "--follow takes nothing else"],
    [["switch", "claude", "--if-exhausted", "x"], "--if-exhausted needs --id and --item"],
    [["login", "codex", "a", "--enable", "--rename", "b"], "--enable and --rename"],
    [["login", "codex", "--enable"], "--enable needs an account"],
    [["login", "codex", "--from-claude-code"], "--from-claude-code applies to claude only"],
    [["login", "kimi", "work"], "takes no account name"],
    [["login", "kimi", "--enable"], "takes no account name"],
    [["remove", "claude", "a", "--delete-file"], "--delete-file applies to codex only"],
    [["remove", "codex", "a", "--delete-file", "--disable"], "--disable and --delete-file"],
    [["remove", "grok", "--disable"], "takes no account name"],
    [["usage", "claude", "--forecast"], "--forecast applies to codex only"],
    [["usage", "codex", "--horizon", "3d"], "--horizon needs --forecast"],
    [["usage", "codex", "--forecast", "--horizon", "9d"], "--horizon must be between 1h and 7d"],
    [["stats", "codex", "--since", "soon"], "--since takes a duration"],
    [["usage", "codex", "--yes"], "unknown flag --yes"],
    [["remove", "codex", "--id"], "--id needs exactly one value"],
    [["remove", "codex", "--id", "a", "--id", "b"], "--id needs exactly one value"],
  ];
  for (const [argv, problem] of refused) {
    test(`refuses ${argv.join(" ")} with exit 2`, () => {
      const parsed = parseAccountArgv(argv);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.exitCode).toBe(2);
      expect(parsed.stderr).toContain(problem);
      expect(parsed.stderr.startsWith(`claudish ${argv[0]}`)).toBe(true);
    });
  }
});

describe("verb or prompt", () => {
  const cases: Array<[string[], boolean]> = [
    [["add", "tests", "for", "x"], false],
    [["remove", "the", "dead", "code"], false],
    [["switch", "to", "tabs"], false],
    [["stats", "on"], false],
    [["usage"], true],
    [["usage", "--json"], true],
    [["add"], true],
    [["add", "claude"], true],
    [["switch", "claude", "side"], true],
    [["usage", "glm"], true],
    [["login", "native-anthropic"], true],
    [["-y", "switch", "codex"], true],
    [["switch", "--id", "aaaaaaaaaaaa", "claude"], true],
    [["add", "--model", "x", "tests"], false],
    [["fix", "the", "switch", "claude"], false],
  ];
  for (const [argv, verb] of cases) {
    test(`${argv.join(" ")} -> ${verb ? "verb" : "prompt"}`, () => {
      expect(isAccountVerbInvocation(argv, known)).toBe(verb);
    });
  }
});

test("SUBCOMMAND_WORDS has every account verb and none of the removed words", async () => {
  const { SUBCOMMAND_WORDS } = await import("../pane/pane-launch.js");
  for (const verb of ACCOUNT_VERBS) expect(SUBCOMMAND_WORDS).toContain(verb);
  for (const gone of ["account", "logout", "quota"]) expect(SUBCOMMAND_WORDS).not.toContain(gone);
});
