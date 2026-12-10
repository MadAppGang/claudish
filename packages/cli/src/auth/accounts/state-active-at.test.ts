import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "./state-store.js";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const T0 = Date.parse("2026-12-05T12:00:00Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store() {
  const dir = mkdtempSync(join(tmpdir(), "state-active-at-"));
  dirs.push(dir);
  const path = join(dir, "state.json");
  let now = T0;
  const state = new StateStore({ path, lockPath: join(dir, "state.lock"), now: () => now });
  const onDisk = () =>
    (
      JSON.parse(readFileSync(path, "utf8")) as {
        providers: Record<string, { active?: string; activeAt?: number }>;
      }
    ).providers["native-anthropic"];
  return {
    state,
    path,
    onDisk,
    at: (t: number) => {
      now = t;
    },
  };
}

describe("state.json's activeAt", () => {
  test("a new active account is written with the time it became active", async () => {
    const s = store();
    await s.state.setActive("native-anthropic", A);
    expect(s.onDisk()).toMatchObject({ active: A, activeAt: T0 });
  });

  test("a lease on the same account writes nothing itself; the next write carries its time", async () => {
    const s = store();
    await s.state.setActive("native-anthropic", A);
    s.state.touchActive("native-anthropic", A, T0 + 30 * 60_000);
    expect(s.onDisk()?.activeAt).toBe(T0);
    await s.state.flush();
    expect(s.onDisk()?.activeAt).toBe(T0 + 30 * 60_000);
  });

  test("a stamp for an account no longer active is dropped", async () => {
    const s = store();
    await s.state.setActive("native-anthropic", A);
    s.state.touchActive("native-anthropic", A, T0 + 60_000);
    // Another process moved active to B before this process wrote.
    const doc = JSON.parse(readFileSync(s.path, "utf8"));
    doc.providers["native-anthropic"].active = B;
    doc.providers["native-anthropic"].activeAt = T0 + 30_000;
    writeFileSync(s.path, JSON.stringify(doc));
    await s.state.flush();
    expect(s.onDisk()).toMatchObject({ active: B, activeAt: T0 + 30_000 });
  });

  test("the read model carries it", async () => {
    const s = store();
    await s.state.setActive("native-anthropic", A);
    expect(s.state.read().state.providers["native-anthropic"]?.activeAt).toBe(T0);
  });
});
