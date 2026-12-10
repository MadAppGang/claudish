import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switcher-procs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One process: claim the lease on the shared file, report, hold it for a moment, exit. */
function contender(name: string) {
  const program = `
    const { StateStore } = await import(${JSON.stringify(new URL("./state-store.ts", import.meta.url).href)});
    const { Switcher } = await import(${JSON.stringify(new URL("./switcher.ts", import.meta.url).href)});
    const state = new StateStore({ path: ${JSON.stringify(join(dir, "state.json"))}, lockPath: ${JSON.stringify(join(dir, "state.lock"))} });
    const s = new Switcher({ kind: "launch", session: ${JSON.stringify(name)}, execute: async () => ({ outcome: "done" }), state, timers: false });
    const owner = await s.claim();
    console.log(JSON.stringify({ name: ${JSON.stringify(name)}, owner }));
    await new Promise((r) => setTimeout(r, 1500));
  `;
  return Bun.spawn([process.execPath, "-e", program], {
    env: { ...process.env, HOME: dir, CLAUDISH_ACCOUNTS_DIR: join(dir, "accounts") },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("processes started together: exactly one owns the switching", async () => {
  const children = ["one", "two", "three"].map(contender);
  const lines = await Promise.all(children.map((c) => new Response(c.stdout).text()));
  const codes = await Promise.all(children.map((c) => c.exited));
  expect(codes).toEqual([0, 0, 0]);
  const results = lines.map((l) => JSON.parse(l.trim()) as { name: string; owner: boolean });
  expect(results.filter((r) => r.owner)).toHaveLength(1);
}, 30_000);
