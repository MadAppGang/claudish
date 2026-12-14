/**
 * `serverEnv(layout)` names a pane root (`/tmp/cpt-<8 hex>`) and hands it to the server as
 * `CLAUDISH_PANE_ROOT`; the server creates the directory. `layout.cleanup()` removes only the
 * layout under the temp dir. The one function that removes the pane root is
 * `paneOrphans(layout)`, so a test file that builds a server environment and never calls it
 * leaves one directory in `/tmp` per server it starts, on a passing run too.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SRC } from "./hook-calls.js";

/** The call that names a pane root, and the call that removes it. */
const NAMES_PANE_ROOT = /\bserverEnv\(/;
const REMOVES_PANE_ROOT = /\bpaneOrphans\(/;

/** `source` without its comments, so a call that is only described does not count as made. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** The test files under `SRC` that name a pane root and never remove it. */
function filesLeavingPaneRoot(): string[] {
  const self = "test-helpers/pane-root-teardown.test.ts";
  return [...new Bun.Glob("**/*.test.ts").scanSync(SRC)]
    .filter((file) => file !== self)
    .filter((file) => {
      const code = withoutComments(readFileSync(join(SRC, file), "utf8"));
      return NAMES_PANE_ROOT.test(code) && !REMOVES_PANE_ROOT.test(code);
    })
    .sort();
}

describe("pane root teardown", () => {
  test("every test file that calls serverEnv(layout) also calls paneOrphans(layout)", () => {
    const leaving = filesLeavingPaneRoot();
    const explained = [
      "These test files call serverEnv(layout) and never call paneOrphans(layout).",
      "serverEnv names a pane root /tmp/cpt-<8 hex> that the server creates; layout.cleanup()",
      "does not remove it, only paneOrphans(layout) does. End each test with",
      "finishStrictMcpTest({ close, orphans: () => paneOrphans(layout), cleanup: () => layout.cleanup() }).",
      ...leaving.map((file) => `  ${file}`),
    ].join("\n");
    expect(leaving.length === 0 ? "" : explained).toBe("");
  });
});
