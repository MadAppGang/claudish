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
afterAll(() => setKeychainTestDeps(null));
const { FakeClaudeCodeItem } = await import("../auth/claude-code-item.test-helper.js");
const { claudeCodeItemBinding, claudeCodeSecureStorageServices } = await import(
  "../auth/claude-code-facts.js"
);
const {
  startItemWriter,
  grantClaudeCodeItemAccess,
  readClaudeCodeItem,
  itemLineBytes,
  ITEM_LINE_LIMIT,
  ClaudeCodeItemTargetRefusedError,
} = await import("../auth/claude-code-credentials.js");
const { linkSync, symlinkSync, renameSync, mkdirSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const items: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterAll(() => {
  for (const item of items) item.cleanup();
});
function isolated(opts: ConstructorParameters<typeof FakeClaudeCodeItem>[0] = {}) {
  const item = new FakeClaudeCodeItem({
    backend: "keychain-file",
    item: { note: "before" },
    ...opts,
  });
  items.push(item);
  return item;
}
test("REQ-26: two plausible spellings do not bind the first service", () => {
  const f = isolated();
  const env: NodeJS.ProcessEnv = {
    ...f.env,
    CLAUDE_CONFIG_DIR: "./" + f.configDir.split("/").pop(),
  };
  delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const cwd = join(f.configDir, "..");
  expect(claudeCodeSecureStorageServices("-credentials", env, cwd).length).toBeGreaterThan(1);
  expect(claudeCodeItemBinding(env, cwd, { platform: "darwin" })).toBeNull();
});
test("REQ-31 REQ-32: a replaced keychain file accepts two updates through one grant", async () => {
  const f = isolated({ replacesFile: true });
  const g = f.grant("write");
  for (const note of ["first", "second"]) {
    const writer = await startItemWriter(g, g.binding, { note });
    await writer.send();
    expect(await writer.exited).toBe(0);
    expect((await readClaudeCodeItem(g, g.binding, 1000))?.item).toEqual({ note });
  }
  const writes = f.calls.filter((c) => c.op === "add-generic-password");
  expect(writes).toHaveLength(2);
  for (const w of writes)
    expect(w).toMatchObject({
      service: g.binding.service,
      account: g.binding.keychainAccount,
      update: true,
    });
});
test.each(["symlink", "hard link", "login keychain"])(
  "REQ-31: an existing grant refuses a later %s without a security read",
  async (kind) => {
    const f = isolated();
    const g = f.grant("write");
    const file = g.binding.keychainFile!;
    if (kind === "hard link") linkSync(file, file + ".second");
    else if (kind === "symlink") {
      renameSync(file, file + ".original");
      symlinkSync(file + ".original", file);
    } else {
      if (!f.accountHome.startsWith(f.root + "/"))
        throw new Error("expected an isolated account home");
      const dir = join(f.accountHome, "Library", "Keychains");
      mkdirSync(dir, { recursive: true });
      const login = join(dir, "login.keychain-db");
      writeFileSync(login, "test", { flag: "wx" });
      renameSync(file, file + ".original");
      linkSync(login, file);
    }
    const count = f.calls.length;
    await expect(readClaudeCodeItem(g, g.binding, 1000)).rejects.toBeInstanceOf(
      ClaudeCodeItemTargetRefusedError
    );
    expect(f.calls).toHaveLength(count);
  }
);
test.each(["test marker", "wrong home", "credentials file"])(
  "REQ-31: login keychain grant rejects %s",
  (kind) => {
    const f = isolated({ backend: "login-keychain" });
    const env: NodeJS.ProcessEnv = { ...f.env, HOME: f.home };
    const deps = { ...f.deps, realHome: () => f.home };
    if (kind === "test marker")
      Object.assign(env, { CLAUDISH_TEST_UPSTREAM: "http://127.0.0.1:1" });
    if (kind === "wrong home") env.HOME = f.configDir;
    if (kind === "credentials file")
      writeFileSync(f.credentialsFile, JSON.stringify({ claudeAiOauth: {} }));
    expect(() => grantClaudeCodeItemAccess(env, "write", deps)).toThrow(
      ClaudeCodeItemTargetRefusedError
    );
    expect(f.calls).toHaveLength(0);
  }
);
test("REQ-32: an update over the line limit is written as an argument, as Claude Code does", async () => {
  const f = isolated();
  const g = f.grant("write");
  const value = { note: "é".repeat(ITEM_LINE_LIMIT) };
  const bytes = itemLineBytes(g.binding, value);
  expect(bytes).toBeGreaterThan(ITEM_LINE_LIMIT);
  const warnings: string[] = [];
  const writer = await startItemWriter(g, g.binding, value, undefined, {
    note: (line) => warnings.push(line),
  });
  // Named before it is given anything: this process, which starts `security`.
  expect(writer.writer.pid).toBe(process.pid);
  expect(f.argvWrites).toHaveLength(0);
  await writer.send();
  expect(await writer.exited).toBe(0);
  expect(f.item()).toEqual(value);
  const hex = Buffer.from(JSON.stringify(value), "utf8").toString("hex");
  expect(f.argvWrites).toEqual([
    [
      "add-generic-password",
      "-U",
      "-a",
      g.binding.keychainAccount,
      "-s",
      g.binding.service,
      "-X",
      hex,
      ...(g.binding.keychainFile ? [g.binding.keychainFile] : []),
    ],
  ]);
  expect(warnings).toEqual([
    "Claude Code's login item exceeds the security -i line limit; writing it as an argument, as Claude Code does",
  ]);
});
test("REQ-32: an update up to the line limit still goes on stdin", async () => {
  const f = isolated();
  const g = f.grant("write");
  const writer = await startItemWriter(g, g.binding, { note: "small" }, undefined, {
    note: () => {
      throw new Error("no note for a line that fits");
    },
  });
  await writer.send();
  expect(f.argvWrites).toHaveLength(0);
  expect(f.calls.filter((c) => c.op === "add-generic-password")).toHaveLength(1);
});
test("REQ-32: the argv write's value is never logged", async () => {
  const f = isolated();
  const g = f.grant("write");
  const value = { note: "secret-".repeat(ITEM_LINE_LIMIT) };
  const hex = Buffer.from(JSON.stringify(value), "utf8").toString("hex");
  const seen: string[] = [];
  const saved = { error: console.error, log: console.log, write: process.stderr.write };
  console.error = (...args: unknown[]) => void seen.push(args.join(" "));
  console.log = (...args: unknown[]) => void seen.push(args.join(" "));
  process.stderr.write = ((chunk: unknown) => {
    seen.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const writer = await startItemWriter(g, g.binding, value);
    await writer.send();
    expect(await writer.exited).toBe(0);
  } finally {
    Object.assign(console, { error: saved.error, log: saved.log });
    process.stderr.write = saved.write;
  }
  // Nothing on the terminal: how the item is written goes to the debug log only.
  expect(seen.join("\n")).not.toContain("writing it as an argument");
  expect(seen.join("\n")).not.toContain(hex.slice(0, 64));
  expect(seen.join("\n")).not.toContain("secret-");
});
test("REQ-32: the fake refuses any other argv than Claude Code's write", () => {
  const f = isolated();
  const g = f.grant("write");
  const bad = [
    [
      "add-generic-password",
      "-U",
      "-a",
      g.binding.keychainAccount,
      "-s",
      g.binding.service,
      "-w",
      "x",
    ],
    ["delete-generic-password", "-a", g.binding.keychainAccount, "-s", g.binding.service],
    ["add-generic-password", "-a", g.binding.keychainAccount, "-s", g.binding.service, "-X", "00"],
  ];
  for (const args of bad) {
    expect(() => f.deps.startArgvWriter(args, () => {})).toThrow();
  }
  expect(f.argvWrites).toHaveLength(0);
});
test("REQ-32: a short pipe write leaves stdin open", async () => {
  const f = isolated();
  let closed = false;
  let input = "";
  const deps = {
    ...f.deps,
    startSecurityWriter(check: () => void) {
      const p = f.deps.startSecurityWriter(check);
      return {
        ...p,
        async write(bytes: Uint8Array) {
          input = new TextDecoder().decode(bytes);
          return bytes.length - 1;
        },
        closeStdin() {
          closed = true;
          p.closeStdin();
        },
      };
    },
  };
  const g = grantClaudeCodeItemAccess(f.env, "write", deps);
  const w = await startItemWriter(g, g.binding, { note: "partial" });
  try {
    await w.send();
  } catch {
    /* Either outcome must leave the pipe open. */
  }
  expect(input).toContain("add-generic-password");
  expect(input).toContain("-U");
  expect(closed).toBe(false);
  expect(f.item()).toEqual({ note: "before" });
});

test.each(["empty dir", "missing dir", "storage mismatch", "missing user", "space in user"])(
  "REQ-26: binding itself is null for %s",
  (kind) => {
    const f = isolated();
    const env = { ...f.env };
    expect(claudeCodeItemBinding(env, f.root, { platform: "darwin" })).not.toBeNull();
    if (kind === "empty dir") env.CLAUDE_CONFIG_DIR = "";
    if (kind === "missing dir") env.CLAUDE_CONFIG_DIR = join(f.root, "not-present");
    if (kind === "storage mismatch") env.CLAUDE_SECURESTORAGE_CONFIG_DIR = f.home;
    if (kind === "missing user") delete env.USER;
    if (kind === "space in user") env.USER = "test user";
    expect(claudeCodeItemBinding(env, f.root, { platform: "darwin" })).toBeNull();
  }
);
test("REQ-31: a file below Library/Keychains is refused even inside the config directory", () => {
  const f = isolated();
  const dir = join(f.home, "Library", "Keychains", "test-config");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "test.keychain-db");
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const env = {
    ...f.env,
    HOME: f.home,
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
    CLAUDISH_KEYCHAIN_FILE: file,
  };
  expect(() =>
    grantClaudeCodeItemAccess(env, "write", { ...f.deps, realHome: () => f.home })
  ).toThrow(ClaudeCodeItemTargetRefusedError);
  expect(f.calls).toHaveLength(0);
});
