import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ItemObservation, attributeAt } from "./attribution.js";
import type { FeedResult, feedHarnessUsage } from "./feeder.js";
import type { recordItemLogin } from "./item-login.js";
import type { TranscriptUsage } from "./transcript-record.js";

const parserModule = new URL("./transcript-record.ts", import.meta.url).href;
const attributionModule = new URL("./attribution.ts", import.meta.url).href;
const feederModule = new URL("./feeder.ts", import.meta.url).href;
const itemLoginModule = new URL("./item-login.ts", import.meta.url).href;
const at = Date.UTC(2026, 11, 2, 12);
const now = at + 30 * 60_000;
const item = "aabbccdd";
const marker = "TRANSCRIPT_TEXT_MUST_NOT_SURVIVE";

function assistant(overrides: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    requestId: "req_Usage1",
    timestamp: new Date(at).toISOString(),
    sessionId: "7b120401-8277-4b12-b5ca-19fa8bd6fe22",
    message: {
      model: "claude-sonnet-4-6",
      usage: {
        input_tokens: 17,
        cache_read_input_tokens: 700,
        cache_creation_input_tokens: 80,
        output_tokens: 19,
      },
      content: [{ type: "text", text: marker }],
    },
    ...overrides,
  };
}

function inScratch<T>(run: (home: string, accountsDir: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), "claudish-feeder-test-"));
  try {
    mkdirSync(join(home, ".claude"));
    const accountsDir = join(home, "scratch-accounts");
    mkdirSync(accountsDir);
    return run(home, accountsDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// A fresh process also exercises cursor persistence; setting HOME after module load is too late.
function child<T>(entry: string, home: string, body: string, input: unknown): T {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
      const api = await import(${JSON.stringify(entry)});
      const data = JSON.parse(process.argv[1]);
      const answer = await (async () => { ${body} })();
      console.log(JSON.stringify(answer));`,
      JSON.stringify(input),
    ],
    {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    }
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  expect(result.stderr.toString()).not.toContain(marker);
  expect(result.stdout.toString()).not.toContain(marker);
  return JSON.parse(result.stdout.toString()) as T;
}

test("R11 R12: transcript usage retains only numeric usage and structured identifiers", () =>
  inScratch((home) => {
    const good = assistant();
    const withExtraText = {
      ...good,
      cwd: marker,
      message: {
        ...good.message,
        text: marker,
        usage: { ...good.message.usage, text: marker },
      },
    };
    const badModel = { ...good, message: { ...good.message, model: marker + " with spaces" } };
    const zero = {
      ...good,
      message: {
        ...good.message,
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
        },
      },
    };
    const lines = [
      good,
      withExtraText,
      badModel,
      { ...good, type: "user" },
      { ...good, requestId: "req_bad-id" },
      { ...good, timestamp: "not an ISO timestamp" },
      { ...good, requestId: undefined },
      { ...good, timestamp: undefined },
      zero,
    ].map((row) => JSON.stringify(row));
    const emptyPadding = JSON.stringify({ ...good, padding: "" });
    const paddingBytes = 65_536 - Buffer.byteLength(emptyPadding);
    const padding = "é".repeat(Math.floor(paddingBytes / 2)) + "x".repeat(paddingBytes % 2);
    const atLimit = JSON.stringify({ ...good, padding });
    const overLimit = JSON.stringify({ ...good, padding: `${padding}x` });
    expect(Buffer.byteLength(atLimit)).toBe(65_536);
    expect(Buffer.byteLength(overLimit)).toBe(65_537);

    // Send the large lines through a file, not the subprocess argument list.
    const input = join(home, "parser-input.json");
    writeFileSync(input, JSON.stringify([...lines, atLimit, overLimit, "{"]));
    const results = child<(TranscriptUsage | null)[]>(
      parserModule,
      home,
      `
    const { readFileSync } = await import("node:fs");
    return JSON.parse(readFileSync(data, "utf8")).map(api.transcriptUsageOf);
  `,
      input
    );
    const expected = {
      requestId: good.requestId,
      at,
      sessionId: good.sessionId,
      model: good.message.model,
      tokens: { input: 17, cacheRead: 700, cacheWrite: 80, output: 19 },
    };
    expect(results).toEqual([
      expected,
      expected,
      { ...expected, model: "other" },
      ...Array(6).fill(null),
      expected,
      null,
      null,
    ]);
  }));

test("R11 R12 R16: transcript projection drops tool input, thinking, and free text at every level", () =>
  inScratch((home) => {
    const good = assistant();
    const row = {
      ...good,
      summary: `${marker}_SUMMARY`,
      cwd: `${marker}_CWD`,
      message: {
        ...good.message,
        summary: `${marker}_MESSAGE`,
        content: [
          ...good.message.content,
          { type: "thinking", thinking: `${marker}_THINKING` },
          { type: "tool_use", name: "scratch", input: { path: `${marker}_TOOL` } },
        ],
        usage: { ...good.message.usage, text: `${marker}_USAGE` },
      },
    };
    const result = child<TranscriptUsage | null>(
      parserModule,
      home,
      "return api.transcriptUsageOf(JSON.stringify(data));",
      row
    );
    expect(result).toEqual({
      requestId: good.requestId,
      at,
      sessionId: good.sessionId,
      model: good.message.model,
      tokens: { input: 17, cacheRead: 700, cacheWrite: 80, output: 19 },
    });
  }));

test("R11: attribution uses bracketing observations for this login item, not the most recent account", () =>
  inScratch((home) => {
    const minute = 60_000;
    const prior = {
      at: at - 30 * minute,
      item,
      accountId: "account00001",
      cause: "read",
    } satisfies ItemObservation;
    const after = {
      at: at + 15 * minute,
      item,
      accountId: prior.accountId,
      cause: "inbound",
    } satisfies ItemObservation;
    const changed = { ...after, accountId: "account00002" };
    const account = { account: prior.accountId };
    const cases: {
      name: string;
      obs: ItemObservation[];
      expected: ReturnType<typeof attributeAt>;
    }[] = [
      { name: "same account on both ends", obs: [prior, after], expected: account },
      {
        name: "switch to a different account",
        obs: [prior, { ...changed, cause: "switch" }],
        expected: account,
      },
      { name: "different account without a switch", obs: [prior, changed], expected: "drop" },
      {
        name: "following observation for another item",
        obs: [prior, { ...after, item: "aa00bb00" }],
        expected: "wait",
      },
      { name: "no following observation", obs: [prior], expected: "wait" },
      { name: "no prior observation", obs: [after], expected: "drop" },
      { name: "null prior account", obs: [{ ...prior, accountId: null }, after], expected: "drop" },
      {
        name: "null next account without a switch",
        obs: [prior, { ...after, accountId: null }],
        expected: "drop",
      },
      {
        name: "matching bracket older than two hours",
        obs: [{ ...prior, at: at - 120 * minute }, after],
        expected: "drop",
      },
      {
        name: "no next observation one millisecond past expiry",
        obs: [{ ...prior, at: now - 120 * minute - 1 }],
        expected: "drop",
      },
      {
        name: "no next observation exactly at expiry",
        obs: [{ ...prior, at: now - 120 * minute }],
        expected: "wait",
      },
      {
        name: "matching bracket exactly two hours apart",
        obs: [{ ...prior, at: at - 105 * minute }, after],
        expected: account,
      },
      {
        name: "observation at the transcript timestamp is prior",
        obs: [{ ...prior, at }, after],
        expected: account,
      },
      {
        name: "first following observation disagrees even if a later one agrees",
        obs: [prior, changed, { ...after, at: after.at + 1 }],
        expected: "drop",
      },
    ];
    const results = child<ReturnType<typeof attributeAt>[]>(
      attributionModule,
      home,
      "return data.observations.map((obs) => api.attributeAt(obs, data.item, data.at, data.now));",
      { observations: cases.map(({ obs }) => obs), item, at, now }
    );
    expect(cases.map(({ name }, i) => ({ name, result: results[i] }))).toEqual(
      cases.map(({ name, expected }) => ({ name, result: expected }))
    );
  }));

function feed(home: string, options: Parameters<typeof feedHarnessUsage>[0]): FeedResult {
  return child<FeedResult>(feederModule, home, "return await api.feedHarnessUsage(data);", options);
}

test("R11 R12 R16: a credited feed writes one row per request and retains no transcript text", () =>
  inScratch((home, accountsDir) => {
    const configDir = join(home, ".claude");
    const root = join(configDir, "projects");
    mkdirSync(root);
    const filename = `${marker}_FILE.jsonl`;
    const transcript = join(root, filename);
    const cwd = join(home, `${marker}_CWD`);
    const prompt = `${marker}_PROMPT`;
    const toolPath = join(cwd, `${marker}_TOOL_PATH`);
    const runAt = Date.now();
    const usedAt = runAt - 60_000;
    const accountId = "account00001";
    const binding = {
      backend: "credentials-file",
      configDir,
      service: "test-login",
      keychainAccount: "test-user",
    } satisfies Parameters<typeof recordItemLogin>[0]["binding"];
    const item = child<string>(
      itemLoginModule,
      home,
      `
    api._resetItemLoginForTests();
    for (const at of data.times) {
      api.recordItemLogin({ binding: data.binding, accountId: data.accountId, cause: "read", at,
        env: { ...process.env, CLAUDISH_ACCOUNTS_DIR: data.accountsDir } });
    }
    return api.itemKeyOf(data.binding);
  `,
      { binding, accountId, accountsDir, times: [usedAt - 1_000, usedAt + 10_000] }
    );
    const base = assistant();
    const usageLine = (requestId: string, output: number, at = usedAt) =>
      `${JSON.stringify({
        ...base,
        requestId,
        timestamp: new Date(at).toISOString(),
        cwd,
        message: {
          ...base.message,
          usage: { ...base.message.usage, output_tokens: output },
          content: [
            { type: "text", text: `${marker}_ANSWER` },
            { type: "tool_use", name: "scratch", input: { path: toolPath } },
          ],
        },
      })}\n`;
    const first =
      `${JSON.stringify({ type: "user", cwd, message: { content: prompt } })}\n` +
      [5, 19, 7].map((output) => usageLine("req_Repeat1", output)).join("");
    const appended = usageLine("req_Repeat1", 31) + usageLine("req_New1", 11, usedAt + 1_000);
    const runFeed = () =>
      feed(home, { roots: [{ dir: root, item }], now: runAt, env: { home, accountsDir } });
    const expected = (id: string, at: number, output: number) => ({
      v: 1,
      kind: "harness-usage",
      at,
      provider: "native-anthropic",
      id: `h:${id}`,
      accountId,
      item,
      session: base.sessionId,
      model: base.message.model,
      tokens: { input: 17, cacheRead: 700, cacheWrite: 80, output },
    });
    const readUsageRows = () =>
      readdirSync(accountsDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .flatMap((entry) => {
          const path = join(entry.parentPath, entry.name);
          const contents = readFileSync(path, "utf8");
          for (const forbidden of [marker, transcript, filename, cwd, prompt, toolPath]) {
            expect(path).not.toContain(forbidden);
            expect(contents).not.toContain(forbidden);
          }
          return contents.split("\n").flatMap((line) => {
            let value: unknown;
            try {
              value = JSON.parse(line);
            } catch {
              return [];
            }
            return value &&
              typeof value === "object" &&
              "kind" in value &&
              value.kind === "harness-usage"
              ? [value]
              : [];
          });
        });

    writeFileSync(transcript, first);
    expect(runFeed()).toMatchObject({
      rows: 1,
      bytesRead: Buffer.byteLength(first),
      unattributed: 0,
      done: true,
    });
    const firstRow = expected("req_Repeat1", usedAt, 19);
    expect(readUsageRows()).toEqual([firstRow]);

    appendFileSync(transcript, appended);
    expect(runFeed()).toMatchObject({
      rows: 1,
      bytesRead: Buffer.byteLength(appended),
      unattributed: 0,
      done: true,
    });
    const rows = readUsageRows();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(firstRow);
    expect(rows).toContainEqual(expected("req_New1", usedAt + 1_000, 11));
  }));

test("R11 R12: a feeder honors its byte budget, resumes, and skips excluded transcript paths", () =>
  inScratch((home, accountsDir) => {
    const root = join(home, ".claude", "projects", "synthetic-project");
    const sub = join(root, "transcript", "subagents");
    const toolResults = join(root, "transcript", "tool-results");
    mkdirSync(sub, { recursive: true });
    mkdirSync(toolResults, { recursive: true });
    const transcript = join(sub, "synthetic-subagent.jsonl");
    const runAt = Date.now();
    const line =
      JSON.stringify(assistant({ timestamp: new Date(runAt - 60_000).toISOString() })) + "\n";
    const prefix = `${JSON.stringify({ type: "user", text: "ignored" })}\n`;
    writeFileSync(transcript, prefix + line);
    writeFileSync(join(toolResults, "excluded.jsonl"), line.repeat(4));
    writeFileSync(join(home, "outside.jsonl"), line.repeat(4));
    const old = join(root, "before-backfill.jsonl");
    writeFileSync(old, line.repeat(4));
    const threeDaysAgo = new Date(runAt - 3 * 86_400_000);
    utimesSync(old, threeDaysAgo, threeDaysAgo);

    const runFeed = (budgetBytes: number) =>
      feed(home, {
        roots: [{ dir: root, item }],
        now: runAt,
        env: { home, accountsDir },
        budgetBytes,
      });
    const budget = Buffer.byteLength(prefix);
    const limited = runFeed(budget);
    expect(limited).toMatchObject({ rows: 0, done: false });
    expect(limited.bytesRead).toBeLessThanOrEqual(budget);

    // Without a prior observation, the record is dropped rather than deferred.
    const resumed = runFeed(32_768);
    expect(resumed).toMatchObject({ rows: 0, done: true });
    expect(resumed.bytesRead).toBeGreaterThan(0);
    expect(resumed.bytesRead).toBeLessThanOrEqual(Buffer.byteLength(prefix + line));
    expect(runFeed(32_768)).toMatchObject({ rows: 0, bytesRead: 0, done: true });
    appendFileSync(transcript, line);
    expect(runFeed(32_768)).toMatchObject({
      rows: 0,
      bytesRead: Buffer.byteLength(line),
      done: true,
    });

    const artifacts = readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.startsWith(join(root, "/")) && path !== join(home, "outside.jsonl"));
    expect(artifacts.some((path) => path.endsWith("/harness-cursor.json"))).toBe(true);
    for (const path of artifacts) {
      const contents = readFileSync(path, "utf8");
      expect(contents).not.toContain(marker);
      expect(contents).not.toContain(transcript);
      expect(contents).not.toContain("synthetic-subagent.jsonl");
    }
  }));

test("R11 R12 R16: feeder counts an unbracketed record, skips an oversized line, and counts only new bytes", () =>
  inScratch((home, accountsDir) => {
    const root = join(home, ".claude", "projects");
    mkdirSync(root);
    const transcript = join(root, "scratch.jsonl");
    const runAt = Date.now();
    const timestamp = new Date(runAt - 60_000).toISOString();
    const encode = (row: object) => JSON.stringify({ ...row, timestamp }) + "\n";
    const dropped = encode(assistant({ requestId: "req_Unbracketed1" }));
    const lineMax = child<number>(parserModule, home, "return api.HARNESS_LINE_MAX;", null);
    expect(lineMax).toBe(65_536);
    const oversized = encode(
      assistant({
        requestId: "req_Oversized1",
        padding: "é".repeat(lineMax / 2),
      })
    );
    expect(Buffer.byteLength(oversized.trimEnd())).toBeGreaterThan(lineMax);
    expect(oversized.length).toBeLessThan(lineMax);
    writeFileSync(transcript, oversized + dropped);
    const runFeed = () =>
      feed(home, {
        roots: [{ dir: root, item }],
        now: runAt,
        env: { home, accountsDir },
        budgetBytes: 262_144,
      });

    expect(runFeed()).toMatchObject({ rows: 0, skipped: 1, unattributed: 1, done: true });
    expect(runFeed()).toMatchObject({ rows: 0, unattributed: 0, bytesRead: 0, done: true });

    const appended = encode(assistant({ requestId: "req_Unbracketed2" }));
    appendFileSync(transcript, appended);
    expect(runFeed()).toMatchObject({
      rows: 0,
      unattributed: 1,
      bytesRead: Buffer.byteLength(appended),
      done: true,
    });
    expect(runFeed()).toMatchObject({ rows: 0, unattributed: 0, bytesRead: 0, done: true });

    const partial = encode(assistant({ requestId: "req_Unbracketed3" }));
    appendFileSync(transcript, partial.slice(0, -1));
    expect(runFeed()).toMatchObject({ rows: 0, unattributed: 0 });
    appendFileSync(transcript, "\n");
    expect(runFeed()).toMatchObject({ rows: 0, unattributed: 1, done: true });
    expect(runFeed()).toMatchObject({ rows: 0, unattributed: 0, bytesRead: 0, done: true });

    const artifacts = readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => path !== transcript);
    expect(artifacts.some((path) => path.endsWith("/harness-cursor.json"))).toBe(true);
    for (const path of artifacts) {
      const contents = readFileSync(path, "utf8");
      expect(contents).not.toContain(marker);
      expect(contents).not.toContain(transcript);
      expect(contents).not.toContain("scratch.jsonl");
    }
  }));
