/**
 * The black-box probe of npm's `latest` Claude Code: its report, the `security` wrapper's
 * forwarding and what it reads from the real binary's answers. No network, no Claude Code binary,
 * no keychain.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProbeCheck,
  authStatusAccount,
  checkLine,
  concludeFacts,
  forwardedArgv,
  interactiveWords,
  lockChecks,
  probeReport,
  servicesRead,
  wrapperSource,
} from "./claude-facts-latest.ts";

const check = (name: string, ok: boolean, alerting = true): ProbeCheck => ({
  name,
  ok,
  alerting,
  detail: `${name} detail`,
});
const KEYCHAIN = "/run/claude-config/probe.keychain-db";

describe("the report", () => {
  test("exit 1 only for a failed alerting check, its line in alerting", () => {
    const checks = [
      check("switch", true),
      check("write lock", false, false),
      check("shows", false),
    ];
    expect(probeReport("2.1.400", checks)).toEqual({
      version: "2.1.400",
      code: 1,
      checks,
      alerting: ["FAIL shows: shows detail"],
    });
    expect(
      probeReport("2.1.400", [check("switch", true), check("write lock", false, false)])
    ).toMatchObject({ code: 0, alerting: [] });
  });

  test("each check's line says passed, failed or not seen", () => {
    expect(checkLine(check("a", true))).toBe("OK a: a detail");
    expect(checkLine(check("b", false))).toBe("FAIL b: b detail");
    expect(checkLine(check("c", false, false))).toBe("NOT SEEN c: c detail");
  });
});

describe("the security wrapper", () => {
  test("forwards the item commands with the throwaway keychain appended", () => {
    const find = ["find-generic-password", "-a", "u", "-w", "-s", "Claude Code-credentials-ab"];
    expect(forwardedArgv(find, KEYCHAIN)).toEqual([...find, KEYCHAIN]);
    expect(forwardedArgv(["delete-generic-password", "-s", "x"], KEYCHAIN)).toEqual([
      "delete-generic-password",
      "-s",
      "x",
      KEYCHAIN,
    ]);
  });

  test("refuses any other command, and a call that names its own keychain", () => {
    expect(forwardedArgv(["dump-keychain"], KEYCHAIN)).toBeNull();
    expect(forwardedArgv(["list-keychains", "-d", "user"], KEYCHAIN)).toBeNull();
    expect(forwardedArgv([], KEYCHAIN)).toBeNull();
    expect(
      forwardedArgv(["find-generic-password", "-s", "x", "/Users/u/login.keychain-db"], KEYCHAIN)
    ).toBeNull();
  });

  test("an interactive line splits as security -i reads it", () => {
    expect(
      interactiveWords(
        'add-generic-password -U -a "jack" -s "Claude Code-credentials-ab" -X "7b7d"'
      )
    ).toEqual([
      "add-generic-password",
      "-U",
      "-a",
      "jack",
      "-s",
      "Claude Code-credentials-ab",
      "-X",
      "7b7d",
    ]);
    expect(interactiveWords(`a 'b c' d\\ e ""`)).toEqual(["a", "b c", "d e", ""]);
    expect(interactiveWords("   ")).toEqual([]);
  });

  test("the generated wrapper runs, refuses a command it does not forward and logs it", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-facts-latest-test-"));
    try {
      const wrapper = join(dir, "security");
      const log = join(dir, "wrapper.log");
      writeFileSync(
        wrapper,
        wrapperSource({
          bun: process.execPath,
          probe: join(import.meta.dir, "claude-facts-latest.ts"),
          keychainFile: join(dir, "never.keychain-db"),
          log,
        })
      );
      chmodSync(wrapper, 0o755);
      // Refused before any /usr/bin/security runs: no keychain is reached.
      const r = spawnSync(wrapper, ["dump-keychain"], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: dir },
      });
      expect(r.status).toBe(1);
      expect(JSON.parse(readFileSync(log, "utf8").trim())).toEqual({
        argv: ["dump-keychain"],
        outcome: "refused",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the real Claude Code answered", () => {
  test("auth status: the account it names, or null when it is not JSON", () => {
    expect(
      authStatusAccount('{"loggedIn":true,"email":"t@example.invalid","orgId":"target-org"}')
    ).toEqual({ email: "t@example.invalid", orgId: "target-org", loggedIn: true });
    expect(authStatusAccount('{"loggedIn":false}')).toEqual({
      email: null,
      orgId: null,
      loggedIn: false,
    });
    expect(authStatusAccount("Not logged in")).toBeNull();
  });

  test("the services Claude Code read, from the wrapper's log, torn lines skipped", () => {
    const log = [
      JSON.stringify({ argv: ["find-generic-password", "-a", "u", "-w", "-s", "S1"], outcome: 0 }),
      JSON.stringify({ argv: ["add-generic-password", "-s", "S2"], outcome: 0 }),
      '{"argv":["find-generic',
      JSON.stringify({ argv: ["find-generic-password", "-s", "S3"], outcome: 44 }),
      "",
    ].join("\n");
    expect(servicesRead(log)).toEqual(["S1", "S3"]);
  });

  test("the locks: only the refresh lock alerts; the write lock unseen is not a failure", () => {
    const paths = ["/c/.oauth_refresh.lock", "/c.lock", "/c/.storage-write.lock"];
    const all = lockChecks(paths, new Set(paths));
    expect(all.map((c) => c.ok)).toEqual([true, true, true]);
    const none = lockChecks(paths, new Set());
    expect(none.map((c) => c.alerting)).toEqual([true, false, false]);
    expect(probeReport("2.1.400", none).alerting).toEqual([
      "FAIL refresh lock: Claude Code did not create /c/.oauth_refresh.lock while it refreshed",
    ]);
    expect(probeReport("2.1.400", lockChecks(paths, new Set([paths[0] as string]))).code).toBe(0);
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
    const report = probeReport("2.1.400", [check("usage", false, false), check("locks", false)]);
    const code = concludeFacts(report, "/r/out.json", {
      write: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      say: (l) => said.push(l),
      warn: (l) => warned.push(l),
    });
    expect(code).toBe(2);
    expect(said.join("\n")).toContain("FAIL locks: locks detail");
    expect(warned.join("\n")).toContain("ENOSPC");
    expect(warned.join("\n")).toContain("/r/out.json");
  });

  test("a written report keeps the run's exit code", () => {
    const written: [string, string][] = [];
    const deps = {
      write: (path: string, text: string) => {
        written.push([path, text]);
      },
      say: () => {},
      warn: () => {},
    };
    const failed = probeReport("2.1.400", [check("item", false)]);
    const passed = probeReport("2.1.337", [check("item", true)]);
    expect(concludeFacts(failed, "/r/o.json", deps)).toBe(1);
    expect(concludeFacts(passed, "/r/o.json", deps)).toBe(0);
    expect(concludeFacts(failed, undefined, deps)).toBe(1);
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
