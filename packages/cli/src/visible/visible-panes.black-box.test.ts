import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type Socket, createServer } from "node:net";
import { join } from "node:path";
import type { OpenRequest, OpenResult, VisiblePanesOptions } from "./visible-panes.js";

for (const name of Object.keys(process.env)) {
  if (
    name === "TMUX" ||
    name === "TMUX_PANE" ||
    name.startsWith("HERDR_") ||
    name.startsWith("HC_")
  ) {
    delete process.env[name];
  }
}

const { VisiblePanes } = await import("./visible-panes.js");

type PaneState = OpenResult["visible"];
type Opened = Extract<PaneState, { status: "opened" }>;
type Manager = InstanceType<typeof VisiblePanes>;
type OpenGroup = NonNullable<OpenRequest["group"]>;
type HarnessOptions = {
  attachTimeoutMs?: number;
  onChange?: (target: string, state: PaneState) => void;
};

const basePath = process.env.PATH ?? "/usr/bin:/bin";
const tmuxBinary = Bun.which("tmux");
const tmuxDescribe = tmuxBinary ? describe : describe.skip;
const tmuxSuite = tmuxBinary ? "private tmux" : "private tmux (tmux is not on PATH)";
const owner = "caller";
const decoder = new TextDecoder();
let suiteRoot: string;
const oldTmuxTmpdir = process.env.TMUX_TMPDIR;

beforeAll(() => {
  suiteRoot = mkdtempSync("/tmp/claudish-visible-");
  // Even an unscoped lookup must not find the user's default tmux server.
  process.env.TMUX_TMPDIR = suiteRoot;
});

afterAll(() => {
  if (oldTmuxTmpdir === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = oldTmuxTmpdir;
  if (suiteRoot) rmSync(suiteRoot, { recursive: true, force: true });
});

function request(label: string, cwd: string, group: OpenGroup | null = null): OpenRequest {
  const session = group ? `run/${label}` : label;
  return { target: `${group ? "t" : "s"}:${session}`, session, cwd, group };
}

function opened(result: OpenResult, mux: Opened["mux"], caller: string): Opened {
  const state = result.visible;
  expect(state).toMatchObject({ status: "opened", mux, owner_pane_id: caller });
  if (state.status !== "opened") throw new Error(JSON.stringify(state));
  expect(state.pane_id).not.toBe(caller);
  expect(result.size?.cols).toBeGreaterThanOrEqual(40);
  expect(result.size?.rows).toBeGreaterThanOrEqual(10);
  return state;
}

function expectNone(result: OpenResult, reason: RegExp): void {
  const state = result.visible;
  expect(result.size).toBeNull();
  if (state.status !== "none") throw new Error(JSON.stringify(state));
  expect(state.reason).toStartWith("NOT VISIBLE: ");
  expect(state.reason).toEndWith("The session runs headless.");
  expect(state.reason).toMatch(reason);
}

/**
 * A question to tmux may take 5 s, and one asked just before the pane closed still names it; the next
 * is asked at most 1 s later. The last second is for its answer on a loaded machine.
 */
const CLOSED_SEEN_MS = 5_000 + 1_000 + 1_000;

async function eventually(assertion: () => void, limitMs = 3_500): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (true) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(25);
    }
  }
}

