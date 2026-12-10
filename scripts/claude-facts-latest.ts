#!/usr/bin/env bun
/**
 * The black-box probe of npm's `latest` Claude Code: claudish's switch, then the real binary
 * asked what it sees.
 *
 *   bun scripts/claude-facts-latest.ts [--out <file>]
 *
 * Reads the version npm's `latest` tag names for `@anthropic-ai/claude-code` and fetches its
 * darwin package the way the boot canary on npm's latest does (`npmLatestClaudeCodePin`,
 * `installPinnedClaudeCode`). Claude Code's binary is never read: it is only run. Everything
 * happens under one `mkdtemp` directory, removed when the probe exits or a signal ends it:
 *
 * 1. A scratch HOME, a scratch CLAUDE_CONFIG_DIR and a throwaway keychain file inside it. A
 *    `security` wrapper first on PATH forwards Claude Code's calls to that file only and logs
 *    them; claudish reaches it through its own `keychain-file` backend (`CLAUDISH_KEYCHAIN_FILE`).
 * 2. Two made-up accounts, H in Claude Code's login and T held by claudish, and claudish's
 *    `runClaudeHandoff` switching to T with its locks, its write and its read-backs.
 * 3. The real Claude Code's `auth status --json`: does it show T, from the item and the
 *    config file claudish wrote? The wrapper's log says which item it read.
 * 4. The real Claude Code started on an expired login, its refresh sent to a closed local port:
 *    which of the lock folders claudish takes (`claudeCodeLockPaths`) does it create?
 *
 * No step reaches a real login, a server of Anthropic's or the user's keychain. The tokens are
 * made up, so the probe cannot see a refresh that succeeds: the write lock Claude Code takes
 * around the item write after one is reported as not observed, never as a failure.
 *
 * Prints the version first, then one line per check. Exit 1 when an alerting check fails, 0
 * otherwise, and 2 when the version, the package or the scratch setup cannot be had, or the
 * `--out` file cannot be removed before the run or written after it. `--out` also writes the
 * result as JSON (`ProbeReport`), the record a nightly part's RED marker is written from; with
 * `--out`, exit 1 always comes with a written report.
 *
 * It is an advisory step of every nightly part (`LATEST_FACTS_STEP` in scripts/test-macos.ts),
 * so a red run never fails the part, and it never gates a user.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { npmLatestClaudeCodePin } from "./boot-canary-latest.ts";
import { removeWhenDone } from "./run-dir.ts";
import { installPinnedClaudeCode } from "./test-macos.ts";

/** One thing the probe saw, or failed to see. */
export interface ProbeCheck {
  name: string;
  ok: boolean;
  /** A failure alerts the nightly part; an informational check never does. */
  alerting: boolean;
  detail: string;
}

/** What `--out` writes. `version`, `code` and `alerting` are what the nightly part reads. */
export interface ProbeReport {
  version: string;
  code: 0 | 1;
  checks: ProbeCheck[];
  /** The failed alerting checks, each as its printed line. */
  alerting: string[];
}

export function checkLine(c: ProbeCheck): string {
  const mark = c.ok ? "OK" : c.alerting ? "FAIL" : "NOT SEEN";
  return `${mark} ${c.name}: ${c.detail}`;
}

export function probeReport(version: string, checks: ProbeCheck[]): ProbeReport {
  const failed = checks.filter((c) => c.alerting && !c.ok);
  return { version, code: failed.length > 0 ? 1 : 0, checks, alerting: failed.map(checkLine) };
}

const PREFIX = "[claude-facts-latest]";
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------------------
// The `security` wrapper Claude Code finds first on PATH
// ---------------------------------------------------------------------------

/** The `security` commands the wrapper forwards; anything else is refused. */
const FORWARDED = new Set([
  "find-generic-password",
  "add-generic-password",
  "delete-generic-password",
]);

/**
 * The argv `/usr/bin/security` runs for one of Claude Code's calls: its own, with the throwaway
 * keychain file appended, so the call can reach no other keychain. Null for a command the
 * wrapper refuses, or for a call that names a keychain of its own.
 */
export function forwardedArgv(argv: readonly string[], keychainFile: string): string[] | null {
  const [command] = argv;
  if (command === undefined || !FORWARDED.has(command)) return null;
  // A trailing path argument would be a keychain the call chose.
  const last = argv.at(-1) ?? "";
  if (argv.length > 1 && last.endsWith(".keychain-db")) return null;
  return [...argv, keychainFile];
}

