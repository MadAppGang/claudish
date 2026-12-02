/**
 * The credentials-file backend reads and replaces only a regular login file
 * with one name: never through a symbolic link, never a file with a second
 * name, and never a file other than the one the locked read reached.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, afterEach, expect, test } = await import("bun:test");
const { linkSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } = await import(
  "node:fs"
);
const { join } = await import("node:path");
const { ClaudeCodeItemTargetRefusedError, readClaudeCodeItem, startItemWriter } = await import(
  "./claude-code-credentials.js"
);
const { FakeClaudeCodeItem, claudeCodeItemFor } = await import("./claude-code-item.test-helper.js");

const fakes: InstanceType<typeof FakeClaudeCodeItem>[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});
afterAll(() => setKeychainTestDeps(null));

const HELD = claudeCodeItemFor({ access: "sk-ant-oat-held", refresh: "sk-ant-ort-held" });
const NEXT = claudeCodeItemFor({ access: "sk-ant-oat-next", refresh: "sk-ant-ort-next" });

function fakeFile() {
  const fake = new FakeClaudeCodeItem({ backend: "credentials-file", item: HELD });
  fakes.push(fake);
  return fake;
}

test("a login file that is a symbolic link is refused, not followed", async () => {
  const fake = fakeFile();
  const grant = fake.grant("write");
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  const elsewhere = join(fake.root, "elsewhere.json");
  renameSync(fake.credentialsFile, elsewhere);
  symlinkSync(elsewhere, fake.credentialsFile);

  await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
    ClaudeCodeItemTargetRefusedError
  );
  await expect(
    startItemWriter(grant, grant.binding, NEXT, read ?? undefined)
  ).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
  expect(JSON.parse(readFileSync(elsewhere, "utf8"))).toEqual(HELD);
});

test("a login file with a second name is refused", async () => {
  const fake = fakeFile();
  const grant = fake.grant("write");
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  linkSync(fake.credentialsFile, join(fake.root, "second-name.json"));

  await expect(readClaudeCodeItem(grant, grant.binding, 1_000)).rejects.toBeInstanceOf(
    ClaudeCodeItemTargetRefusedError
  );
  await expect(
    startItemWriter(grant, grant.binding, NEXT, read ?? undefined)
  ).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
});

test("a login file replaced between the read and the write is not written over", async () => {
  const fake = fakeFile();
  const grant = fake.grant("write");
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  expect(read?.item).toEqual(HELD);
  const writer = await startItemWriter(grant, grant.binding, NEXT, read ?? undefined);
  // Another program replaces the file (a new inode) before the send.
  const replacement = join(fake.root, "replacement.json");
  writeFileSync(replacement, JSON.stringify(HELD), { mode: 0o600 });
  unlinkSync(fake.credentialsFile);
  renameSync(replacement, fake.credentialsFile);

  await expect(writer.send()).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
  expect(JSON.parse(readFileSync(fake.credentialsFile, "utf8"))).toEqual(HELD);
});

test("a login file replaced between the read and the writer's start is not written over", async () => {
  const fake = fakeFile();
  const grant = fake.grant("write");
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  if (!read) throw new Error("no login read");
  // Another program replaces the file after the locked read, with other bytes.
  const OTHER = claudeCodeItemFor({ access: "sk-ant-oat-other", refresh: "sk-ant-ort-other" });
  const replacement = join(fake.root, "replacement.json");
  writeFileSync(replacement, JSON.stringify(OTHER), { mode: 0o600 });
  renameSync(replacement, fake.credentialsFile);

  const started = startItemWriter(grant, grant.binding, NEXT, read).then((writer) => writer.send());

  await expect(started).rejects.toBeInstanceOf(ClaudeCodeItemTargetRefusedError);
  expect(JSON.parse(readFileSync(fake.credentialsFile, "utf8"))).toEqual(OTHER);
});

test("a regular login file with one name is read and replaced", async () => {
  const fake = fakeFile();
  const grant = fake.grant("write");
  const read = await readClaudeCodeItem(grant, grant.binding, 1_000);
  expect(read?.item).toEqual(HELD);
  if (!read) throw new Error("no login read");
  const writer = await startItemWriter(grant, grant.binding, NEXT, read);
  await writer.send();
  expect(await writer.exited).toBe(0);
  expect(JSON.parse(readFileSync(fake.credentialsFile, "utf8"))).toEqual(NEXT);
});
