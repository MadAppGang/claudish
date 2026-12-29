/**
 * `visible` end to end: a real claudish MCP server whose environment names a pane of a private tmux
 * server, sessions on real magmux with the fake interactive child, and the real `claudish view` in
 * the panes it opens.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAGMUX_AVAILABLE,
  McpServer,
  NO_MAGMUX_MESSAGE,
  PANE_FAKE_CHILD,
  SERVER_ENTRY,
  createSession,
  paneOrphans,
  paneRootOf,
  serverEnv,
} from "../test-helpers/contract-mcp.js";
import { type TempLayout, makeTempLayout, waitFor } from "../test-helpers/contract-records.js";
import { finishStrictMcpTest } from "../test-helpers/strict-mcp.js";
import { NO_TMUX_MESSAGE, PrivateTmux, TMUX } from "./test-helpers/private-tmux.js";

type Json = Record<string, unknown>;
interface Opened {
  status: string;
  pane_id: string;
  owner_pane_id: string;
}

const T = 150_000;
const WAIT = { timeoutMs: 60_000, intervalMs: 200 };
let layout: TempLayout | undefined;
let server: McpServer | undefined;
let tmux: PrivateTmux | undefined;

// longer than the waits inside the cleanup, which may take 25 s together
const CLEANUP_HOOK_MS = 40_000;

afterEach(async () => {
  const ended = { layout, server, tmux };
  layout = undefined;
  server = undefined;
  tmux = undefined;
  try {
    await ended.server?.close();
    if (ended.layout) {
      const l = ended.layout;
      await finishStrictMcpTest({
        close: async () => {},
        orphans: () => paneOrphans(l),
        cleanup: () => l.cleanup(),
      });
    }
  } finally {
    ended.tmux?.stop();
  }
}, CLEANUP_HOOK_MS);

/** The sessions run the fake child; `view` is claudish's own. */
function claudishBin(dir: string): string {
  const path = join(dir, "claudish-under-test");
  writeFileSync(
    path,
    `#!/bin/sh\nif [ "$1" = view ]; then exec "${process.execPath}" --no-env-file "${SERVER_ENTRY}" "$@"; fi\nexec "${process.execPath}" "${PANE_FAKE_CHILD}" "$@"\n`,
    { mode: 0o755 }
  );
  return path;
}

async function startServer(name: string): Promise<{ caller: string; tmux: PrivateTmux }> {
  const l = makeTempLayout(name);
  layout = l;
  const t = new PrivateTmux(240, 80);
  tmux = t;
  const caller = t.panes()[0]?.id as string;
  mkdirSync(l.home, { recursive: true });
  const env = serverEnv(l, { ...t.envIn(caller), CLAUDISH_BIN: claudishBin(l.home) });
  server = await McpServer.start({ env, cwd: l.cwd });
  return { caller, tmux: t };
}

async function rowOf(id: string): Promise<Json | undefined> {
  const r = await (server as McpServer).callTool("list_sessions", { include_completed: true });
  return ((r.json?.sessions ?? []) as Json[]).find((s) => s.session_id === id);
}

async function sizeOf(id: string): Promise<{ cols: unknown; rows: unknown }> {
  const r = await (server as McpServer).callTool("capture_session", { session_id: id });
  return { cols: r.json?.cols, rows: r.json?.rows };
}

