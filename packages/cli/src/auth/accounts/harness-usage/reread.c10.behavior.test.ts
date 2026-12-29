import { expect, onTestFinished, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerRow } from "../ledger/ledger-row.js";

const hour = 3_600_000;
const day = 24 * hour;
const now = Date.UTC(2026, 11, 26);
const start = now - 8 * day;
const item = "aabbccdd";
const accountId = "aaaaaaaaaaaa";
const provider = "native-anthropic";
const model = "claude-sonnet-4-6";
const session = "7b120401-8277-4b12-b5ca-19fa8bd6fe22";
const tokens = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const line = (value: object) => JSON.stringify(value) + "\n";

async function scratch() {
  const home = mkdtempSync(join(tmpdir(), "claudish-c10-reread-"));
  const accountsDir = mkdtempSync(join(home, "accounts-"));
  const configDir = join(home, ".claude");
  const settings = join(configDir, "settings.json");
  const usage = join(accountsDir, "usage");
  const root = { dir: join(configDir, "projects"), item };
  const transcript = join(root.dir, "session.jsonl");
  const cursor = join(usage, "harness-cursor.json");
  const overrides = {
    HOME: home,
    TZ: "Etc/UTC",
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDISH_ACCOUNTS_DIR: accountsDir,
    CLAUDISH_ALLOWANCE_LEDGER: "on",
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    CLAUDISH_DISABLE_BUNDLED_LIST: "1",
  };
  // With TZ deleted, Bun reads the machine's zone, not the UTC the test runner starts in.
  const startZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = Object.keys(overrides).map(
    (key) => [key, process.env[key] ?? (key === "TZ" ? startZone : undefined)] as const
  );
  Object.assign(process.env, overrides);
  onTestFinished(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  const { compactUsageLedger, rollupDay, setLedgerIdleProbe } = await import(
    "../ledger/ledger-writer.js"
  );
  const { buildResponseRow, parseLedgerRow } = await import("../ledger/ledger-row.js");
  const { hourlyMark } = await import("../ledger/hourly-mark.js");
  const { _forgetFailedRereadsForTests, harnessReread, unmarkedDays } = await import("./reread.js");
  const { UsageStore, _closeUsageStoresForTests } = await import("../usage-store/usage-store.js");
  onTestFinished(_closeUsageStoresForTests);
  _forgetFailedRereadsForTests();
  // A service that another file started in this process can still count a request as running.
  setLedgerIdleProbe(null);

  mkdirSync(root.dir, { recursive: true });
  mkdirSync(join(usage, "raw"), { recursive: true });
  mkdirSync(join(usage, "hourly"), { recursive: true });
  const raw = (at: number) => join(usage, "raw", dateOf(at) + ".jsonl");
  const hourly = (at: number) => join(usage, "hourly", dateOf(at) + ".jsonl");
  const file = (at = start) => readFileSync(hourly(at), "utf8");
  const mark = (at = start) => hourlyMark(dateOf(at), process.env)?.complete;
  const writeCursor = (read?: Record<string, { from: number; to: number }>) =>
    writeFileSync(cursor, line({ version: 1, files: {}, read }));

  function rows(at: number): LedgerRow[] {
    const proxied = buildResponseRow({
      provider,
      at: at + 11 * hour + 2,
      requestId: "c10proxy",
      attempt: 0,
      accountId,
      label: null,
      planClass: null,
      session: null,
      model,
      reason: undefined,
      outcome: "ok",
      tokens: tokens(120),
      finalInput: 120,
      upstreamRequestId: "req_C10Proxy",
    });
    if (!proxied || proxied.upstreamRequestId !== "req_C10Proxy") {
      throw new Error("Test data needs a valid proxied response with an upstream request ID");
    }
    return [
      { v: 1, kind: "item-login", provider, item, accountId, cause: "read", at: at + 10.5 * hour },
      {
        v: 1,
        kind: "harness-usage",
        provider,
        item,
        accountId,
        session,
        model,
        id: "h:req_C10Read",
        tokens: tokens(40),
        at: at + 11 * hour,
      },
      { v: 1, kind: "no-eligible", provider, at: at + 11 * hour + 1 },
      proxied,
      {
        v: 1,
        kind: "snapshot",
        provider,
        accountId,
        at: at + 11.25 * hour,
        windows: [{ key: "len:10080", slot: "7d", usedFraction: 0.1, resetAt: now + day }],
      },
      { v: 1, kind: "item-login", provider, item, accountId, cause: "read", at: at + 11.5 * hour },
    ];
  }

  function seed(at = start, { compact = true, keepRaw = true } = {}) {
    const data = rows(at);
    for (const row of data) expect(parseLedgerRow(JSON.stringify(row))).not.toBeNull();
    if (keepRaw) writeFileSync(raw(at), data.map(line).join(""));
    if (compact) {
      // Legacy day summary, with noncanonical whitespace on rows the reread must not rewrite.
      const legacy = rollupDay(dateOf(at), data)
        .split("\n")
        .map((row) => (row.length === 0 ? row : row.replace(/^\{/u, "{ ")))
        .join("\n");
      writeFileSync(hourly(at), legacy);
    }
  }

  function transcriptLine(at: number, requestId: string, input: number) {
    return line({
      type: "assistant",
      requestId,
      timestamp: new Date(at).toISOString(),
      sessionId: session,
      message: { model, usage: { input_tokens: input, output_tokens: 0 } },
    });
  }

  function writeTranscript(at = start) {
    const first = at + 11 * hour;
    writeFileSync(
      transcript,
      transcriptLine(first, "req_C10Read", 40) +
        transcriptLine(first + 1, "req_C10Missed", 860) +
        transcriptLine(first + 2, "req_C10Proxy", 120)
    );
    utimesSync(transcript, new Date(now), new Date(now));
  }

  const rereadRun = (budgetBytes?: number) =>
    harnessReread({ roots: [root], env: { home, accountsDir }, budgetBytes });

  async function reread() {
    const run = rereadRun();
    const days: string[] = [];
    for (let i = 0; i < 30; i++) {
      const result = await run(now);
      days.push(...result.days);
      if (!result.more) return days;
    }
    throw new Error("The reread did not finish after 30 runs");
  }

  function usageRows(at = start) {
    return file(at)
      .split("\n")
      .map(parseLedgerRow)
      .flatMap((row) =>
        row?.kind === "harness-rollup"
          ? [{ hour: row.hour, account: row.accountId, n: row.n, ...row.tokens }]
          : []
      );
  }

  function store() {
    const db = UsageStore.openAt(join(usage, "usage.db"), process.env);
    onTestFinished(() => db.close());
    return db;
  }

  return {
    file,
    mark,
    seed,
    writeTranscript,
    writeCursor,
    reread,
    rereadRun,
    usageRows,
    root,
    transcript,
    settings,
    raw,
    store,
    compact: () => compactUsageLedger({ now, env: process.env }),
    unmarked: () => unmarkedDays(now, process.env),
  };
}

const totals = [{ hour: start + 11 * hour, account: accountId, n: 2, ...tokens(900) }];
const untouched = (text: string) =>
  text
    .split(/(?<=\n)/u)
    .filter(
      (row) =>
        row.trim() !== "" && !["harness-read", "harness-rollup"].includes(JSON.parse(row).kind)
    );

test("a reread replaces incomplete figures, skips proxied use, and preserves all other row bytes", async () => {
  const s = await scratch();
  s.seed();
  s.writeCursor({});
  s.writeTranscript();
  const before = untouched(s.file());
  expect(before.map((row) => JSON.parse(row).kind)).toEqual(
    expect.arrayContaining(["rollup", "snapshot", "no-eligible"])
  );

  expect(await s.reread()).toEqual([dateOf(start)]);
  expect(s.usageRows()).toEqual(totals);
  expect(untouched(s.file())).toEqual(before);
  expect(s.mark()).toBe(true);
  const after = s.file();
  expect(await s.reread()).toEqual([]);
  expect(s.file()).toBe(after);
});

test("a held feeder lock and a partial reread leave the day file untouched", async () => {
  const s = await scratch();
  const { takeFeedLock, releaseFeedLock } = await import("./feed-lock.js");
  s.seed();
  s.writeCursor({});
  s.writeTranscript();
  const before = s.file();
  const lines = [s.transcript, s.raw(start)].flatMap((p) =>
    readFileSync(p, "utf8").trimEnd().split("\n")
  );
  const oneLine = Math.max(...lines.map((line) => Buffer.byteLength(line + "\n")));
  const run = s.rereadRun(oneLine + 32);
  const lock = await takeFeedLock(process.env);
  if (lock === null || lock === "busy")
    throw new Error("Test could not take the scratch feed lock");
  try {
    expect(await run(now)).toMatchObject({ days: [], more: true, bytesRead: 0 });
    expect(s.file()).toBe(before);
  } finally {
    releaseFeedLock(lock);
  }

  const partial = await run(now);
  expect(partial).toMatchObject({ days: [], more: true });
  expect(partial.bytesRead).toBeGreaterThan(0);
  expect(s.file()).toBe(before);
  expect(s.mark()).toBe(false);

  const runs = [partial];
  for (let i = 0; i < 12 && runs.at(-1)?.more; i++) {
    runs.push(await run(now));
  }
  expect(
    { more: runs.at(-1)?.more, days: runs.flatMap((run) => run.days) },
    `Reread runs: ${JSON.stringify(runs)}`
  ).toEqual({ more: false, days: [dateOf(start)] });
  expect(s.mark()).toBe(true);
  expect(s.usageRows()).toEqual(totals);
});

test("the usage store replaces previously imported harness figures once and retains proxy figures", async () => {
  const s = await scratch();
  s.seed();
  s.writeCursor({});
  s.writeTranscript();
  const db = s.store();
  const figures = () =>
    db
      .hourly({ provider, sinceMs: start, untilMs: start + day })
      .map(({ source, requests, input }) => [source, requests, input])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

  expect(db.sync({ now }).done).toBe(true);
  expect(figures()).toEqual([
    ["harness", 1, 40],
    ["proxy", 1, 120],
  ]);
  expect(await s.reread()).toEqual([dateOf(start)]);
  const replaced: ReturnType<typeof figures> = [
    ["harness", 2, 900],
    ["proxy", 1, 120],
  ];
  expect(db.sync({ now }).done).toBe(true);
  expect(figures()).toEqual(replaced);
  expect(db.sync({ now }).done).toBe(true);
  expect(figures()).toEqual(replaced);
});

test("a reread leaves the day incomplete when its raw day is gone and a proxied request has no session", async () => {
  const s = await scratch();
  s.seed(start, { compact: false });
  const db = s.store();
  expect(db.sync({ now }).done).toBe(true);
  expect(s.compact()).toMatchObject({ status: "done", rolledUp: [dateOf(start)] });
  // Simulate raw retention without changing the facts already held by the store.
  if (existsSync(s.raw(start))) unlinkSync(s.raw(start));
  expect(db.sync({ now }).done).toBe(true);
  expect(db.feederFacts(start).written.has("h:req_C10Proxy")).toBe(true);
  s.writeCursor({});
  s.writeTranscript();
  const before = s.file(start);

  // Nothing left says which request was proxied, so a full read would count it twice.
  expect(await s.reread()).toEqual([]);
  expect(s.file(start)).toBe(before);
});

test("the stored switch history drops a missing-day span after the day is read again", async () => {
  const s = await scratch();
  const { readSwitchHistory } = await import("../switch-history.js");
  const recent = now - 3 * day;
  s.seed(recent);
  s.writeCursor({ [item]: { from: recent + day, to: now } });
  s.writeTranscript(recent);
  const history = () => readSwitchHistory(process.env, { now, days: 7 });

  expect(history()?.unknown).toEqual([{ from: recent, to: recent + day }]);
  expect(await s.reread()).toEqual([dateOf(recent)]);
  const after = history();
  expect(after).not.toBeNull();
  expect(after).not.toHaveProperty("unknown");
});

test.each([
  "unreadable transcript",
  "missing login folder",
  "expired transcript lifetime",
] as const)("%s leaves the closed day unchanged and incomplete", async (failure) => {
  const s = await scratch();
  s.seed();
  s.writeCursor({});
  s.writeTranscript();
  if (failure === "unreadable transcript") {
    chmodSync(s.transcript, 0o000);
    expect(() => readFileSync(s.transcript)).toThrow(/EACCES|EPERM/u);
  } else if (failure === "missing login folder") {
    renameSync(s.root.dir, s.root.dir + "-missing");
  } else {
    writeFileSync(s.settings, line({ cleanupPeriodDays: 3 }));
  }
  const before = s.file();
  expect(s.unmarked()).toContain(dateOf(start));

  expect(await s.reread()).toEqual([]);
  expect(s.file()).toBe(before);
  expect(s.mark()).toBe(false);
});

test("the 14th closed UTC day is eligible and the 15th is not", async () => {
  const s = await scratch();
  const inside = now - 14 * day;
  const outside = now - 15 * day;
  s.seed(inside);
  s.seed(outside);
  s.writeCursor({});
  s.writeTranscript(inside);
  const before = s.file(outside);

  expect(await s.reread()).toEqual([dateOf(inside)]);
  expect(s.mark(inside)).toBe(true);
  expect(s.mark(outside)).toBe(false);
  expect(s.file(outside)).toBe(before);
});

test("a fully read compaction mark survives a reset read interval and a version-one cursor rewrite", async () => {
  const s = await scratch();
  // This recent day cannot compact by the wait limit.
  const recent = now - 3 * day;
  s.seed(recent, { compact: false });
  s.writeCursor({ [item]: { from: recent, to: recent + day } });

  expect(s.compact()).toMatchObject({ status: "done", rolledUp: [dateOf(recent)] });
  expect(s.mark(recent)).toBe(true);
  const before = s.file(recent);
  s.writeCursor({ [item]: { from: now - 2 * day, to: now } });
  expect(s.unmarked()).not.toContain(dateOf(recent));
  s.writeCursor();
  expect(s.unmarked()).not.toContain(dateOf(recent));
  expect(s.file(recent)).toBe(before);
});

test("compaction forced by the wait limit leaves the day incomplete", async () => {
  const s = await scratch();
  s.seed(start, { compact: false });
  s.writeCursor({ [item]: { from: start, to: start + day - 1 } });

  expect(s.compact()).toMatchObject({ status: "done", rolledUp: [dateOf(start)] });
  expect(s.mark()).toBe(false);
  expect(s.unmarked()).toContain(dateOf(start));
});
