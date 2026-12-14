import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The supplied monorepo dev script identifies the entry; use it directly so the
// child starts with scratch HOME and the network guard already installed.
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

function isolatedCli() {
  const home = mkdtempSync(join(tmpdir(), "claudish-switch-test-"));
  const claude = join(home, ".claude");
  const claudish = join(home, ".claudish");
  mkdirSync(claude);
  mkdirSync(claudish);
  const guard = join(home, "deny-fetch.ts");
  writeFileSync(
    guard,
    `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const protocol = URL.parse(input instanceof Request ? input.url : input)?.protocol;
      if (protocol === "http:" || protocol === "https:") {
        throw new Error("Network is disabled in this test");
      }
      return originalFetch(input, init);
    };
  `
  );
  const config = join(claudish, "config.json");
  return {
    home,
    config,
    command: [process.execPath, "--no-env-file", "--preload", guard, entry],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: claude,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      TERM: "xterm-256color",
      NO_COLOR: "1",
    },
    clean: () => rmSync(home, { recursive: true, force: true }),
  };
}

for (const { args, message } of [
  { args: ["autoswitch"], message: "autoswitch needs a terminal" },
  { args: ["autoswitch", "claude"], message: "autoswitch needs a terminal" },
  { args: ["autoswitch", "codex"], message: "claudish autoswitch codex: not supported" },
  { args: ["switch", "claude", "--auto"], message: "unknown flag --auto." },
]) {
  test(`R3 R15: rejects unsupported noninteractive invocation: ${args.join(" ")}`, () => {
    const cli = isolatedCli();
    try {
      const result = Bun.spawnSync([...cli.command, ...args], {
        cwd: cli.home,
        env: cli.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 4_000,
      });
      expect(result.stderr.toString()).toContain(message);
      expect(result.exitCode).toBe(2);
    } finally {
      cli.clean();
    }
  });
}

function spawnSelector(cli: ReturnType<typeof isolatedCli>) {
  const initialFollow = "off";
  const addedAt = "2026-11-30T12:00:00Z";
  writeFileSync(
    cli.config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          enabled: true,
          generation: 1,
          follow: initialFollow,
          accounts: [
            { id: "account00001", label: "Synthetic-A", store: "file", addedAt },
            { id: "account00002", label: "Synthetic-B", store: "file", addedAt },
          ],
        },
      },
    })
  );

  const settings = () =>
    JSON.parse(readFileSync(cli.config, "utf8")).subscriptionAccounts["native-anthropic"] as {
      follow: "on" | "off";
      switchAtByWindow?: Record<string, number>;
      accounts: { label: string; maxUsageByWindow?: Record<string, number> }[];
    };
  const decoder = new TextDecoder();
  let captured = "";
  let cursor = 0;
  const plain = () => Bun.stripANSI(captured.slice(cursor));

  const proc = Bun.spawn([...cli.command, "autoswitch"], {
    cwd: cli.home,
    env: cli.env,
    terminal: {
      cols: 140,
      rows: 55,
      data(_terminal, bytes) {
        captured += decoder.decode(bytes, { stream: true });
      },
    },
  });

  // Wait for evidence that the terminal consumed the earlier key before sending another.
  async function see(pattern: RegExp) {
    const deadline = performance.now() + 2_000;
    while (!pattern.test(plain()) && proc.exitCode === null && performance.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(plain()).toMatch(pattern);
  }

  function key(sequence: string) {
    cursor = captured.length;
    if (!proc.terminal) throw new Error("Expected a test PTY");
    proc.terminal.write(sequence);
  }

  async function close() {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
    proc.terminal?.close();
    cli.clean();
  }

  /** `claudish autoswitch` first asks which provider, listing the ones it covers: claude. */
  async function chooseClaude() {
    await see(/autoswitch: which provider\?[\s\S]*claude/u);
    key("\r");
  }

  return { proc, see, key, plain, settings, close, chooseClaude };
}

