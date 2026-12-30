/**
 * The panes claudish opens beside its caller, against a private tmux server and a stand-in for
 * herdr's socket: where each one goes, that nothing but the caller's pane and claudish's own panes
 * is ever split or closed, and what is answered when there is no pane.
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
import type { VisiblePane } from "../pane/contract.js";
import { herdrRecordPath } from "./herdr-records.js";
import { shellQuote } from "./mux.js";
import { viewerArgv } from "./self-argv.js";
import { FakeHerdrPanes } from "./test-helpers/fake-herdr-panes.js";
import { NO_TMUX_MESSAGE, PrivateTmux, TMUX } from "./test-helpers/private-tmux.js";
import { type OpenRequest, VisiblePanes, type VisiblePanesOptions } from "./visible-panes.js";

const T = 30_000;
/**
 * How long a pane that ended may still read `opened` while tmux answers: the question running now,
 * asked too early or lost, takes up to its 5 s limit; the next one is asked at most 1 s later. The
 * last second is for that one's answer, and for timers a loaded machine runs late.
 */
const CLOSED_SEEN_MS = 5_000 + 1_000 + 1_000;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function newRoot(): string {
  const root = `/tmp/vpr-${randomBytes(4).toString("hex")}`;
  mkdirSync(root, { mode: 0o700 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function open(id: string, group: OpenRequest["group"] = null): OpenRequest {
  return { target: `s:${id}`, session: id, group, cwd: "/tmp" };
}

function opened(v: VisiblePane | undefined): Extract<VisiblePane, { status: "opened" }> {
  if (v?.status !== "opened") throw new Error(`not opened: ${JSON.stringify(v)}`);
  return v;
}

function reasonOf(v: VisiblePane | undefined): string {
  if (v?.status !== "none") throw new Error(`not none: ${JSON.stringify(v)}`);
  return v.reason;
}

async function until(probe: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) throw new Error(`${what} not seen in ${ms} ms`);
    await Bun.sleep(20);
  }
}

function panesWith(
  env: Record<string, string>,
  root: string,
  o: Partial<VisiblePanesOptions> = {}
): VisiblePanes {
  const v = new VisiblePanes({
    env,
    root,
    command: () => ["/bin/sh", "-c", "exec sleep 300"],
    log: () => {},
    ...o,
  });
  cleanups.push(() => v.shutdown());
  return v;
}

describe("where there is no multiplexer to split", () => {
  test("each reason names the terminal and says the session runs headless", async () => {
    const root = newRoot();
    const PATH = process.env.PATH ?? "";
    const plain = await panesWith({ PATH }, root).open(open("a"));
    expect(plain.size).toBeNull();
    expect(reasonOf(plain.visible)).toBe(
      "NOT VISIBLE: this Claude Code runs in neither tmux nor herdr. The session runs headless."
    );
    const app = await panesWith({ PATH, HC_TERMINAL_ID: "t1" }, root).open(open("a"));
    expect(reasonOf(app.visible)).toContain("Herdr.app");
    const noTmux = { PATH: "/nonexistent", TMUX: "/tmp/none,1,0", TMUX_PANE: "%0" };
    expect(reasonOf((await panesWith(noTmux, root).open(open("a"))).visible)).toContain("PATH");
    expect(readdirSync(root)).toEqual([]);
  });
});

describe.skipIf(!TMUX)(`tmux (${TMUX ? "private server" : NO_TMUX_MESSAGE})`, () => {
  function rig(o: Partial<VisiblePanesOptions> = {}, cols = 200, rows = 50) {
    const tmux = new PrivateTmux(cols, rows);
    cleanups.push(() => tmux.stop());
    const caller = tmux.panes()[0]?.id as string;
    const root = newRoot();
    return { tmux, caller, root, panes: panesWith(tmux.envIn(caller), root, o) };
  }

  test(
    "what the user types before the viewer reads waits for it, an Enter as an Enter",
    async () => {
      const root = newRoot();
      const viewer = join(root, "viewer");
      const got = join(root, "got");
      const go = join(root, "go");
      // a viewer that is slow to start, then reads what is there
      writeFileSync(
        viewer,
        `#!/bin/sh\necho starting\nwhile [ ! -e "${go}" ]; do sleep 0.05; done\ndd bs=1 count=4 2>/dev/null > "${got}.part"\nmv "${got}.part" "${got}"\nexec sleep 60\n`,
        { mode: 0o755 }
      );
      const { tmux, panes } = rig({ command: (target) => viewerArgv([viewer], target) });
      const pane = opened((await panes.open(open("early"))).visible).pane_id;
      await until(() => tmux.screen(pane).includes("starting"), "the viewer to start");
      tmux.run("send-keys", "-t", pane, "hi", "C-c", "Enter");
      expect(tmux.screen(pane).trim()).toBe("starting");
      writeFileSync(go, "");
      await until(() => existsSync(got), "the keys");
      expect(readFileSync(got, "latin1")).toBe("hi\x03\r");
    },
    T
  );

  /** tmux answers nobody until the answered function runs. */
  function silence(tmux: PrivateTmux): () => void {
    const pid = Number(tmux.ask("display-message", "-p", "#{pid}"));
    process.kill(pid, "SIGSTOP");
    let silent = true;
    const answerAgain = () => {
      if (silent) process.kill(pid, "SIGCONT");
      silent = false;
    };
    cleanups.push(answerAgain);
    return answerAgain;
  }

  test(
    "a tmux that does not answer for a while closes no pane",
    async () => {
      const changes: string[] = [];
      const { tmux, panes } = rig({ onChange: (t, v) => changes.push(`${t} ${v.status}`) });
      const pane = opened((await panes.open(open("stall"))).visible).pane_id;
      panes.attached("s:stall");
      const answerAgain = silence(tmux);
      // longer than one question to tmux may take, and the second between two questions
      await Bun.sleep(7_500);
      answerAgain();
      await Bun.sleep(1_500);
      expect(changes).toEqual([]);
      expect(panes.current("s:stall")?.status).toBe("opened");
      // the pane is still watched
      tmux.run("kill-pane", "-t", pane);
      await until(() => panes.current("s:stall")?.status === "closed", "the closed pane");
    },
    T
  );

  test(
    "a pane that ended while tmux did not answer is closed soon after tmux answers again",
    async () => {
      const { tmux, panes } = rig();
      const pane = opened((await panes.open(open("ended"))).visible).pane_id;
      panes.attached("s:ended");
      const { pid } = tmux.pane(pane) as { pid: number };
      const answerAgain = silence(tmux);
      process.kill(pid, "SIGKILL");
      // past the 5 s one question to tmux may take
      await Bun.sleep(6_500);
      expect(panes.current("s:ended")?.status).toBe("opened");
      const from = Date.now();
      answerAgain();
      await until(
        () => panes.current("s:ended")?.status === "closed",
        "the closed pane",
        CLOSED_SEEN_MS
      );
      if (process.env.VISIBLE_PANES_TIMES) console.log(`closed after ${Date.now() - from} ms`);
    },
    T
  );

  test(
    "a question to tmux whose client never reports back does not end the watch",
    async () => {
      const tmux = new PrivateTmux();
      cleanups.push(() => tmux.stop());
      const root = newRoot();
      const caller = tmux.panes()[0]?.id as string;
      const once = join(root, "once");
      // one client leaves its output open behind it, so its end is not reported for 20 s
      writeFileSync(
        join(root, "tmux"),
        `#!/bin/sh\ncase "$*" in *"list-panes -a"*) [ -e "${once}" ] && rm "${once}" && sleep 20 ;; esac\nexec "${TMUX}" "$@"\n`,
        { mode: 0o755 }
      );
      const env = tmux.envIn(caller);
      const panes = panesWith({ ...env, PATH: `${root}:${env.PATH}` }, root);
      const pane = opened((await panes.open(open("mute"))).visible).pane_id;
      panes.attached("s:mute");
      writeFileSync(once, "");
      await until(() => !existsSync(once), "the question");
      tmux.run("kill-pane", "-t", pane);
      await until(
        () => panes.current("s:mute")?.status === "closed",
        "the closed pane",
        CLOSED_SEEN_MS
      );
    },
    T
  );

  test(
    "a list of panes that comes back empty or cut short closes no pane",
    async () => {
      const tmux = new PrivateTmux();
      cleanups.push(() => tmux.stop());
      const root = newRoot();
      const caller = tmux.panes()[0]?.id as string;
      // answers the liveness question with what `said` holds, once that file is there
      writeFileSync(
        join(root, "tmux"),
        `#!/bin/sh\ncase "$*" in *"list-panes -a"*) [ -e "${root}/said" ] && exec cat "${root}/said" ;; esac\nexec "${TMUX}" "$@"\n`,
        { mode: 0o755 }
      );
      const env = tmux.envIn(caller);
      const panes = panesWith({ ...env, PATH: `${root}:${env.PATH}` }, root);
      const pane = opened((await panes.open(open("cut"))).visible).pane_id;
      panes.attached("s:cut");
      for (const said of ["", `${caller}||\n${pane}|${caller}|c`]) {
        writeFileSync(join(root, "said"), said);
        await Bun.sleep(2_500);
        expect(panes.current("s:cut")?.status).toBe("opened");
      }
    },
    T
  );

  test(
    "a viewer whose start tmux did not confirm in time keeps its pane",
    async () => {
      const tmux = new PrivateTmux();
      cleanups.push(() => tmux.stop());
      const root = newRoot();
      const caller = tmux.panes()[0]?.id as string;
      // runs every command, and stays silent after the one that starts the viewer
      writeFileSync(
        join(root, "tmux"),
        `#!/bin/sh\n"${TMUX}" "$@" || exit\ncase "$*" in *respawn-pane*) exec sleep 20 ;; esac\n`,
        { mode: 0o755 }
      );
      const env = tmux.envIn(caller);
      const panes = panesWith({ ...env, PATH: `${root}:${env.PATH}` }, root);
      const pane = opened((await panes.open(open("slow"))).visible).pane_id;
      expect(tmux.pane(pane)?.session).toBe("slow");
    },
    T
  );

  test(
    "a viewer that attaches while tmux does not answer the close of its pane keeps the pane",
    async () => {
      const { tmux, panes } = rig({ attachTimeoutMs: 1_000 });
      const late = opened((await panes.open(open("late"))).visible).pane_id;
      const never = opened((await panes.open(open("never"))).visible).pane_id;
      const answerAgain = silence(tmux);
      await Bun.sleep(3_000);
      panes.attached("s:late");
      await Bun.sleep(4_500);
      answerAgain();
      // a viewer that never came is still asked for, and its pane goes
      await until(() => panes.current("s:never")?.status === "none", "the pane without a viewer");
      expect(tmux.pane(never)).toBeUndefined();
      expect(panes.current("s:late")?.status).toBe("opened");
      expect(tmux.pane(late)?.id).toBe(late);
    },
    T
  );

  test(
    "a known group of three takes the right half in equal thirds, marked, with the focus unmoved",
    async () => {
      const { tmux, caller, panes } = rig();
      const got = await Promise.all(
        [0, 1, 2].map((index) => panes.open(open(`g${index}`, { index, count: 3 })))
      );
      const made = got.map((g) => tmux.pane(opened(g.visible).pane_id));
      expect(got[0]?.size).toEqual({ cols: made[0]?.cols as number, rows: 50 });
      expect(made.map((p) => p?.rows)).toEqual([16, 16, 16]);
      expect(new Set(made.map((p) => p?.left))).toEqual(new Set([101]));
      expect(made.map((p) => [p?.owner, p?.session])).toEqual([
        [caller, "g0"],
        [caller, "g1"],
        [caller, "g2"],
      ]);
      expect(tmux.pane(caller)).toMatchObject({ cols: 100, rows: 50, left: 0, active: true });
      expect(opened(got[0]?.visible)).toMatchObject({ mux: "tmux", owner_pane_id: caller });
    },
    T
  );

  test(
    "panes opened one by one halve the last; the fourth to sixth go right of the first three; the seventh is refused",
    async () => {
      const { tmux, panes } = rig({}, 320, 60);
      const ids: string[] = [];
      for (let i = 0; i < 6; i++)
        ids.push(opened((await panes.open(open(`n${i}`))).visible).pane_id);
      const p = ids.map((id) => tmux.pane(id));
      // 60 rows: half of what is left each time, the odd row staying above
      expect(p.map((x) => x?.top)).toEqual([0, 31, 46, 0, 31, 46]);
      expect(p[3]?.left).toBeGreaterThan(p[0]?.left as number);
      const seventh = await panes.open(open("n6"));
      expect(reasonOf(seventh.visible)).toContain("6 session panes are open");
      expect(tmux.panes()).toHaveLength(7);
      // a pane that closes makes room again
      tmux.run("kill-pane", "-t", ids[5] as string);
      expect((await panes.open(open("n7"))).visible.status).toBe("opened");
      expect(panes.current("s:n5")).toEqual({
        status: "closed",
        mux: "tmux",
        pane_id: ids[5] as string,
        owner_pane_id: opened(panes.current("s:n0")).owner_pane_id,
      });
    },
    T
  );

  test(
    "never touches a foreign pane: beside the caller, in another window, or once ours lost its mark",
    async () => {
      const { tmux, caller, panes } = rig({}, 320, 60);
      const beside = tmux.run(
        "split-window",
        "-d",
        "-h",
        "-b",
        "-l",
        "60",
        "-t",
        caller,
        "-P",
        "-F",
        "#{pane_id}",
        "cat"
      );
      const elsewhere = tmux.run("new-window", "-d", "-P", "-F", "#{pane_id}", "cat");
      const before = [beside, elsewhere].map((id) => tmux.pane(id));
      const ids: string[] = [];
      for (let i = 0; i < 4; i++)
        ids.push(opened((await panes.open(open(`f${i}`))).visible).pane_id);
      expect([beside, elsewhere].map((id) => tmux.pane(id))).toEqual(before);
      // the user takes one of the panes over: it no longer says it is this session's
      tmux.run("set-option", "-p", "-t", ids[1] as string, "@claudish_session", "mine-now");
      await panes.shutdown();
      const left = tmux.panes().map((p) => p.id);
      expect(left.sort()).toEqual([caller, beside, elsewhere, ids[1] as string].sort());
      expect([beside, elsewhere].map((id) => tmux.pane(id))).toEqual(before);
    },
    T
  );

  test(
    "a zoomed window and a pane that would end under 40x10 are refused before any split",
    async () => {
      const small = rig({}, 80, 50);
      expect(reasonOf((await small.panes.open(open("a"))).visible)).toContain("no room");
      expect(small.tmux.panes()).toHaveLength(1);
      const zoomed = rig();
      zoomed.tmux.run("split-window", "-d", "-t", zoomed.caller, "cat");
      zoomed.tmux.run("resize-pane", "-Z", "-t", zoomed.caller);
      expect(reasonOf((await zoomed.panes.open(open("a"))).visible)).toContain("zoomed");
      expect(zoomed.tmux.panes()).toHaveLength(2);
    },
    T
  );

  test(
    "the program gets its variables and its folder, and finds its pane already marked",
    async () => {
      const { tmux, caller, root, panes } = rig({
        command: (target) => [
          "/bin/sh",
          "-c",
          'echo "$1|$TRICKY|$PWD|$(tmux show-options -pv -t $TMUX_PANE @claudish_session)"; exec sleep 300',
          "sh",
          target,
        ],
        commandEnv: () => ({ TRICKY: "a b'c;" }),
      });
      const dir = join(root, "with #S and space");
      mkdirSync(dir);
      const { visible } = await panes.open({ ...open("env"), cwd: dir });
      const id = opened(visible).pane_id;
      await until(() => tmux.screen(id).includes("|env"), "the program's line");
      expect(tmux.screen(id).replaceAll("\n", "")).toContain("s:env|a b'c;|");
      expect(tmux.screen(id).replaceAll("\n", "")).toContain("with #S and space|env");
      expect(tmux.pane(caller)?.active).toBe(true);
    },
    T
  );

  test(
    "a viewer that never attaches loses its pane; one that attached keeps it",
    async () => {
      const changes: Array<[string, string]> = [];
      const { tmux, panes } = rig({
        attachTimeoutMs: 700,
        onChange: (t, v) => changes.push([t, v.status]),
      });
      const quiet = opened((await panes.open(open("quiet"))).visible).pane_id;
      const kept = opened((await panes.open(open("kept"))).visible).pane_id;
      panes.attached("s:kept");
      await until(() => changes.length > 0, "the pane given up");
      await Bun.sleep(300);
      expect(changes).toEqual([["s:quiet", "none"]]);
      expect(reasonOf(panes.current("s:quiet"))).toContain("so claudish closed it");
      expect(tmux.pane(quiet)).toBeUndefined();
      expect(tmux.pane(kept)).toBeDefined();
    },
    T
  );

  test(
    "a pane the user closes before its viewer attached stays closed",
    async () => {
      const changes: string[] = [];
      const { tmux, panes } = rig({
        attachTimeoutMs: 2_000,
        onChange: (_t, v) => changes.push(v.status),
      });
      const id = opened((await panes.open(open("early"))).visible).pane_id;
      tmux.run("kill-pane", "-t", id);
      await until(() => changes.length > 0, "closed");
      await Bun.sleep(2_300);
      expect(changes).toEqual(["closed"]);
      expect(panes.current("s:early")?.status).toBe("closed");
    },
    T
  );

  test(
    "a program that ends takes its pane with it, and the answer turns closed",
    async () => {
      const seen: VisiblePane[] = [];
      const { tmux, panes } = rig({
        command: () => ["/bin/sh", "-c", "sleep 0.5"],
        onChange: (_t, v) => seen.push(v),
      });
      tmux.run("set-option", "-g", "remain-on-exit", "on");
      await panes.open(open("short"));
      panes.attached("s:short");
      await until(() => seen.length > 0, "closed");
      expect(seen[0]?.status).toBe("closed");
      expect(tmux.panes()).toHaveLength(1);
    },
    T
  );
});

describe("herdr", () => {
  async function rig(o: Partial<VisiblePanesOptions> = {}) {
    const root = newRoot();
    const herdr = await FakeHerdrPanes.start(join(root, "h.sock"));
    cleanups.push(() => herdr.stop());
    herdr.add({ pane_id: "w1:caller" });
    herdr.add({ pane_id: "w1:foreign" });
    const env = {
      TERM_PROGRAM: "herdr",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:caller",
      HERDR_SOCKET_PATH: herdr.path,
    };
    return { root, herdr, env, panes: panesWith(env, root, o) };
  }

  test(
    "splits without focus, writes the record, then types one exec line once the prompt is drawn",
    async () => {
      const { root, herdr, panes } = await rig({
        command: (t) => ["/opt/my claudish", "view", t],
        commandEnv: () => ({ A: "1" }),
      });
      herdr.screens = ["", "", "$", "$ ", "$ "];
      const { visible, size } = await panes.open(open("h1"));
      const v = opened(visible);
      expect(herdr.callsOf("pane.split")).toEqual([
        {
          target_pane_id: "w1:caller",
          direction: "right",
          ratio: 0.5,
          cwd: "/tmp",
          env: { A: "1" },
          focus: false,
        },
      ]);
      expect(herdr.callsOf("pane.read").length).toBeGreaterThanOrEqual(4);
      expect(herdr.callsOf("pane.send_input")).toEqual([
        { pane_id: v.pane_id, text: "exec '/opt/my claudish' view s:h1", keys: ["enter"] },
      ]);
      expect(size).toEqual({ cols: 99, rows: 50 });
      expect(v.record_path).toBe(herdrRecordPath(root, herdr.path, v.pane_id));
      expect(statSync(v.record_path as string).mode & 0o777).toBe(0o600);
      expect(statSync(join(root, "herdr-panes")).mode & 0o777).toBe(0o700);
      expect(JSON.parse(readFileSync(v.record_path as string, "utf8"))).toMatchObject({
        version: 1,
        pane_id: v.pane_id,
        terminal_id: v.terminal_id,
        owner_pane_id: "w1:caller",
        session: "h1",
        server_pid: process.pid,
      });
      await panes.shutdown();
      expect(herdr.panes.has(v.pane_id)).toBe(false);
      expect(existsSync(join(root, "herdr-panes"))).toBe(false);
    },
    T
  );

  test(
    "never closes a pane id that names another terminal by now, and never touches a foreign pane",
    async () => {
      const { herdr, panes } = await rig();
      const a = opened((await panes.open(open("a"))).visible);
      const b = opened((await panes.open(open("b"))).visible);
      (herdr.panes.get(a.pane_id) as { terminal_id: string }).terminal_id = "someone-else";
      await panes.shutdown();
      expect(herdr.callsOf("pane.close")).toEqual([{ pane_id: b.pane_id }]);
      expect(new Set(herdr.touched())).toEqual(new Set(["w1:caller", a.pane_id, b.pane_id]));
      expect(herdr.panes.has("w1:foreign")).toBe(true);
    },
    T
  );

  test(
    "a split whose reply was lost leaves every pane alone",
    async () => {
      const { herdr, panes } = await rig();
      herdr.override.set("pane.split", () => "drop");
      const { visible } = await panes.open(open("lost"));
      expect(reasonOf(visible)).toContain(
        "herdr did not reply to the split, so claudish does not know whether a pane opened"
      );
      await panes.shutdown();
      expect(herdr.calls.map((c) => c.method)).toEqual(["pane.layout", "pane.split"]);
    },
    T
  );

  test(
    "a line herdr refused closes the pane; one whose reply was lost is not sent again",
    async () => {
      const refused = await rig();
      refused.herdr.override.set("pane.send_input", () => ({ error: "nope" }));
      expect((await refused.panes.open(open("r"))).visible.status).toBe("none");
      expect(refused.herdr.callsOf("pane.close")).toHaveLength(1);
      const lost = await rig();
      lost.herdr.override.set("pane.send_input", () => "drop");
      expect((await lost.panes.open(open("l"))).visible.status).toBe("opened");
      expect(lost.herdr.callsOf("pane.send_input")).toHaveLength(1);
    },
    T
  );

  test("a server's start removes the records of dead servers and leaves the others", async () => {
    const { root, herdr, env } = await rig();
    const dir = join(root, "herdr-panes", "0123456789ab");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dead = Bun.spawnSync(["/usr/bin/true"], { env: {} }).pid;
    writeFileSync(join(dir, "dead.json"), JSON.stringify({ version: 1, server_pid: dead }));
    writeFileSync(join(dir, "live.json"), JSON.stringify({ version: 1, server_pid: process.pid }));
    writeFileSync(join(dir, "odd.json"), "not json");
    panesWith(env, root);
    expect(readdirSync(dir).sort()).toEqual(["live.json", "odd.json"]);
    expect(herdr.calls).toEqual([]);
  });
});

test("shellQuote keeps every word one word", () => {
  expect(shellQuote("/usr/bin/bun")).toBe("/usr/bin/bun");
  expect(shellQuote("a b")).toBe("'a b'");
  expect(shellQuote("it's")).toBe("'it'\\''s'");
  expect(shellQuote("")).toBe("''");
});
