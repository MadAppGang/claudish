/**
 * The token and the size of a session's own pane, over the real local view socket: only the viewer
 * with that session's unused token attaches, only an attached viewer reports a size, and the size
 * reaches the session exactly while nobody holds its view.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eventually } from "../herdr/test-helpers/view-items.js";
import { ViewError } from "../pane/view-contract.js";
import { MCP_CALLER, ViewClaims } from "../view/view-claims.js";
import { ViewClient } from "../view/view-client.js";
import { ViewDirectory } from "../view/view-directory.js";
import { ViewFeed } from "../view/view-feed.js";
import { ViewServer } from "../view/view-server.js";
import { FakeHerdrPanes } from "./test-helpers/fake-herdr-panes.js";
import { VIEW_PANE_ENDPOINT, VIEW_PANE_TOKEN_FILE, takePaneAttachment } from "./viewer-env.js";
import { VisibleSessions } from "./visible-sessions.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const absent = (): never => {
  throw new Error("no such test item");
};

async function rig(o: { attachTimeoutMs?: number } = {}) {
  const root = `/tmp/vsr-${randomBytes(4).toString("hex")}`;
  mkdirSync(root, { mode: 0o700 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const herdr = await FakeHerdrPanes.start(join(root, "h.sock"));
  cleanups.push(() => herdr.stop());
  herdr.add({ pane_id: "caller", cols: 240, rows: 80 });
  const logs: string[] = [];
  const sizes: Array<[string, number, number]> = [];
  let now = Date.now();
  const feed = new ViewFeed({ debounceMs: 5 });
  const claims = new ViewClaims({ now: () => now, notify: (t) => panes.follow(t) });
  const servers: ViewServer[] = [];
  const panes: VisibleSessions = new VisibleSessions({
    env: {
      TERM_PROGRAM: "herdr",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "caller",
      HERDR_SOCKET_PATH: herdr.path,
      CLAUDISH_PANE_ROOT: root,
      SECRET_KEY: "never-passed-on",
    },
    root,
    self: ["/bin/claudish"],
    endpoint: async () => servers[0]?.endpointPath ?? null,
    held: (t) => claims.holder(t) !== null,
    resize: async (t, s) => {
      sizes.push([t, s.cols, s.rows]);
    },
    changed: () => {},
    log: (l) => logs.push(l),
    ...o,
  });
  const directory = new ViewDirectory({
    sessions: {
      sessionRow: () => null,
      listSessionRows: () => [],
      viewDetail: () => null,
      captureSession: absent,
      transcriptSession: absent,
      resizeSession: async () => absent(),
    },
    team: {
      listSlots: () => [],
      slot: () => null,
      capture: absent,
      transcript: absent,
      resize: async () => absent(),
    },
    replays: { list: () => [], capture: absent, resize: async () => absent() },
    claims,
  });
  const server = await ViewServer.start({
    root,
    directory,
    claims,
    feed,
    version: "test",
    panes,
    peerAlive: () => true,
  });
  if (!server) throw new Error("the view socket did not bind");
  servers.push(server);
  cleanups.push(async () => {
    await panes.shutdown();
    server.close();
  });
  const client = async (kind: "viewer" | "relay" | "peer" = "viewer") => {
    const c = await ViewClient.connect(server.endpointPath, {
      hello: { name: "t", kind, ...(kind === "peer" ? { endpoint: "c1-a.sock" } : {}) },
    });
    cleanups.push(() => c.close());
    return c;
  };
  /** Opens a session's pane and answers what its viewer finds in its environment. */
  const start = async (id: string) => {
    const size = await panes.open({ target: `s:${id}`, session: id, group: null, cwd: "/tmp" });
    const env = herdr.callsOf("pane.split").at(-1)?.env as Record<string, string>;
    const path = env[VIEW_PANE_TOKEN_FILE] as string;
    return { size, env, path, token: readFileSync(path, "utf8") };
  };
  return {
    root,
    herdr,
    panes,
    claims,
    client,
    start,
    sizes,
    logs,
    later: (ms: number) => {
      now += ms;
    },
  };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof ViewError ? e.code : String(e);
  }
}

const at = (target: string, token: string) => ({ target, token, cols: 100, rows: 40 });

