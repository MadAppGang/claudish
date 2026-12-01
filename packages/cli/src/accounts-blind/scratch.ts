const { afterAll } = await import("bun:test");
const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");

export function installScratch() {
  const root = mkdtempSync(join(tmpdir(), "accounts-blind-"));
  const values = {
    HOME: join(root, "home"),
    CLAUDE_CONFIG_DIR: join(root, "harness"),
    CLAUDISH_ACCOUNTS_DIR: join(root, "accounts"),
    CLAUDISH_DISABLE_KEYCHAIN: "1",
    CLAUDISH_DISABLE_OP: "1",
    CLAUDISH_ACCOUNT_STORE: "file",
  };
  const before = Object.keys(values).map((key) => [key, process.env[key]] as const);
  afterAll(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of [values.HOME, values.CLAUDE_CONFIG_DIR, values.CLAUDISH_ACCOUNTS_DIR]) {
    mkdirSync(dir, { mode: 0o700 });
  }
  Object.assign(process.env, values);
}
