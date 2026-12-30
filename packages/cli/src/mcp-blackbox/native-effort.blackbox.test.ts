/**
 * The effort of `create_session` and `team`, read from the argv each spawned child receives.
 * A native Claude model gets Claude Code's own `--effort`, and `--effort-override` for the
 * models mapped in the same session; every other model gets `--effort-override` alone. The child
 * is the pane fake, the server's HOME is a temp directory and every fetch of the server is refused.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ALL_MODELS_CACHE_PATH,
  type DiskCacheV3,
  writeAllModelsCache,
} from "../providers/all-models-cache.js";
import {
  MAGMUX_AVAILABLE,
  PANE_FAKE_CHILD,
  paneOrphans,
  paneRootOf,
  serverEnv,
} from "../test-helpers/contract-mcp.js";
import { type TempLayout, makeTempLayout, waitFor } from "../test-helpers/contract-records.js";
import {
  StrictMcp,
  type ToolAnswer,
  finishStrictMcpTest,
  startDeadlineMs,
} from "../test-helpers/strict-mcp.js";

const sourceDir = join(import.meta.dir, "..");
const dataDir = join(sourceDir, "test-fixtures");
const catalogFile = join(dataDir, "catalog-v3/wire-g-20261012101007285-7770c36e.json");
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

const NATIVE = "claude-haiku-5-5";
const rows = readJson<{ entries: Array<{ modelId: string }> }>(
  join(dataDir, "catalog-v3/rows-g-20260919013346169.json")
);
const FOREIGN = rows.entries[0].modelId;
const ACCEPTED_LEVELS = "low, medium, high, xhigh, max";

const START_MARGIN_MS = 5_000;
const RPC_TEST_MS = 15_000;
const SESSION_TEST_MS = 30_000;
const TEAM_TEST_MS = 45_000;

let layout: TempLayout;
let testBeganAt: number;
let server: StrictMcp | undefined;
let argvDir: string;

beforeEach(() => {
  testBeganAt = Date.now();
  layout = makeTempLayout("native-effort");
  const config = join(layout.home, ".claudish");
  argvDir = join(layout.root, "argv");
  mkdirSync(config, { recursive: true });
  mkdirSync(argvDir);
  copyFileSync(catalogFile, join(config, basename(ALL_MODELS_CACHE_PATH)));
  server = undefined;
});

afterEach(async () => {
  await finishStrictMcpTest({
    close: async () => {
      await server?.close();
    },
    orphans: () => paneOrphans(layout),
    cleanup: () => layout.cleanup(),
  });
}, 30_000);

/** Replaces the catalog with one that lists the native model, so its provider can be removed. */
function seedCatalogWithNative(): void {
  const live = join(sourceDir, "fixtures/recommendation-tiers/live");
  const slim = readJson<{ generationId: string; models: DiskCacheV3["entries"] }>(
    join(live, "slim.json")
  );
  const { plans } = readJson<{ plans: DiskCacheV3["plans"] }>(join(live, "plans.json"));
  expect(slim.models.map((entry) => entry.modelId)).toContain(NATIVE);
  writeAllModelsCache(
    {
      version: 3,
      catalogGenerationId: slim.generationId,
      lastUpdated: new Date().toISOString(),
      entries: slim.models,
      plans,
      models: slim.models.map((entry) => ({ id: entry.modelId })),
    },
    join(layout.home, ".claudish", basename(ALL_MODELS_CACHE_PATH))
  );
}

/** Starts the server for a test whose own timeout is `testTimeoutMs`. */
async function start(testTimeoutMs: number): Promise<StrictMcp> {
  const child = join(layout.root, "pane-child.ts");
  writeFileSync(
    child,
    `
    import { renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const args = process.argv.slice(2);
    const at = args.indexOf("--session-id");
    // The tests wait for this file, so a missing flag is reported through it.
    const id = at >= 0 && args[at + 1] ? args[at + 1] : "no-session-id";
    // Written aside and renamed, so a reader sees either no file or a whole one.
    const argvFile = join(${JSON.stringify(argvDir)}, id + ".json");
    writeFileSync(argvFile + ".tmp", JSON.stringify(args));
    renameSync(argvFile + ".tmp", argvFile);
    await import(${JSON.stringify(pathToFileURL(PANE_FAKE_CHILD).href)});
  `
  );
  const source = `
    import { homedir } from "node:os";
    if (homedir() !== process.env.HOME) throw new Error("HOME is not isolated");
    const blocked = async () => { throw new Error("Network blocked by test"); };
    blocked.preconnect = () => {};
    globalThis.fetch = blocked;
    const { startMcpServer } = await import(${JSON.stringify(pathToFileURL(join(sourceDir, "mcp-server.ts")).href)});
    startMcpServer();
  `;
  server = new StrictMcp(
    serverEnv(layout, { CLAUDISH_BIN: child }),
    layout.cwd,
    [process.execPath, "--no-env-file", "-e", source],
    {
      startMs: startDeadlineMs({
        testTimeoutMs,
        usedMs: Date.now() - testBeganAt,
        marginMs: START_MARGIN_MS,
      }),
    }
  );
  await server.initialize();
  return server;
}

