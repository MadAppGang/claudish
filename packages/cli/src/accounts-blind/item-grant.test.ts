import { setKeychainTestDeps } from "../providers/keychain.js";
setKeychainTestDeps({
  run() {
    throw new Error("unexpected keychain run");
  },
  runAsync() {
    throw new Error("unexpected async keychain run");
  },
  spawnAsync() {
    throw new Error("unexpected keychain spawn");
  },
});
const { installScratch } = await import("./scratch.js");
installScratch();
const { afterAll, expect, test } = await import("bun:test");
const { linkSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { FakeClaudeCodeItem } = await import("../auth/claude-code-item.test-helper.js");
const items: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterAll(() => {
  for (const item of items) item.cleanup();
  setKeychainTestDeps(null);
});
function validTarget() {
  const item = new FakeClaudeCodeItem({ backend: "keychain-file" });
  items.push(item);
  expect(item.grant("write")).toBeDefined();
  return item;
}

test.each([
  "empty config",
  "missing config",
  "different storage dir",
  "no user",
  "user with space",
])("V26: REQ-26 refuses a grant for %s", (condition) => {
  const item = validTarget();
  switch (condition) {
    case "empty config":
      item.env.CLAUDE_CONFIG_DIR = "";
      break;
    case "missing config":
      item.env.CLAUDE_CONFIG_DIR = join(item.root, "missing");
      break;
    case "different storage dir":
      item.env.CLAUDE_SECURESTORAGE_CONFIG_DIR = item.home;
      break;
    case "no user":
      delete item.env.USER;
      break;
    case "user with space":
      item.env.USER = "two words";
      break;
    default:
      throw new Error("unhandled test case");
  }
  const before = item.calls.length;
  expect(() => item.grant("write")).toThrow();
  expect(item.calls.length).toBe(before);
});

test.each(["second name", "outside config"])(
  "V31: REQ-31 refuses a write grant for a keychain file with %s",
  (condition) => {
    const item = validTarget();
    const file = item.env.CLAUDISH_KEYCHAIN_FILE;
    if (!file) throw new Error("missing isolated keychain file");
    if (condition === "second name") linkSync(file, join(item.configDir, "second.keychain-db"));
    else {
      const outside = join(item.root, "outside.keychain-db");
      writeFileSync(outside, "", { mode: 0o600, flag: "wx" });
      item.env.CLAUDISH_KEYCHAIN_FILE = outside;
    }
    const before = item.calls.length;
    expect(() => item.grant("write")).toThrow();
    expect(item.calls.length).toBe(before);
  }
);
