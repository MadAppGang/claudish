import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "claudish-host-routing-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * The environment claudish gives a stand-in `claude`, launched with `args` from an
 * environment that grants first-party trust, as a shell inside a trusted session does.
 */
async function childEnvFor(
  args: string[],
  inherited: Record<string, string> = {}
): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(root, "case-"));
  const home = join(dir, "home");
  mkdirSync(home);
  // The user holds a Claude login, as a native Claude role needs: claudish refuses a Claude
  // subscription launch whose Claude Code has none. The file counts as one when it holds the
  // `claudeAiOauth` key. With no file, macOS answers `unknown` (the disabled Keychain did not
  // answer) and the launch goes on, while Linux answers `none` and refuses it.
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "fake" } })
  );
  const out = join(dir, "env.json");
  const standIn = join(dir, "claude");
  writeFileSync(
    standIn,
    `#!/bin/sh\nexec "${process.execPath}" -e 'require("fs").writeFileSync(process.env.ENV_OUT, JSON.stringify(process.env))'\n`
  );
  chmodSync(standIn, 0o755);
  const proc = spawn(
    process.execPath,
    ["run", join(import.meta.dir, "index.ts"), ...args, "-y", "hi"],
    {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: dir,
        CLAUDE_PATH: standIn,
        ENV_OUT: out,
        _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1",
        // makePaneTestEnv's hermetic keys, which an environment built from scratch
        // lacks: no catalog fetch, keychain, 1Password or bundled endpoint
        // reaches past the test.
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_NO_PREDEFINED_ENDPOINTS: "1",
        ...inherited,
      },
      stdio: "ignore",
    }
  );
  await new Promise((resolve) => proc.on("exit", resolve));
  return JSON.parse(readFileSync(out, "utf8"));
}

describe.skipIf(process.platform === "win32")("the environment claudish gives Claude Code", () => {
  test("marks a session claudish routes and authenticates as host-managed, without trust", async () => {
    const env = await childEnvFor(["--model", "ollama@llama3.2"]);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBe("");
    expect(env.CLAUDISH_SET_HOST_ROUTING_VARS).toBe("1");
    expect(env.ANTHROPIC_BASE_URL).toStartWith("http://127.0.0.1:");
  }, 30_000);

  test("leaves a --monitor session on the user's login, with the launcher's trust", async () => {
    const env = await childEnvFor(["--monitor"]);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBe("1");
  }, 30_000);

  test("leaves a session with a native Claude role on the user's login", async () => {
    const env = await childEnvFor([
      "--model",
      "ollama@llama3.2",
      "--model-opus",
      "claude-opus-4-7",
    ]);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
  }, 30_000);

  // What a shell inside a routed session hands a claudish it starts.
  const fromRoutedSession = {
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "",
    CLAUDISH_SET_HOST_ROUTING_VARS: "1",
  };
  const nativeRoleArgs = ["--model", "ollama@llama3.2", "--model-opus", "claude-opus-4-7"];

  test("removes the host-routing pair a routed parent set from a native-role launch", async () => {
    const env = await childEnvFor(nativeRoleArgs, fromRoutedSession);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBeUndefined();
    expect(env.CLAUDISH_SET_HOST_ROUTING_VARS).toBeUndefined();
  }, 30_000);

  test("removes the host-routing pair a routed parent set from a --monitor launch", async () => {
    const env = await childEnvFor(["--monitor"], fromRoutedSession);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBeUndefined();
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBeUndefined();
    expect(env.CLAUDISH_SET_HOST_ROUTING_VARS).toBeUndefined();
  }, 30_000);

  test("keeps a host-routing pair the user set, with no claudish marker", async () => {
    const env = await childEnvFor(nativeRoleArgs, {
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "",
    });
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    expect(env._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL).toBe("");
    expect(env.CLAUDISH_SET_HOST_ROUTING_VARS).toBeUndefined();
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("an X-Target-URL a gateway session set", () => {
  const parentProxy = "http://127.0.0.1:54321";
  // What a shell inside a session that went through harnessGateway hands a claudish it starts.
  const fromGatewaySession = {
    ANTHROPIC_CUSTOM_HEADERS: `X-Team: blue\nX-Target-URL: ${parentProxy}`,
    CLAUDISH_SET_HARNESS_GATEWAY_TARGET: parentProxy,
  };

  for (const [label, args] of [
    ["a --monitor launch", ["--monitor"]],
    ["a foreign-model launch with no gateway", ["--model", "ollama@llama3.2"]],
  ] as const) {
    test(`is removed from ${label}, other header lines kept`, async () => {
      const env = await childEnvFor([...args], fromGatewaySession);
      expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Team: blue");
      expect(env.CLAUDISH_SET_HARNESS_GATEWAY_TARGET).toBeUndefined();
    }, 30_000);
  }

  test("is kept when the user set it, with no claudish record", async () => {
    const env = await childEnvFor(["--monitor"], {
      ANTHROPIC_CUSTOM_HEADERS: `X-Target-URL: ${parentProxy}`,
    });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(`X-Target-URL: ${parentProxy}`);
  }, 30_000);

  test("keeps a user's own X-Target-URL whose value differs from the record", async () => {
    const env = await childEnvFor(["--monitor"], {
      ANTHROPIC_CUSTOM_HEADERS: "X-Target-URL: http://127.0.0.1:9999",
      CLAUDISH_SET_HARNESS_GATEWAY_TARGET: parentProxy,
    });
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Target-URL: http://127.0.0.1:9999");
    expect(env.CLAUDISH_SET_HARNESS_GATEWAY_TARGET).toBeUndefined();
  }, 30_000);
});