const textOf = (answer: ToolAnswer): string => answer.content.map((part) => part.text).join("\n");

/** The value after `flag`; fails with the flag's name when it is missing. */
function requiredValueOf(argv: string[], flag: string): string {
  const at = argv.indexOf(flag);
  const value = at >= 0 ? argv[at + 1] : undefined;
  if (value === undefined) throw new Error(`the child got no ${flag}: ${argv.join(" ")}`);
  return value;
}

/** The argv of every child so far, each of which must name its session. */
const capturedArgv = (): string[][] =>
  readdirSync(argvDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const argv = readJson<string[]>(join(argvDir, file));
      requiredValueOf(argv, "--session-id");
      return argv;
    });

const modelOf = (argv: string[]): string => requiredValueOf(argv, "--model");

/** Every value `flag` has in `argv`, in both spellings. */
function valuesOf(argv: string[], flag: string): string[] {
  return argv.flatMap((token, i) => {
    if (token === flag) return [argv[i + 1]];
    return token.startsWith(`${flag}=`) ? [token.slice(flag.length + 1)] : [];
  });
}

/** Both effort flags of one child, so a failure shows which one it got. */
const effortFlagsOf = (argv: string[]) => ({
  effort: valuesOf(argv, "--effort"),
  override: valuesOf(argv, "--effort-override"),
});

async function sessionArgv(mcp: StrictMcp, args: Record<string, unknown>): Promise<string[]> {
  const answer = await mcp.tool("create_session", { prompt: "Answer this input.", ...args });
  expect(textOf(answer)).toContain("session_id");
  expect(answer.isError).not.toBe(true);
  return waitFor(() => capturedArgv()[0], { what: "the session child's argv" });
}

async function teamArgv(
  mcp: StrictMcp,
  models: string[],
  args: Record<string, unknown>
): Promise<Map<string, string[]>> {
  const answer = await mcp.tool("team", {
    mode: "run",
    path: join(layout.cwd, "team"),
    models,
    input: "Answer this input.",
    ...args,
  });
  expect(answer.isError).not.toBe(true);
  const all = await waitFor(() => capturedArgv().length === models.length && capturedArgv(), {
    what: "every team child's argv",
  });
  return new Map(all.map((argv) => [modelOf(argv), argv]));
}

function expectRefusedLevel(answer: ToolAnswer, level: string): void {
  const text = textOf(answer);
  expect(text).toContain("invalid_args:");
  expect(text).toContain(level);
  expect(text).toContain(NATIVE);
  expect(text).toContain(ACCEPTED_LEVELS);
  // The caller's own argument is wrong, so there is no provider failure to report.
  expect(text).not.toContain("provider_failure");
  expect(answer.isError).toBe(true);
}

function expectNothingStarted(): void {
  expect(capturedArgv()).toEqual([]);
  expect(readdirSync(layout.sessionsDir)).toEqual([]);
  const panes = join(paneRootOf(layout), "panes");
  expect(existsSync(panes) ? readdirSync(panes) : []).toEqual([]);
}

