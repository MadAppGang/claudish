import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const day = 86_400_000;
const now = Date.UTC(2026, 11, 26, 12);
const recent = Date.UTC(2026, 11, 23);
const older = Date.UTC(2026, 11, 18);
const first = "aabbccdd";
const second = "eeff0011";
const writer = new URL("./ledger-writer.ts", import.meta.url).href;

function compact(midnight: number, read: Record<string, { from: number; to: number }> | undefined) {
  const home = mkdtempSync(join(tmpdir(), "claudish-compaction-read-"));
  try {
    const accounts = join(home, "accounts");
    const usage = join(accounts, "usage");
    const date = new Date(midnight).toISOString().slice(0, 10);
    const raw = join(usage, "raw", date + ".jsonl");
    const hourly = join(usage, "hourly", date + ".jsonl");
    mkdirSync(join(usage, "raw"), { recursive: true });
    const observations = [first, second].map((item) => ({
      v: 1,
      kind: "item-login",
      at: midnight + day / 2,
      provider: "native-anthropic",
      item,
      accountId: "account00001",
      cause: "read",
    }));
    const rawText = observations.map((row) => JSON.stringify(row) + "\n").join("");
    writeFileSync(raw, rawText);
    if (read !== undefined) {
      writeFileSync(
        join(usage, "harness-cursor.json"),
        JSON.stringify({ version: 1, files: {}, read })
      );
    }

    const proc = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
        globalThis.fetch = () => { throw new Error("Network is disabled in this test"); };
        const { compactUsageLedger } = await import(${JSON.stringify(writer)});
        console.log(JSON.stringify(compactUsageLedger({ now: ${now}, env: process.env })));
      `,
      ],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDISH_ACCOUNTS_DIR: accounts,
          CLAUDISH_ALLOWANCE_LEDGER: "on",
          CLAUDISH_DISABLE_KEYCHAIN: "1",
          CLAUDISH_DISABLE_OP: "1",
          CLAUDISH_DISABLE_CATALOG_WARM: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      }
    );
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    const result = JSON.parse(proc.stdout.toString()) as { status: string; rolledUp: string[] };
    return {
      date,
      result,
      rawKept: existsSync(raw) && readFileSync(raw, "utf8") === rawText,
      hourlyExists: existsSync(hourly),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("a day stays raw when one login item's read interval stops before the day ends", () => {
  const end = recent + day;
  const run = compact(recent, {
    [first]: { from: recent, to: end },
    [second]: { from: recent, to: end - 1 },
  });

  expect(run.result).toMatchObject({ status: "done", rolledUp: [] });
  expect({ rawKept: run.rawKept, hourlyExists: run.hourlyExists }).toEqual({
    rawKept: true,
    hourlyExists: false,
  });
});

test("a day stays raw when a known login item has no read interval", () => {
  const run = compact(recent, { [first]: { from: recent, to: recent + day } });

  expect(run.result).toMatchObject({ status: "done", rolledUp: [] });
  expect({ rawKept: run.rawKept, hourlyExists: run.hourlyExists }).toEqual({
    rawKept: true,
    hourlyExists: false,
  });
});

test("a day is compacted once both login items reach its end", () => {
  const interval = { from: recent, to: recent + day };
  const run = compact(recent, { [first]: interval, [second]: interval });

  expect(run.result).toMatchObject({ status: "done", rolledUp: [run.date] });
  expect(run.hourlyExists).toBe(true);
});

test("an unread day older than seven days is compacted", () => {
  const run = compact(older, {});

  expect(run.result).toMatchObject({ status: "done", rolledUp: [run.date] });
  expect(run.hourlyExists).toBe(true);
});

test("without a harness cursor a closed day is compacted as before", () => {
  const run = compact(recent, undefined);

  expect(run.result).toMatchObject({ status: "done", rolledUp: [run.date] });
  expect(run.hourlyExists).toBe(true);
});