describe.skipIf(!MAGMUX_AVAILABLE || !TMUX)(
  `visible in a private tmux (${MAGMUX_AVAILABLE ? "" : NO_MAGMUX_MESSAGE}${TMUX ? "" : NO_TMUX_MESSAGE})`,
  () => {
    test(
      "a visible session shows its screen in a pane whose size it follows, until it ends",
      async () => {
        const { caller, tmux: t } = await startServer("visible-session");
        const hidden = await createSession(server as McpServer, {});
        expect(hidden.result.json).not.toHaveProperty("visible");
        expect(await rowOf(hidden.sessionId as string)).not.toHaveProperty("visible");
        expect(t.panes()).toHaveLength(1);

        const made = await (server as McpServer).callTool("create_session", {
          model: "contract-fake-model",
          visible: true,
        });
        const id = made.json?.session_id as string;
        const visible = made.json?.visible as Opened;
        expect(visible).toMatchObject({ status: "opened", mux: "tmux", owner_pane_id: caller });
        const pane = () => t.pane(visible.pane_id);
        expect(pane()).toMatchObject({ owner: caller, session: id, active: false });
        await waitFor(async () => (await rowOf(id))?.state === "AWAITING_INPUT", {
          what: "the boot",
          ...WAIT,
        });
        await waitFor(async () => t.screen(visible.pane_id).includes("❯"), {
          what: "the session's screen in its pane",
          ...WAIT,
        });
        expect(t.screen(visible.pane_id)).toContain(`s:${id} · AWAITING_INPUT`);
        const first = pane();
        expect(await sizeOf(id)).toEqual({ cols: first?.cols, rows: (first?.rows ?? 0) - 1 });

        t.run("resize-pane", "-t", visible.pane_id, "-x", "90");
        await waitFor(async () => (await sizeOf(id)).cols === 90, {
          what: "the session at 90 columns",
          ...WAIT,
        });
        // Claude Code sizes the session: the pane's size waits until that claim lapses
        await (server as McpServer).callTool("resize_session", {
          session_id: id,
          cols: 130,
          rows: 45,
        });
        t.run("resize-pane", "-t", visible.pane_id, "-x", "100");
        await Bun.sleep(1_500);
        expect(await rowOf(id)).toMatchObject({ view: { holder: "claude_code" } });
        await waitFor(async () => ((await rowOf(id))?.view ?? null) === null, {
          what: "the claim to lapse",
          ...WAIT,
        });
        await waitFor(async () => (await sizeOf(id)).cols === 100, {
          what: "the session at 100 columns",
          ...WAIT,
        });
        expect((await rowOf(id))?.view ?? null).toBeNull();

        await (server as McpServer).callTool("cancel_session", { session_id: id });
        await waitFor(async () => t.screen(visible.pane_id).includes("CANCELLED"), {
          what: "the verdict",
          ...WAIT,
        });
        await waitFor(async () => pane() === undefined, { what: "the pane to close", ...WAIT });
        await waitFor(async () => ((await rowOf(id))?.visible as Opened).status === "closed", {
          what: "the row to say closed",
          ...WAIT,
        });
        expect(t.panes().map((p) => p.id)).toEqual([caller]);
      },
      T
    );

    test(
      "what the user types in the pane reaches the session, and a draft keeps it from finishing",
      async () => {
        const { tmux: t } = await startServer("visible-typing");
        const s = server as McpServer;
        const open = async (
          args: Json
        ): Promise<{ id: string; type: (...k: string[]) => void }> => {
          const made = await s.callTool("create_session", { visible: true, ...args });
          const pane = (made.json?.visible as Opened).pane_id;
          return {
            id: made.json?.session_id as string,
            type: (...keys) => void t.run("send-keys", "-t", pane, ...keys),
          };
        };
        const row = (id: string, want: Json, what: string) =>
          waitFor(
            async () => {
              const now = (await rowOf(id)) ?? {};
              return Object.entries(want).every(([k, v]) => now[k] === v);
            },
            { what, ...WAIT }
          );

        // one-shot: a draft typed during its turn holds the verdict until the box is empty again
        const once = await open({ model: "fake-tool_slow", prompt: "Run the long tool call." });
        await row(once.id, { state: "RUNNING", activity: "Bash", human_inputs: 0 }, "the turn");
        once.type("dra");
        await row(
          once.id,
          { state: "AWAITING_INPUT", activity: "draft in the pane" },
          "the session held by the draft"
        );
        const soFar = await s.callTool("get_output", { session_id: once.id });
        expect(soFar.json).toMatchObject({ human_inputs: 0 });
        expect(String(soFar.json?.output)).toContain("ANSWER fake-tool_slow");
        once.type("BSpace", "BSpace", "BSpace");
        await row(once.id, { state: "COMPLETED", reason: null, human_inputs: 0 }, "the verdict");

        // interactive: a prompt of the user's own is a turn like claudish's
        const chat = await open({ model: "contract-fake-model" });
        await row(chat.id, { state: "AWAITING_INPUT" }, "the boot");
        chat.type("hello from the pane");
        chat.type("Enter");
        await row(
          chat.id,
          { state: "AWAITING_INPUT", turns_completed: 1, human_inputs: 1 },
          "their turn"
        );
        const out = await s.callTool("get_output", { session_id: chat.id });
        expect(String(out.json?.output)).toContain("ANSWER contract-fake-model");
      },
      T
    );

    test(
      "a visible team run opens a pane per slot, and the server's end closes them all",
      async () => {
        const { caller, tmux: t } = await startServer("visible-team");
        const l = layout as TempLayout;
        const r = await (server as McpServer).callTool("team", {
          mode: "run",
          path: join(l.cwd, "team-visible"),
          models: ["fake-a", "fake-b", "fake-c"],
          input: "hello",
          efforts: {},
          visible: true,
        });
        expect(r.isError).toBe(false);
        const run = r.json?.run as { run_id: string; slots: Json[] };
        const panes = run.slots.map((s) => s.visible as Opened);
        expect(panes.map((p) => p.status)).toEqual(["opened", "opened", "opened"]);
        const facts = panes.map((p) => t.pane(p.pane_id));
        expect(facts.map((f) => f?.session)).toEqual(
          run.slots.map((s) => `${run.run_id}/${s.slot}`)
        );
        const rows = facts.map((f) => f?.rows as number);
        expect(Math.max(...rows) - Math.min(...rows)).toBeLessThanOrEqual(1);
        await waitFor(async () => panes.every((p) => /t:.*·/.test(t.screen(p.pane_id))), {
          what: "a viewer in every pane",
          ...WAIT,
        });
        await (server as McpServer).close();
        await waitFor(async () => t.panes().length === 1, { what: "every pane to close", ...WAIT });
        expect(t.panes()[0]?.id).toBe(caller);
        expect(readdirSync(paneRootOf(l)).filter((n) => n.startsWith("pane-token-"))).toEqual([]);
      },
      T
    );
  }
);