/**
 * The words of one `security -i` line, as its shell-like reader splits them: blanks separate,
 * double and single quotes group, a backslash takes the next character as it is.
 */
export function interactiveWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let open = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === "\\" && quote !== "'" && i + 1 < line.length) {
      word += line[++i];
      open = true;
    } else if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      open = true;
    } else if (ch === " " || ch === "\t") {
      if (open) words.push(word);
      word = "";
      open = false;
    } else {
      word += ch;
      open = true;
    }
  }
  if (open) words.push(word);
  return words;
}

/** The wrapper's own source: a Bun script that forwards with {@link forwardedArgv}. */
export function wrapperSource(o: {
  bun: string;
  probe: string;
  keychainFile: string;
  log: string;
}) {
  return `#!${o.bun}
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { forwardedArgv, interactiveWords } from ${JSON.stringify(o.probe)};
const KEYCHAIN = ${JSON.stringify(o.keychainFile)};
const LOG = ${JSON.stringify(o.log)};
const record = (argv, outcome) =>
  appendFileSync(LOG, JSON.stringify({ argv: argv.map((a) => (a.length > 64 ? "<" + a.length + " chars>" : a)), outcome }) + "\\n");
const run = (argv, input) => {
  const forwarded = forwardedArgv(argv, KEYCHAIN);
  if (!forwarded) {
    record(argv, "refused");
    return 1;
  }
  const r = spawnSync("/usr/bin/security", forwarded, input === undefined ? { stdio: "inherit" } : { stdio: ["ignore", "inherit", "inherit"] });
  record(argv, r.status ?? 1);
  return r.status ?? 1;
};
const args = process.argv.slice(2);
let code = 0;
if (args[0] === "-i") {
  const text = await new Response(Bun.stdin.stream()).text();
  for (const line of text.split("\\n")) {
    const words = interactiveWords(line.trim());
    if (words.length > 0) code = run(words, "") || code;
  }
} else {
  code = run(args);
}
process.exit(code);
`;
}

// ---------------------------------------------------------------------------
// What the real Claude Code shows
// ---------------------------------------------------------------------------

/** The account `claude auth status --json` names, or null when its output does not parse. */
export function authStatusAccount(
  stdout: string
): { email: string | null; orgId: string | null; loggedIn: boolean } | null {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null) return null;
  const d = doc as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  return {
    email: text(d.email),
    orgId: text(d.orgId),
    loggedIn: d.loggedIn === true,
  };
}

/** The `-s` service of every find call the wrapper logged, in order. */
export function servicesRead(logText: string): string[] {
  const out: string[] = [];
  for (const line of logText.split("\n")) {
    if (!line) continue;
    try {
      const { argv } = JSON.parse(line) as { argv: string[] };
      if (argv[0] !== "find-generic-password") continue;
      const at = argv.indexOf("-s");
      if (at >= 0 && argv[at + 1]) out.push(argv[at + 1] as string);
    } catch {
      // A torn line is skipped.
    }
  }
  return out;
}

