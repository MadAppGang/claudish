/**
 * Which Claude Code settings file the account-moves sync may write. Under a test run with no
 * environment handed in, none: whatever NODE_ENV says. Under a test run with one handed in, never
 * the real home's file. Nothing here reads or writes a settings file.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeConfigFileFor } from "./pool-claude.js";

const savedNodeEnv = process.env.NODE_ENV;
afterEach(() => {
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedNodeEnv;
});

test("a test run with no environment handed in gets no file, even with NODE_ENV exported", async () => {
  process.env.NODE_ENV = "production";
  expect(await claudeCodeConfigFileFor({})).toBeNull();
});

test("a test run whose environment points at the real home gets no file", async () => {
  // A stand-in for the real home: the real account home's files are never looked at.
  const scratch = mkdtempSync(join(tmpdir(), "claudish-config-path-"));
  try {
    const home = join(scratch, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    expect(await claudeCodeConfigFileFor({ env: { HOME: home } }, { realHome: home })).toBeNull();
    expect(
      await claudeCodeConfigFileFor(
        { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") } },
        { realHome: home }
      )
    ).toBeNull();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a scratch environment handed in names its own file", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "claudish-config-path-"));
  try {
    mkdirSync(join(scratch, "cfg"));
    expect(
      await claudeCodeConfigFileFor({
        env: { HOME: join(scratch, "home"), CLAUDE_CONFIG_DIR: join(scratch, "cfg") },
      })
    ).toBe(join(scratch, "cfg", ".claude.json"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a scratch settings file that is a link to the real home's file gets no file", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "claudish-config-path-"));
  try {
    // A stand-in for the real home, holding the file the link points at.
    const fakeHome = join(scratch, "fakehome");
    mkdirSync(fakeHome);
    writeFileSync(join(fakeHome, ".claude.json"), "{}");
    mkdirSync(join(scratch, "cfg"));
    symlinkSync(join(fakeHome, ".claude.json"), join(scratch, "cfg", ".claude.json"));
    const env = { HOME: join(scratch, "home"), CLAUDE_CONFIG_DIR: join(scratch, "cfg") };
    expect(await claudeCodeConfigFileFor({ env }, { realHome: fakeHome })).toBeNull();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a scratch settings file that is a link out of the temporary folders gets no file", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "claudish-config-path-"));
  try {
    mkdirSync(join(scratch, "cfg"));
    symlinkSync("/etc/hosts", join(scratch, "cfg", ".claude.json"));
    const env = { HOME: join(scratch, "home"), CLAUDE_CONFIG_DIR: join(scratch, "cfg") };
    expect(await claudeCodeConfigFileFor({ env })).toBeNull();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
