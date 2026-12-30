import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeUserSettingsIfPresent, settingsCredentialFindings } from "./claude-runner.js";
import { subscriptionSettingsCheck } from "./launcher/claude-launch.js";
import { readSettingsValue } from "./mcp-session/inherited-settings.js";
import { cli, put, standIn } from "./test-helpers/claude-behaviour.js";
import type { ClaudishConfig } from "./types.js";

/** A `--settings` value may be inline JSON holding a secret, so claudish never prints one. */

const SECRET = "fake-secret-0000";
const INLINE = `{"env":{"EXAMPLE_TOKEN":"${SECRET}"}}`;
/** Inline JSON with its opening brace lost, so it reads as a path. */
const MISTYPED = `"env":{"EXAMPLE_TOKEN":"${SECRET}"}}`;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "claudish-settings-warning-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function warningsFor(value: string): string {
  const temp = join(home, "overlay.json");
  writeFileSync(temp, "{}");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const config = { quiet: false, claudeArgs: ["--settings", value] } as ClaudishConfig;
    mergeUserSettingsIfPresent(
      config,
      temp,
      { type: "command", command: "true", padding: 0 },
      true,
      false
    );
    expect(config.claudeArgs).toEqual([]);
    return warn.mock.calls.flat().join("\n");
  } finally {
    warn.mockRestore();
  }
}

describe("the warning for a --settings value that cannot be merged", () => {
  test("inline JSON that does not parse is not printed", () => {
    expect(warningsFor(` ${INLINE.slice(0, -1)}`)).toBe(
      "[claudish] Warning: could not merge user settings: the inline --settings value is not valid JSON"
    );
  });

  test("a value that is neither inline JSON nor an existing file is not printed", () => {
    expect(warningsFor(MISTYPED)).toBe(
      "[claudish] Warning: could not merge user settings: the --settings value could not be read as a file"
    );
  });

  test("an existing file is named", () => {
    const file = join(home, "broken.json");
    writeFileSync(file, SECRET);
    expect(warningsFor(file)).toBe(`[claudish] Warning: could not merge user settings: ${file}`);
  });
});

describe("the refusal for a --settings value that cannot be read", () => {
  const whereOf = (value: string) => {
    const config = { claudeArgs: ["--setting-sources", "", "--settings", value] };
    const deps = { home, cwd: home, managed: {} };
    return settingsCredentialFindings(config as unknown as ClaudishConfig, {}, deps);
  };

  test("mistyped inline JSON is named by its flag, never by its value", () => {
    const findings = whereOf(MISTYPED);
    expect(findings).toEqual([{ where: "--settings", kind: "unreadable" }]);
    expect(subscriptionSettingsCheck(findings, { bareName: false }).refusal).not.toContain(SECRET);
  });

  test("a file is named by its path, a missing one too", () => {
    const file = join(home, "broken.json");
    writeFileSync(file, "{");
    expect(whereOf(file)).toEqual([{ where: file, kind: "unreadable" }]);
    const missing = join(home, "missing.json");
    expect(whereOf(missing)).toEqual([{ where: missing, kind: "unreadable" }]);
  });
});

describe("the MCP server's error for a --settings value that cannot be read", () => {
  test("inline JSON that does not parse is not in it, nor the parser's text", () => {
    expect(() => readSettingsValue(INLINE.slice(0, -1))).toThrow(
      /^invalid_args: settings inline --settings value is not valid JSON$/
    );
  });

  test("mistyped inline JSON is not in it", () => {
    expect(() => readSettingsValue(MISTYPED)).toThrow(
      /^invalid_args: settings --settings value cannot be read as a file$/
    );
  });

  test("a missing file is named", () => {
    const missing = join(home, "missing.json");
    expect(() => readSettingsValue(missing)).toThrow(
      `invalid_args: settings ${missing} cannot be read`
    );
  });
});

test.skipIf(process.platform === "win32")(
  "a launch prints no inline --settings value it forwards",
  async () => {
    put(join(home, "config.json"), {});
    const args = ["--model", "ollama@llama3.2", `--settings=${INLINE}`, "--settings", INLINE];
    const env: Record<string, string> = {
      ...standIn(home),
      CLAUDISH_CONFIG: join(home, "config.json"),
    };
    const r = await cli(home, [...args, "--verbose", "-y", "hi"], env);
    const output = r.stdout + r.stderr;
    expect(r.code, output).toBe(0);
    expect(existsSync(env.T_CHILD_RECORD)).toBe(true);
    expect(output).toContain("[claudish] Arguments: --settings");
    expect(output).not.toContain(SECRET);
  },
  30_000
);