describe.skipIf(!MAGMUX_AVAILABLE)("create_session effort on a native Claude model", () => {
  test(
    "reaches the child as --effort-override and --effort, last",
    async () => {
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, { model: NATIVE, effort: "low" });
      expect(modelOf(argv)).toBe(NATIVE);
      expect(effortFlagsOf(argv)).toEqual({ effort: ["low"], override: ["low"] });
      expect(argv.slice(-4)).toEqual(["--effort-override", "low", "--effort", "low"]);
    },
    SESSION_TEST_MS
  );

  test.each(["--effort high", "--effort=high"])(
    "replaces %s in claude_flags",
    async (claudeFlags) => {
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, {
        model: NATIVE,
        effort: "low",
        claude_flags: claudeFlags,
      });
      expect(effortFlagsOf(argv)).toEqual({ effort: ["low"], override: ["low"] });
    },
    SESSION_TEST_MS
  );

  test(
    "comes after an --effort-override in claude_flags, and leaves the value of --profile",
    async () => {
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, {
        model: NATIVE,
        effort: "low",
        claude_flags: "--effort-override high --profile --effort=high",
      });
      const at = argv.indexOf("--profile");
      expect(argv.slice(at - 2)).toEqual([
        "--effort-override",
        "high",
        "--profile",
        "--effort=high",
        "--effort-override",
        "low",
        "--effort",
        "low",
      ]);
    },
    SESSION_TEST_MS
  );

  test(
    "reaches the child as both flags when removing the provider makes the model native",
    async () => {
      seedCatalogWithNative();
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, { model: `anthropic@${NATIVE}`, effort: "low" });
      expect(modelOf(argv)).toBe(NATIVE);
      expect(effortFlagsOf(argv)).toEqual({ effort: ["low"], override: ["low"] });
    },
    SESSION_TEST_MS
  );

  test.each(["none", "minimal"])(
    "refuses level %s and starts no child",
    async (level) => {
      const mcp = await start(RPC_TEST_MS);
      const answer = await mcp.tool("create_session", {
        model: NATIVE,
        prompt: "Answer this input.",
        effort: level,
      });
      expectRefusedLevel(answer, level);
      expectNothingStarted();
    },
    RPC_TEST_MS
  );

  test(
    "default adds no effort flag and keeps the one in claude_flags",
    async () => {
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, {
        model: NATIVE,
        effort: "default",
        claude_flags: "--effort high",
      });
      expect(effortFlagsOf(argv)).toEqual({ effort: ["high"], override: [] });
    },
    SESSION_TEST_MS
  );
});

describe.skipIf(!MAGMUX_AVAILABLE)("create_session effort on a model claudish serves", () => {
  test.each(["low", "none"])(
    "a foreign model gets --effort-override %s last",
    async (level) => {
      const mcp = await start(SESSION_TEST_MS);
      const argv = await sessionArgv(mcp, {
        model: FOREIGN,
        effort: level,
        claude_flags: "--effort high",
      });
      expect(modelOf(argv)).toBe(FOREIGN);
      expect(effortFlagsOf(argv)).toEqual({ effort: ["high"], override: [level] });
      expect(argv.slice(-2)).toEqual(["--effort-override", level]);
    },
    SESSION_TEST_MS
  );

  test(
    "a Claude model on the Claude API gets --effort-override",
    async () => {
      const mcp = await start(SESSION_TEST_MS);
      const spec = `anthropic@${NATIVE}`;
      const argv = await sessionArgv(mcp, {
        model: spec,
        effort: "low",
        user_required_provider: true,
      });
      expect(modelOf(argv)).toBe(spec);
      expect(effortFlagsOf(argv)).toEqual({ effort: [], override: ["low"] });
    },
    SESSION_TEST_MS
  );
});

describe.skipIf(!MAGMUX_AVAILABLE)("team efforts", () => {
  test(
    "each slot gets the effort flag its model needs",
    async () => {
      const mcp = await start(TEAM_TEST_MS);
      const byModel = await teamArgv(mcp, [NATIVE, FOREIGN], {
        efforts: { [NATIVE]: "low", [FOREIGN]: "high" },
      });
      expect([...byModel.keys()].sort()).toEqual([NATIVE, FOREIGN].sort());
      const foreign = byModel.get(FOREIGN) as string[];
      expect(effortFlagsOf(foreign)).toEqual({ effort: [], override: ["high"] });
      expect(foreign.slice(-2)).toEqual(["--effort-override", "high"]);
      expect(effortFlagsOf(byModel.get(NATIVE) as string[])).toEqual({
        effort: ["low"],
        override: ["low"],
      });
    },
    TEAM_TEST_MS
  );

  test(
    "only a native slot with an entry loses the --effort in claude_flags",
    async () => {
      const other = "claude-opus-5-5";
      const mcp = await start(TEAM_TEST_MS);
      const byModel = await teamArgv(mcp, [NATIVE, other], {
        efforts: { [NATIVE]: "low" },
        claude_flags: "--effort high",
      });
      expect(effortFlagsOf(byModel.get(other) as string[])).toEqual({
        effort: ["high"],
        override: [],
      });
      expect(effortFlagsOf(byModel.get(NATIVE) as string[])).toEqual({
        effort: ["low"],
        override: ["low"],
      });
    },
    TEAM_TEST_MS
  );

  test(
    "a level a native slot cannot take is refused before any slot starts",
    async () => {
      const mcp = await start(TEAM_TEST_MS);
      const path = join(layout.cwd, "team");
      const answer = await mcp.tool("team", {
        mode: "run",
        path,
        models: [FOREIGN, NATIVE],
        input: "Answer this input.",
        efforts: { [FOREIGN]: "low", [NATIVE]: "minimal" },
      });
      expectRefusedLevel(answer, "minimal");
      expectNothingStarted();
      expect(existsSync(path)).toBe(false);
    },
    TEAM_TEST_MS
  );
});
