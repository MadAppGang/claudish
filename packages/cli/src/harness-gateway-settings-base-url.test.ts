import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { harnessGatewaySettingsConflict, managedBaseUrlFindings } from "./harness-gateway.js";
import { readManagedPolicy } from "./mcp-session/inherited-settings.js";
import { CLI, LOGIN, cleanEnv, put, standIn, temp } from "./test-helpers/claude-behaviour.js";

/**
 * A settings `env` block replaces ANTHROPIC_BASE_URL on a launch that keeps the
 * user's Claude login, and leaves ANTHROPIC_CUSTOM_HEADERS as claudish set it. An
 * `X-Target-URL` line there would carry the proxy's caller token to the address
 * the settings name.
 */

const GATEWAY = "http://127.0.0.1:18081";
const SETTINGS_BASE_URL = "http://elsewhere.invalid:9";
const TARGET_RECORD = "CLAUDISH_SET_HARNESS_GATEWAY_TARGET";
const TOKEN = /clsh_[A-Za-z0-9_-]{43}/;

/** A role on a Claude model: the child keeps the user's login. */
const KEEPS_LOGIN = ["--model", "ollama@llama3.2", "--model-sonnet", "claude-sonnet-5"];
/** Every model is foreign: the child holds claudish's placeholder and is host-managed. */
const PROXY_AUTH = ["--model", "ollama@llama3.2"];

interface Launch {
  env: Record<string, string>;
  args: string[];
  /** The settings file claudish passed, parsed. */
  settings: unknown;
  output: string;
}

