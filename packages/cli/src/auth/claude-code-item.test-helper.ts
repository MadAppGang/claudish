/**
 * `FakeClaudeCodeItem`: the deps of `claude-code-credentials.ts` over a real
 * temporary config directory. It spawns nothing and never reaches a keychain:
 * the item lives in memory (or, for the credentials-file backend, in the
 * directory's `.credentials.json`), and every `security` call is checked and
 * recorded instead of run.
 *
 * A write is handed over as the `security -i` line it would send
 * ({@link FakeClaudeCodeItem.writeLine}); the line is split by `security -i`'s
 * quoting rules and must be `add-generic-password -U` on the binding's own
 * service and account.
 *
 * Only Claude Code's item is faked. Code under test that builds claudish's own
 * token store from {@link FakeClaudeCodeItem.env} gets a file store, except on
 * the login-keychain backend, whose env cannot carry `CLAUDISH_DISABLE_KEYCHAIN`
 * (it would select the credentials-file backend): there, inject the store.
 */

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArgvWriterProcess,
  type ClaudeCodeItemDeps,
  type ClaudeCodeItemGrant,
  type SecurityRun,
  type SecurityWriterProcess,
  grantClaudeCodeItemAccess,
} from "./claude-code-credentials.js";
import {
  CLAUDE_ACCOUNT_BOUND_KEYS,
  CLAUDE_CODE_OAUTH_ITEM_KEY,
  type ItemBinding,
  claudeCodeSecureStorageServices,
} from "./claude-code-facts.js";

export type FakeBackend = ItemBinding["backend"];

export interface FakeItemKnobs {
  /** Exit of a write that runs; default 0. */
  writeExit?: number;
  /** A write never exits. */
  writerHangs?: boolean;
  /** The writer never takes the line: the pipe write never completes. */
  submitHangs?: boolean;
  /** Closing the writer's stdin with nothing sent never lets it exit. */
  abandonHangs?: boolean;
  /** Exit of every read; 44 is "no such item". */
  readExit?: number;
  /** A read never answers. */
  readHangs?: boolean;
  /** Each read and write takes this long on the fake clock. */
  delayMs?: number;
  /** A write stores only the first half of its value. */
  truncateStored?: boolean;
  /** A write keeps only `claudeAiOauth`. */
  dropOtherKeys?: boolean;
  /** A write stores another access token than it was given. */
  wrongAccess?: boolean;
  /** Reads print the value as hex, as `security -w` does for non-ASCII data. */
  hexReads?: boolean;
  /** Called before read `n` (1-based): a Claude Code refresh or `/login` between steps. */
  beforeRead?: (n: number, fake: FakeClaudeCodeItem) => void;
  /** Called before a write line runs: the item deleted or replaced just before it. */
  beforeWrite?: (fake: FakeClaudeCodeItem) => void;
  /** The keychain file is gone before the line is written. */
  targetGone?: boolean;
  /**
   * A write replaces the keychain file with a new inode (a temporary file renamed
   * over it), as the real `security` does on every write to a keychain file.
   */
  replacesFile?: boolean;
  /**
   * The keychains `security list-keychains -d user` prints, one per line, as
   * the user's search list; empty (the default) under a fresh scratch HOME.
   */
  searchList?: string[];
}

export interface FakeItemCall {
  op: "find-generic-password" | "add-generic-password";
  service: string;
  account: string;
  keychainFile?: string;
  update?: boolean;
  /** A read of the item's attributes (no `-w`). */
  attributes?: boolean;
  /** The bytes of the `-i` line, newline included. */
  lineBytes?: number;
  /** The value went in argv, not on stdin. */
  argv?: boolean;
  outcome: "exited" | "waiting" | "hang";
  code?: number;
}

export interface FakeClaudeCodeItemOptions extends FakeItemKnobs {
  backend?: FakeBackend;
  item?: Record<string, unknown> | null;
  /** The keychain account Claude Code uses; default `tester`. */
  user?: string;
}