function sandbox() {
  const dir = mkdtempSync(join(suiteRoot, "case-"));
  const root = join(dir, "panes");
  const marker = join(dir, "viewer-started");
  const viewer = join(dir, "viewer");
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(
    viewer,
    '#!/bin/sh\nprintf "%s\\n" "$1" "$VISIBLE_TEST_MARKER" > "$2"\nexec /bin/sleep 120\n',
    { mode: 0o700 }
  );
  const env = {
    PATH: basePath,
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    ZDOTDIR: dir,
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    TMUX_TMPDIR: suiteRoot,
  };
  const managers: Manager[] = [];
  const changes: Array<{ target: string; state: PaneState }> = [];

  return {
    dir,
    root,
    marker,
    viewer,
    env,
    changes,
    start(extra: Record<string, string> = {}, options: HarnessOptions = {}) {
      const config: VisiblePanesOptions = {
        ...options,
        env: { ...env, ...extra },
        root,
        command: (target: string) => [viewer, target, marker],
        commandEnv: (target: string) => ({ VISIBLE_TEST_MARKER: `viewer:${target}` }),
        log: () => {},
        onChange: (target: string, state: PaneState) => {
          changes.push({ target, state });
          options.onChange?.(target, state);
        },
      };
      const manager = new VisiblePanes(config);
      managers.push(manager);
      return manager;
    },
    async shutdown() {
      try {
        for (const manager of managers.toReversed()) await manager.shutdown();
      } finally {
        managers.length = 0;
      }
    },
    remove() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withoutMux(body: (box: ReturnType<typeof sandbox>) => Promise<void>): Promise<void> {
  const box = sandbox();
  try {
    await body(box);
  } finally {
    try {
      await box.shutdown();
    } finally {
      box.remove();
    }
  }
}

type Rect = { x: number; y: number; cols: number; rows: number };

function privateTmux(box: ReturnType<typeof sandbox>) {
  if (!tmuxBinary) throw new Error("tmux is not on PATH");
  const binary = tmuxBinary;
  const socket = join(box.dir, "s");
  const bin = join(box.dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "tmux"),
    '#!/bin/sh\n[ "$1" = "-S" ] && [ "$2" = "$VISIBLE_TEST_TMUX_SOCKET" ] && ' +
      '[ -n "$2" ] || exit 97\nexec "$VISIBLE_TEST_TMUX_BINARY" "$@"\n',
    { mode: 0o700 }
  );
  const env = {
    ...box.env,
    PATH: `${bin}:${basePath}`,
    VISIBLE_TEST_TMUX_SOCKET: socket,
    VISIBLE_TEST_TMUX_BINARY: binary,
  };
  const invoke = (...args: string[]) =>
    Bun.spawnSync([binary, "-S", socket, ...args], { env, cwd: box.dir });
  const run = (...args: string[]): string => {
    const result = invoke(...args);
    if (!result.success) {
      throw new Error(`private tmux ${args.join(" ")}: ${decoder.decode(result.stderr)}`);
    }
    return decoder.decode(result.stdout).trimEnd();
  };
  const stop = () => {
    if (existsSync(socket)) invoke("kill-server");
  };

  try {
    run("-f", "/dev/null", "new-session", "-d", "-x", "200", "-y", "50");
    const caller = run("display-message", "-p", "#{pane_id}");
    return {
      run,
      stop,
      caller,
      socket,
      env: { ...env, TMUX: `${socket},0,0`, TMUX_PANE: caller },
      rect(id: string): Rect {
        const [x, y, cols, rows] = run(
          "display-message",
          "-t",
          id,
          "-p",
          "#{pane_left} #{pane_top} #{pane_width} #{pane_height}"
        )
          .split(" ")
          .map(Number);
        return { x, y, cols, rows };
      },
      ids() {
        return run("list-panes", "-t", caller, "-F", "#{pane_id}").split("\n");
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}

async function withTmux(
  body: (box: ReturnType<typeof sandbox>, tmux: ReturnType<typeof privateTmux>) => Promise<void>
): Promise<void> {
  await withoutMux(async (box) => {
    const tmux = privateTmux(box);
    try {
      await body(box, tmux);
    } finally {
      try {
        await box.shutdown();
      } finally {
        tmux.stop();
      }
    }
  });
}

type Call = { id: string; method: string; params: Record<string, unknown> };
type HerdrPane = Rect & { pane_id: string; terminal_id: string };
type FakeOptions = { dropSplitReply?: boolean; splitDelayMs?: number };

async function fakeHerdr(dir: string, options: FakeOptions = {}) {
  const path = join(dir, "h");
  const panes = new Map<string, HerdrPane>([
    [owner, { pane_id: owner, terminal_id: "caller-terminal", x: 0, y: 0, cols: 200, rows: 50 }],
  ]);
  const connections = new Set<Socket>();
  const calls: Call[] = [];
  const inputs: Array<{ call: Call; files: string[] }> = [];
  let serial = 0;
  let splitsInFlight = 0;
  let maxSplitsInFlight = 0;
  let promptReady = true;
  const folder = join(
    dir,
    "panes",
    "herdr-panes",
    createHash("sha256").update(path).digest("hex").slice(0, 12)
  );
  const recordPath = (id: string) => join(folder, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

  const location = { workspace_id: "test-workspace", tab_id: "test-tab" };
  const area = { x: 0, y: 0, width: 200, height: 50 };
  const wirePane = (pane: HerdrPane) => ({
    ...location,
    pane_id: pane.pane_id,
    terminal_id: pane.terminal_id,
    focused: pane.pane_id === owner,
    agent_status: "idle",
    revision: 0,
    cwd: dir,
  });
  const layoutPane = (pane: HerdrPane) => ({
    pane_id: pane.pane_id,
    focused: pane.pane_id === owner,
    rect: { x: pane.x, y: pane.y, width: pane.cols, height: pane.rows },
  });

  async function reply(socket: Socket, call: Call) {
    const { id, method, params } = call;
    const pane = panes.get(String(params.pane_id ?? params.target_pane_id));
    const ok = (result: { type: string; [key: string]: unknown } = { type: "ok" }) =>
      socket.end(`${JSON.stringify({ id, result })}\n`);
    const error = (code: string, message: string) =>
      socket.end(`${JSON.stringify({ id, error: { code, message } })}\n`);
    switch (method) {
      case "pane.get":
        if (pane) ok({ type: "pane_info", pane: wirePane(pane) });
        else error("pane_not_found", "pane not found");
        break;
      case "pane.layout":
        ok({
          type: "pane_layout",
          layout: {
            ...location,
            zoomed: false,
            area,
            focused_pane_id: owner,
            panes: [...panes.values()].map(layoutPane),
            splits: [],
          },
        });
        break;
      case "pane.split": {
        if (!pane) {
          error("pane_not_found", "split target not found");
          break;
        }
        const ratio = Number(params.ratio);
        if (!(ratio > 0 && ratio < 1) || !["right", "down"].includes(String(params.direction))) {
          error("invalid_params", "split direction or ratio is invalid");
          break;
        }
        maxSplitsInFlight = Math.max(maxSplitsInFlight, ++splitsInFlight);
        try {
          if (options.splitDelayMs) await Bun.sleep(options.splitDelayMs);
          const paneId = `pane:test/${++serial}`;
          const child = { ...pane, pane_id: paneId, terminal_id: `terminal-${serial}` };
          if (params.direction === "right") {
            pane.cols = Math.round((child.cols - 1) * ratio);
            child.x += pane.cols + 1;
            child.cols -= pane.cols + 1;
          } else {
            pane.rows = Math.round((child.rows - 1) * ratio);
            child.y += pane.rows + 1;
            child.rows -= pane.rows + 1;
          }
          panes.set(paneId, child);
          if (options.dropSplitReply) socket.end();
          else ok({ type: "pane_info", pane: wirePane(child) });
        } finally {
          splitsInFlight--;
        }
        break;
      }
      case "pane.read": {
        const text = promptReady ? "test@isolated cwd % " : "Starting shell…\n";
        if (pane) {
          ok({
            type: "pane_read",
            read: {
              ...location,
              pane_id: pane.pane_id,
              source: params.source ?? "visible",
              format: params.format ?? "text",
              text,
              revision: 0,
              truncated: false,
            },
          });
        } else error("pane_not_found", "pane not found");
        break;
      }
      case "pane.process_info":
        if (pane) {
          const pid = 100 + serial;
          ok({
            type: "pane_process_info",
            process_info: {
              pane_id: pane.pane_id,
              shell_pid: pid,
              foreground_process_group_id: pid,
              foreground_processes: [
                { pid, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: dir },
              ],
            },
          });
        } else error("pane_not_found", "pane not found");
        break;
      case "pane.send_input":
        if (pane) {
          inputs.push({ call, files: existsSync(folder) ? readdirSync(folder).sort() : [] });
          ok();
        } else {
          error("pane_not_found", "pane not found");
        }
        break;
      case "pane.close":
        if (pane) {
          panes.delete(pane.pane_id);
          ok();
        } else {
          error("pane_not_found", "pane not found");
        }
        break;
      default:
        error("method_not_found", method);
    }
  }

  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let pending = "";
    let received = false;
    socket.on("data", (chunk) => {
      if (received) return;
      pending += chunk;
      const newline = pending.indexOf("\n");
      if (newline === -1) return;
      received = true;
      const call = JSON.parse(pending.slice(0, newline)) as Call;
      calls.push(call);
      void reply(socket, call).catch((error) => socket.destroy(error));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });

  return {
    env: { TERM_PROGRAM: "herdr", HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: owner },
    path,
    folder,
    recordPath,
    panes,
    calls,
    inputs,
    get maxSplitsInFlight() {
      return maxSplitsInFlight;
    },
    set promptReady(ready: boolean) {
      promptReady = ready;
    },
    async stop() {
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function withHerdr(
  body: (
    box: ReturnType<typeof sandbox>,
    herdr: Awaited<ReturnType<typeof fakeHerdr>>
  ) => Promise<void>,
  options?: FakeOptions
): Promise<void> {
  await withoutMux(async (box) => {
    const herdr = await fakeHerdr(box.dir, options);
    try {
      await body(box, herdr);
    } finally {
      try {
        await box.shutdown();
      } finally {
        await herdr.stop();
      }
    }
  });
}

const splitsOf = (calls: Call[]) => calls.filter(({ method }) => method === "pane.split");
const closesOf = (calls: Call[]) => calls.filter(({ method }) => method === "pane.close");

describe("caller detection", () => {
  test("neither multiplexer returns a headless reason", async () => {
    await withoutMux(async (box) => {
      const manager = box.start();
      expect(manager.current("s:one")).toBeUndefined();
      expectNone(await manager.open(request("one", box.dir)), /neither.*tmux.*herdr/i);
      expect(readdirSync(box.root)).toEqual([]);
    });
  });

  test("Herdr.app returns its own headless reason", async () => {
    await withoutMux(async (box) => {
      const manager = box.start({ HC_TERMINAL_ID: "app-terminal" });
      expectNone(await manager.open(request("one", box.dir)), /Herdr\.app/);
      expect(readdirSync(box.root)).toEqual([]);
    });
  });
});

tmuxDescribe(tmuxSuite, () => {
  test("tmux splits the inherited caller and leaves the active foreign pane untouched", async () => {
    await withTmux(async (box, tmux) => {
      const foreign = tmux.run(
        "split-window",
        "-v",
        "-l",
        "12",
        "-t",
        tmux.caller,
        "-P",
        "-F",
        "#{pane_id}",
        "/bin/sleep 120"
      );
      tmux.run("select-pane", "-t", foreign, "-T", "unrelated");
      tmux.run("set-option", "-p", "-t", foreign, "@foreign", "keep");
      const snapshot = () => ({
        rect: tmux.rect(foreign),
        state: tmux.run(
          "display-message",
          "-p",
          "-t",
          foreign,
          "#{pane_pid}|#{pane_active}|#{pane_title}|#{@foreign}"
        ),
        screen: tmux.run("capture-pane", "-p", "-t", foreign),
      });
      const before = snapshot();
      const left = tmux.rect(tmux.caller);
      expect(tmux.run("display-message", "-p", "#{pane_id}")).toBe(foreign);
      const manager = box.start(tmux.env);
      const req = request("one", box.dir);
      const result = await manager.open(req);
      const pane = opened(result, "tmux", tmux.caller);
      manager.attached(req.target);

      const viewer = tmux.rect(pane.pane_id);
      const caller = tmux.rect(tmux.caller);
      expect(viewer).toMatchObject({ x: caller.x + caller.cols + 1, y: left.y, rows: left.rows });
      expect(Math.abs(viewer.cols - caller.cols)).toBeLessThanOrEqual(1);
      expect(result.size).toEqual({ cols: viewer.cols, rows: viewer.rows });
      expect(tmux.run("show-options", "-pv", "-t", pane.pane_id, "@claudish_owner")).toBe(
        tmux.caller
      );
      expect(tmux.run("show-options", "-pv", "-t", pane.pane_id, "@claudish_session")).toBe(
        req.session
      );
      expect(tmux.run("display-message", "-p", "#{pane_id}")).toBe(foreign);
      expect(snapshot()).toEqual(before);
      await eventually(() =>
        expect(readFileSync(box.marker, "utf8")).toBe(`${req.target}\nviewer:${req.target}\n`)
      );

      await manager.shutdown();
      expect(new Set(tmux.ids())).toEqual(new Set([tmux.caller, foreign]));
      expect(snapshot()).toEqual(before);
    });
  });

  test("a zoomed window stays zoomed and receives no pane", async () => {
    await withTmux(async (box, tmux) => {
      tmux.run("split-window", "-d", "-t", tmux.caller, "/bin/sleep 120");
      tmux.run("resize-pane", "-Z", "-t", tmux.caller);
      const before = tmux.ids();
      expect(tmux.run("display-message", "-p", "-t", tmux.caller, "#{window_zoomed_flag}")).toBe(
        "1"
      );
      expectNone(await box.start(tmux.env).open(request("one", box.dir)), /zoom/i);
      expect(tmux.ids()).toEqual(before);
      expect(tmux.run("display-message", "-p", "-t", tmux.caller, "#{window_zoomed_flag}")).toBe(
        "1"
      );
    });
  });

  test("a split that makes a pane narrower than 40 columns is refused", async () => {
    await withTmux(async (box, tmux) => {
      tmux.run("resize-window", "-t", tmux.caller, "-x", "79");
      expect(tmux.rect(tmux.caller).cols).toBe(79);
      expectNone(await box.start(tmux.env).open(request("one", box.dir)), /small|room|40/i);
      expect(tmux.ids()).toEqual([tmux.caller]);
    });
  });

  test("a split that makes a pane shorter than 10 rows is refused", async () => {
    await withTmux(async (box, tmux) => {
      tmux.run("resize-window", "-t", tmux.caller, "-y", "19");
      const manager = box.start(tmux.env);
      const req = request("first", box.dir);
      const first = opened(await manager.open(req), "tmux", tmux.caller);
      manager.attached(req.target);
      const before = tmux.rect(first.pane_id);
      expect(before.rows).toBeLessThan(20);
      expectNone(await manager.open(request("second", box.dir)), /small|room|10/i);
      expect(new Set(tmux.ids())).toEqual(new Set([tmux.caller, first.pane_id]));
      expect(tmux.rect(first.pane_id)).toEqual(before);
    });
  });

  for (const count of [2, 3, 5]) {
    test(`a group of ${count} keeps equal rows and the specified columns`, async () => {
      await withTmux(async (box, tmux) => {
        const manager = box.start(tmux.env);
        const slots: Opened[] = [];
        for (let index = 0; index < count; index++) {
          const req = request(String(index), box.dir, { index, count });
          const slot = opened(await manager.open(req), "tmux", tmux.caller);
          manager.attached(req.target);
          expect(tmux.run("show-options", "-pv", "-t", slot.pane_id, "@claudish_session")).toBe(
            req.session
          );
          slots.push(slot);
        }
        const left = tmux.rect(tmux.caller);
        const rects = slots.map(({ pane_id }) => tmux.rect(pane_id));
        const rows = rects.slice(0, Math.min(count, 3));
        expect(
          Math.max(...rows.map((r) => r.rows)) - Math.min(...rows.map((r) => r.rows))
        ).toBeLessThanOrEqual(1);
        expect(rows[0].y).toBe(left.y);
        for (const [index, rect] of rows.entries()) {
          const previous = rows[index - 1];
          expect(rect.x).toBe(left.x + left.cols + 1);
          if (previous) expect(rect.y).toBe(previous.y + previous.rows + 1);
          const neighbor = rects[index + 3];
          if (neighbor) {
            expect(neighbor).toMatchObject({
              x: rect.x + rect.cols + 1,
              y: rect.y,
              rows: rect.rows,
            });
            expect(Math.abs(neighbor.cols - rect.cols)).toBeLessThanOrEqual(1);
            expect(neighbor.x + neighbor.cols).toBe(200);
          } else {
            expect(rect.x + rect.cols).toBe(200);
          }
        }
        expect(rows.at(-1)!.y + rows.at(-1)!.rows).toBe(left.y + left.rows);
        expect(tmux.run("display-message", "-p", "#{pane_id}")).toBe(tmux.caller);
      });
    });
  }

  test("a user-closed pane reports closed and is not opened again", async () => {
    await withTmux(async (box, tmux) => {
      const manager = box.start(tmux.env);
      const req = request("one", box.dir);
      const pane = opened(await manager.open(req), "tmux", tmux.caller);
      manager.attached(req.target);
      tmux.run("kill-pane", "-t", pane.pane_id);
      const closed = {
        status: "closed",
        mux: "tmux",
        pane_id: pane.pane_id,
        owner_pane_id: tmux.caller,
      } as const;
      await eventually(() => {
        expect(manager.current(req.target)).toEqual(closed);
        expect(box.changes).toContainEqual({ target: req.target, state: closed });
      }, CLOSED_SEEN_MS);
      expect(tmux.ids()).toEqual([tmux.caller]);
    });
  }, 30_000);

  test("TERM_PROGRAM=herdr takes precedence over a valid tmux environment", async () => {
    await withHerdr(async (box, herdr) => {
      const tmux = privateTmux(box);
      try {
        const manager = box.start({ ...tmux.env, ...herdr.env });
        const req = request("one", box.dir);
        opened(await manager.open(req), "herdr", owner);
        manager.attached(req.target);
        expect(splitsOf(herdr.calls)).toHaveLength(1);
        expect(tmux.ids()).toEqual([tmux.caller]);

        const tmuxManager = box.start({ ...herdr.env, ...tmux.env, TERM_PROGRAM: "xterm" });
        const otherReq = request("two", box.dir);
        const other = opened(await tmuxManager.open(otherReq), "tmux", tmux.caller);
        tmuxManager.attached(otherReq.target);
        expect(splitsOf(herdr.calls)).toHaveLength(1);
        expect(new Set(tmux.ids())).toEqual(new Set([tmux.caller, other.pane_id]));
        await tmuxManager.shutdown();
      } finally {
        tmux.stop();
      }
    });
  });
});

describe("fake herdr socket", () => {
  test("the record and prompt precede one exec, and shutdown removes the record and pane", async () => {
    await withHerdr(async (box, herdr) => {
      herdr.promptReady = false;
      const manager = box.start(herdr.env);
      const req = request("one", box.dir);
      const pending = manager.open(req);
      await eventually(() =>
        expect(herdr.calls.some(({ method }) => method === "pane.read")).toBe(true)
      );
      expect(herdr.inputs).toEqual([]);
      herdr.promptReady = true;

      const result = await pending;
      const pane = opened(result, "herdr", owner);
      manager.attached(req.target);
      expect(manager.current(req.target)).toEqual(pane);
      expect(result.size).toEqual({ cols: 99, rows: 50 });
      expect(pane.terminal_id).toBe("terminal-1");
      expect(pane.record_path).toBe(herdr.recordPath(pane.pane_id));
      expect(pane.record_path).toEndWith("/pane_test_1.json");
      expect(statSync(herdr.folder).mode & 0o777).toBe(0o700);
      expect(statSync(pane.record_path!).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(pane.record_path!, "utf8"))).toEqual({
        version: 1,
        pane_id: pane.pane_id,
        terminal_id: pane.terminal_id,
        owner_pane_id: owner,
        session: req.session,
        server_pid: process.pid,
        created_at: expect.anything(),
      });
      expect(splitsOf(herdr.calls)).toHaveLength(1);
      expect(splitsOf(herdr.calls)[0].params).toMatchObject({
        direction: "right",
        ratio: 0.5,
        target_pane_id: owner,
        cwd: box.dir,
        focus: false,
        env: { VISIBLE_TEST_MARKER: `viewer:${req.target}` },
      });
      expect(herdr.inputs).toHaveLength(1);
      expect(herdr.inputs[0].files).toEqual(["pane_test_1.json"]);
      expect(herdr.inputs[0].call.params.pane_id).toBe(pane.pane_id);
      const input = herdr.inputs[0].call.params;
      const line = String(input.text ?? input.input);
      expect(line).toMatch(/^exec [^\r\n]+(?:\r?\n|\r)?$/);
      expect(line).toContain(box.viewer);
      expect(line).toContain(req.target);

      await manager.shutdown();
      expect(closesOf(herdr.calls).map(({ params }) => params.pane_id)).toEqual([pane.pane_id]);
      expect([...herdr.panes.keys()]).toEqual([owner]);
      expect(existsSync(pane.record_path!)).toBe(false);
      expect(herdr.inputs).toHaveLength(1);
    });
  });

  for (const count of [2, 3, 5]) {
    test(`group of ${count} sends the specified targets, directions and ratios`, async () => {
      await withHerdr(
        async (box, herdr) => {
          const manager = box.start(herdr.env);
          const reqs = Array.from({ length: count }, (_, index) =>
            request(String(index), box.dir, { index, count })
          );
          const panes = await Promise.all(
            reqs.map(async (req) => {
              const pane = opened(await manager.open(req), "herdr", owner);
              manager.attached(req.target);
              return pane;
            })
          );
          const targets = [
            owner,
            panes[0].pane_id,
            panes[1].pane_id,
            panes[0].pane_id,
            panes[1].pane_id,
          ];
          const directions = ["right", "down", "down", "right", "right"];
          const ratios = [1 / 2, count === 2 ? 1 / 2 : 1 / 3, 1 / 2, 1 / 2, 1 / 2];
          const calls = splitsOf(herdr.calls);
          expect(calls).toHaveLength(count);
          for (const [index, call] of calls.entries()) {
            expect(call.params).toMatchObject({
              target_pane_id: targets[index],
              direction: directions[index],
              focus: false,
            });
            expect(Number(call.params.ratio)).toBeCloseTo(ratios[index], 5);
          }
          expect(herdr.maxSplitsInFlight).toBe(1);
        },
        { splitDelayMs: 25 }
      );
    });
  }

  test("ungrouped panes use halves, and a seventh open does not split", async () => {
    await withHerdr(async (box, herdr) => {
      const manager = box.start(herdr.env);
      const panes: Opened[] = [];
      for (let index = 0; index < 6; index++) {
        const req = request(`single-${index}`, box.dir);
        const pane = opened(await manager.open(req), "herdr", owner);
        manager.attached(req.target);
        panes.push(pane);
      }
      expectNone(await manager.open(request("seventh", box.dir)), /six|6/i);
      expect(
        splitsOf(herdr.calls).map(({ params }) => [
          params.target_pane_id,
          params.direction,
          params.ratio,
        ])
      ).toEqual([
        [owner, "right", 0.5],
        [panes[0].pane_id, "down", 0.5],
        [panes[1].pane_id, "down", 0.5],
        [panes[0].pane_id, "right", 0.5],
        [panes[1].pane_id, "right", 0.5],
        [panes[2].pane_id, "right", 0.5],
      ]);
      expect(herdr.panes.size).toBe(7);
    });
  });

  test("when the split reply is lost, the unowned pane is never touched", async () => {
    await withHerdr(
      async (box, herdr) => {
        const manager = box.start(herdr.env);
        expectNone(await manager.open(request("one", box.dir)), /reply|split/i);
        await manager.shutdown();
        expect(splitsOf(herdr.calls)).toHaveLength(1);
        expect(
          herdr.calls.filter(({ params }) => Object.values(params).includes("pane:test/1"))
        ).toEqual([]);
        expect(closesOf(herdr.calls)).toEqual([]);
        expect(herdr.inputs).toEqual([]);
        expect([...herdr.panes.keys()]).toEqual([owner, "pane:test/1"]);
        expect(existsSync(herdr.recordPath("pane:test/1"))).toBe(false);
      },
      { dropSplitReply: true }
    );
  });

  test("an unattached viewer closes before the headless state is reported", async () => {
    await withHerdr(async (box, herdr) => {
      const panesAtRefusal: string[][] = [];
      const manager = box.start(herdr.env, {
        attachTimeoutMs: 100,
        onChange: (_target, state) => {
          if (state.status === "none") panesAtRefusal.push([...herdr.panes.keys()]);
        },
      });
      const req = request("one", box.dir);
      const pane = opened(await manager.open(req), "herdr", owner);
      await eventually(() => {
        const current = manager.current(req.target);
        expect(current?.status).toBe("none");
        if (current) expectNone({ visible: current, size: null }, /attach/i);
        expect(herdr.panes.has(pane.pane_id)).toBe(false);
        expect(existsSync(pane.record_path!)).toBe(false);
      });
      const current = manager.current(req.target);
      if (!current) throw new Error("The pane state disappeared after the attach timeout.");
      expect(box.changes.at(-1)).toEqual({ target: req.target, state: current });
      expect(panesAtRefusal).toEqual([[owner]]);
      expect(closesOf(herdr.calls).map(({ params }) => params.pane_id)).toEqual([pane.pane_id]);
    });
  });

  test("a user-closed pane removes its record without sending a close request", async () => {
    await withHerdr(async (box, herdr) => {
      const manager = box.start(herdr.env);
      const req = request("one", box.dir);
      const pane = opened(await manager.open(req), "herdr", owner);
      manager.attached(req.target);
      herdr.panes.delete(pane.pane_id);
      const closed = {
        status: "closed",
        mux: "herdr",
        pane_id: pane.pane_id,
        owner_pane_id: owner,
      } as const;
      await eventually(() => {
        expect(manager.current(req.target)).toEqual(closed);
        expect(existsSync(pane.record_path!)).toBe(false);
        expect(box.changes).toContainEqual({ target: req.target, state: closed });
      });
      await manager.shutdown();
      expect(closesOf(herdr.calls)).toEqual([]);
      expect(splitsOf(herdr.calls)).toHaveLength(1);
    });
  });

  test("shutdown never closes a reused pane ID with a different terminal ID", async () => {
    await withHerdr(async (box, herdr) => {
      const manager = box.start(herdr.env);
      const req = request("one", box.dir);
      const pane = opened(await manager.open(req), "herdr", owner);
      manager.attached(req.target);
      const replacement = {
        ...herdr.panes.get(pane.pane_id)!,
        terminal_id: "replacement-terminal",
      };
      herdr.panes.set(pane.pane_id, replacement);
      const callCount = herdr.calls.length;

      await manager.shutdown();
      expect(herdr.calls.slice(callCount)).toContainEqual(
        expect.objectContaining({
          method: "pane.get",
          params: expect.objectContaining({ pane_id: pane.pane_id }),
        })
      );
      expect(closesOf(herdr.calls)).toEqual([]);
      expect(herdr.panes.get(pane.pane_id)).toEqual(replacement);
      expect(existsSync(pane.record_path!)).toBe(false);
    });
  });

  test("startup removes only records whose server PID is dead", async () => {
    await withHerdr(async (box, herdr) => {
      const child = Bun.spawn(["/bin/sh", "-c", "exit 0"], { env: {} });
      expect(await child.exited).toBe(0);
      expect(() => process.kill(child.pid, 0)).toThrow();
      mkdirSync(herdr.folder, { recursive: true, mode: 0o700 });
      function seed(pane_id: string, server_pid: number): string {
        const path = herdr.recordPath(pane_id);
        writeFileSync(
          path,
          JSON.stringify({
            version: 1,
            pane_id,
            terminal_id: `terminal-${pane_id}`,
            owner_pane_id: owner,
            session: pane_id,
            server_pid,
            created_at: Date.now(),
          }),
          { mode: 0o600 }
        );
        return path;
      }
      const dead = seed("dead", child.pid);
      const live = seed("live", process.pid);
      const liveBefore = readFileSync(live, "utf8");

      const manager = box.start(herdr.env);
      await eventually(() => expect(existsSync(dead)).toBe(false));
      await manager.shutdown();
      expect(readFileSync(live, "utf8")).toBe(liveBefore);
      expect(closesOf(herdr.calls)).toEqual([]);
    });
  });
});
