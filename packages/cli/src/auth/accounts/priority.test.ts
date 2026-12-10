import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubscriptionAccountsEntrySchema } from "../../config-schema.js";
import {
  measuredClaudePriority,
  measuredOrder,
  readMeasuredPriority,
  resolvePriority,
  setClaudePriority,
  writeMeasuredPriority,
} from "./priority.js";

const [A, B, C] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"];
let dir: string;
let config: string;
let env: NodeJS.ProcessEnv;

function account(id: string, enabled = true) {
  return {
    id,
    label: `l-${id.slice(0, 1)}`,
    store: "file",
    addedAt: "2026-12-01T00:00:00Z",
    enabled,
  };
}

function writeConfig(entry: Record<string, unknown>) {
  writeFileSync(
    config,
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: { "native-anthropic": { generation: 1, ...entry } },
    })
  );
}
const entryOnDisk = () =>
  JSON.parse(readFileSync(config, "utf8")).subscriptionAccounts["native-anthropic"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "priority-"));
  config = join(dir, "config.json");
  env = { HOME: dir, CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the measured order", () => {
  test("most weekly allowance first; an unmeasured account last, in config order", () => {
    expect(
      measuredOrder([
        { id: A, order: 0, weekly: 1e9, relSd: 0 },
        { id: B, order: 1, weekly: null, relSd: null },
        { id: C, order: 2, weekly: 3e9, relSd: 0 },
      ])
    ).toEqual([C, A, B]);
  });

  test("a gap within the uncertainty keeps the previous order; a clear gap reorders", () => {
    const close = [
      { id: A, order: 0, weekly: 1.0e9, relSd: 0.1 },
      { id: C, order: 2, weekly: 1.05e9, relSd: 0.1 },
    ];
    expect(measuredOrder(close, [A, C])).toEqual([A, C]);
    const clear = [
      { id: A, order: 0, weekly: 1.0e9, relSd: 0.1 },
      { id: C, order: 2, weekly: 1.5e9, relSd: 0.1 },
    ];
    expect(measuredOrder(clear, [A, C])).toEqual([C, A]);
  });

  test("written and read back per provider; the selector's reader; ids only", () => {
    expect(measuredClaudePriority(env)).toBeNull();
    writeMeasuredPriority(env, "native-anthropic", {
      at: 1,
      order: [C, A, "../x"],
      weeklyTokens: { [C]: 3e9, [A]: 1e9 },
    });
    expect(readMeasuredPriority(env, "native-anthropic")).toEqual({
      at: 1,
      order: [C, A],
      weeklyTokens: { [C]: 3e9, [A]: 1e9 },
    });
    expect(measuredClaudePriority(env)).toEqual([C, A]);
    expect(readMeasuredPriority(env, "openai-codex")).toBeNull();
  });

  test("the rule's order: the pin, else the measured one, else none", () => {
    const measured = { at: 1, order: [C, A], weeklyTokens: {} };
    expect(resolvePriority([B, A], measured)).toEqual([B, A]);
    expect(resolvePriority(undefined, measured)).toEqual([C, A]);
    expect(resolvePriority([], null)).toBeUndefined();
  });
});

describe("the pinned order", () => {
  test("a permutation of the enabled accounts is saved; null clears it", () => {
    writeConfig({ accounts: [account(A), account(B), account(C)] });
    const r = setClaudePriority(() => config, [C, A, B]);
    expect(r.changed).toBe(true);
    expect(r.lines[0]).toContain("1. l-c");
    expect(entryOnDisk().priority).toEqual([C, A, B]);
    expect(setClaudePriority(() => config, [C, A, B]).changed).toBe(false);
    setClaudePriority(() => config, null);
    expect(entryOnDisk().priority).toBeUndefined();
  });

  test("an unknown, disabled, repeated or missing id is refused and nothing is written", () => {
    writeConfig({ accounts: [account(A), account(B), account(C, false)] });
    for (const order of [[A, B, "dddddddddddd"], [A, B, C], [A, A, B], [A]]) {
      expect(() => setClaudePriority(() => config, order)).toThrow(
        /Cannot save this priority order/
      );
    }
    expect(entryOnDisk().priority).toBeUndefined();
  });

  test("the schema keeps the field, so the registry reads the pin back", () => {
    const parsed = SubscriptionAccountsEntrySchema.parse({
      generation: 1,
      accounts: [],
      priority: [B, A],
    });
    expect(parsed.priority).toEqual([B, A]);
  });
});

describe("the retired preferred account", () => {
  test("read: an old preferred becomes the head of a pin, and the field is gone", () => {
    const parsed = SubscriptionAccountsEntrySchema.parse({
      generation: 1,
      accounts: [],
      preferred: B,
    });
    expect(parsed.priority).toEqual([B]);
    expect("preferred" in parsed).toBe(false);
  });

  test("an existing pin wins over an old preferred", () => {
    const parsed = SubscriptionAccountsEntrySchema.parse({
      generation: 1,
      accounts: [],
      preferred: B,
      priority: [C, A],
    });
    expect(parsed.priority).toEqual([C, A]);
  });

  test("the first write moves it on disk once: preferred removed, the pin saved", () => {
    writeConfig({ accounts: [account(A), account(B), account(C)], preferred: B });
    setClaudePriority(() => config, null);
    const entry = entryOnDisk();
    expect(entry.preferred).toBeUndefined();
    expect(entry.priority).toBeUndefined();
    writeConfig({ accounts: [account(A), account(B), account(C)], preferred: B });
    setClaudePriority(() => config, [A, B, C]);
    expect(entryOnDisk()).toMatchObject({ priority: [A, B, C] });
    expect(entryOnDisk().preferred).toBeUndefined();
  });
});