/** The lock checks: each path claudish takes, seen created by Claude Code or not. */
export function lockChecks(paths: readonly string[], seen: ReadonlySet<string>): ProbeCheck[] {
  const names = ["refresh lock", "older refresh lock", "write lock"];
  return paths.map((path, i) => ({
    name: names[i] ?? `lock ${i + 1}`,
    ok: seen.has(path),
    // The write lock is taken only around an item write, after a refresh that succeeds.
    alerting: i === 0,
    detail: seen.has(path)
      ? `Claude Code created ${path}`
      : i === 2
        ? `${path} not observed: a refresh with made-up tokens never reaches the item write`
        : `Claude Code did not create ${path} while it refreshed`,
  }));
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

function unreadable(message: string): never {
  console.error(`${PREFIX} ${message}`);
  process.exit(2);
}

function readOut(argv: string[]): string | undefined {
  if (argv.length === 0) return undefined;
  if (argv.length === 2 && argv[0] === "--out" && argv[1] && !argv[1].startsWith("-"))
    return argv[1];
  unreadable("usage: claude-facts-latest.ts [--out <file>]");
}

/**
 * The exit code of a finished run, after its report is written to `out`. A report that cannot be
 * written is exit 2, never 1: the nightly part alerts only on a written report. Its alerting lines
 * go to `say` first, so the log keeps them.
 */
export function concludeFacts(
  report: ProbeReport,
  out: string | undefined,
  deps: {
    write: (path: string, text: string) => void;
    say: (line: string) => void;
    warn: (line: string) => void;
  }
): 0 | 1 | 2 {
  if (!out) return report.code;
  try {
    deps.write(out, `${JSON.stringify(report, null, 2)}\n`);
    return report.code;
  } catch (error) {
    for (const line of report.alerting) deps.say(`${PREFIX} not in a report: ${line}`);
    deps.warn(`${PREFIX} could not write the report to ${out}: ${errorText(error)}`);
    return 2;
  }
}

/** The scratch world one run uses. */
interface Scratch {
  env: NodeJS.ProcessEnv;
  home: string;
  configDir: string;
  keychainFile: string;
  bin: string;
  log: string;
}

function security(args: string[], env: NodeJS.ProcessEnv): void {
  const r = spawnSync("/usr/bin/security", args, { env, encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) throw new Error(`security ${args[0]} exited ${r.status}: ${r.stderr.trim()}`);
}

function scratchWorld(runDir: string): Scratch {
  const home = join(runDir, "home");
  const configDir = join(runDir, "claude-config");
  const bin = join(runDir, "bin");
  for (const dir of [home, configDir, bin]) mkdirSync(dir, { recursive: true });
  const keychainFile = join(configDir, "probe.keychain-db");
  const log = join(runDir, "security-wrapper.log");
  const user =
    process.env.USER && /^[a-zA-Z0-9._-]+$/.test(process.env.USER) ? process.env.USER : "probe";
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: user,
    LOGNAME: user,
    TERM: "dumb",
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDISH_KEYCHAIN_FILE: keychainFile,
    CLAUDISH_ACCOUNTS_DIR: join(runDir, "accounts"),
    CLAUDISH_ACCOUNT_STORE: "file",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  mkdirSync(env.CLAUDISH_ACCOUNTS_DIR as string, { recursive: true });
  // A keychain of the probe's own, unlocked with no timeout so no dialog can appear.
  const password = randomBytes(24).toString("hex");
  security(["create-keychain", "-p", password, keychainFile], env);
  security(["unlock-keychain", "-p", password, keychainFile], env);
  security(["set-keychain-settings", keychainFile], env);
  const wrapper = join(bin, "security");
  writeFileSync(
    wrapper,
    wrapperSource({
      bun: process.execPath,
      probe: join(import.meta.dir, "claude-facts-latest.ts"),
      keychainFile,
      log,
    })
  );
  chmodSync(wrapper, 0o755);
  return { env, home, configDir, keychainFile, bin, log };
}

/** H in Claude Code's login, T held by claudish: the switch the test helper sets up, for real. */
async function switchToTarget(s: Scratch): Promise<ProbeCheck> {
  // Loaded here, not at the top: the wrapper imports this module on every `security` call.
  const { claudeCodeGlobalConfigPath } = await import(
    "../packages/cli/src/auth/claude-code-facts.ts"
  );
  const { grantClaudeCodeItemAccess } = await import(
    "../packages/cli/src/auth/claude-code-credentials.ts"
  );
  const { saveConfigAccount } = await import(
    "../packages/cli/src/auth/accounts/claude-config-account.ts"
  );
  const { runClaudeHandoff } = await import("../packages/cli/src/auth/accounts/claude-handoff.ts");
  const { StateStore, claudeAccountNode } = await import(
    "../packages/cli/src/auth/accounts/state-store.ts"
  );
  const { FileTokenStore, fingerprintOf } = await import(
    "../packages/cli/src/auth/accounts/token-store.ts"
  );
  const { H, T, H_TOKENS, T_TOKENS, H_BLOCK, T_BLOCK } = PROBE_ACCOUNTS;

  const config = join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "..", "config.json");
  const row = (id: string, label: string) => ({
    id,
    label,
    identity: { accountUuid: `${id}-uuid` },
    store: "file",
    enabled: true,
    addedAt: new Date().toISOString(),
  });
  writeFileSync(
    config,
    JSON.stringify({
      subscriptionAccounts: {
        "native-anthropic": {
          generation: 1,
          noticeAcceptedAt: new Date().toISOString(),
          accounts: [row(H, "held"), row(T, "target")],
        },
      },
    })
  );
  // Claude Code's login, as its own sign-in leaves it: H's item and H's block.
  const grant = grantClaudeCodeItemAccess(s.env, "write");
  security(
    [
      "add-generic-password",
      "-a",
      grant.binding.keychainAccount,
      "-s",
      grant.binding.service,
      "-w",
      itemText(H_TOKENS, Date.now() + 8 * 3_600_000),
      s.keychainFile,
    ],
    s.env
  );
  writeFileSync(
    claudeCodeGlobalConfigPath(s.env),
    `${JSON.stringify({ numStartups: 1, oauthAccount: H_BLOCK }, null, 2)}\n`
  );
  const state = new StateStore({
    path: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.json"),
    lockPath: join(s.env.CLAUDISH_ACCOUNTS_DIR as string, "state.lock"),
  });
  const store = new FileTokenStore({ env: s.env });
  await store.write(
    { provider: "native-anthropic", id: T, label: "target" },
    {
      accessToken: T_TOKENS.access,
      refreshToken: T_TOKENS.refresh,
      expiresAt: Date.now() + 8 * 3_600_000,
      accountId: `${T}-uuid`,
      harness: {
        refreshTokenExpiresAt: Date.now() + 30 * 86_400_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
        rateLimitTier: null,
      },
      generation: 1,
      fingerprint: fingerprintOf(T_TOKENS.refresh),
      journal: null,
      updatedAt: Date.now(),
      writeId: "probe",
    }
  );
  saveConfigAccount(s.env, T, T_BLOCK);
  await state.commitOwnership(
    (doc) => {
      const h = claudeAccountNode(doc, H);
      h.owner = "claude-code";
      h.heldItem = { ...grant.binding };
      h.boundAccess = fingerprintOf(H_TOKENS.access);
      const t = claudeAccountNode(doc, T);
      t.owner = "claudish";
      t.storedLoginVerified = { generation: 1 };
    },
    { deadline: Date.now() + 5_000 }
  );
  try {
    const lines: string[] = await runClaudeHandoff({
      to: { selector: "target", yes: true },
      grant,
      deps: {
        configPath: () => config,
        env: s.env,
        state,
        store: () => store,
        // Made-up accounts: their profile is the probe's, never a server's.
        profile: async (access: string) => {
          if (access === T_TOKENS.access) {
            return { accountUuid: T_BLOCK.accountUuid, configAccount: T_BLOCK };
          }
          if (access === H_TOKENS.access) {
            return { accountUuid: H_BLOCK.accountUuid, configAccount: H_BLOCK };
          }
          throw new Error("an unknown token reached the profile read");
        },
        confirm: async () => true,
        exchange: {
          refresh: async () => {
            throw new Error("the probe's tokens are made up; no refresh");
          },
        },
      },
    });
    return {
      name: "claudish switch",
      ok: lines.includes("Switched to target."),
      alerting: true,
      detail: lines.join(" "),
    };
  } catch (error) {
    return { name: "claudish switch", ok: false, alerting: true, detail: errorText(error) };
  }
}

/** The item text Claude Code's own sign-in writes, with made-up tokens. */
function itemText(tokens: { access: string; refresh: string }, expiresAt: number): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      expiresAt,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
    },
  });
}