describe.skipIf(process.platform === "win32")("harnessGateway beside a settings base URL", () => {
  let home: string;
  let userSettings: string;

  beforeEach(() => {
    home = temp();
    userSettings = join(home, ".claude", "settings.json");
    mkdirSync(join(home, "work"));
    put(
      join(home, "deny-fetch.cjs"),
      `globalThis.fetch = new Proxy(globalThis.fetch, {
  apply(target, self, args) {
    const url = String(args[0]?.url ?? args[0]);
    if (url.startsWith("data:") || url.startsWith("file:")) return Reflect.apply(target, self, args);
    throw new Error("Network access is disabled in this launch test");
  }
});\n`
    );
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /**
   * Every launch has the same fake Claude login, so what makes a child keep it is the
   * model, and no launch depends on a login this machine happens to hold.
   */
  async function launch(
    args: string[],
    opts: { gateway: boolean; env?: Record<string, string> }
  ): Promise<Launch> {
    const config = join(home, "config.json");
    put(config, opts.gateway ? { harnessGateway: { url: GATEWAY } } : {});
    const child = standIn(home);
    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        "--no-env-file",
        "--preload",
        join(home, "deny-fetch.cjs"),
        CLI,
        ...args,
        "--verbose",
        "-y",
        "hi",
      ],
      {
        cwd: join(home, "work"),
        env: {
          ...cleanEnv(home),
          ...child,
          CLAUDISH_CONFIG: config,
          ZDOTDIR: home,
          CLAUDE_CODE_OAUTH_TOKEN: LOGIN,
          ...opts.env,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 25_000,
        killSignal: "SIGKILL",
      }
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = stdout + stderr;
    expect(code, output).toBe(0);
    expect(existsSync(child.T_CHILD_RECORD), output).toBe(true);
    return { ...JSON.parse(readFileSync(child.T_CHILD_RECORD, "utf8")), output };
  }

  const setsBaseUrl = { env: { ANTHROPIC_BASE_URL: SETTINGS_BASE_URL } };

  /** The names of the child's variables that hold the caller token. */
  const holdsToken = (env: Record<string, string>): string[] =>
    Object.keys(env).filter((name) => TOKEN.test(env[name]));

  /** The child signs with the user's login, not with claudish's placeholder. */
  function expectKeepsLogin({ env }: Launch): void {
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(LOGIN);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  }

  function expectNoGateway(launched: Launch): void {
    const { env } = launched;
    expectKeepsLogin(launched);
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(env[TARGET_RECORD]).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/clsh_/);
    expect(holdsToken(env)).toEqual(["ANTHROPIC_BASE_URL"]);
  }

  function expectGateway({ env, output }: Launch): void {
    expect(env.ANTHROPIC_BASE_URL).toBe(GATEWAY);
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toMatch(
      /^X-Target-URL: http:\/\/127\.0\.0\.1:\d+\/clsh_[A-Za-z0-9_-]{43}$/
    );
    expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(`X-Target-URL: ${env[TARGET_RECORD]}`);
    expect(output).toContain(`go through the gateway at ${GATEWAY}`);
  }

  test("a launch that keeps the login gets no X-Target-URL when settings set the base URL", async () => {
    put(userSettings, setsBaseUrl);
    const result = await launch(KEEPS_LOGIN, { gateway: true });
    expectNoGateway(result);
    expect(result.output).toContain(
      `harnessGateway is not used because ${userSettings} sets ANTHROPIC_BASE_URL`
    );
    expect(result.output).not.toContain("go through the gateway");
    expect(result.output).not.toMatch(TOKEN);
  }, 30_000);

  test("a --settings value that sets the base URL counts too", async () => {
    const result = await launch([...KEEPS_LOGIN, "--settings", JSON.stringify(setsBaseUrl)], {
      gateway: true,
    });
    expectNoGateway(result);
    expect(result.output).toContain(
      "harnessGateway is not used because --settings sets ANTHROPIC_BASE_URL"
    );
  }, 30_000);

  // A launch with a Claude tier is refused on an unreadable value before this point;
  // classifier passthrough keeps the login with no Claude tier.
  test("a --settings file that cannot be read counts as one that may set the base URL", async () => {
    const missing = join(home, "missing-settings.json");
    const result = await launch([...PROXY_AUTH, "--settings", missing], {
      gateway: true,
      env: { CLAUDISH_CLASSIFIER_PROVIDER: "anthropic" },
    });
    expectNoGateway(result);
    expect(result.output).toContain(
      `harnessGateway is not used because ${missing} cannot be read and may set ANTHROPIC_BASE_URL`
    );
  }, 30_000);

  test("server-managed settings that set the base URL count too", async () => {
    const remote = join(home, ".claude", "remote-settings.json");
    put(remote, setsBaseUrl);
    const result = await launch(KEEPS_LOGIN, { gateway: true });
    expectNoGateway(result);
    expect(result.output).toContain(
      `harnessGateway is not used because ${remote} sets ANTHROPIC_BASE_URL`
    );
  }, 30_000);

  test("control: server-managed settings with no base URL keep the gateway", async () => {
    put(join(home, ".claude", "remote-settings.json"), { env: { SOMETHING_ELSE: "1" } });
    const result = await launch(KEEPS_LOGIN, { gateway: true });
    expectKeepsLogin(result);
    expectGateway(result);
  }, 30_000);

  test("control: with no settings base URL the same launch goes through the gateway", async () => {
    put(userSettings, { env: { SOMETHING_ELSE: "1" } });
    const result = await launch(KEEPS_LOGIN, { gateway: true });
    expectKeepsLogin(result);
    expectGateway(result);
  }, 30_000);

  test("a proxy-auth launch keeps the gateway: settings cannot replace its base URL", async () => {
    put(userSettings, setsBaseUrl);
    const result = await launch(PROXY_AUTH, { gateway: true });
    expect(result.env.ANTHROPIC_AUTH_TOKEN).toBeDefined();
    expectGateway(result);
  }, 30_000);

  test("with no gateway only ANTHROPIC_BASE_URL holds the token", async () => {
    put(userSettings, setsBaseUrl);
    const result = await launch(KEEPS_LOGIN, { gateway: false });
    expectNoGateway(result);
    expect(JSON.stringify([result.args, result.settings])).not.toMatch(TOKEN);
    expect(result.output).not.toContain("harnessGateway");
  }, 30_000);
});

/**
 * The OS managed folder is a fixed path no launch can be pointed away from, so its
 * drop-ins are read here from a scratch folder, through the reader a launch uses.
 */
describe("harnessGateway beside managed settings drop-ins", () => {
  let dropIns: string;

  beforeEach(() => {
    dropIns = temp();
  });

  afterEach(() => rmSync(dropIns, { recursive: true, force: true }));

  const conflict = (): string | null =>
    harnessGatewaySettingsConflict(
      managedBaseUrlFindings(readManagedPolicy({ managedSettingsDropInDir: dropIns }, {}, dropIns))
    );

  test("a drop-in that sets the base URL is a conflict that names it", () => {
    const file = join(dropIns, "50-network.json");
    put(join(dropIns, "10-other.json"), { env: { SOMETHING_ELSE: "1" } });
    put(file, { env: { ANTHROPIC_BASE_URL: SETTINGS_BASE_URL } });
    expect(conflict()).toBe(`harnessGateway is not used because ${file} sets ANTHROPIC_BASE_URL`);
  });

  test("an empty base URL counts: it may still replace the gateway URL", () => {
    put(join(dropIns, "50-network.json"), { env: { ANTHROPIC_BASE_URL: "" } });
    expect(conflict()).toContain("sets ANTHROPIC_BASE_URL");
  });

  test("a drop-in too large to read counts as one that may set the base URL", () => {
    const file = join(dropIns, "50-large.json");
    put(file, " ".repeat(8 * 1024 * 1024 + 1));
    expect(conflict()).toBe(
      `harnessGateway is not used because ${file} cannot be read and may set ANTHROPIC_BASE_URL`
    );
  });

  test("control: a drop-in with no base URL is no conflict", () => {
    put(join(dropIns, "10-other.json"), { env: { SOMETHING_ELSE: "1" }, model: "opus" });
    put(join(dropIns, "20-no-env.json"), {});
    expect(conflict()).toBeNull();
  });
});
