import { expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeedResult, HarnessRoot } from "./feeder.js";

const hour = 3_600_000;
const day = 24 * hour;
const now = Date.UTC(2026, 11, 26, 12);
const usedAt = now - hour;
const item = "aabbccdd";
const otherItem = "eeff0011";
const accountId = "account00001";
const session = "7b120401-8277-4b12-b5ca-19fa8bd6fe22";
const model = "claude-sonnet-4-6";
const tokens = { input: 17, cacheRead: 700, cacheWrite: 80, output: 19 };
const modules = {
  feeder: new URL("./feeder.ts", import.meta.url).href,
  writer: new URL("../ledger/ledger-writer.ts", import.meta.url).href,
};

type Interval = { from: number; to: number };
type FileCursor = { dev: number; offset: number };
type Cursor = {
  version: 1;
  files: Record<string, FileCursor>;
  read?: Record<string, Interval>;
};
type UsageRow = {
  v: 1;
  kind: "harness-usage";
  at: number;
  provider: "native-anthropic";
  id: string;
  accountId: string | null;
  item: string;
  session: string | null;
  model: string;
  tokens: typeof tokens;
};
const emptyCursor: Cursor = { version: 1, files: {} };
const oldInterval = { from: now - day, to: now - 2 * hour };

function line(at = usedAt, requestId = "req_Read1"): string {
  return (
    JSON.stringify({
      type: "assistant",
      requestId,
      timestamp: new Date(at).toISOString(),
      sessionId: session,
      message: {
        model,
        usage: {
          input_tokens: tokens.input,
          cache_read_input_tokens: tokens.cacheRead,
          cache_creation_input_tokens: tokens.cacheWrite,
          output_tokens: tokens.output,
        },
      },
    }) + "\n"
  );
}

