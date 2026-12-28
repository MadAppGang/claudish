import { expect, onTestFinished, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessUsageRow } from "../ledger/ledger-row.js";

const hour = 3_600_000;
const now = Date.UTC(2026, 11, 26);
const start = now - 3 * 24 * hour;
const day = new Date(start).toISOString().slice(0, 10);
const provider = "native-anthropic";
const row = (input: number): HarnessUsageRow => ({
  v: 1,
  kind: "harness-usage",
  at: start + 12 * hour,
  provider,
  accountId: "aaaaaaaaaaaa",
  item: "aabbccdd",
  session: null,
  model: "claude-sonnet-4-6",
  id: "h:req_CorrectionStore",
  tokens: { input, cacheRead: 0, cacheWrite: 0, output: 0 },
});

async function scratch() {
  const home = fs.mkdtempSync(join(tmpdir(), "claudish-store-corrections-"));
  const accounts = fs.mkdtempSync(join(home, "accounts-"));
  const overrides = {
    HOME: home,
    CLAUDISH_ACCOUNTS_DIR: accounts,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_DISABLE_CATALOG_WARM: "1",
    CLAUDISH_DISABLE_BUNDLED_LIST: "1",
    CLAUDISH_ALLOWANCE_LEDGER: "on",
    CLAUDISH_PANE_CHILD: "1",
  };
  const saved = Object.keys(overrides).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, overrides);
  const usage = join(accounts, "usage");
  fs.mkdirSync(join(usage, "hourly"), { recursive: true });
  fs.mkdirSync(join(usage, "raw"), { recursive: true });
  const writer = await import("../ledger/ledger-writer.js");
  const { UsageStore } = await import("./usage-store.js");
  const env = { ...process.env };
  const store = UsageStore.openAt(join(usage, "usage.db"), env);
  onTestFinished(() => {
    store.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return { env, usage, store, writer };
}

test.each(["summary only", "retained raw day"] as const)(
  "R8 previously counted summary content is not read again: %s",
  async (origin) => {
    const { env, store, usage, writer } = await scratch();
    const summary = join(usage, "hourly", day + ".jsonl");
    fs.writeFileSync(summary, writer.rollupDay(day, [row(40)]));
    const raw = join(usage, "raw", day + ".jsonl");
    if (origin === "retained raw day") {
      fs.writeFileSync(raw, JSON.stringify(row(40)) + "\n");
      expect(await writer.replaceHarnessDay(day, [row(60)], env)).toBe("done");
    }
    const firstInput = origin === "retained raw day" ? 60 : 40;
    const figures = () =>
      store.hourly({ provider, sinceMs: start }).map(({ requests, input }) => [requests, input]);
    expect(store.sync({ now }).done).toBe(true);
    expect(figures()).toEqual([[1, firstInput]]);

    const reads = () => {
      // Spy on the public filesystem calls, and count only reads of the summary in this scratch directory.
      const opens = spyOn(fs, "openSync");
      const bytes = spyOn(fs, "readSync");
      const wholeFiles = spyOn(fs, "readFileSync");
      try {
        const sync = store.sync({ now });
        const fd = new Set(
          opens.mock.calls.flatMap(([path], i) => {
            const entry = opens.mock.results[i];
            return path === summary && entry?.type === "return" ? [entry.value] : [];
          })
        );
        return {
          done: sync.done,
          contentReads:
            bytes.mock.calls.filter(([file]) => fd.has(file)).length +
            wholeFiles.mock.calls.filter(
              ([file]) => file === summary || (typeof file === "number" && fd.has(file))
            ).length,
        };
      } finally {
        wholeFiles.mockRestore();
        bytes.mockRestore();
        opens.mockRestore();
      }
    };

    const unchanged = reads();
    expect(figures()).toEqual([[1, firstInput]]);
    // Publish a changed generation; the one request is now 900 tokens, not 900 plus the old figure.
    const next = summary + ".new";
    const previousText = fs.readFileSync(summary, "utf8");
    const before = writer.rollupDay(day, [row(firstInput)]);
    const after = writer.rollupDay(day, [row(900)]);
    expect(previousText).toContain(before);
    fs.writeFileSync(next, previousText.replace(before, after));
    // Make the modification time advance even on a filesystem with whole-second timestamps.
    const nextAt = new Date(fs.statSync(summary).mtimeMs + 2_000);
    fs.utimesSync(next, nextAt, nextAt);
    fs.renameSync(next, summary);
    const changed = reads();
    expect(figures()).toEqual([[1, 900]]);
    expect(changed.done).toBe(true);
    expect(changed.contentReads, "changed summary verifies the read observer").toBeGreaterThan(0);
    // An already counted, unchanged summary needs zero content reads.
    expect(unchanged).toEqual({ done: true, contentReads: 0 });
  }
);

test("R6 a second process's summary does not expose known hours before the report can load them", async () => {
  const { env, usage, writer } = await scratch();
  const { AllowanceService } = await import("../allowance-service.js");
  const { AccountRegistry, setAccountRegistryForTests } = await import("../registry.js");
  const configPath = join(usage, "test-config.json");
  const target = row(40);
  const following = { ...row(70), id: "h:req_CorrectionFollowing", at: target.at + 24 * hour };
  const followingDay = new Date(following.at).toISOString().slice(0, 10);
  const account = target.accountId;
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      subscriptionAccounts: {
        [provider]: {
          generation: 1,
          accounts: [
            {
              id: account,
              store: "file",
              label: "Test account",
              addedAt: new Date(start).toISOString(),
            },
          ],
        },
      },
    })
  );
  const registry = new AccountRegistry({
    configPath: () => configPath,
    legacyCodexPath: () => join(usage, "no-legacy-login"),
    env,
  });
  setAccountRegistryForTests(registry);
  onTestFinished(() => setAccountRegistryForTests(null));
  expect(registry.listAccounts(provider)).toHaveLength(1);

  fs.writeFileSync(join(usage, "hourly", day + ".jsonl"), writer.rollupDay(day, [target]));
  fs.writeFileSync(join(usage, "raw", followingDay + ".jsonl"), JSON.stringify(following) + "\n");
  fs.writeFileSync(
    join(usage, "harness-cursor.json"),
    JSON.stringify({
      version: 1,
      files: { transcript: { dev: 1, ino: 1, offset: 10, size: 10, item: target.item } },
      read: { [target.item]: { from: start + 24 * hour, to: now } },
    })
  );
  const { _closeUsageStoresForTests } = await import("./usage-store.js");
  onTestFinished(_closeUsageStoresForTests);
  let clock = now;
  const service = new AllowanceService(env, () => clock);
  const report = () => service.report(provider, 2 * hour);
  function atTime(value: Awaited<ReturnType<typeof report>>, at: number) {
    const grid = value.usage;
    if (!grid) return null;
    const cell = (at - Date.parse(grid.start)) / hour;
    const unknown =
      grid.unknown?.some(([first, count]) => first <= cell && cell < first + count) ?? false;
    const input = grid.accounts.reduce((sum, item) => sum + (item.cu[cell] ?? 0), 0);
    return { unknown, input };
  }
  const initial = await report();
  expect(initial.accounts).toHaveLength(1);
  const initialTarget = atTime(initial, target.at);
  if (!initialTarget) throw new Error("Expected the target day on the report's usage grid");
  expect(initialTarget.unknown).toBe(true);
  // The neighboring day has one uncached 70-token request and is fully inside the read interval.
  expect(atTime(initial, following.at)).toEqual({ unknown: false, input: 70 });

  // The writer publishes independently of the live service; it cannot notify the service's model.
  clock += hour;
  const releaseRequest = service.requestStarted();
  expect(service.idle()).toBe(false);
  const held = await (async () => {
    try {
      expect(await writer.replaceHarnessDay(day, [row(900)], env)).toBe("done");
      const value = await report();
      expect(service.idle()).toBe(false);
      return value;
    } finally {
      releaseRequest();
    }
  })();
  clock += hour;
  const updated = await report();
  // The old model still serves the neighboring day. After reload, the replaced day has one
  // 900-token request, not the old 40 or both.
  expect({
    heldAccounts: held.accounts.length,
    heldFollowing: atTime(held, following.at),
    heldTarget: atTime(held, target.at),
    updatedTarget: atTime(updated, target.at),
    updatedFollowing: atTime(updated, following.at),
  }).toEqual({
    heldAccounts: 1,
    heldFollowing: { unknown: false, input: 70 },
    heldTarget: { unknown: true, input: initialTarget.input },
    updatedTarget: { unknown: false, input: 900 },
    updatedFollowing: { unknown: false, input: 70 },
  });
});
