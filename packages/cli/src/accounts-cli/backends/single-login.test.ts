/**
 * `usage <single-login provider> --json` prints the quota adapter's reading as
 * JSON, never the rendered box.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { describe, expect, test } = await import("bun:test");
const { parseAccountArgv } = await import("../grammar.js");
const { runAccountCommand } = await import("../dispatch.js");
const { resolveProvider } = await import("../capabilities.js");
const { singleLoginBackend } = await import("./single-login.js");

const terminal = { stdinTTY: false, stdoutTTY: false };

async function usage(name: string, json: boolean) {
  const entry = resolveProvider(name);
  if (!entry) throw new Error(`no provider ${name}`);
  const read: string[] = [];
  const logins: (string | undefined)[] = [];
  const backend = singleLoginBackend(entry, {
    quotaLines: async (adapter, o) => {
      read.push(`lines:${adapter}`);
      logins.push(o?.loginName);
      return ["\x1b[1m  box line\x1b[0m"];
    },
    quotaReading: async (adapter, o) => {
      read.push(`reading:${adapter}`);
      logins.push(o?.loginName);
      return { provider: adapter, plan: { label: "Plan", windows: [] } };
    },
  });
  const parsed = parseAccountArgv(json ? ["usage", name, "--json"] : ["usage", name]);
  if (!parsed.ok) throw new Error(parsed.stderr);
  const result = await runAccountCommand(parsed.command, {
    backendFor: async () => backend,
    terminal,
  });
  return { result, read, logins };
}

describe("usage of a single-login provider", () => {
  for (const name of ["grok", "antigravity"]) {
    test(`${name} --json prints the reading as JSON`, async () => {
      const { result, read } = await usage(name, true);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.join("\n"));
      expect(parsed.plan).toEqual({ label: "Plan", windows: [] });
      expect(read).toEqual([`reading:${parsed.provider}`]);
    });

    test(`${name} without --json prints the box`, async () => {
      const { result, read } = await usage(name, false);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toEqual(["\x1b[1m  box line\x1b[0m"]);
      expect(read).toHaveLength(1);
      expect(read[0]).toStartWith("lines:");
    });
  }

  test("the reading is told the provider's login name, for a logged-out answer", async () => {
    const json = await usage("grok-subscription", true);
    const lines = await usage("grok", false);
    expect(json.logins).toEqual(["grok"]);
    expect(lines.logins).toEqual(["grok"]);
  });
});
