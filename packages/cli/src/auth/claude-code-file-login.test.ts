import { setKeychainTestDeps } from "../providers/keychain.js";

function noSecurity(): never {
  throw new Error("test reached the real security");
}
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, afterEach, beforeEach, expect, spyOn, test } = await import("bun:test");
const fs = await import("node:fs");
const { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = fs;
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-file-login-"));
  file = join(dir, ".credentials.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
afterAll(() => setKeychainTestDeps(null));

async function classify(path = file) {
  const { claudeFileLogin } = await import("./claude-code-file-login.js");
  return claudeFileLogin(path);
}

test("ENOENT proves absence", async () => {
  expect(await classify()).toBe("absent");
});

test("ENOTDIR is not proof of absence", async () => {
  writeFileSync(file, "{}");
  expect(await classify(join(file, ".credentials.json"))).toBe("unreadable");
});

test.each([
  ["empty object", "{}", "none"],
  ["MCP logins only", '{"mcpOAuth":{"example":{"configured":true}}}', "none"],
  ["other top-level keys", '{"primaryApiKey":null}', "none"],
  ["Claude key nested under MCP", '{"mcpOAuth":{"claudeAiOauth":null}}', "none"],
  ["Claude login object", '{"claudeAiOauth":{"expiresAt":1}}', "login"],
  ["null Claude value", '{"claudeAiOauth":null}', "login"],
  ["empty Claude object", '{"claudeAiOauth":{}}', "login"],
  ["empty Claude string", '{"claudeAiOauth":""}', "login"],
  ["false Claude value", '{"claudeAiOauth":false}', "login"],
  ["empty file", "", "unreadable"],
  ["cut short", '{"mcpOAuth":{}', "unreadable"],
  ["not JSON", "not JSON", "unreadable"],
  ["UTF-8 BOM", "\uFEFF{}", "unreadable"],
  [
    "invalid UTF-8 inside a JSON string",
    Buffer.concat([Buffer.from('{"note":"'), Buffer.from([255]), Buffer.from('"}')]),
    "unreadable",
  ],
  ["array at the top level", "[]", "unreadable"],
  ["string at the top level", '"mcpOAuth"', "unreadable"],
  ["number at the top level", "42", "unreadable"],
  ["null at the top level", "null", "unreadable"],
  ["boolean at the top level", "true", "unreadable"],
] as const)("classifies %s", async (_label, content, expected) => {
  writeFileSync(file, content);
  expect(await classify()).toBe(expected);
});

test("refuses a symlink to an MCP-only file", async () => {
  const target = join(dir, "mcp-only.json");
  writeFileSync(target, '{"mcpOAuth":{}}');
  symlinkSync(target, file);
  expect(await classify()).toBe("unreadable");
});

test("refuses a dangling symlink", async () => {
  symlinkSync(join(dir, "missing.json"), file);
  expect(await classify()).toBe("unreadable");
});

test("refuses a file when only ctimeMs changes across the read", async () => {
  writeFileSync(file, "{}");
  const { claudeFileLogin } = await import("./claude-code-file-login.js");
  const numericStats: { fstatSync(fd: number): import("node:fs").Stats } = fs;
  const { fstatSync } = numericStats;
  const postReadStat = spyOn(numericStats, "fstatSync");
  postReadStat.mockImplementationOnce((fd: number) => fstatSync(fd));
  postReadStat.mockImplementationOnce((fd: number) => {
    const stat = fstatSync(fd);
    stat.ctimeMs += 1;
    return stat;
  });

  try {
    const result = claudeFileLogin(file);
    expect(postReadStat).toHaveBeenCalledTimes(2);
    expect(result).toBe("unreadable");
  } finally {
    postReadStat.mockRestore();
  }
});

test("refuses a directory", async () => {
  mkdirSync(file);
  expect(await classify()).toBe("unreadable");
});

test.skipIf(process.geteuid === undefined || process.geteuid() === 0)(
  "refuses a file it cannot read",
  async () => {
    writeFileSync(file, "{}");
    chmodSync(file, 0o000);
    expect(await classify()).toBe("unreadable");
  }
);

test.if(process.platform === "darwin" || process.platform === "linux")(
  "refuses a FIFO without blocking",
  () => {
    const fifo = Bun.spawnSync(["mkfifo", file], {
      env: { HOME: dir, PATH: "/usr/bin:/bin" },
      timeout: 1_000,
    });
    expect(fifo.exitCode).toBe(0);
    // A synchronous read of a FIFO with no writer can block the test runner itself.
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
          const { setKeychainTestDeps } = await import(${JSON.stringify(import.meta.resolve("../providers/keychain.js"))});
          const noSecurity = () => { throw new Error("test reached the real security"); };
          setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });
          const { claudeFileLogin } = await import(${JSON.stringify(new URL("./claude-code-file-login.ts", import.meta.url).href)});
          console.log(claudeFileLogin(process.argv[1]));
        `,
        file,
      ],
      { cwd: dir, env: { HOME: dir, CLAUDE_CONFIG_DIR: dir }, timeout: 2_000 }
    );
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString().trim()).toBe("unreadable");
  }
);