function scratch(run: (s: ReturnType<typeof setup>) => void) {
  const home = mkdtempSync(join(tmpdir(), "claudish-read-interval-"));
  try {
    run(setup(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function setup(home: string) {
  const configDir = join(home, ".claude");
  const accountsDir = join(home, "accounts");
  const usage = join(accountsDir, "usage");
  const cursorPath = join(usage, "harness-cursor.json");
  const root = { dir: join(configDir, "projects"), item };
  const otherRoot = { dir: join(home, "other", "projects"), item: otherItem };
  const transcript = join(root.dir, "one.jsonl");
  const otherTranscript = join(otherRoot.dir, "two.jsonl");
  mkdirSync(root.dir, { recursive: true });
  mkdirSync(otherRoot.dir, { recursive: true });
  mkdirSync(join(usage, "raw"), { recursive: true });

  const rawPath = (at: number) =>
    join(usage, "raw", new Date(at).toISOString().slice(0, 10) + ".jsonl");
  function observe(at: number, observed: string | null = accountId) {
    appendFileSync(
      rawPath(at),
      JSON.stringify({
        v: 1,
        kind: "item-login",
        at,
        provider: "native-anthropic",
        item,
        accountId: observed,
        cause: "read",
      }) + "\n"
    );
  }
  function child<T>(body: string, input: unknown = null): T {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
        const urls = ${JSON.stringify(modules)};
        const data = JSON.parse(await Bun.stdin.text());
        const answer = await (async () => { ${body} })();
        console.log(JSON.stringify(answer));`,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDISH_ACCOUNTS_DIR: accountsDir,
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdin: Buffer.from(JSON.stringify(input)),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      }
    );
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return JSON.parse(proc.stdout.toString()) as T;
  }
  const feed = (roots: HarnessRoot[] = [root], budgetBytes?: number) =>
    child<FeedResult>(
      `const { feedHarnessUsage } = await import(urls.feeder);
      return feedHarnessUsage({
        ...data, env: { home: process.env.HOME, accountsDir: process.env.CLAUDISH_ACCOUNTS_DIR },
      });`,
      { now, roots, budgetBytes }
    );
  const cursor = () => JSON.parse(readFileSync(cursorPath, "utf8")) as Cursor;
  const writeCursor = (value: object) => writeFileSync(cursorPath, JSON.stringify(value));
  const keepMtimeCurrent = (path: string) => utimesSync(path, new Date(now), new Date(now));
  const rows = (at: number) =>
    readFileSync(rawPath(at), "utf8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as UsageRow | { kind: string })
      .filter((row): row is UsageRow => row.kind === "harness-usage");
  return {
    child,
    feed,
    cursor,
    writeCursor,
    root,
    otherRoot,
    transcript,
    otherTranscript,
    observe,
    rows,
    keepMtimeCurrent,
    usage,
  };
}

test("a changed device number keeps the saved byte offset", () =>
  scratch((s) => {
    const first = line();
    const second = line(usedAt + 1, "req_Read2");
    writeFileSync(s.transcript, first);
    s.keepMtimeCurrent(s.transcript);
    s.feed();
    const saved = s.cursor();
    for (const file of Object.values(saved.files)) file.dev += 1;
    s.writeCursor(saved);
    appendFileSync(s.transcript, second);
    s.keepMtimeCurrent(s.transcript);

    expect(s.feed().bytesRead).toBe(Buffer.byteLength(second));
  }));

test("a saved zero offset does not read a transcript last modified over 48 hours ago", () =>
  scratch((s) => {
    const data = line();
    writeFileSync(s.transcript, data);
    s.keepMtimeCurrent(s.transcript);
    s.feed();
    const saved = s.cursor();
    for (const file of Object.values(saved.files)) file.offset = 0;
    s.writeCursor(saved);
    const old = new Date(now - 2 * day - hour);
    utimesSync(s.transcript, old, old);

    expect(s.feed()).toMatchObject({ done: true, bytesRead: 0, rows: 0 });
  }));

test("a run that runs out of byte budget keeps the previous read interval", () =>
  scratch((s) => {
    writeFileSync(s.transcript, line().repeat(3));
    s.keepMtimeCurrent(s.transcript);
    s.writeCursor({ ...emptyCursor, read: { [item]: oldInterval } });

    expect(s.feed([s.root], Buffer.byteLength(line())).done).toBe(false);
    expect(s.cursor().read).toEqual({ [item]: oldInterval });
  }));

test("a finished run records the backfill interval through the run time", () =>
  scratch((s) => {
    writeFileSync(s.transcript, line());
    s.keepMtimeCurrent(s.transcript);

    expect(s.feed().done).toBe(true);
    expect(s.cursor().read).toEqual({ [item]: { from: now - 2 * day, to: now } });
  }));

test("the oldest waiting record caps the read interval one millisecond before it", () =>
  scratch((s) => {
    s.observe(usedAt - 60_000);
    writeFileSync(s.transcript, line(usedAt) + line(usedAt + 1, "req_Read2"));
    s.keepMtimeCurrent(s.transcript);
    s.writeCursor({ ...emptyCursor, read: { [item]: oldInterval } });

    expect(s.feed()).toMatchObject({ done: true, rows: 0 });
    expect(s.cursor().read).toEqual({ [item]: { from: oldInterval.from, to: usedAt - 1 } });
  }));

test("a record from a compacted day moves the start of the read interval to midnight", () =>
  scratch((s) => {
    const at = now - 43 * hour;
    const end = Date.UTC(2026, 11, 25);
    const hourly = join(s.usage, "hourly", "2026-12-24.jsonl");
    s.observe(at - 60_000);
    s.observe(at + 60_000);

    s.child(
      `const { compactUsageLedger } = await import(urls.writer);
      return compactUsageLedger({ now: data, env: process.env });`,
      now
    );
    expect(existsSync(hourly)).toBe(true);
    writeFileSync(s.transcript, line(at));
    s.keepMtimeCurrent(s.transcript);

    expect(s.feed()).toMatchObject({ done: true, rows: 0 });
    expect(s.cursor().read).toEqual({ [item]: { from: end, to: now } });
  }));

test("a run over one root keeps the other root's interval and file entries", () =>
  scratch((s) => {
    writeFileSync(s.otherTranscript, line());
    s.keepMtimeCurrent(s.otherTranscript);
    s.feed([s.otherRoot]);
    const otherFiles = s.cursor().files;
    expect(Object.keys(otherFiles)).toHaveLength(1);
    const otherInterval = { from: now - 2 * day, to: now - hour };
    s.writeCursor({ ...s.cursor(), read: { [otherItem]: otherInterval } });
    writeFileSync(s.transcript, line());
    s.keepMtimeCurrent(s.transcript);

    expect(s.feed().done).toBe(true);
    const saved = s.cursor();
    expect({
      otherEntries: Object.fromEntries(
        Object.keys(otherFiles).map((key) => [key, saved.files[key]])
      ),
      otherInterval: saved.read?.[otherItem],
    }).toEqual({ otherEntries: otherFiles, otherInterval });
  }));

test("agreeing observations more than two hours apart keep usage without an account", () =>
  scratch((s) => {
    s.observe(usedAt - 61 * 60_000);
    s.observe(usedAt + 60 * 60_000);
    writeFileSync(s.transcript, line());
    s.keepMtimeCurrent(s.transcript);

    s.feed();
    expect(s.rows(usedAt)).toEqual([
      {
        v: 1,
        kind: "harness-usage",
        at: usedAt,
        provider: "native-anthropic",
        id: "h:req_Read1",
        accountId: null,
        item,
        session,
        model,
        tokens,
      },
    ]);
  }));

test("an observation that ends at an unknown login leaves no usage row", () =>
  scratch((s) => {
    s.observe(usedAt - 60_000);
    s.observe(usedAt + 60_000, null);
    writeFileSync(s.transcript, line());
    s.keepMtimeCurrent(s.transcript);

    expect(s.feed()).toMatchObject({ done: true, rows: 0 });
    expect(s.rows(usedAt)).toEqual([]);
  }));

test("the read interval reader returns only valid entries from a version-one cursor", () =>
  scratch((s) => {
    s.writeCursor({
      ...emptyCursor,
      read: {
        [item]: oldInterval,
        [otherItem]: { from: now, to: "invalid" },
        "not-an-item": oldInterval,
      },
    });

    const intervals = s.child(`const api = await import(urls.feeder);
      return api.readIntervals?.(process.env) ?? null;`);
    expect(intervals).toEqual({ [item]: oldInterval });
  }));
