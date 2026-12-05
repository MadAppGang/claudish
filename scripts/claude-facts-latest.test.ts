/**
 * The Claude Code facts check on npm's `latest`: which mismatches alert, the exit code they map
 * to, and the report the nightly part reads. No network, no Claude Code binary.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeCodeFactMismatch } from "../packages/cli/src/auth/claude-code-facts-check.js";
import {
  ALERTING_GROUPS,
  alertingMismatches,
  concludeFacts,
  factsExitCode,
  factsReport,
  mismatchLine,
} from "./claude-facts-latest.ts";

const of = (group: ClaudeCodeFactMismatch["group"], name = `${group} fact`) => ({
  group,
  name,
  expected: `${name} text`,
});

describe("alertingMismatches", () => {
  test("keeps login, item, locks and account; drops usage", () => {
    const all = [of("login"), of("usage"), of("item"), of("locks"), of("account")];
    expect(alertingMismatches(all).map((m) => m.group)).toEqual([
      "login",
      "item",
      "locks",
      "account",
    ]);
    expect([...ALERTING_GROUPS].sort()).toEqual(["account", "item", "locks", "login"]);
  });

  test("usage alone alerts on nothing", () => {
    expect(alertingMismatches([of("usage"), of("usage", "another")])).toEqual([]);
  });
});

describe("factsExitCode", () => {
  test("0 with no mismatch", () => {
    expect(factsExitCode([])).toBe(0);
  });

  test("0 when every mismatch is usage", () => {
    expect(factsExitCode([of("usage"), of("usage", "b")])).toBe(0);
  });

  test("1 when any mismatch is in an alerting group", () => {
    for (const group of ["login", "item", "locks", "account"] as const) {
      expect(factsExitCode([of("usage"), of(group)])).toBe(1);
    }
  });
});

describe("the report", () => {
  test("each mismatch line is the one recheck-claude-facts prints", () => {
    expect(mismatchLine({ group: "item", name: "service name", expected: "Claude Code" })).toBe(
      "MISMATCH item: service name (expected Claude Code)"
    );
  });

  test("names the version, the exit code and only the alerting lines", () => {
    const mismatches = [of("usage"), of("locks")];
    expect(factsReport("2.1.400", mismatches)).toEqual({
      version: "2.1.400",
      code: 1,
      mismatches,
      alerting: ["MISMATCH locks: locks fact (expected locks fact text)"],
    });
    expect(factsReport("2.1.337", [of("usage")])).toMatchObject({ code: 0, alerting: [] });
  });
});

describe("the report file", () => {
  const SCRIPT = join(import.meta.dir, "claude-facts-latest.ts");

  test("an --out that cannot be cleared exits 2 before any fetch", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-facts-latest-test-"));
    try {
      const outDir = join(dir, "a-directory");
      mkdirSync(outDir);
      writeFileSync(join(outDir, "inside"), "x");
      // an npm that would answer means the script went past the report path
      const r = spawnSync(process.execPath, ["--no-env-file", SCRIPT, "--out", outDir], {
        encoding: "utf8",
        env: { PATH: "/nonexistent-npm-dir", HOME: dir, TMPDIR: dir },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(outDir);
      expect(readFileSync(join(outDir, "inside"), "utf8")).toBe("x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an alert whose report cannot be written exits 2 and prints the alerting lines first", () => {
    const said: string[] = [];
    const warned: string[] = [];
    const report = factsReport("2.1.400", [of("usage"), of("locks")]);
    const code = concludeFacts(report, "/r/out.json", {
      write: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      say: (l) => said.push(l),
      warn: (l) => warned.push(l),
    });
    expect(code).toBe(2);
    expect(said.join("\n")).toContain("MISMATCH locks: locks fact (expected locks fact text)");
    expect(warned.join("\n")).toContain("ENOSPC");
    expect(warned.join("\n")).toContain("/r/out.json");
  });

  test("a written report keeps the scan's exit code", () => {
    const written: [string, string][] = [];
    const deps = {
      write: (path: string, text: string) => {
        written.push([path, text]);
      },
      say: () => {},
      warn: () => {},
    };
    expect(concludeFacts(factsReport("2.1.400", [of("item")]), "/r/o.json", deps)).toBe(1);
    expect(concludeFacts(factsReport("2.1.337", [of("usage")]), "/r/o.json", deps)).toBe(0);
    expect(concludeFacts(factsReport("2.1.400", [of("item")]), undefined, deps)).toBe(1);
    expect(written).toHaveLength(2);
    expect(JSON.parse(written[0]?.[1] ?? "")).toMatchObject({ version: "2.1.400", code: 1 });
  });
});

describe("the download directory", () => {
  for (const [sig, n] of [
    ["SIGTERM", 15],
    ["SIGINT", 2],
    ["SIGHUP", 1],
  ] as const) {
    test(`is removed on ${sig}, and the exit code is 128 + ${n}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "claude-facts-latest-test-"));
      try {
        const target = join(dir, "download");
        const ready = join(dir, "ready");
        const script =
          `import { mkdirSync, writeFileSync } from "node:fs";\n` +
          `import { removeWhenDone } from ${JSON.stringify(join(import.meta.dir, "run-dir.ts"))};\n` +
          `mkdirSync(${JSON.stringify(target)});\n` +
          `removeWhenDone(${JSON.stringify(target)});\n` +
          `writeFileSync(${JSON.stringify(ready)}, "1");\n` +
          "setInterval(() => {}, 1000);\n";
        const file = join(dir, "child.ts");
        writeFileSync(file, script);
        const child = Bun.spawn([process.execPath, "--no-env-file", file], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
          stdio: ["ignore", "ignore", "inherit"],
        });
        const deadline = Date.now() + 10_000;
        while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(25);
        child.kill(sig);
        expect(await child.exited).toBe(128 + n);
        expect(existsSync(target)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
