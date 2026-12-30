import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ChildAuthControlDeps,
  childAuthControl,
  mergeUserSettingsIfPresent,
  modelPickerSources,
  settingsClaudeLoginToken,
  settingsCredentialFindings,
} from "./claude-runner.js";
import { harnessGatewaySettingsConflict, managedBaseUrlFindings } from "./harness-gateway.js";
import { subscriptionSettingsCheck } from "./launcher/claude-launch.js";
import { readManagedPolicy, readSettingsValue } from "./mcp-session/inherited-settings.js";
import { LOGIN, cli, put, standIn, temp } from "./test-helpers/claude-behaviour.js";
import type { ClaudishConfig } from "./types.js";

/**
 * Claude Code takes managed settings from five places, and a key in any of them signs a
 * session claudish calls the Claude subscription. The OS folders are fixed paths, so each
 * source is read here from a scratch folder, through the reader a launch uses.
 */

const SECRET = "fake-secret-0000";
const CLAUDE = "claude-sonnet-5";

let home: string;
beforeEach(() => {
  home = temp();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const config = { model: CLAUDE, claudeArgs: [] } as unknown as ClaudishConfig;
const env = (block: Record<string, unknown>) => ({ env: block });
const dropInDir = () => join(home, "managed-settings.d");
const plistPath = () => join(home, "com.anthropic.claudecode.plist");

function depsFor(managed: ChildAuthControlDeps["managed"]): ChildAuthControlDeps {
  return { home, cwd: join(home, "work"), managed };
}

function check(managed: ChildAuthControlDeps["managed"]) {
  const findings = settingsCredentialFindings(config, {}, depsFor(managed));
  return subscriptionSettingsCheck(findings, { bareName: true }).refusal;
}

function expectRefused(managed: ChildAuthControlDeps["managed"], file: string, name: string) {
  const refusal = check(managed);
  expect(refusal).toContain(`${file} sets ${name}`);
  expect(refusal).not.toContain(SECRET);
  const control = childAuthControl(config, {}, depsFor(managed));
  expect(control).toMatchObject({ controlled: false, where: file });
}

describe("a managed settings source that would sign a Claude subscription launch", () => {
  test("the base managed file", () => {
    const file = join(home, "managed-settings.json");
    put(file, env({ ANTHROPIC_API_KEY: SECRET }));
    expectRefused({ managedSettingsFile: file }, file, "ANTHROPIC_API_KEY");
  });

  test("a drop-in, with each kind of credential", () => {
    const file = join(dropInDir(), "50-auth.json");
    put(join(dropInDir(), "10-other.json"), { model: "opus" });
    const managed = { managedSettingsDropInDir: dropInDir() };
    put(file, env({ ANTHROPIC_API_KEY: SECRET }));
    expectRefused(managed, file, "ANTHROPIC_API_KEY");
    put(file, env({ ANTHROPIC_AUTH_TOKEN: SECRET }));
    expectRefused(managed, file, "ANTHROPIC_AUTH_TOKEN");
    put(file, { apiKeyHelper: `echo ${SECRET}` });
    expectRefused(managed, file, "an apiKeyHelper");
  });

  test("a managed preference plist", () => {
    put(plistPath(), "a plist");
    const managed = {
      managedPreferencePlists: [plistPath()],
      readPlist: () => JSON.stringify(env({ ANTHROPIC_API_KEY: SECRET })),
    };
    expectRefused(managed, plistPath(), "ANTHROPIC_API_KEY");
  });

  test.skipIf(process.platform !== "darwin")("a plist read by this machine's plutil", () => {
    put(
      plistPath(),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>env</key><dict><key>ANTHROPIC_API_KEY</key><string>${SECRET}</string></dict></dict></plist>`
    );
    expectRefused({ managedPreferencePlists: [plistPath()] }, plistPath(), "ANTHROPIC_API_KEY");
  });

  test("remote-settings.json, in the home the launch uses and in CLAUDE_CONFIG_DIR", () => {
    const file = join(home, ".claude", "remote-settings.json");
    put(file, env({ ANTHROPIC_API_KEY: SECRET }));
    expectRefused({ remoteSettingsFile: null }, file, "ANTHROPIC_API_KEY");

    const elsewhere = join(home, "elsewhere");
    put(join(elsewhere, "remote-settings.json"), env({ ANTHROPIC_AUTH_TOKEN: SECRET }));
    const findings = settingsCredentialFindings(
      config,
      { CLAUDE_CONFIG_DIR: elsewhere },
      depsFor({ remoteSettingsFile: null })
    );
    expect(findings).toEqual([
      { where: join(elsewhere, "remote-settings.json"), kind: "auth-token" },
    ]);
  });

  test("a drop-in too large to read", () => {
    const file = join(dropInDir(), "50-large.json");
    put(file, " ".repeat(8 * 1024 * 1024 + 1));
    expect(check({ managedSettingsDropInDir: dropInDir() })).toContain(
      `${file} could not be read or parsed`
    );
  });

  test("control: no managed source, or one with no credential, refuses nothing", () => {
    expect(check({})).toBeNull();
    put(join(dropInDir(), "10-other.json"), env({ SOMETHING_ELSE: "1" }));
    expect(check({ managedSettingsDropInDir: dropInDir(), remoteSettingsFile: null })).toBeNull();
  });
});

describe("a settings file that starts with a byte order mark", () => {
  const MARK = String.fromCharCode(0xfeff);
  const KEYED = env({ ANTHROPIC_API_KEY: SECRET });
  const encodings: BufferEncoding[] = ["utf-8", "utf16le"];

  function putMarked(file: string, encoding: BufferEncoding): string {
    put(file, "");
    writeFileSync(file, Buffer.from(MARK + JSON.stringify(KEYED), encoding));
    return file;
  }

  test.each(encodings)("in %s, a managed drop-in's key is a finding", (encoding) => {
    const file = putMarked(join(dropInDir(), "50-auth.json"), encoding);
    expectRefused({ managedSettingsDropInDir: dropInDir() }, file, "ANTHROPIC_API_KEY");
  });

  test.each(encodings)("in %s, a project file's key is a finding", (encoding) => {
    const file = putMarked(join(home, "work", ".claude", "settings.json"), encoding);
    expectRefused({}, file, "ANTHROPIC_API_KEY");
  });

  test.each(encodings)("in %s, a --settings file is found, merged and handed over", (encoding) => {
    const file = putMarked(join(home, "mine.json"), encoding);
    const launch = { quiet: true, claudeArgs: ["--settings", file] } as unknown as ClaudishConfig;
    expect(settingsCredentialFindings(launch, {}, depsFor({}))).toEqual([
      { where: file, kind: "api-key" },
    ]);
    expect(readSettingsValue(file)).toEqual(KEYED);
    const overlay = join(home, "overlay.json");
    put(overlay, {});
    const statusLine = { type: "command", command: "true", padding: 0 } as const;
    mergeUserSettingsIfPresent(launch, overlay, statusLine, true, false);
    expect(JSON.parse(readFileSync(overlay, "utf-8")).env).toEqual(KEYED.env);
  });

  test("an injected reader's text may start with the mark too", () => {
    const file = join(home, "work", ".claude", "settings.json");
    const readFile = (path: string): string => {
      if (path === file) return MARK + JSON.stringify(KEYED);
      throw new Error("missing");
    };
    const deps = { ...depsFor({}), readFile };
    expect(settingsCredentialFindings(config, {}, deps)).toEqual([
      { where: file, kind: "api-key" },
    ]);
  });
});

describe("a list in an env block, which Claude Code turns into its text", () => {
  const places = [
    ["a project file", () => join(home, "work", ".claude", "settings.json")],
    ["a managed drop-in", () => join(dropInDir(), "50-list.json")],
  ] as const;
  const managed = () => ({ managedSettingsDropInDir: dropInDir() });
  const findings = () => settingsCredentialFindings(config, {}, depsFor(managed()));

  test.each(places)("in %s, a key, a token and a header are refused", (_, place) => {
    const file = place();
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      put(file, env({ [name]: [SECRET] }));
      expectRefused(managed(), file, name);
    }
    put(file, env({ ANTHROPIC_CUSTOM_HEADERS: [`x-api-key: ${SECRET}`] }));
    expectRefused(managed(), file, "ANTHROPIC_CUSTOM_HEADERS");
  });

  test.each(places)("in %s, a base URL is a finding", (_, place) => {
    const file = place();
    put(file, env({ ANTHROPIC_BASE_URL: ["http://elsewhere.invalid"] }));
    expect(findings()).toEqual([{ where: file, kind: "base-url" }]);
  });

  test.each(places)("in %s, a login token is set, and an empty list clears it", (_, place) => {
    const loginToken = () => settingsClaudeLoginToken(config, {}, depsFor(managed()));
    put(place(), env({ CLAUDE_CODE_OAUTH_TOKEN: [SECRET] }));
    expect(loginToken()).toBe("set");
    put(place(), env({ CLAUDE_CODE_OAUTH_TOKEN: [] }));
    expect(loginToken()).toBe("cleared");
  });

  test.each(places)("control: in %s, an empty string or list is no credential", (_, place) => {
    for (const empty of ["", []]) {
      put(place(), env({ ANTHROPIC_API_KEY: empty, ANTHROPIC_BASE_URL: empty }));
      expect(findings()).toEqual([]);
    }
  });

  test("the gateway check sees a managed base URL in a list", () => {
    const file = join(dropInDir(), "50-list.json");
    put(file, env({ ANTHROPIC_BASE_URL: ["http://elsewhere.invalid"] }));
    expect(managedBaseUrlFindings(readManagedPolicy(managed(), {}, home))).toEqual([
      { where: file, kind: "base-url" },
    ]);
  });
});

describe("several managed sources", () => {
  const managed = () => ({ managedSettingsDropInDir: dropInDir(), remoteSettingsFile: null });
  const remote = () => join(home, ".claude", "remote-settings.json");
  const dropIn = () => join(dropInDir(), "50-token.json");
  const token = (value: string) => env({ CLAUDE_CODE_OAUTH_TOKEN: value });
  const loginToken = () => settingsClaudeLoginToken(config, {}, depsFor(managed()));

  test("a login token only some of them name is unknown: which source applies is not certain", () => {
    put(remote(), { model: "opus" });
    put(dropIn(), token(SECRET));
    expect(loginToken()).toBe("unknown");
    put(dropIn(), token(""));
    expect(loginToken()).toBe("unknown");
  });

  test("a login token they agree on is known, and one they disagree on is not", () => {
    put(remote(), token(SECRET));
    expect(loginToken()).toBe("set");
    put(dropIn(), token(SECRET));
    expect(loginToken()).toBe("set");
    put(dropIn(), token(""));
    expect(loginToken()).toBe("unknown");
  });

  test("none names it: the launch environment stands", () => {
    put(remote(), { model: "opus" });
    put(dropIn(), {});
    expect(loginToken()).toBe("absent");
  });

  test("a modelPicker is named by the source Claude Code ranks first", () => {
    put(remote(), { modelPicker: { options: [] } });
    put(dropIn(), { modelPicker: { options: [] } });
    expect(modelPickerSources(config, {}, depsFor(managed())).managed).toBe(remote());
  });

  test("a base URL both readers see is reported once", () => {
    put(dropIn(), env({ ANTHROPIC_BASE_URL: "http://elsewhere.invalid" }));
    const conflict = harnessGatewaySettingsConflict([
      ...settingsCredentialFindings(config, {}, depsFor(managed())),
      ...managedBaseUrlFindings(readManagedPolicy(managed(), { HOME: home }, home)),
    ]);
    expect(conflict).toBe(`harnessGateway is not used because ${dropIn()} sets ANTHROPIC_BASE_URL`);
  });
});

describe.skipIf(process.platform === "win32")("a Claude subscription launch", () => {
  const launch = () =>
    cli(home, ["--model", CLAUDE, "-y", "hi"], {
      ...standIn(home),
      CLAUDE_CODE_OAUTH_TOKEN: LOGIN,
    });
  const remote = () => join(home, ".claude", "remote-settings.json");

  test("is refused when server-managed settings hold a key", async () => {
    put(remote(), env({ ANTHROPIC_API_KEY: SECRET }));
    const r = await launch();
    const output = r.stdout + r.stderr;
    expect(output).toContain(`${remote()} sets ANTHROPIC_API_KEY`);
    expect(output).not.toContain(SECRET);
    expect(r.code).toBe(1);
    expect(existsSync(join(home, "child.json"))).toBe(false);
  }, 30_000);

  test("control: starts when they hold none", async () => {
    put(remote(), env({ SOMETHING_ELSE: "1" }));
    const r = await launch();
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(home, "child.json"))).toBe(true);
  }, 30_000);
});
