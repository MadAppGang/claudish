/**
 * `paneOrphans(layout)` is the only remover of a layout's pane root, so it removes the root
 * whatever its leftover check did: a check that throws (the process table unavailable) must not
 * leave the directory in `/tmp`, nor keep the layout bound to a root that is gone. No server
 * and no pane is started here; the directory is made by hand.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { withProcessTableUnavailable } from "../pane/test-helpers/hermetic-env.js";
import { paneOrphans, paneRootOf } from "./contract-mcp.js";
import { type TempLayout, makeTempLayout } from "./contract-records.js";

let layout: TempLayout | undefined;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  layout?.cleanup();
  layout = undefined;
});

/** The error `run` rejects with, or undefined when it resolves. */
async function rejectionOf(run: Promise<unknown>): Promise<Error | undefined> {
  return run.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
  );
}

describe("paneOrphans", () => {
  test("removes the pane root when the leftover check throws, and the layout gets a fresh root", async () => {
    layout = makeTempLayout("pane-root");
    const root = paneRootOf(layout);
    roots.push(root);
    mkdirSync(root, { mode: 0o700 });
    const checked = layout;

    const error = await withProcessTableUnavailable(() => rejectionOf(paneOrphans(checked, 300)));

    expect(error?.message).toBe("process table unavailable: ps could not run");
    expect(existsSync(root)).toBe(false);
    expect(paneRootOf(layout)).not.toBe(root);
  });
});