/** Split one `security -i` line as `security` does; never handed to a shell. */
export function securityWords(line: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let active = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const char of line.replace(/\n$/, "")) {
    if (escaped) {
      token += char;
      escaped = false;
      active = true;
    } else if (char === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = null;
      else token += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      active = true;
    } else if (/\s/.test(char)) {
      if (active) tokens.push(token);
      token = "";
      active = false;
    } else {
      token += char;
      active = true;
    }
  }
  assert.equal(quote, null, "unterminated security quote");
  assert.equal(escaped, false, "trailing backslash in a security line");
  if (active) tokens.push(token);
  return tokens;
}

/** A login item of the shape Claude Code writes. */
export function claudeCodeItemFor(
  tokens: { access: string; refresh: string; expiresAt?: number },
  extra: { oauth?: Record<string, unknown>; other?: Record<string, unknown> } = {}
): Record<string, unknown> {
  return {
    ...(extra.other ?? {}),
    [CLAUDE_CODE_OAUTH_ITEM_KEY]: {
      accessToken: tokens.access,
      refreshToken: tokens.refresh,
      expiresAt: tokens.expiresAt ?? 4_102_444_800_000,
      refreshTokenExpiresAt: 4_102_444_800_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
      rateLimitTier: null,
      ...(extra.oauth ?? {}),
    },
  };
}

const SUFFIXED = new RegExp(
  `^${claudeCodeSecureStorageServices("-credentials", {}, "/")[0]}-[0-9a-f]{8}$`
);

export class FakeClaudeCodeItem {
  readonly root: string;
  readonly home: string;
  /** The home the account database names, for every backend but the login keychain. */
  readonly accountHome: string;
  readonly configDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly backend: FakeBackend;
  readonly calls: FakeItemCall[] = [];
  knobs: FakeItemKnobs;
  /** The fake clock, in epoch ms. */
  clock = 1_800_000_000_000;
  private value: string | null = null;
  /** The item's creation date as `security` prints it; a new one each time an item is created. */
  private created: string | null = null;
  private creations = 0;
  private reads = 0;
  /** How many times `security list-keychains -d user` ran. */
  searchListReads = 0;

