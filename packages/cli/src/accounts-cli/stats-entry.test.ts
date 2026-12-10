import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setConfigFileOverride } from "../config-override.js";
import { __resetStatsForTests, statsReady } from "../stats.js";
import { accountsCliEntry } from "./run.js";

const dirs: string[] = [];
afterEach(() => {
  __resetStatsForTests();
  setConfigFileOverride(null);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("the account commands' entry reads the stats consent, so their allowance events are kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stats-entry-"));
  dirs.push(dir);
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ version: "1.0.0", stats: { enabled: true } }));
  setConfigFileOverride(config);
  __resetStatsForTests();
  expect(statsReady()).toBe(false);
  // A command that fails to parse still passes through the entry.
  await accountsCliEntry(["--no-such-flag"]);
  expect(statsReady()).toBe(true);
});