test("R1 R3 R7 R8 R15: auto opens a distinct screen, sets shared thresholds, and esc leaves the command", async () => {
  const { proc, see, key, plain, settings, close, chooseClaude } = spawnSelector(isolatedCli());
  try {
    await chooseClaude();
    await see(/2 accounts · auto-switch on/u);
    await see(
      /↑↓ {2}account\s+⏎ {2}use now\s+a {2}add\s+s {2}usage threshold\s+t {2}default threshold\s+f {2}stop auto-switch\s+esc {2}back/u
    );
    expect(settings().follow).toBe("on");
    expect(plain()).not.toMatch(/auto (?:on|off)|maximum/iu);

    // The stream contains only changed cells. Use new prompt and notice fragments
    // to synchronize input, and read the exact values and scope from disk.
    key("t");
    await see(/5 hours %:/u);
    key("75\r");
    await see(/days/u);
    key("90\r");
    await see(/75%/u);
    expect(settings().switchAtByWindow).toEqual({ "5h": 0.75, "7d": 0.9 });

    key("s");
    const prompt = /(Synthetic-[AB]), 5 hours %:/u;
    await see(prompt);
    const label = plain().match(prompt)?.[1];
    if (!label) throw new Error("Expected a selected account in the prompt");
    key("65\r");
    await see(/days/u);
    key("85\r");
    await see(/65%/u);
    expect(settings().accounts.find((row) => row.label === label)?.maxUsageByWindow).toEqual({
      "5h": 0.65,
      "7d": 0.85,
    });
    expect(settings().accounts.find((row) => row.label !== label)?.maxUsageByWindow ?? {}).toEqual(
      {}
    );
    expect(settings().switchAtByWindow).toEqual({ "5h": 0.75, "7d": 0.9 });

    key("s");
    await see(new RegExp(`${label}, 5 hours %:`, "u"));
    key("\r");
    await see(/days/u);
    key("\r");
    await see(/uses the default threshold/u);
    expect(settings().accounts.find((row) => row.label === label)?.maxUsageByWindow ?? {}).toEqual(
      {}
    );

    key("t");
    await see(/5 hours %:/u);
    key("\r");
    await see(/days/u);
    key("91\r");
    await see(/91%/u);
    expect(settings().switchAtByWindow).toEqual({ "7d": 0.91 });

    key("t");
    await see(/5 hours %:/u);
    key("100\r");
    await see(/days/u);
    key("\r");
    await see(/100%/u);
    // 100 is the account's full: stored as the default switch-at, 99, never the vendor's own 100.
    expect(settings().switchAtByWindow).toEqual({ "5h": 0.99 });

    // f turns automatic switching off and on in place; the screen stays.
    key("f");
    await see(/2 accounts · auto-switch off/u);
    expect(settings().follow).toBe("off");
    key("f");
    await see(/2 accounts · auto-switch on/u);
    expect(settings().follow).toBe("on");

    // `claudish autoswitch` is a screen of its own: esc leaves the command, no selector drawn.
    key("\u001b");
    const closed = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(2_000).then(() => false),
    ]);
    expect(closed).toBe(true);
    expect(plain()).not.toMatch(/c {2}copy table/u);
    expect(settings().follow).toBe("on");
  } finally {
    await close();
  }
}, 30_000);

test("R7 R8 R15: out-of-range and nonnumeric switch-at values leave settings unchanged", async () => {
  for (const invalid of ["0", "101", "47.5", "not a number"]) {
    const cli = isolatedCli();
    const { proc, see, key, close, chooseClaude } = spawnSelector(cli);
    try {
      await chooseClaude();
      await see(/2 accounts · auto-switch on/u);
      const before = readFileSync(cli.config, "utf8");
      key("t");
      await see(/5 hours %:/u);
      key(invalid + "\r");
      await see(/whole percent/u);
      expect(readFileSync(cli.config, "utf8")).toBe(before);

      key("\u0003");
      const stopped = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(2_000).then(() => false),
      ]);
      expect(stopped).toBe(true);
    } finally {
      await close();
    }
  }
}, 25_000);
