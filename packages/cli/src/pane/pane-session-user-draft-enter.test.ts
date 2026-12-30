/**
 * claudish types a command and presses its Enter in two separate sends. While the user has the pane,
 * that Enter must never submit text of the user's own.
 *
 * The gated sends are answered as magmux 0.20.7 answers them: a send waits until the input box has
 * been there for one second, and an Enter with no text goes onto any box that is not empty. The
 * published view is read by claudish every 250 ms, so it can trail the screen by that much. The user's
 * keys share the connection: they reach the pane only once the send before them was answered (measured
 * with Claude Code 2.1.358: an Escape waited 8 s behind an Enter that waited for the box).
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { MagmuxReply } from "./magmux-client.js";
import { AttachedPane } from "./test-helpers/attached-pane.js";

const T = 40_000;
const BOX_SETTLE_MS = 1_000;
const VIEW_LAG_MS = 250;
const DRAFT = "my own words";
const COMMAND = "/config";

type Json = Record<string, unknown>;
type Cover = "panel" | "dialog";

const panes: AttachedPane[] = [];
afterEach(async () => {
  for (const p of panes.splice(0)) await p.stop();
});

interface Stage {
  p: AttachedPane;
  /** what each Enter of claudish's submitted, in order */
  entered: string[];
  /** runs when claudish's text is in the box, before its Enter is sent */
  onTyped: (() => void) | null;
  /** runs when an Enter of claudish's arrives, before it is looked at */
  onEnter: (() => void) | null;
  /** the first send of a prompt is answered as text that did not show in time */
  mismatch: boolean;
  open(cover: Cover): void;
  /** the user's Escape closes what is open; the published view follows later */
  closesOnEscape(): void;
}

async function stage(): Promise<Stage> {
  const p = new AttachedPane({ shape: "interactive" });
  panes.push(p);
  let boxSince = Date.now();
  const covered = () => p.panel || p.dialog;
  const s: Stage = {
    p,
    entered: [],
    onTyped: null,
    onEnter: null,
    mismatch: false,
    open(cover) {
      p[cover] = true;
      p.tick();
    },
    closesOnEscape() {
      p.onKeys = (text) => {
        if (text !== "\x1b" || !covered()) return;
        p.box = p.box.replaceAll("\x1b", "");
        p.panel = p.dialog = false;
        boxSince = Date.now();
        p.viewFollows = false;
        setTimeout(() => {
          p.viewFollows = true;
        }, VIEW_LAG_MS);
      };
    },
  };
  // biome-ignore lint/suspicious/noExplicitAny: the connection a started session has
  const client = (p.session as any).client;
  const plain = client.request.bind(client);
  const busy = (reason: string): MagmuxReply =>
    ({ ok: false, code: "busy", reason, error: "not ready" }) as MagmuxReply;
  const ready = async (ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (covered() || Date.now() - boxSince < BOX_SETTLE_MS) {
      if (Date.now() >= end) return false;
      await Bun.sleep(10);
    }
    return true;
  };
  let lane: Promise<unknown> = Promise.resolve();
  client.request = (m: Json): Promise<MagmuxReply> => {
    const reply = lane.then(() => answer(m));
    lane = reply.catch(() => {});
    return reply;
  };
  const answer = async (m: Json): Promise<MagmuxReply> => {
    const enterOnly = ((m.keys as string[]) ?? []).includes("enter");
    const types = typeof m.text === "string";
    if (m.type !== "send" || m.noGate === true || (!enterOnly && !types)) return plain(m);
    p.sends.push(m);
    if (enterOnly) s.onEnter?.();
    if (!(await ready(Number(m.readyTimeoutMs))))
      return busy(p.dialog ? "dialog:permission" : "dialog:question");
    if (enterOnly) {
      const text = p.box;
      if (!text) return { ok: false, code: "not_accepted", reason: "empty_box", error: "empty" };
      s.entered.push(text);
      p.box = "";
      if (!text.startsWith("/")) {
        p.prompt(text);
        return { ok: true, result: { accept: "confirmed", evidence: "history", enter: true } };
      }
      p.panel = true;
      return { ok: false, code: "not_accepted", reason: "unconfirmed", error: "no evidence" };
    }
    if (p.box) return busy("box_not_empty");
    p.box = String(m.text);
    s.onTyped?.();
    if (m.enter === false) return { ok: true, result: { accept: "in_box" } };
    if (s.mismatch)
      return {
        ok: false,
        code: "not_accepted",
        reason: "text_mismatch",
        typed: true,
        boxEmpty: true,
        error: "the box stayed empty",
      } as MagmuxReply;
    p.box = "";
    p.prompt(String(m.text));
    return { ok: true, result: { accept: "confirmed", evidence: "history", enter: true } };
  };
  p.attach();
  p.boot();
  await p.until(() => p.state === "AWAITING_INPUT", "the boot");
  await Bun.sleep(BOX_SETTLE_MS);
  return s;
}

/** The first Enter of claudish's has gone, or none came while one could still have. */
async function afterEnter(s: Stage): Promise<void> {
  const end = Date.now() + 14_000;
  while (s.entered.length === 0 && Date.now() < end) await Bun.sleep(10);
}

const onlyClaudishs = (s: Stage, line: string) => s.entered.filter((t) => t !== line);
const enters = (s: Stage) =>
  s.p.sends.filter((m) => ((m.keys as string[]) ?? []).includes("enter")).length;