/** Made-up accounts: no token here is anyone's login. */
const PROBE_ACCOUNTS = {
  H: "aaaaaaaaaaaa",
  T: "bbbbbbbbbbbb",
  H_TOKENS: { access: "sk-ant-oat-probe-held", refresh: "sk-ant-ort-probe-held" },
  T_TOKENS: { access: "sk-ant-oat-probe-target", refresh: "sk-ant-ort-probe-target" },
  H_BLOCK: {
    accountUuid: "aaaaaaaaaaaa-uuid",
    emailAddress: "held@example.invalid",
    organizationUuid: "held-org",
  },
  T_BLOCK: {
    accountUuid: "bbbbbbbbbbbb-uuid",
    emailAddress: "target@example.invalid",
    organizationUuid: "target-org",
  },
};

/** What the real Claude Code says it is logged in as, and which item it read for it. */
function claudeSees(claude: string, s: Scratch, service: string): ProbeCheck[] {
  const before = existsSync(s.log) ? readFileSync(s.log, "utf8").length : 0;
  const r = spawnSync(claude, ["auth", "status", "--json"], {
    cwd: s.home,
    env: s.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const seen = authStatusAccount(r.stdout ?? "");
  const t = PROBE_ACCOUNTS.T_BLOCK;
  const shown = seen
    ? `logged in ${seen.loggedIn}, ${seen.email ?? "no email"}, organization ${seen.orgId ?? "none"}`
    : `exit ${r.status}, output not JSON: ${(r.stdout || r.stderr || "").trim().slice(0, 200)}`;
  const services = servicesRead(existsSync(s.log) ? readFileSync(s.log, "utf8").slice(before) : "");
  return [
    {
      name: "Claude Code shows the target",
      ok: seen?.loggedIn === true && seen.email === t.emailAddress,
      alerting: true,
      detail: shown,
    },
    {
      name: "Claude Code reads the item claudish wrote",
      ok: services.includes(service),
      alerting: true,
      detail:
        services.length === 0
          ? "Claude Code called no find-generic-password through the wrapper"
          : `services read: ${[...new Set(services)].join(", ")}; claudish wrote ${service}`,
    },
  ];
}

/**
 * Starts the real Claude Code on an expired login whose refresh can only fail locally (a proxy on
 * a closed port), and watches which lock folders appear while it runs.
 */
async function locksClaudeTakes(claude: string, s: Scratch, paths: string[]): Promise<Set<string>> {
  const { grantClaudeCodeItemAccess } = await import(
    "../packages/cli/src/auth/claude-code-credentials.ts"
  );
  const grant = grantClaudeCodeItemAccess(s.env, "write");
  security(
    [
      "add-generic-password",
      "-U",
      "-a",
      grant.binding.keychainAccount,
      "-s",
      grant.binding.service,
      "-w",
      itemText(PROBE_ACCOUNTS.T_TOKENS, Date.now() - 3_600_000),
      s.keychainFile,
    ],
    s.env
  );
  const seen = new Set<string>();
  const child = Bun.spawn([claude, "-p", "hello", "--output-format", "json"], {
    cwd: s.home,
    env: { ...s.env, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" },
    stdout: "ignore",
    stderr: "ignore",
  });
  const deadline = Date.now() + 45_000;
  let exited = false;
  child.exited.then(() => {
    exited = true;
  });
  while (!exited && Date.now() < deadline) {
    for (const path of paths) if (existsSync(path)) seen.add(path);
    await Bun.sleep(2);
  }
  if (!exited) child.kill();
  await child.exited;
  return seen;
}

if (import.meta.main) {
  const out = readOut(process.argv.slice(2));
  try {
    // An earlier run's report must not be read as this run's; one that cannot be removed would be.
    if (out) rmSync(out, { force: true });
  } catch (error) {
    unreadable(`could not remove the earlier report at ${out}: ${errorText(error)}`);
  }
  if (process.platform !== "darwin") unreadable("the probe runs on macOS only");
  try {
    const pin = npmLatestClaudeCodePin(unreadable);
    console.log(`${PREFIX} Claude Code ${pin.version} (npm latest)`);
    const runDir = mkdtempSync(join(tmpdir(), "claudish-claude-facts-latest-"));
    removeWhenDone(runDir);
    const claude = installPinnedClaudeCode(pin, runDir, unreadable);
    console.log(`${PREFIX} binary: ${claude}`);

    let scratch: Scratch;
    try {
      scratch = scratchWorld(runDir);
    } catch (error) {
      unreadable(`the scratch keychain could not be made: ${errorText(error)}`);
    }
    const { claudeCodeLockPaths } = await import("../packages/cli/src/auth/claude-code-facts.ts");
    const { grantClaudeCodeItemAccess } = await import(
      "../packages/cli/src/auth/claude-code-credentials.ts"
    );
    const service = grantClaudeCodeItemAccess(scratch.env, "read").binding.service;
    const checks: ProbeCheck[] = [];
    checks.push(await switchToTarget(scratch));
    checks.push(...claudeSees(claude, scratch, service));
    const paths = claudeCodeLockPaths(scratch.configDir);
    checks.push(...lockChecks(paths, await locksClaudeTakes(claude, scratch, paths)));
    try {
      security(["delete-keychain", scratch.keychainFile], scratch.env);
    } catch {
      // The run directory's removal takes the file with it.
    }

    for (const c of checks) console.log(`${PREFIX} ${checkLine(c)}`);
    const report = probeReport(pin.version, checks);
    console.log(
      report.code === 0
        ? `${PREFIX} every alerting check passed`
        : `${PREFIX} ${report.alerting.length} alerting check(s) failed`
    );
    process.exit(
      concludeFacts(report, out, {
        write: (path, text) => writeFileSync(path, text),
        say: (line) => console.log(line),
        warn: (line) => console.error(line),
      })
    );
  } catch (error) {
    unreadable(errorText(error));
  }
}
