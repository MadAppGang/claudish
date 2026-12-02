import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeConfigDir, claudeCodeGlobalConfigPath } from "./claude-code-facts.js";

// Claude Code's rule, measured on 2.1.325: unset → `~/.claude`; any string value,
// empty and whitespace-only included → `resolve(cwd, value.normalize("NFC"))`.
describe("claudeCodeConfigDir follows Claude Code's CLAUDE_CONFIG_DIR rule", () => {
  // REGRESSION: an empty CLAUDE_CONFIG_DIR was treated as unset and answered ~/.claude
  test("an empty value resolves to the working directory", () => {
    expect(claudeCodeConfigDir({ HOME: "/h", CLAUDE_CONFIG_DIR: "" }, "/w")).toBe("/w");
  });

  // REGRESSION: a CLAUDE_CONFIG_DIR with surrounding spaces was trimmed
  test("a value with surrounding spaces is taken as given and resolved against cwd", () => {
    expect(claudeCodeConfigDir({ CLAUDE_CONFIG_DIR: " /x " }, "/w")).toBe("/w/ /x ");
  });

  // REGRESSION: a decomposed CLAUDE_CONFIG_DIR was not NFC-normalized
  test("a decomposed value is NFC-normalized", () => {
    expect(claudeCodeConfigDir({ CLAUDE_CONFIG_DIR: "café" }, "/w")).toBe("/w/café");
  });

  // REGRESSION: a relative CLAUDE_CONFIG_DIR resolved against process.cwd(), ignoring the given cwd
  test("a relative value resolves against the given cwd", () => {
    expect(claudeCodeConfigDir({ CLAUDE_CONFIG_DIR: "rel" }, "/w")).toBe("/w/rel");
  });

  test("unset falls back to .claude under HOME", () => {
    expect(claudeCodeConfigDir({ HOME: "/h" }, "/w")).toBe("/h/.claude");
  });
});

describe("claudeCodeGlobalConfigPath", () => {
  // Measured on Claude Code 2.1.325: an empty value moves the config dir to cwd,
  // but `.claude.json` stays under HOME.
  test("an empty value reads .claude.json under HOME", () => {
    expect(claudeCodeGlobalConfigPath({ HOME: "/h", CLAUDE_CONFIG_DIR: "" }, "/w")).toBe(
      "/h/.claude.json"
    );
  });

  // REGRESSION: the global config path trimmed CLAUDE_CONFIG_DIR before resolving it
  test("a value with surrounding spaces keeps them", () => {
    expect(claudeCodeGlobalConfigPath({ HOME: "/h", CLAUDE_CONFIG_DIR: " /x " }, "/w")).toBe(
      "/w/ /x /.claude.json"
    );
  });

  // Claude Code 2.1.333's `nE`: a non-empty legacy `<config dir>/.config.json` wins.
  test("a non-empty legacy .config.json in the config dir is the file", () => {
    const home = mkdtempSync(join(tmpdir(), "claudish-legacy-config-"));
    try {
      mkdirSync(join(home, ".claude"));
      writeFileSync(join(home, ".claude", ".config.json"), "{}");
      expect(claudeCodeGlobalConfigPath({ HOME: home }, "/w")).toBe(
        join(home, ".claude", ".config.json")
      );
      writeFileSync(join(home, ".claude", ".config.json"), "");
      expect(claudeCodeGlobalConfigPath({ HOME: home }, "/w")).toBe(join(home, ".claude.json"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // `SD()`: a custom OAuth URL names the file `.claude-custom-oauth.json`.
  test("a custom OAuth URL adds the -custom-oauth suffix", () => {
    expect(
      claudeCodeGlobalConfigPath({ HOME: "/h", CLAUDE_CODE_CUSTOM_OAUTH_URL: "https://x" }, "/w")
    ).toBe("/h/.claude-custom-oauth.json");
  });
});
