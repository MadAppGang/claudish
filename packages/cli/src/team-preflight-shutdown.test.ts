// Shutdown waits for MCP team calls held in preflight and prevents their pane launches.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as prehydrate from "./auth/credentials/prehydrate.js";
import * as hooks from "./hooks/index.js";
import { enabledToolDefinitions, resolveToolGroups } from "./mcp-server.js";
import { SessionManager } from "./mcp-session/session-manager.js";
import * as pane from "./pane/index.js";
import * as team from "./team-orchestrator.js";
import { restoreEnv, useBlackboxEnv } from "./test-helpers/blackbox-env.js";
import { makeTempLayout } from "./test-helpers/contract-records.js";

useBlackboxEnv();

function invoke(manager: SessionManager, args: Record<string, unknown>) {
  const tool = enabledToolDefinitions(manager, false, resolveToolGroups("all")).find(
    (entry) => entry.name === "team"
  );
  if (!tool) throw new Error("Tool not registered: team");
  return tool.handler(args, {
    reportProgress: () => {},
    signal: new AbortController().signal,
  });
}

for (const mode of ["run", "run-and-judge"] as const) {
  test(`team ${mode}: shutdown waits for preflight refusal and prevents pane launches`, async () => {
    const layout = makeTempLayout("team-preflight-shutdown");
    const scratch = join(process.cwd(), "ai-docs", "sessions");
    mkdirSync(scratch, { recursive: true });
    const runRoot = mkdtempSync(join(scratch, "team-preflight-shutdown-"));
    const isolate = {
      CLAUDE_CONFIG_DIR: layout.configDir,
      CLAUDISH_PANE_ROOT: join(layout.root, "panes"),
      CLAUDISH_DISABLE_BUNDLED_LIST: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      CLAUDISH_PANE_CHILD: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
    };
    const savedEnv = Object.keys(isolate).map((key) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(isolate)) restoreEnv(key, value);
    const manager = new SessionManager({
      sessionsDir: layout.sessionsDir,
      hostPid: 1,
      parentEnv: { ...process.env, HOME: layout.home },
      hookEngine: async () => null,
    });
    const enteredPreflight = Promise.withResolvers<void>();
    const releasePreflight = Promise.withResolvers<void>();
    const launch = spyOn(pane, "startPaneSession").mockImplementation(async () => {
      throw new Error("Pane launch intercepted by test");
    });
    const stubs = [
      launch,
      spyOn(team, "preflightTeamRun").mockImplementation(() => {
        enteredPreflight.resolve();
        return releasePreflight.promise;
      }),
      spyOn(pane, "assertMagmuxAvailable").mockResolvedValue({ binary: "fake", version: "fake" }),
      spyOn(pane, "reservePanes").mockImplementation(() => {}),
      spyOn(pane, "installPaneShutdownHooks").mockImplementation(() => {}),
      spyOn(prehydrate, "prehydrateCredentialsForSpawn").mockResolvedValue({ pinned: new Map() }),
      spyOn(hooks, "loadHooksOnce").mockRejectedValue(new Error("Hooks disabled for this test")),
    ];

    try {
      const call = invoke(manager, {
        mode,
        path: join(runRoot, "team"),
        models: mode === "run" ? ["haiku"] : ["haiku", "sonnet"],
        ...(mode === "run-and-judge" ? { judges: ["haiku"] } : {}),
        input: "Give a test response",
        efforts: {},
      });
      const first = await Promise.race([
        enteredPreflight.promise.then(() => ({ phase: "preflight" })),
        call.then(
          (result) => ({ phase: "returned before preflight", result }),
          (error: unknown) => ({ phase: "rejected before preflight", error })
        ),
      ]);
      expect(first).toEqual({ phase: "preflight" });

      const settlementOrder: string[] = [];
      const callSettled = call.then(
        (result) => {
          settlementOrder.push("team settled");
          return result.isError === true;
        },
        () => {
          settlementOrder.push("team settled");
          return true;
        }
      );
      const shutdown = team.shutdownAllTeamRuns().then(() => {
        settlementOrder.push("shutdown resolved");
      });
      releasePreflight.resolve();
      const [callRefusedOrRejected] = await Promise.all([callSettled, shutdown]);

      expect({
        paneLaunchAttempts: launch.mock.calls.length,
        callRefusedOrRejected,
        settlementOrder,
      }).toEqual({
        paneLaunchAttempts: 0,
        callRefusedOrRejected: true,
        settlementOrder: ["team settled", "shutdown resolved"],
      });
    } finally {
      releasePreflight.resolve();
      try {
        await manager.shutdownAll();
        await team.shutdownAllTeamRuns();
      } finally {
        team.resetTeamRegistryForTests();
        for (const stub of stubs.reverse()) stub.mockRestore();
        for (const [key, value] of savedEnv) restoreEnv(key, value);
        rmSync(runRoot, { recursive: true, force: true });
        layout.cleanup();
      }
    }
  });
}
