/**
 * A team slot's Claude Code finds its pane root trusted when it starts. The slot's `--add-dir`
 * turn directory is a fresh folder under the pane root; without a trust record that covers it,
 * Claude Code stops at its "Adding a new directory" trust dialog, which claudish never answers.
 * The fake child copies the config file it finds at start into its probe.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runModels, setupSession } from "./team-orchestrator.js";
import {
  FINISH_PANE_TEST_HOOK_MS,
  MAGMUX,
  NO_MAGMUX_MESSAGE,
  type PaneTestEnv,
  finishPaneTest,
  makePaneTestEnv,
  paneRunOptions,
  teamDirOf,
} from "./test-helpers/team-pane.js";

if (!MAGMUX) console.warn(NO_MAGMUX_MESSAGE);

let t: PaneTestEnv;

beforeEach(() => {
  t = makePaneTestEnv();
});

afterEach(async () => {
  const report = await finishPaneTest(t);
  expect(report).toEqual({ processes: [], files: [] });
}, FINISH_PANE_TEST_HOOK_MS);

type Probe = { argv: string[]; claudeJson: string | null };
type Config = { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };

describe.skipIf(!MAGMUX)("team pane root trust", () => {
  it("records trust for the pane root, keyed by its real path, before the slot starts", async () => {
    const config = join(t.configDir, ".claude.json");
    writeFileSync(config, `${JSON.stringify({ numStartups: 3, projects: {} }, null, 2)}\n`);
    const sessionPath = teamDirOf(t);
    setupSession(sessionPath, ["fake-env_probe"], "Return the answer.");
    const probeFile = join(t.tmp, "probe.json");

    await runModels(sessionPath, paneRunOptions(t, {}, { FAKE_PROBE_FILE: probeFile }));

    const probe = JSON.parse(readFileSync(probeFile, "utf-8")) as Probe;
    const root = realpathSync(t.sockRoot);
    const seen = JSON.parse(probe.claudeJson ?? "{}") as Config;
    expect(seen.projects?.[root]?.hasTrustDialogAccepted).toBe(true);
    const addDir = probe.argv[probe.argv.indexOf("--add-dir") + 1] as string;
    expect(addDir.startsWith(`${t.sockRoot}/launch-`)).toBe(true);
    // one key, for the root: none for the turn directory and none for a folder above the root
    expect(Object.keys(seen.projects ?? {})).toEqual([root]);
    const after = JSON.parse(readFileSync(config, "utf-8")) as Config & { numStartups: number };
    expect(after.numStartups).toBe(3);
  }, 30_000);
});