/** A command's text is in the box, something opened over it, and its Enter waits for the box. */
async function coveredEnter(cover: Cover): Promise<Stage> {
  const s = await stage();
  s.closesOnEscape();
  s.onTyped = () => s.open(cover);
  s.p.session.send(COMMAND);
  await s.p.until(() => s.p[cover], "the cover");
  // its Enter goes to magmux at once, or claudish waits for the box itself and sends none
  const end = Date.now() + 2_000;
  while (enters(s) === 0 && Date.now() < end) await Bun.sleep(10);
  // the user looks at what opened
  await Bun.sleep(500);
  return s;
}

const closed = (s: Stage) => s.p.until(() => !s.p.panel && !s.p.dialog, "the close", 12_000);

describe("a panel or dialog opens between a command's text and its Enter", () => {
  for (const cover of ["panel", "dialog"] as const)
    test(
      `closed, and a draft typed in its place at a person's speed: it is not submitted (${cover})`,
      async () => {
        const s = await coveredEnter(cover);
        void s.p.type("\x1b");
        // claudish's own Enter may open its panel again before the last key
        const close = closed(s);
        await Bun.sleep(300);
        for (const key of ["\x15", ...DRAFT]) {
          void s.p.type(key);
          await Bun.sleep(80);
        }
        await close;
        await afterEnter(s);
        expect(s.p.typed).not.toContain("\r");
        expect(onlyClaudishs(s, COMMAND)).toEqual([]);
      },
      T
    );

  test(
    "a draft typed key by key from the moment it is seen closed: no part of it is submitted",
    async () => {
      const s = await coveredEnter("panel");
      void s.p.type("\x1b");
      await closed(s);
      for (const key of ["\x15", ...DRAFT]) {
        void s.p.type(key);
        await Bun.sleep(80);
      }
      await afterEnter(s);
      expect(onlyClaudishs(s, COMMAND)).toEqual([]);
    },
    T
  );

  test(
    "a draft typed once claudish knows it is closed waits for the Enter",
    async () => {
      const s = await coveredEnter("panel");
      void s.p.type("\x1b");
      await closed(s);
      await Bun.sleep(VIEW_LAG_MS + 100);
      void s.p.type("\x15" + DRAFT);
      await afterEnter(s);
      expect(s.p.typed).toBe("\x1b");
      expect(s.entered).toEqual([COMMAND]);
    },
    T
  );
});

describe("nothing opens between claudish's text and its Enter", () => {
  test(
    "keys typed into a command wait until its Enter has gone",
    async () => {
      const s = await stage();
      const typed: Array<Promise<unknown>> = [];
      s.onTyped = () => typed.push(s.p.type("\x15" + DRAFT));
      s.p.session.send(COMMAND);
      await s.p.until(() => typed.length > 0, "the command's text");
      await afterEnter(s);
      expect(s.entered).toEqual([COMMAND]);
    },
    T
  );

  test(
    "keys typed into an ordinary prompt, sent with its Enter, wait",
    async () => {
      const s = await stage();
      s.onTyped = () => void s.p.type("\x15" + DRAFT);
      s.p.session.send("PLUM");
      await s.p.until(() => s.p.state === "RUNNING", "the turn");
      await s.p.until(() => s.p.box === DRAFT, "the held keys");
      expect(s.p.prompts).toEqual(["PLUM"]);
      expect(s.entered).toEqual([]);
    },
    T
  );

  test(
    "keys typed into an ordinary prompt drawn late, whose Enter is sent apart, wait",
    async () => {
      const s = await stage();
      s.mismatch = true;
      s.onTyped = () => void s.p.type("\x15" + DRAFT);
      s.p.session.send("PLUM");
      await s.p.until(() => enters(s) > 0, "the Enter's send");
      await afterEnter(s);
      expect(s.entered).toEqual(["PLUM"]);
    },
    T
  );
});

test(
  "an ordinary prompt whose text the user removed is typed again, with its whole time",
  async () => {
    const s = await stage();
    s.mismatch = true;
    s.closesOnEscape();
    s.onEnter = () => {
      if (enters(s) === 1) s.open("panel");
    };
    s.p.session.send("PLUM");
    await s.p.until(() => s.p.panel, "the panel");
    s.mismatch = false;
    s.p.gateReads = false;
    await s.p.type("\x1b");
    await Bun.sleep(60);
    await s.p.type("\x15");
    s.p.gateReads = true;
    s.p.leaveTime(5_000);
    await s.p.until(() => s.p.prompts.length > 1, "the prompt again", 12_000);
    expect(s.p.prompts).toEqual(["PLUM", "PLUM"]);
    expect(s.p.session.snapshot().detail).toBeNull();
  },
  T
);

test(
  "a panel opens before the separate Enter of an ordinary prompt: the draft is not submitted",
  async () => {
    const s = await stage();
    s.mismatch = true;
    s.closesOnEscape();
    s.onEnter = () => {
      if (enters(s) === 1) s.open("panel");
    };
    s.p.session.send("PLUM");
    await s.p.until(() => s.p.panel, "the panel");
    void s.p.type("\x1b");
    const close = closed(s);
    await Bun.sleep(300);
    void s.p.type("\x15" + DRAFT);
    await close;
    await afterEnter(s);
    expect(onlyClaudishs(s, "PLUM")).toEqual([]);
  },
  T
);