  constructor(opts: FakeClaudeCodeItemOptions = {}) {
    const { backend = "keychain-file", item = null, user = "tester", ...knobs } = opts;
    this.backend = backend;
    this.knobs = knobs;
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "claudish-fake-item-")));
    this.home = join(this.root, "home");
    mkdirSync(this.home, { recursive: true });
    this.accountHome = join(this.root, "account-home");
    mkdirSync(this.accountHome, { recursive: true });
    const env: NodeJS.ProcessEnv = { HOME: this.home, USER: user, PATH: "/usr/bin:/bin" };
    if (backend === "login-keychain") {
      this.configDir = join(this.home, ".claude");
    } else {
      this.configDir = join(this.root, "config");
      env.CLAUDE_CONFIG_DIR = this.configDir;
    }
    mkdirSync(this.configDir, { recursive: true });
    if (backend === "keychain-file") {
      env.CLAUDISH_KEYCHAIN_FILE = join(this.configDir, "item.keychain-db");
      writeFileSync(env.CLAUDISH_KEYCHAIN_FILE, "");
    }
    // A claudish token store built from this env is then a file store: without
    // it, `KeychainTokenStore` spawns the real `security`. The item's backend
    // stays keychain-file, which `CLAUDISH_KEYCHAIN_FILE` decides first.
    if (backend !== "login-keychain") env.CLAUDISH_DISABLE_KEYCHAIN = "1";
    this.env = env;
    this.setItem(item);
  }

  get credentialsFile(): string {
    return join(this.configDir, ".credentials.json");
  }

  /** The item as stored now, parsed; null when there is none. */
  item(): Record<string, unknown> | null {
    const raw = this.raw();
    return raw === null || raw === "" ? null : (JSON.parse(raw) as Record<string, unknown>);
  }

  /** The item's text as stored now. */
  raw(): string | null {
    if (this.backend !== "credentials-file") return this.value;
    return existsSync(this.credentialsFile) ? readFileSync(this.credentialsFile, "utf8") : null;
  }

  /** Replace the item, as Claude Code's refresh or `/login` would. */
  setItem(item: Record<string, unknown> | null): void {
    const text = item === null ? null : JSON.stringify(item);
    if (this.backend !== "credentials-file") {
      if (text === null) this.created = null;
      else if (this.value === null) this.created = this.nextCreated();
      this.value = text;
      return;
    }
    if (text === null) {
      if (existsSync(this.credentialsFile)) unlinkSync(this.credentialsFile);
    } else {
      writeFileSync(this.credentialsFile, text, { mode: 0o600 });
    }
  }

  /** The `cdat` attribute of a newly created item, as `security` prints it. */
  private nextCreated(): string {
    this.creations += 1;
    const stamp = `202612010000${String(this.creations).padStart(2, "0")}Z`;
    const hex = Buffer.from(`${stamp}\0`, "latin1").toString("hex").toUpperCase();
    return `0x${hex}  "${stamp}\\000"`;
  }

  /** The item's creation date as `security` prints it; null when there is no item. */
  createdAt(): string | null {
    return this.created;
  }

  /** The fake process table: pid to the start time `ps` would print. This process is in it. */
  readonly processes = new Map<number, string>([[process.pid, "Mon Dec  1 00:00:00 2026"]]);
  /** `ps` fails for every pid. */
  psFails = false;
  private nextPid = 70_000;

  readonly deps: ClaudeCodeItemDeps = {
    platform: "darwin",
    // The login keychain is reached only under the account's own home; every
    // other backend runs under a scratch HOME, as `security` measurements need.
    realHome: () => (this.backend === "login-keychain" ? this.home : this.accountHome),
    now: () => this.clock,
    sleep: async (ms) => {
      this.clock += ms;
    },
    runSecurity: (args, timeoutMs, recheck) => this.run(args, timeoutMs, recheck),
    startSecurityWriter: (recheck) => this.startWriter(recheck),
    startArgvWriter: (args, recheck) => this.startArgvWriter(args, recheck),
    processAlive: (pid) => this.processes.has(pid),
    processStart: (pid) => (this.psFails ? null : (this.processes.get(pid) ?? null)),
  };

  /** A process ends: `kill(pid, 0)` then answers ESRCH. */
  endProcess(pid: number): void {
    this.processes.delete(pid);
  }

  /** The pid now belongs to a process started at another time. */
  reusePid(pid: number): void {
    this.processes.set(pid, "Tue Dec  2 00:00:00 2026");
  }

  private startWriter(recheck: () => void): SecurityWriterProcess {
    assert.notEqual(this.backend, "credentials-file", "no security writer on the file backend");
    recheck();
    const pid = this.nextPid++;
    this.processes.set(pid, `Mon Dec  1 00:00:${String(pid % 60).padStart(2, "0")} 2026`);
    let sent = false;
    let finish: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => {
      finish = (code) => {
        this.processes.delete(pid);
        resolve(code);
      };
    });
    return {
      pid,
      write: async (line) => {
        assert.equal(sent, false, "one write per writer");
        sent = true;
        if (this.knobs.submitHangs) return new Promise<number>(() => {});
        const result = await this.writeLine(Buffer.from(line).toString("utf8"));
        if (result !== "hang") finish(result.code);
        return line.byteLength;
      },
      closeStdin: () => {
        if (sent) return;
        void this.abandon().then((result) => {
          if (result !== "hang") finish(result.code);
        });
      },
      exited,
      detach: () => {},
    };
  }

  /** A grant for this fake's item, made by the one grant function. */
  grant(mode: "read" | "write" = "read"): ClaudeCodeItemGrant {
    return grantClaudeCodeItemAccess(this.env, mode, this.deps, this.root);
  }

  private expectService(service: string, keychainFile: string | undefined): void {
    if (this.backend === "login-keychain") {
      assert.equal(service, claudeCodeSecureStorageServices("-credentials", {}, "/")[0]);
      assert.equal(keychainFile, undefined, "the login keychain item takes no keychain file");
    } else {
      assert.match(service, SUFFIXED);
      assert.equal(keychainFile, this.env.CLAUDISH_KEYCHAIN_FILE);
    }
  }

  private async run(
    args: readonly string[],
    timeoutMs: number,
    recheck: () => void
  ): Promise<SecurityRun> {
    assert.notEqual(this.backend, "credentials-file", "no security call on the file backend");
    recheck();
    if (args[0] === "list-keychains") {
      assert.deepEqual([...args], ["list-keychains", "-d", "user"]);
      this.searchListReads += 1;
      const listed = (this.knobs.searchList ?? []).map((path) => `    "${path}"\n`).join("");
      return { kind: "exited", code: 0, stdout: listed };
    }
    if (args[3] === "-s") return this.runAttributes(args, timeoutMs);
    const [op, a, account, w, s, service, keychainFile, ...more] = args;
    assert.equal(op, "find-generic-password");
    assert.deepEqual([a, w, s], ["-a", "-w", "-s"]);
    assert.equal(more.length, 0);
    assert.equal(account, this.env.USER);
    this.expectService(service, keychainFile);
    this.reads += 1;
    this.knobs.beforeRead?.(this.reads, this);
    const call: FakeItemCall = {
      op: "find-generic-password",
      service,
      account,
      ...(keychainFile === undefined ? {} : { keychainFile }),
      outcome: "exited",
    };
    this.calls.push(call);
    const delay = this.knobs.delayMs ?? 0;
    if (this.knobs.readHangs || delay > timeoutMs) {
      this.clock += timeoutMs;
      call.outcome = "waiting";
      return { kind: "waiting" };
    }
    this.clock += delay;
    const code = this.knobs.readExit ?? (this.value === null ? 44 : 0);
    call.code = code;
    if (code !== 0 || this.value === null) return { kind: "exited", code, stdout: "" };
    const nonAscii = /[^\x20-\x7e]/.test(this.value);
    const stdout =
      this.knobs.hexReads || nonAscii
        ? Buffer.from(this.value, "utf8").toString("hex")
        : this.value;
    return { kind: "exited", code: 0, stdout: `${stdout}\n` };
  }

  /** `find-generic-password` without `-w`: the item's attributes, never its value. */
  private runAttributes(args: readonly string[], timeoutMs: number): SecurityRun {
    const [op, a, account, s, service, keychainFile, ...more] = args;
    assert.equal(op, "find-generic-password");
    assert.deepEqual([a, s], ["-a", "-s"]);
    assert.equal(more.length, 0);
    assert.equal(account, this.env.USER);
    this.expectService(service, keychainFile);
    const call: FakeItemCall = {
      op: "find-generic-password",
      service,
      account,
      ...(keychainFile === undefined ? {} : { keychainFile }),
      attributes: true,
      outcome: "exited",
    };
    this.calls.push(call);
    if (this.knobs.readHangs) {
      this.clock += timeoutMs;
      call.outcome = "waiting";
      return { kind: "waiting" };
    }
    if (this.value === null || this.created === null) {
      call.code = 44;
      return { kind: "exited", code: 44, stdout: "" };
    }
    call.code = 0;
    const stdout = [
      `keychain: "${keychainFile ?? join(this.home, "Library/Keychains/login.keychain-db")}"`,
      "version: 512",
      'class: "genp"',
      "attributes:",
      `    0x00000007 <blob>="${service}"`,
      `    "acct"<blob>="${account}"`,
      `    "cdat"<timedate>=${this.created}`,
      `    "mdat"<timedate>=${this.created}`,
      `    "svce"<blob>="${service}"`,
      "",
    ].join("\n");
    return { kind: "exited", code: 0, stdout };
  }

  /**
   * One `security -i` line, as a writer would send it. Returns the exit, or
   * `"hang"` when the writer never exits.
   */
  async writeLine(line: string): Promise<{ code: number } | "hang"> {
    assert.notEqual(this.backend, "credentials-file", "no security line on the file backend");
    assert.ok(line.endsWith("\n"), "a security -i line ends with a newline");
    assert.equal(line.indexOf("\n"), line.length - 1, "one security -i line");
    const words = securityWords(line);
    const [op, update, a, account, s, service, valueFlag, value, keychainFile, ...more] = words;
    assert.equal(op, "add-generic-password");
    assert.deepEqual([update, a, s], ["-U", "-a", "-s"]);
    assert.ok(valueFlag === "-w" || valueFlag === "-X", "the value goes as -w or -X");
    assert.equal(more.length, 0);
    assert.equal(account, this.env.USER);
    this.expectService(service, keychainFile);
    return this.store(
      { service, account, keychainFile, valueFlag, value },
      { lineBytes: Buffer.byteLength(line, "utf8") }
    );
  }

  /** Every argv write, as `security` was given it. */
  readonly argvWrites: string[][] = [];

  /**
   * `security add-generic-password -U -a <account> -s <service> -X <hex>
   * [keychain file]` in argv: Claude Code's write above the stdin limit, and
   * nothing else.
   */
  private startArgvWriter(args: readonly string[], recheck: () => void): ArgvWriterProcess {
    assert.notEqual(this.backend, "credentials-file", "no security writer on the file backend");
    const [op, update, a, account, s, service, x, hex, keychainFile, ...more] = args;
    assert.equal(op, "add-generic-password");
    assert.deepEqual([update, a, s, x], ["-U", "-a", "-s", "-X"]);
    assert.match(hex ?? "", /^(?:[0-9a-f]{2})+$/, "the value is hex");
    assert.equal(more.length, 0);
    assert.equal(account, this.env.USER);
    this.expectService(service, keychainFile);
    recheck();
    this.argvWrites.push([...args]);
    const pid = this.nextPid++;
    this.processes.set(pid, `Mon Dec  1 00:00:${String(pid % 60).padStart(2, "0")} 2026`);
    const exited = this.store(
      { service, account, keychainFile, valueFlag: "-X", value: hex },
      { argv: true }
    ).then((result) => {
      if (result === "hang") return new Promise<number>(() => {});
      this.processes.delete(pid);
      return result.code;
    });
    return { pid, exited, detach: () => {} };
  }

  /** One write that runs, by either route: the stored value and its exit. */
  private async store(
    w: {
      service: string;
      account: string;
      keychainFile: string | undefined;
      valueFlag: string;
      value: string;
    },
    how: { lineBytes?: number; argv?: boolean }
  ): Promise<{ code: number } | "hang"> {
    const { service, account, keychainFile, valueFlag, value } = w;
    this.knobs.beforeWrite?.(this);
    const call: FakeItemCall = {
      op: "add-generic-password",
      service,
      account,
      ...(keychainFile === undefined ? {} : { keychainFile }),
      update: true,
      ...(how.lineBytes === undefined ? {} : { lineBytes: how.lineBytes }),
      ...(how.argv ? { argv: true } : {}),
      outcome: "exited",
    };
    this.calls.push(call);
    if (this.knobs.targetGone) {
      call.outcome = "hang";
      throw new Error("the keychain file is gone");
    }
    this.clock += this.knobs.delayMs ?? 0;
    if (this.knobs.writerHangs) {
      call.outcome = "hang";
      return "hang";
    }
    const code = this.knobs.writeExit ?? 0;
    call.code = code;
    if (code !== 0) return { code };
    let text = valueFlag === "-X" ? Buffer.from(value, "hex").toString("utf8") : value;
    let item = JSON.parse(text) as Record<string, unknown>;
    if (this.knobs.dropOtherKeys) {
      item = { [CLAUDE_CODE_OAUTH_ITEM_KEY]: item[CLAUDE_CODE_OAUTH_ITEM_KEY] };
    }
    if (this.knobs.wrongAccess) {
      const oauth = item[CLAUDE_CODE_OAUTH_ITEM_KEY] as Record<string, unknown>;
      item = {
        ...item,
        [CLAUDE_CODE_OAUTH_ITEM_KEY]: { ...oauth, accessToken: "sk-ant-oat-wrong" },
      };
    }
    text = JSON.stringify(item);
    // `-U` updates the item it finds and creates one when it finds none.
    if (this.value === null) this.created = this.nextCreated();
    this.value = this.knobs.truncateStored ? text.slice(0, Math.floor(text.length / 2)) : text;
    if (this.knobs.replacesFile && keychainFile !== undefined) {
      const next = `${keychainFile}.sb-${this.calls.length}`;
      writeFileSync(next, "");
      renameSync(next, keychainFile);
    }
    return { code: 0 };
  }

  /** Closing the writer's stdin with nothing sent. */
  async abandon(): Promise<{ code: number } | "hang"> {
    return this.knobs.abandonHangs ? "hang" : { code: 1 };
  }

  /** The keys a re-login removes, for assertions. */
  static readonly accountBoundKeys = CLAUDE_ACCOUNT_BOUND_KEYS;

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}
