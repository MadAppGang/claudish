/**
 * The tokens, the size and the keys of a session's own pane, over the real local view socket: only
 * the viewer with that session's unused token attaches, only an attached viewer reports a size or
 * passes keys on, and the size reaches the session exactly while nobody holds its view.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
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
import * as logger from "../logger.js";
import type { KeyAnswer } from "../pane/index.js";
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

async function until(probe: () => boolean, what: string, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`${what} not seen in ${ms} ms`);
    await Bun.sleep(20);
  }
}

const absent = (): never => {
  throw new Error("no such test item");
};

async function rig(o: { attachTimeoutMs?: number; viewerGoneMs?: number } = {}) {
  const root = `/tmp/vsr-${randomBytes(4).toString("hex")}`;
  mkdirSync(root, { mode: 0o700 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const herdr = await FakeHerdrPanes.start(join(root, "h.sock"));
  cleanups.push(() => herdr.stop());
  herdr.add({ pane_id: "caller", cols: 240, rows: 80 });
  const logs: string[] = [];
  const sizes: Array<[string, number, number]> = [];
  const attached: Array<[string, boolean]> = [];
  const typed: Array<[string, string]> = [];
  const answer: { now: KeyAnswer | Promise<KeyAnswer> } = { now: { accepted: true } };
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
    attached: (t, on) => attached.push([t, on]),
    input: async (t, bytes) => {
      typed.push([t, Buffer.from(bytes).toString("hex")]);
      return answer.now;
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
    attached,
    typed,
    answer,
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

  test("the pane's terminal is raw before its viewer starts", async () => {
    const r = await rig();
    await r.start("a");
    const line = String(r.herdr.callsOf("pane.send_input").at(-1)?.text);
    expect(line).toMatch(
      /^exec \/bin\/sh -c 'stty raw .*exec "\$@"' claudish \/bin\/claudish view s:a$/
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

describe("input.bytes", () => {
  const b64 = (s: string) => ({ data: Buffer.from(s).toString("base64") });

  test("keys reach the attached session byte for byte, and its answer comes back", async () => {
    const r = await rig();
    const a = await r.start("a");
    const b = await r.start("b");
    const c = await r.client();
    const d = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    await d.request("pane.attach", at("s:b", b.token));
    // half of a two-byte character: what a terminal read can end with
    const half = Buffer.from([0x1b, 0x5b, 0x41, 0xc3]);
    expect(await c.request<KeyAnswer>("input.bytes", { data: half.toString("base64") })).toEqual({
      accepted: true,
    });
    r.answer.now = { accepted: false, reason: "starting" };
    expect(await d.request<KeyAnswer>("input.bytes", b64("x"))).toEqual({
      accepted: false,
      reason: "starting",
    });
    expect(r.typed).toEqual([
      ["s:a", "1b5b41c3"],
      ["s:b", "78"],
    ]);
  });

  test("forbidden: keys from any connection that is not attached itself", async () => {
    const r = await rig();
    const a = await r.start("a");
    const early = await r.client();
    expect(await codeOf(early.request("input.bytes", b64("x")))).toBe("forbidden");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    // a connection whose attach was refused is no better than one that never tried
    const refused = await r.client();
    expect(await codeOf(refused.request("pane.attach", at("s:a", a.token)))).toBe("forbidden");
    expect(await codeOf(refused.request("input.bytes", b64("x")))).toBe("forbidden");
    for (const kind of ["viewer", "relay", "peer"] as const)
      expect(await codeOf((await r.client(kind)).request("input.bytes", b64("x")))).toBe(
        "forbidden"
      );
    // attached or not, no verb of the MCP server is reachable here
    for (const op of ["send_input", "cancel_session", "scroll_session"])
      expect(await codeOf(c.request(op, { session_id: "a", text: "x" }))).toBe("forbidden");
    expect(r.typed).toEqual([]);
  });

  test("invalid_args: not base64, nothing, or more than 16 KiB", async () => {
    const r = await rig();
    const a = await r.start("a");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    const full = Buffer.alloc(16_384, 0x61);
    for (const data of ["", "***", "abc", "eA", 7, Buffer.alloc(16_385, 0x61).toString("base64")])
      expect(await codeOf(c.request("input.bytes", { data }))).toBe("invalid_args");
    expect(await codeOf(c.request("input.bytes", {}))).toBe("invalid_args");
    expect(r.typed).toEqual([]);
    expect(await codeOf(c.request("input.bytes", { data: full.toString("base64") }))).toBe("ok");
  });

  test("no key and no token is in a log line", async () => {
    const lines: string[] = [];
    const spy = spyOn(logger, "log").mockImplementation((m: string) => {
      lines.push(m);
    });
    cleanups.push(() => spy.mockRestore());
    const r = await rig();
    const a = await r.start("a");
    const c = await r.client();
    const { token } = await c.request<{ token: string }>("pane.attach", at("s:a", a.token));
    const secret = Buffer.from("hunter2-typed").toString("base64");
    await c.request("input.bytes", { data: secret });
    await codeOf(c.request("input.bytes", { data: `${secret}!` }));
    await codeOf((await r.client()).request("input.bytes", { data: secret }));
    const said = JSON.stringify([lines, r.logs]);
    expect(said).toContain("input.bytes: forbidden");
    for (const s of ["hunter2", secret, a.token, token]) expect(said).not.toContain(s);
  });
});

describe("a viewer that lost its connection", () => {
  test("attaches again with the token it was answered, which works once", async () => {
    const r = await rig({ viewerGoneMs: 400 });
    const a = await r.start("a");
    const c = await r.client();
    const first = await c.request<{ token: string }>("pane.attach", at("s:a", a.token));
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(first.token).not.toBe(a.token);
    expect(readdirSync(r.root).filter((n) => n.startsWith("pane-token-"))).toEqual([]);
    c.close();
    await Bun.sleep(100);
    const d = await r.client();
    const second = await d.request<{ token: string }>("pane.attach", at("s:a", first.token));
    expect(second.token).not.toBe(first.token);
    expect(await codeOf((await r.client()).request("pane.attach", at("s:a", first.token)))).toBe(
      "forbidden"
    );
    await Bun.sleep(500);
    expect(r.attached.map(([, on]) => on)).not.toContain(false);
    d.close();
    await eventually(() => expect(r.attached.at(-1)).toEqual(["s:a", false]));
  });

  test("attaches again with the token it spent, when the answer to it was lost", async () => {
    const r = await rig();
    const a = await r.start("a");
    const c = await r.client();
    // the answers are thrown away: a viewer that never read them still holds its first token
    await c.request("pane.attach", at("s:a", a.token));
    await c.request("pane.attach", at("s:a", a.token));
    c.close();
    await eventually(async () =>
      expect(await codeOf((await r.client()).request("pane.attach", at("s:a", a.token)))).toBe("ok")
    );
    // that viewer is attached, so nobody else gets in with a token it spent
    const d = await r.client();
    expect(await codeOf(d.request("pane.attach", at("s:a", a.token)))).toBe("forbidden");
    expect(r.attached.map(([, on]) => on)).not.toContain(false);
  });

  test("a token is good for nothing once the next one was used", async () => {
    const r = await rig();
    const a = await r.start("a");
    const c = await r.client();
    const { token } = await c.request<{ token: string }>("pane.attach", at("s:a", a.token));
    await c.request("pane.attach", at("s:a", token));
    expect(await codeOf(c.request("pane.attach", at("s:a", a.token)))).toBe("forbidden");
    c.close();
    await Bun.sleep(100);
    expect(await codeOf((await r.client()).request("pane.attach", at("s:a", a.token)))).toBe(
      "forbidden"
    );
  });

  test("a viewer that goes as an answer is written to it is seen as gone", async () => {
    const r = await rig({ viewerGoneMs: 50 });
    const a = await r.start("a");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    let settle: (k: KeyAnswer) => void = () => {};
    r.answer.now = new Promise((resolve) => {
      settle = resolve;
    });
    void c.request("input.bytes", { data: "eA==" }).catch(() => {});
    await until(() => r.typed.length === 1, "the key");
    c.close();
    settle({ accepted: true });
    await until(() => r.attached.at(-1)?.[1] === false, "the detach");
  });

  test("a pane that closes detaches at once", async () => {
    const r = await rig({ viewerGoneMs: 60_000 });
    const a = await r.start("a");
    const c = await r.client();
    const { token } = await c.request<{ token: string }>("pane.attach", at("s:a", a.token));
    expect(r.attached.at(-1)).toEqual(["s:a", true]);
    const v = r.panes.current("s:a");
    if (v?.status !== "opened") throw new Error("not opened");
    r.herdr.panes.delete(v.pane_id);
    await until(() => r.attached.at(-1)?.[1] === false, "the detach");
    expect(r.panes.current("s:a")?.status).toBe("closed");
    // neither the old connection nor its token reaches the session any more
    expect(await codeOf(c.request("input.bytes", { data: "eA==" }))).toBe("forbidden");
    expect(await codeOf(c.request("pane.attach", at("s:a", token)))).toBe("forbidden");
  });

  test("one connection shows one session", async () => {
    const r = await rig();
    const a = await r.start("a");
    const b = await r.start("b");
    const c = await r.client();
    await c.request("pane.attach", at("s:a", a.token));
    expect(await codeOf(c.request("pane.attach", at("s:b", b.token)))).toBe("forbidden");
    expect(await codeOf((await r.client()).request("pane.attach", at("s:b", b.token)))).toBe("ok");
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