describe("pane.attach and pane.size", () => {
  test("the token is only in a 0600 file, gone at the attach, and nothing else names it", async () => {
    const r = await rig();
    const s = await r.start("a");
    expect(s.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(s.path).mode & 0o777).toBe(0o600);
    expect(s.env[VIEW_PANE_ENDPOINT]).toContain(`${r.root}/endpoints/`);
    expect(Object.keys(s.env).sort()).toEqual([
      "CLAUDISH_PANE_ROOT",
      VIEW_PANE_ENDPOINT,
      VIEW_PANE_TOKEN_FILE,
    ]);
    const c = await r.client();
    expect(await codeOf(c.request("pane.attach", at("s:a", s.token)))).toBe("ok");
    expect(existsSync(s.path)).toBe(false);
    const said = JSON.stringify([r.herdr.calls, r.logs, r.panes.current("s:a")]);
    expect(said).not.toContain(s.token);
    // less the viewer's status row, so the session starts at the size the viewer will report
    expect(s.size).toEqual({ cols: 119, rows: 79 });
  });

  test("forbidden: a wrong token, another session's token, a used token, a relay or peer", async () => {
    const r = await rig();
    const a = await r.start("a");
    const b = await r.start("b");
    const c = await r.client();
    for (const args of [
      at("s:a", "0".repeat(64)),
      at("s:a", ""),
      at("s:a", b.token),
      at("s:zz", a.token),
    ])
      expect(await codeOf(c.request("pane.attach", args))).toBe("forbidden");
    for (const kind of ["relay", "peer"] as const)
      expect(await codeOf((await r.client(kind)).request("pane.attach", at("s:a", a.token)))).toBe(
        "forbidden"
      );
    // none of those spent the real one
    expect(await codeOf(c.request("pane.attach", at("s:a", a.token)))).toBe("ok");
    expect(await codeOf((await r.client()).request("pane.attach", at("s:a", a.token)))).toBe(
      "forbidden"
    );
    expect(r.sizes).toEqual([["s:a", 100, 40]]);
  });

  test("forbidden: a size from a connection that is not attached, before and beside one that is", async () => {
    const r = await rig();
    const a = await r.start("a");
    const other = await r.client();
    const size = { cols: 90, rows: 30 };
    expect(await codeOf(other.request("pane.size", size))).toBe("forbidden");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    expect(await codeOf(other.request("pane.size", size))).toBe("forbidden");
    expect(await codeOf(c.request("pane.size", size))).toBe("ok");
    expect(await codeOf(c.request("pane.size", { cols: 0, rows: 30 }))).toBe("invalid_args");
    await eventually(() =>
      expect(r.sizes).toEqual([
        ["s:a", 100, 40],
        ["s:a", 90, 30],
      ])
    );
  });

  test("while Claude Code holds the view a size only waits; it applies when the claim ends, and takes no claim", async () => {
    const r = await rig();
    const a = await r.start("a");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    r.claims.claim("s:a", MCP_CALLER);
    await c.request("pane.size", { cols: 90, rows: 30 });
    await c.request("pane.size", { cols: 80, rows: 28 });
    await Bun.sleep(50);
    expect(r.sizes).toEqual([["s:a", 100, 40]]);
    r.later(60_000);
    // the expiry timer runs on the real clock: end the claim the way it does
    (r.claims as unknown as { expire(): void }).expire();
    await eventually(() =>
      expect(r.sizes).toEqual([
        ["s:a", 100, 40],
        ["s:a", 80, 28],
      ])
    );
    expect(r.claims.holder("s:a")).toBeNull();
  });

  test("a viewer that never attaches loses its token with its pane", async () => {
    const r = await rig({ attachTimeoutMs: 150 });
    const a = await r.start("a");
    await eventually(() => expect(r.panes.current("s:a")?.status).toBe("none"));
    expect(existsSync(a.path)).toBe(false);
    expect(await codeOf((await r.client()).request("pane.attach", at("s:a", a.token)))).toBe(
      "forbidden"
    );
  });

  test("shutdown leaves no file, and no pane opens after it", async () => {
    const r = await rig();
    await r.start("a");
    await r.panes.shutdown();
    expect(readdirSync(r.root).sort()).toEqual(["endpoints", "h.sock", "panes"]);
    expect(
      await r.panes.open({ target: "s:b", session: "b", group: null, cwd: "/tmp" })
    ).toBeNull();
    expect(JSON.stringify(r.panes.current("s:b"))).toContain("shutting down");
  });
});

test("the viewer reads its token once and drops the variables", () => {
  const file = `/tmp/vst-${randomBytes(4).toString("hex")}`;
  writeFileSync(file, "tok\n");
  const env: NodeJS.ProcessEnv = { [VIEW_PANE_TOKEN_FILE]: file, [VIEW_PANE_ENDPOINT]: "/e" };
  expect(takePaneAttachment(env)).toEqual({ token: "tok", endpoint: "/e" });
  expect(env).toEqual({});
  expect(takePaneAttachment(env)).toBeNull();
  rmSync(file);
  expect(takePaneAttachment({ [VIEW_PANE_TOKEN_FILE]: file })).toBeNull();
});
