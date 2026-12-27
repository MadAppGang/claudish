/**
 * The allowance service's use of the transcript feeder, in a child process on a scratch home: a
 * report whose feeder run ends on its budget goes on in the background, and says up to when the
 * transcripts are read.
 */

import { expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const service = new URL("../allowance-service.ts", import.meta.url).href;
const feeder = new URL("./feeder.ts", import.meta.url).href;
const now = Date.parse("2026-12-02T12:00:00Z");

const BODY = `
  globalThis.fetch = () => { throw new Error("no network in this test"); };
  const { AllowanceService } = await import(${JSON.stringify(service)});
  const { readIntervals } = await import(${JSON.stringify(feeder)});
  const now = ${now};
  const s = new AllowanceService(process.env, () => now);
  const report = () => s.report("native-anthropic", 3_600_000);
  const first = await report();
  const during = readIntervals(process.env);
  for (let i = 0; i < 200 && Object.keys(readIntervals(process.env)).length === 0; i++)
    await Bun.sleep(50);
  const second = await report();
  console.log(JSON.stringify({
    first: first.burn.readTo, during, after: Object.values(readIntervals(process.env)),
    second: second.burn.readTo,
  }));
`;

test("a report returns on the feeder's first budget, and further runs read the rest", () => {
  const home = mkdtempSync(join(tmpdir(), "claudish-service-feed-"));
  try {
    const projects = join(home, ".claude", "projects", "p");
    mkdirSync(projects, { recursive: true });
    mkdirSync(join(home, "accounts"));
    // One over-long line of 300 MB, all holes on disk: more than one run's 256 MB.
    const big = join(projects, "big.jsonl");
    closeSync(openSync(big, "w"));
    truncateSync(big, 300 * 1024 * 1024);
    appendFileSync(big, "\n");
    utimesSync(big, now / 1000, now / 1000);
    writeFileSync(join(projects, "small.jsonl"), "{}\n");
    utimesSync(join(projects, "small.jsonl"), now / 1000 - 60, now / 1000 - 60);
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", BODY], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USER: "tester",
        CLAUDE_CONFIG_DIR: join(home, ".claude"),
        CLAUDISH_ACCOUNTS_DIR: join(home, "accounts"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
      },
      timeout: 20_000,
    });
    expect(child.stderr.toString()).toBe("");
    const out = JSON.parse(child.stdout.toString());
    expect(out.first).toBeNull();
    expect(out.during).toEqual({});
    expect(out.after).toEqual([{ from: now - 48 * 3_600_000, to: now }]);
    expect(out.second).toBe(new Date(now).toISOString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
