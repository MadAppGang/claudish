/**
 * A session whose pane the user has in front of them: their keys, their input box, and when a session
 * ends while they may still be typing. The hidden rules hold again as soon as the pane is gone.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { AttachedPane, type AttachedPaneOptions } from "./test-helpers/attached-pane.js";

const T = 30_000;
const WAITING = "waiting: the user has a draft in the box";
const LEFT_BEHIND = "unsent text from claudish is in the box";
const PANEL = "panel open in the pane";
const PANEL_WAITING = "waiting: a panel is open in the pane";
const panes: AttachedPane[] = [];
afterEach(async () => {
  for (const p of panes.splice(0)) await p.stop();
});

function pane(o: AttachedPaneOptions = {}): AttachedPane {
  const p = new AttachedPane(o);
  panes.push(p);
  return p;
}

/** A one-shot with its prompt accepted and its answer written, its turn not yet ended. */
async function answering(o: AttachedPaneOptions = {}): Promise<AttachedPane> {
  const p = pane({ prompt: "the task", ...o });
  p.attach();
  p.boot();
  await p.until(() => p.state === "RUNNING", "the accepted prompt");
  p.answer("PEAR");
  return p;
}

/** An interactive session at its empty box, no prompt sent yet. */
async function idle(o: AttachedPaneOptions = {}): Promise<AttachedPane> {
  const p = pane({ shape: "interactive", ...o });
  p.attach();
  p.boot();
  await p.until(() => p.state === "AWAITING_INPUT", "the boot");
  return p;
}

const settled = (p: AttachedPane) => p.until(() => p.state === "AWAITING_INPUT", "the held turn");
const leftBox = (p: AttachedPane) =>
  p.session.snapshot().anomalies.includes("gate_command_left_box");
const finished = (p: AttachedPane) => p.until(() => p.state === "COMPLETED", "the end");

describe("the end of a one-shot", () => {
  test(
    "a draft in the box holds it open, with its answer published; the emptied box ends it",
    async () => {
      const p = await answering();
      await p.type("a draft");
      p.endTurn();
      await settled(p);
      expect(p.activity).toBe("draft in the pane");
      expect(p.recorded.map((t) => t.answer)).toEqual(["PEAR"]);
      expect(p.session.snapshot().turnsCompleted).toBe(1);
      // longer than the grace a hidden session's turn is given
      await Bun.sleep(3_000);
      expect(p.state).toBe("AWAITING_INPUT");
      expect(p.turns).toEqual([]);
      const emptied = Date.now();
      await p.type("\x15");
      await finished(p);
      expect(Date.now() - emptied).toBeGreaterThanOrEqual(1_500);
      expect(p.turns.map((t) => t.answer)).toEqual(["PEAR"]);
      expect(p.cleared).toBe(0);
    },
    T
  );

  test(
    "with nothing in the way it ends at its turn's end",
    async () => {
      const p = await answering();
      p.endTurn();
      await finished(p);
      expect(p.recorded).toEqual([]);
      expect(p.session.snapshot().humanInputs).toBe(0);
    },
    T
  );

  test(
    "a prompt waiting in Claude Code's own queue holds it open until its turn ended too",
    async () => {
      const p = await answering();
      p.queue("enqueue");
      p.endTurn();
      await Bun.sleep(1_000);
      expect(p.state).toBe("RUNNING");
      await Bun.sleep(3_000);
      expect(p.state).not.toBe("COMPLETED");
      p.queue("dequeue");
      p.prompt("and then?");
      await p.until(() => p.state === "RUNNING", "the queued turn");
      expect(p.turns).toEqual([]);
      p.answer("PLUM");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["PEAR\n\nPLUM"]);
      expect(p.session.snapshot()).toMatchObject({
        turnsCompleted: 2,
        settledIndex: 1,
        humanInputs: 1,
      });
    },
    T
  );

  test(
    "popAll empties the queue, and a removal more than was queued leaves nothing owed",
    async () => {
      const p = await answering();
      for (const op of ["remove", "enqueue", "enqueue", "popAll"] as const) p.queue(op);
      p.endTurn();
      await finished(p);
    },
    T
  );

  test(
    "Esc in a turn holds it open; the next prompt runs a turn that ends it",
    async () => {
      const p = await answering();
      p.interrupt();
      await settled(p);
      expect(p.activity).toBe("interrupted in the pane");
      await Bun.sleep(1_500);
      expect(p.state).toBe("AWAITING_INPUT");
      p.prompt("go on");
      await p.until(() => p.state === "RUNNING", "the next turn");
      await Bun.sleep(300);
      expect(p.state).toBe("RUNNING");
      p.answer("PLUM");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["PEAR\n\nPLUM"]);
      expect(p.session.snapshot()).toMatchObject({ turnsCompleted: 2, settledIndex: 1 });
    },
    T
  );

  test(
    "Esc before the first word holds it open with no answer, and cancel still ends it",
    async () => {
      const p = pane({ prompt: "the task" });
      p.attach();
      p.boot();
      await p.until(() => p.state === "RUNNING", "the accepted prompt");
      p.interrupt();
      await settled(p);
      expect(p.activity).toBe("interrupted in the pane");
      expect(p.session.cancel()).toEqual({ changed: true, state: "CANCELLED" });
    },
    T
  );

  test(
    "an open panel holds it open until it closes",
    async () => {
      const p = await answering();
      p.panel = true;
      p.endTurn();
      await settled(p);
      expect(p.activity).toBe(PANEL);
      p.panel = false;
      await finished(p);
    },
    T
  );

  test(
    "a panel opened while a tool runs is no question, and the turn's end is seen under it",
    async () => {
      const p = await answering({
        onBlocked: () => ({ state: "FAILED", reason: "blocked" }),
        // an end the gate has to confirm would come after the test
        timings: { gateGraceMs: 60_000 },
      });
      p.tool("Bash");
      await p.until(() => p.activity === "Bash", "the tool");
      p.panel = true;
      await Bun.sleep(1_000);
      expect([p.state, p.activity]).toEqual(["RUNNING", "Bash"]);
      p.toolDone();
      p.answer("PLUM");
      p.endTurn();
      await settled(p);
      expect(p.activity).toBe(PANEL);
      expect(p.recorded.at(-1)?.answer).toContain("PLUM");
      p.panel = false;
      await finished(p);
    },
    T
  );

  test(
    "a panel just closed is no question while the gate still names it",
    async () => {
      const p = await answering();
      p.tool("Bash");
      p.panel = true;
      await p.until(() => p.activity === "Bash", "the tool");
      p.viewFollows = false;
      p.panel = false;
      await Bun.sleep(500);
      p.viewFollows = true;
      await Bun.sleep(300);
      expect([p.state, p.activity]).toEqual(["RUNNING", "Bash"]);
    },
    T
  );

  test(
    "a panel left open by a pane that closed is no question either",
    async () => {
      const p = await answering({
        onBlocked: () => ({ state: "FAILED", reason: "blocked" }),
        timings: { gateGraceMs: 500 },
      });
      p.tool("Bash");
      p.panel = true;
      await p.until(() => p.activity === "Bash", "the tool");
      p.attach(false);
      await Bun.sleep(500);
      expect([p.state, p.activity]).toEqual(["RUNNING", "Bash"]);
      p.toolDone();
      p.answer("PLUM");
      p.endTurn();
      await finished(p);
    },
    T
  );

  test(
    "a question a running tool asks is a question, not a panel",
    async () => {
      const p = await answering({ onBlocked: () => ({ state: "FAILED", reason: "blocked" }) });
      p.tool("mcp__shop__order");
      p.question = true;
      await p.until(() => p.state === "AWAITING_INPUT", "the question");
      expect(p.activity).toBe("AskUserQuestion");
      expect(await p.type("1")).toEqual({ accepted: true });
      p.attach(false);
      await p.until(() => p.state === "FAILED", "the hidden rule");
    },
    T
  );

  test(
    "a pane that closes with a draft in it ends it by the hidden rules",
    async () => {
      const p = await answering();
      await p.type("a draft");
      p.endTurn();
      await settled(p);
      p.attach(false);
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["PEAR"]);
    },
    T
  );

  test(
    "a dialog the user can answer in the pane is no failure while the pane is there",
    async () => {
      const p = await answering({ onBlocked: () => ({ state: "FAILED", reason: "blocked" }) });
      p.tool("Bash");
      p.dialog = true;
      await p.until(() => p.state === "AWAITING_PERMISSION", "the dialog");
      expect(await p.type("1")).toEqual({ accepted: true });
      p.attach(false);
      await p.until(() => p.state === "FAILED", "the hidden rule");
      expect(p.session.snapshot().reason).toBe("blocked");
    },
    T
  );

  test(
    "send_input to a held one-shot goes on with the session once the box is empty",
    async () => {
      const p = await answering();
      await p.type("a draft");
      p.endTurn();
      await settled(p);
      expect(p.session.send("more")).toMatchObject({ ok: true });
      expect(p.turns.map((t) => [t.answer, t.shape])).toEqual([["PEAR", "interactive"]]);
      await Bun.sleep(300);
      expect(p.prompts).toEqual(["the task"]);
      expect(p.activity).toBe(WAITING);
      await p.type("\x15");
      await p.until(() => p.prompts.length === 2, "the queued prompt");
    },
    T
  );
});

describe("Esc before the first word, which puts the prompt back into the box", () => {
  const ESC = "\x1b";
  const INTERRUPTED = "interrupted in the pane";
  const turnsOf = (p: AttachedPane) => p.session.snapshot().turnsCompleted;

  /** claudish's prompt is accepted and the model has said nothing yet. */
  async function asked(o: AttachedPaneOptions = {}): Promise<AttachedPane> {
    const p = pane({ prompt: "the task", ...o });
    p.attach();
    p.boot();
    await p.until(() => p.state === "RUNNING", "the accepted prompt");
    return p;
  }

  /** The user presses Esc, and what they sent is in their box again. */
  async function withdrawn(p: AttachedPane): Promise<string> {
    await p.type(ESC);
    await p.until(() => p.box !== "", "the returned text");
    return p.box;
  }

  test(
    "holds a one-shot open, whose text stays theirs; another prompt of theirs ends it with that answer",
    async () => {
      const p = await asked({ readAvailable: true });
      const text = await withdrawn(p);
      expect(text).toContain("turn-1.md");
      await settled(p);
      expect(p.activity).toBe(INTERRUPTED);
      expect(turnsOf(p)).toBe(0);
      await Bun.sleep(1_500);
      expect([p.state, p.box, p.cleared, p.prompts.length]).toEqual(["AWAITING_INPUT", text, 0, 1]);
      await p.type("\x15");
      await Bun.sleep(1_800);
      expect([p.state, p.activity]).toEqual(["AWAITING_INPUT", INTERRUPTED]);
      await p.type("Reply with LIME\r");
      await p.until(() => p.state === "RUNNING", "their prompt");
      p.answer("LIME");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["LIME"]);
      expect(p.turns[0]?.delivery.complete).not.toBe(false);
      expect(turnsOf(p)).toBe(1);
      expect(p.session.snapshot().humanInputs).toBe(1);
    },
    T
  );

  test(
    "the returned text sent again runs the task, which has to be read as before",
    async () => {
      const p = await asked({ readAvailable: true });
      await withdrawn(p);
      await settled(p);
      await p.type(" please\r");
      await p.until(() => p.state === "RUNNING", "the prompt sent again");
      p.readTask();
      p.answer("PEAR");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => [t.answer, t.delivery.complete])).toEqual([["PEAR", true]]);
      expect(turnsOf(p)).toBe(1);
    },
    T
  );

  test(
    "the returned text sent again and not read is still a task that was not read",
    async () => {
      const p = await asked({ readAvailable: true });
      await withdrawn(p);
      await settled(p);
      await p.type("\r");
      await p.until(() => p.state === "RUNNING", "the prompt sent again");
      p.answer("a guess");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => [t.answer, t.delivery.complete])).toEqual([["", false]]);
    },
    T
  );

  test(
    "a prompt they send at once, before the withdrawal was noticed, takes the first one's place",
    async () => {
      const p = await asked({ readAvailable: true });
      await withdrawn(p);
      await p.type("\x15Reply with LIME\r");
      p.answer("LIME");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["LIME"]);
      expect(p.turns[0]?.delivery.complete).not.toBe(false);
      expect(turnsOf(p)).toBe(1);
    },
    T
  );

  test(
    "send_input waits while the text is there and runs once the box is empty",
    async () => {
      const p = await idle();
      p.session.send("PEAR");
      await p.until(() => p.state === "RUNNING", "the turn");
      await withdrawn(p);
      await settled(p);
      p.session.send("PLUM");
      await p.until(() => p.activity === WAITING, "the wait");
      await Bun.sleep(1_800);
      expect([p.activity, p.box, p.cleared]).toEqual([WAITING, "PEAR", 0]);
      await p.type("\x15");
      await p.until(() => p.state === "RUNNING", "the next turn");
      expect(p.prompts).toEqual(["PEAR", "PLUM"]);
      p.answer("PLUM");
      p.endTurn();
      await settled(p);
      expect([turnsOf(p), p.activity]).toEqual([1, null]);
      expect(p.turns.at(-1)?.answer).toBe("PLUM");
    },
    T
  );

  test(
    "a prompt of their own is the same, also with a background shell running",
    async () => {
      const p = await idle();
      p.shell = true;
      await p.type("LIME\r");
      await p.until(() => p.state === "RUNNING", "their turn");
      await withdrawn(p);
      await settled(p);
      expect([p.activity, turnsOf(p)]).toEqual([INTERRUPTED, 0]);
      await p.type("\x15FIG\r");
      await p.until(() => p.state === "RUNNING", "their next turn");
      p.answer("FIG");
      p.endTurn();
      await settled(p);
      expect([p.activity, turnsOf(p)]).toEqual([null, 1]);
      expect(p.turns.at(-1)?.answer).toBe("FIG");
    },
    T
  );

  test(
    "one that follows an answer leaves that answer and its count",
    async () => {
      const p = await answering();
      await p.type("a draft");
      p.endTurn();
      await settled(p);
      await p.type("\r");
      await p.until(() => p.state === "RUNNING", "their prompt");
      await withdrawn(p);
      await settled(p);
      expect([p.activity, turnsOf(p)]).toEqual([INTERRUPTED, 1]);
      await p.type("\x15FIG\r");
      await p.until(() => p.state === "RUNNING", "their next prompt");
      p.answer("FIG");
      p.endTurn();
      await finished(p);
      expect(p.turns.map((t) => t.answer)).toEqual(["PEAR\n\nFIG"]);
      expect(turnsOf(p)).toBe(2);
    },
    T
  );

  test(
    "a slow first word is a running turn, with a draft typed meanwhile too",
    async () => {
      const p = await asked();
      await p.type("a draft");
      await Bun.sleep(2_000);
      expect([p.state, p.activity]).toEqual(["RUNNING", "thinking"]);
    },
    T
  );

  test(
    "an answer that arrives decides against it",
    async () => {
      const p = await asked();
      await withdrawn(p);
      // the record was read at rest once by now
      await Bun.sleep(330);
      p.answer("PEAR");
      await Bun.sleep(1_500);
      expect([p.state, p.recorded]).toEqual(["RUNNING", []]);
    },
    T
  );

  test(
    "nothing is concluded without a key of the user's, or in a session no pane ever showed",
    async () => {
      const keyless = await asked();
      keyless.withdraw();
      const hidden = pane({ prompt: "the task" });
      hidden.boot();
      await hidden.until(() => hidden.state === "RUNNING", "the accepted prompt");
      await hidden.type(ESC);
      hidden.withdraw();
      await Bun.sleep(1_800);
      expect([keyless.state, hidden.state]).toEqual(["RUNNING", "RUNNING"]);
    },
    T
  );
});

describe("the user's box", () => {
  test(
    "a prompt waits for a draft however long it stays, and is never typed over it",
    async () => {
      const p = await idle();
      await p.type("my own words");
      p.session.send("PLUM");
      await p.until(() => p.activity === WAITING, "the wait");
      await Bun.sleep(1_500);
      expect(p.sends).toEqual([]);
      expect(p.box).toBe("my own words");
      const emptied = Date.now();
      await p.type("\x15");
      await p.until(() => p.prompts.length === 1, "the prompt");
      expect(Date.now() - emptied).toBeGreaterThanOrEqual(1_500);
      await p.until(() => p.state === "RUNNING", "the turn");
      expect(p.cleared).toBe(0);
      expect(p.session.snapshot().humanInputs).toBe(0);
    },
    T
  );

  test(
    "a prompt waits for an open panel however long it stays; its time starts once it is closed",
    async () => {
      const p = await idle();
      p.panel = true;
      await p.until(() => p.activity === PANEL, "the panel");
      p.session.send("PLUM");
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      await Bun.sleep(2_000);
      expect([p.state, p.activity]).toEqual(["AWAITING_INPUT", PANEL_WAITING]);
      expect(p.sends).toEqual([]);
      p.holdSends = true;
      const closed = Date.now();
      p.panel = false;
      await p.until(() => p.release !== null, "the send");
      expect(p.deadline).toBeGreaterThanOrEqual(closed + 30_000);
      p.release?.();
      await p.until(() => p.activity === "thinking", "the turn");
      expect(p.prompts).toEqual(["PLUM"]);
    },
    T
  );

  test(
    "a panel met only at the send is waited out and costs the send none of its time",
    async () => {
      const p = await idle();
      p.viewFollows = false;
      p.panel = true;
      p.session.send("PLUM");
      await p.until(() => p.sends.length > 0, "the refused send");
      p.viewFollows = true;
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      const before = p.deadline;
      await Bun.sleep(2_000);
      p.panel = false;
      await p.until(() => p.deadline > before + 1_500, "the time given back");
      await p.until(() => p.activity === "thinking", "the turn");
      expect(p.cleared).toBe(0);
    },
    T
  );

  test(
    "text met only at the send is waited out, not cleared, and costs the send none of its time",
    async () => {
      const p = await idle();
      // the published view has not caught up with the box yet
      p.viewFollows = false;
      p.box = "my own words";
      p.session.send("PLUM");
      await p.until(() => p.sends.length > 0, "the refused send");
      p.viewFollows = true;
      await p.until(() => p.activity === WAITING, "the wait");
      const before = p.deadline;
      await Bun.sleep(2_500);
      expect(p.box).toBe("my own words");
      expect(p.cleared).toBe(0);
      // the user can type while claudish waits for them
      expect(await p.type("\x15")).toEqual({ accepted: true });
      expect(p.typed).toBe("\x15");
      await p.until(() => p.deadline > before + 2_000, "the time given back");
      await p.until(() => p.activity === "thinking", "the turn");
      expect(p.prompts.at(-1)).toBe("PLUM");
      expect(p.cleared).toBe(0);
    },
    T
  );

  test(
    "once the pane is gone the draft is cleared and the prompt sent",
    async () => {
      const p = await idle();
      await p.type("my own words");
      p.session.send("PLUM");
      await p.until(() => p.activity === WAITING, "the wait");
      p.attach(false);
      await p.until(() => p.prompts.includes("PLUM") && p.box === "", "the prompt");
      expect(p.cleared).toBeGreaterThan(0);
    },
    T
  );

  test(
    "a pane that opens while claudish is about to clear the box stops the clear",
    async () => {
      const p = await idle();
      p.attach(false);
      p.viewFollows = false;
      p.box = "my own words";
      p.session.send("PLUM");
      await p.until(() => p.prompts.length > 0, "the refused send");
      // the clear waits for a gate reading newer than the refusal
      p.gateReads = false;
      await Bun.sleep(700);
      expect(p.cleared).toBe(0);
      p.attach();
      await Bun.sleep(1_500);
      p.viewFollows = p.gateReads = true;
      await p.until(() => p.activity === WAITING, "the wait");
      expect(p.cleared).toBe(0);
      expect(p.box).toBe("my own words");
      await p.type("\x15");
      await p.until(() => p.activity === "thinking", "the turn");
      expect(p.cleared).toBe(0);
    },
    T
  );

  test(
    "each prompt of the user's own runs one turn of an interactive session",
    async () => {
      const p = await idle();
      for (const [i, word] of ["ONE", "TWO"].entries()) {
        await p.type(`say ${word}\r`);
        await p.until(() => p.state === "RUNNING", "the user's turn");
        p.answer(word);
        p.endTurn();
        await p.until(() => p.state === "AWAITING_INPUT", "its end");
        expect(p.session.snapshot()).toMatchObject({ turnsCompleted: i + 1, humanInputs: i + 1 });
      }
      expect(p.turns.map((t) => t.answer)).toEqual(["ONE", "TWO"]);
    },
    T
  );

  test(
    "a line taken into the running turn counts once; claudish's prompts and notices never",
    async () => {
      const p = await answering();
      const taken = (prompt: string, commandMode: string, kind: string) =>
        p.append({
          type: "attachment",
          attachment: { type: "queued_command", prompt, commandMode, origin: { kind } },
        });
      p.queue("enqueue");
      p.queue("remove");
      taken("and be quick", "prompt", "human");
      taken("<task-notification>\n</task-notification>", "task-notification", "task-notification");
      p.answer("PLUM");
      p.endTurn();
      await finished(p);
      expect(p.session.snapshot().humanInputs).toBe(1);
    },
    T
  );
});

describe("keys while claudish has the box", () => {
  test(
    "held until the first prompt is accepted, then passed on behind it; refused after the end",
    async () => {
      const p = pane({ prompt: "the task" });
      p.attach();
      expect(await p.type("a")).toEqual({ accepted: true });
      p.holdSends = true;
      p.boot();
      await p.until(() => p.release !== null, "the first prompt's send");
      expect(await p.type("b")).toEqual({ accepted: true });
      expect(p.typed).toBe("");
      p.release?.();
      await p.until(() => p.state === "RUNNING", "the accepted prompt");
      expect(p.prompts).toEqual(["the task"]);
      expect(await p.type("c")).toEqual({ accepted: true });
      expect(p.typed).toBe("abc");
      p.session.cancel();
      expect(await p.type("d")).toEqual({ accepted: false, reason: "ended" });
      expect(p.typed).toBe("abc");
    },
    T
  );

  test(
    "a prompt typed while Claude Code starts is sent once the box is ready",
    async () => {
      const p = pane({ shape: "interactive" });
      p.attach();
      for (const piece of ["say ", "ONE", "\r"])
        expect(await p.type(piece)).toEqual({ accepted: true });
      p.look();
      expect(p.typed).toBe("");
      p.boot();
      await p.until(() => p.state === "RUNNING", "the user's turn");
      expect(p.typed).toBe("say ONE\r");
      p.answer("ONE");
      p.endTurn();
      await p.until(() => p.session.snapshot().humanInputs === 1, "the count of their prompt");
    },
    T
  );

  test(
    "held keys go nowhere when the session is cancelled or its first prompt is not accepted",
    async () => {
      const cancelled = pane({ prompt: "the task" });
      cancelled.attach();
      await cancelled.type("a\r");
      cancelled.session.cancel();
      const refused = pane({ prompt: "the task" });
      refused.attach();
      refused.holdSends = true;
      refused.boot();
      await refused.until(() => refused.release !== null, "the first prompt's send");
      await refused.type("a\r");
      refused.refuseFirst();
      for (const [p, state] of [
        [cancelled, "CANCELLED"],
        [refused, "FAILED"],
      ] as const) {
        expect(p.state).toBe(state);
        p.release?.();
        await Bun.sleep(100);
        expect(p.typed).toBe("");
        expect(p.session.snapshot().paneKeys).toBeNull();
        expect(await p.type("b")).toEqual({ accepted: false, reason: "ended" });
      }
    },
    T
  );

  test(
    "at most 64 KiB is held while Claude Code starts",
    async () => {
      const p = pane();
      p.attach();
      for (let i = 0; i < 4; i++)
        expect(await p.type("x".repeat(16_384))).toEqual({ accepted: true });
      expect(await p.type("y")).toEqual({ accepted: false, reason: "busy" });
    },
    T
  );

  test(
    "held keys never reach a dialog that opens while Claude Code starts",
    async () => {
      const p = pane({ shape: "interactive" });
      p.attach();
      await p.type("1\r");
      p.dialog = true;
      await p.until(() => p.session.snapshot().paneKeys === null, "a frame");
      await Bun.sleep(60);
      p.look();
      expect(p.session.snapshot().paneKeys).toBe("dropped");
      p.dialog = false;
      await Bun.sleep(60);
      p.boot();
      await p.until(() => p.state === "AWAITING_INPUT", "the boot");
      await Bun.sleep(200);
      expect(p.typed).toBe("");
    },
    T
  );

  test(
    "a boot dialog the user is asked drops held keys; the keys typed at it go in",
    async () => {
      const p = pane({ shape: "interactive" });
      p.attach();
      await p.type("1\r");
      p.bootDialog();
      expect(p.session.snapshot().paneKeys).toBe("dropped");
      expect(await p.type("2")).toEqual({ accepted: true });
      expect(p.typed).toBe("2");
      expect(p.session.snapshot().paneKeys).toBeNull();
    },
    T
  );

  test(
    "a dialog that opens during the first prompt's send can be answered",
    async () => {
      const p = pane({ prompt: "the task" });
      p.attach();
      p.holdSends = true;
      p.boot();
      await p.until(() => p.release !== null, "the first prompt's send");
      await p.type("held");
      p.dialog = true;
      await p.until(() => p.session.snapshot().paneKeys === "dropped", "the note");
      expect(await p.type("1")).toEqual({ accepted: true });
      expect(p.typed).toBe("1");
    },
    T
  );

  async function sending(): Promise<AttachedPane> {
    const p = await idle();
    p.holdSends = true;
    p.session.send("PLUM");
    await p.until(() => p.release !== null, "the send");
    return p;
  }

  test(
    "held while claudish types a prompt, then passed on in order behind it",
    async () => {
      const p = await sending();
      expect(await p.type("ne")).toEqual({ accepted: true });
      expect(await p.type("xt")).toEqual({ accepted: true });
      expect(p.typed).toBe("");
      expect(p.session.snapshot().paneKeys).toBe("held");
      p.release?.();
      await p.until(() => p.typed === "next", "the held keys");
      expect(p.box).toBe("next");
      expect(p.session.snapshot().paneKeys).toBeNull();
    },
    T
  );

  test(
    "held keys are dropped, never sent, once a dialog opened",
    async () => {
      const p = await sending();
      await p.type("1\r");
      p.dialog = true;
      await p.until(() => p.session.snapshot().paneKeys === "dropped", "the note");
      p.release?.();
      await Bun.sleep(300);
      expect(p.typed).toBe("");
      // the user answers the dialog themselves
      expect(await p.type("2")).toEqual({ accepted: true });
      expect(p.typed).toBe("2");
      expect(p.session.snapshot().paneKeys).toBeNull();
    },
    T
  );

  test(
    "held keys are dropped once a panel opened; the keys typed into the panel go in",
    async () => {
      const p = await sending();
      await p.type("1\r");
      p.panel = true;
      await p.until(() => p.session.snapshot().paneKeys === "dropped", "the note");
      p.holdSends = false;
      p.release?.();
      expect(await p.type("\x1b[B")).toEqual({ accepted: true });
      expect(p.typed).toBe("\x1b[B");
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      expect(await p.type("\x1b[A")).toEqual({ accepted: true });
      expect(p.typed).toBe("\x1b[B\x1b[A");
    },
    T
  );
});

describe("a dialog the gate has no name for", () => {
  const dropped = (p: AttachedPane) => p.session.snapshot().paneKeys === "dropped";

  /** claudish's own prompt is on its way, so keys wait. */
  async function sending(): Promise<AttachedPane> {
    const p = await idle();
    p.holdSends = true;
    p.session.send("PLUM");
    await p.until(() => p.release !== null, "the send");
    return p;
  }

  test(
    "keys held behind claudish's prompt never answer it; keys typed while it is there do",
    async () => {
      const p = await sending();
      await p.type("next\r");
      p.unnamed = true;
      await p.until(() => dropped(p), "the note");
      p.release?.();
      await Bun.sleep(300);
      expect(p.typed).toBe("");
      expect(await p.type("2\r")).toEqual({ accepted: true });
      expect(p.typed).toBe("2\r");
      expect(p.session.snapshot().paneKeys).toBeNull();
    },
    T
  );

  test(
    "keys held during the start never answer one that opens as the box comes up",
    async () => {
      const p = pane({ shape: "interactive" });
      p.attach();
      await p.type("say ONE\r");
      p.unnamed = true;
      p.tick();
      p.boot();
      await p.until(() => dropped(p), "the note");
      p.unnamed = false;
      await Bun.sleep(300);
      expect(p.typed).toBe("");
    },
    T
  );

  for (const kind of ["unnamed", "dialog"] as const)
    test(
      `an Enter still on its way behind its text does not answer it (${kind})`,
      async () => {
        const p = await idle();
        p.onKeys = (text) => {
          if (text !== "yes") return;
          p[kind] = true;
          p.tick();
        };
        expect(await p.type("yes\r")).toEqual({ accepted: true });
        await p.until(() => dropped(p), "the note");
        expect(p.typed).toBe("yes");
        expect(await p.type("\r")).toEqual({ accepted: true });
        expect(p.typed).toBe("yes\r");
      },
      T
    );

  test(
    "held keys wait while the screen shows no box and the gate still does, then go in or are dropped",
    async () => {
      for (const opens of [false, true]) {
        const p = await sending();
        await p.type("next");
        p.viewFollows = false;
        p.unnamed = true;
        await Bun.sleep(50);
        p.holdSends = false;
        p.release?.();
        await Bun.sleep(400);
        expect([p.typed, dropped(p)]).toEqual(["", false]);
        p.unnamed = opens;
        p.viewFollows = true;
        if (opens) await p.until(() => dropped(p), "the note");
        else await p.until(() => p.typed === "next", "the keys");
        expect(p.typed).toBe(opens ? "" : "next");
      }
    },
    T
  );

  test(
    "a box claudish cannot find on the screen, and the gate keeps seeing, gets its held keys",
    async () => {
      const p = await sending();
      await p.type("next");
      p.boxHidden = true;
      p.release?.();
      await p.until(() => p.typed === "next", "the keys");
    },
    T
  );
});

describe("a panel met by a command of claudish's", () => {
  const DOWN = "\x1b[B";
  const CONFIG = ["↓ to navigate · esc to go back", "space to toggle · esc to close"];
  const anomalies = (p: AttachedPane) => p.session.snapshot().anomalies;

  /** claudish sent `/config` and its panel is up. */
  async function commandPanel(o: { footers?: string[] } = {}): Promise<AttachedPane> {
    const p = await idle();
    p.footers = o.footers ?? [...CONFIG];
    p.session.send("/config");
    await p.until(() => p.panel, "the command's panel");
    return p;
  }

  for (const gate of ["dialog:question", "dialog:select", "no_input_box"] as const) {
    test(
      `one the user opened before the command is left open and named (${gate})`,
      async () => {
        const p = await idle();
        p.panelGate = gate;
        p.panel = true;
        p.session.send("/config");
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        await Bun.sleep(1_500);
        expect([p.escapes, p.panel, p.activity]).toEqual([0, true, PANEL_WAITING]);
      },
      T
    );

    test(
      `one that opens between the command's text and its Enter is left open and named (${gate})`,
      async () => {
        const p = await idle();
        p.panelGate = gate;
        p.onCommandTyped = () => {
          p.panel = true;
        };
        p.session.send("/config");
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        await Bun.sleep(1_500);
        expect([p.escapes, p.box, p.activity]).toEqual([0, "/config", PANEL_WAITING]);
        p.onCommandTyped = null;
        p.panel = false;
        // the Enter goes now, and the panel it opens is claudish's own
        await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
        expect(p.escapes).toBe(1);
      },
      T
    );

    test(
      `claudish's own is closed while nobody touches it (${gate})`,
      async () => {
        const p = await idle();
        p.panelGate = gate;
        p.footers = [...CONFIG];
        p.session.send("/config");
        await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
        expect([p.escapes, p.panel, p.activity]).toEqual([2, false, null]);
      },
      T
    );

    test(
      `claudish's own is the user's once they pressed a key in it (${gate})`,
      async () => {
        const p = await idle();
        p.panelGate = gate;
        p.session.send("/config");
        await p.until(() => p.panel, "the command's panel");
        expect(await p.type(DOWN)).toEqual({ accepted: true });
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        // the send's own time is over, and the user is still in the panel
        p.spendDeadline();
        await Bun.sleep(1_500);
        expect([p.escapes, p.panel, p.activity]).toEqual([0, true, PANEL_WAITING]);
        await p.type("\x1b");
        await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
        expect(p.activity).toBeNull();
        expect(p.escapes).toBe(0);
        expect(anomalies(p)).not.toContain("send_not_accepted");
      },
      T
    );
  }

  test(
    "a key between the two Escapes keeps the second one back",
    async () => {
      const p = await commandPanel();
      await p.until(() => p.escapes === 1, "the first Escape");
      await p.type(DOWN);
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      await Bun.sleep(1_200);
      expect([p.escapes, p.panel]).toEqual([1, true]);
    },
    T
  );

  test(
    "another panel that opened between the two Escapes gets none",
    async () => {
      const p = await commandPanel();
      await p.until(() => p.escapes === 1, "the first Escape");
      await Bun.sleep(5);
      p.replacePanel();
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      await Bun.sleep(1_200);
      expect([p.escapes, p.panel]).toEqual([1, true]);
    },
    T
  );

  test(
    "one the session record does not speak of is left open",
    async () => {
      const p = await idle();
      p.panelRecorded = false;
      p.panelGate = "no_input_box";
      p.session.send("/config");
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      expect(p.escapes).toBe(0);
    },
    T
  );

  test(
    "a draft typed right after the panel closed is not waited for: the command is over",
    async () => {
      const p = await commandPanel({ footers: ["esc to close"] });
      await p.type(DOWN);
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      p.panel = false;
      p.box = "a draft";
      await p.until(() => p.activity === "draft in the pane", "the end of the command");
      expect([p.escapes, p.cleared, p.box]).toEqual([0, 0, "a draft"]);
    },
    T
  );

  test(
    "one the user touched is closed again by the hidden rules once the pane is gone",
    async () => {
      const p = await commandPanel();
      await p.type(DOWN);
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      p.attach(false);
      await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
      expect([p.escapes, p.panel]).toEqual([2, false]);
    },
    T
  );

  test(
    "with no viewer from the start it is closed as before",
    async () => {
      const p = await idle();
      p.attach(false);
      p.footers = [...CONFIG];
      p.session.send("/config");
      await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
      expect(p.escapes).toBe(2);
    },
    T
  );

  test(
    "a dialog with no name in the command's way gets no Escape",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.unnamed = true;
      };
      p.session.send("/config");
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      await Bun.sleep(1_000);
      expect(p.escapes).toBe(0);
    },
    T
  );

  for (const [name, dropped] of [
    ["dropped when its panel opened", true],
    ["lost with the user's pane", false],
  ] as const)
    test(
      `one is left open after a key held behind its Enter was ${name}, and the pane came back`,
      async () => {
        const p = await idle();
        p.footers = [...CONFIG];
        p.onCommandTyped = () => {
          p.holdSends = true;
        };
        p.session.send("/config");
        await p.until(() => p.release !== null, "the Enter on its way");
        expect(await p.type("x")).toEqual({ accepted: true });
        if (!dropped) p.attach(false);
        p.release?.();
        await p.until(() => p.panel, "the command's panel");
        if (dropped) {
          await p.until(() => p.session.snapshot().paneKeys === "dropped", "the note");
          p.attach(false);
        }
        p.attach();
        await Bun.sleep(1_500);
        expect([p.typed, p.escapes, p.panel, p.activity]).toEqual(["", 0, true, PANEL_WAITING]);
      },
      T
    );

  test(
    "one is left open when a key from before its Enter reached it",
    async () => {
      const p = await idle();
      p.footers = [...CONFIG];
      const late = Promise.withResolvers<void>();
      p.keysAfter = late.promise;
      const key = p.type(DOWN);
      p.attach(false);
      p.session.send("/config");
      await p.until(() => p.panel, "the command's panel");
      p.attach();
      late.resolve();
      expect(await key).toEqual({ accepted: true });
      await Bun.sleep(2_000);
      expect([p.typed, p.escapes, p.panel, p.activity]).toEqual([DOWN, 0, true, PANEL_WAITING]);
    },
    T
  );

  test(
    "one the user moved in stays theirs when the clock went back after it opened",
    async () => {
      const real = Date.now;
      try {
        const p = await commandPanel();
        // Claude Code's record of the panel is written with the clock as it was
        await Bun.sleep(100);
        Date.now = () => real() - 2_000;
        await p.type(DOWN);
        await Bun.sleep(4_000);
        expect([p.escapes, p.panel, p.activity]).toEqual([0, true, PANEL_WAITING]);
      } finally {
        Date.now = real;
      }
    },
    T
  );

  /** `/config` is typed, and a picker opens while its Enter is on the way: that one is refused. */
  async function pickerMeetsEnter(): Promise<AttachedPane> {
    const p = await idle();
    p.panelGate = "dialog:select";
    p.onCommandTyped = () => {
      p.onCommandTyped = null;
      p.holdSends = true;
    };
    p.session.send("/config");
    await p.until(() => p.release !== null, "the Enter on its way");
    p.viewFollows = false;
    p.frameFollows = false;
    p.panel = true;
    p.holdSends = false;
    p.release?.();
    await p.until(() => anomalies(p).includes("gate_dialog_at_admission:select"), "the refusal");
    return p;
  }

  test(
    "one closed at once, before its Enter was pressed, does not keep the Enter back",
    async () => {
      const p = await pickerMeetsEnter();
      p.panel = false;
      p.viewFollows = true;
      p.frameFollows = true;
      expect([p.entered, p.box]).toEqual([[], "/config"]);
      await p.until(() => p.entered.length > 0, "the Enter");
      expect([p.entered, p.prompts]).toEqual([["/config"], ["/config"]]);
    },
    T
  );

  test(
    "one closed before its Enter was pressed, and the box emptied: the command is not typed again",
    async () => {
      const p = await pickerMeetsEnter();
      p.viewFollows = true;
      p.frameFollows = true;
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      p.panel = false;
      await p.type("\x15");
      expect(p.box).toBe("");
      await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the command");
      expect([p.entered, p.prompts, p.escapes, p.cleared]).toEqual([[], ["/config"], 0, 0]);
    },
    T
  );

  test(
    "one closed before its Enter was pressed, and the command run by the user: it runs once",
    async () => {
      const p = await pickerMeetsEnter();
      p.viewFollows = true;
      p.frameFollows = true;
      await p.until(() => p.activity === PANEL_WAITING, "the wait");
      p.gateReads = false;
      await p.type("\x1b");
      await Bun.sleep(60);
      p.panelGate = "dialog:question";
      await p.type("\r");
      p.gateReads = true;
      expect([p.ran, p.panel]).toEqual([["/config"], true]);
      await Bun.sleep(600);
      await p.type("\x1b");
      await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the command");
      expect([p.ran, p.entered, p.prompts]).toEqual([["/config"], [], ["/config"]]);
    },
    T
  );

  test(
    "a box missing for a moment, in a terminal that cannot be read after it, is no panel to wait for",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.gateReason = "no_input_box";
      };
      p.session.send("/config");
      await endsUnread(p);
      expect(p.entered).toEqual([]);
    },
    T
  );

  test(
    "nor before the text of a prompt",
    async () => {
      const p = await idle();
      p.gateReason = "no_input_box";
      p.session.send("PLUM");
      await endsUnread(p);
      expect([p.box, p.typed]).toEqual(["", ""]);
    },
    T
  );

  test(
    "nor after a command's Enter, when neither the record nor a footer names a panel",
    async () => {
      const p = await idle({ timings: { unprovenRecordWaitMs: 0 } });
      p.panelRecorded = false;
      p.panelGate = "no_input_box";
      p.footers = [""];
      p.session.send("/config");
      await endsUnread(p);
      expect(p.entered).toEqual(["/config"]);
    },
    T
  );

  /** The box is missing, then nothing can be read: claudish's send still ends at its deadline. */
  async function endsUnread(p: AttachedPane): Promise<void> {
    await p.until(() => p.activity === PANEL_WAITING, "the missing box");
    p.gateReason = "terminal_not_ready";
    await Bun.sleep(1_500);
    expect(p.activity).not.toBe(PANEL_WAITING);
    p.spendDeadline();
    await p.until(() => anomalies(p).includes("send_not_accepted"), "its end");
    expect([p.escapes, p.cleared]).toEqual([0, 0]);
  }

  test(
    "a gate reading from before the Enter was refused does not send it again",
    async () => {
      const p = await pickerMeetsEnter();
      p.gateReads = false;
      const sends = p.sends.length;
      await Bun.sleep(600);
      expect(p.sends.length).toBe(sends);
      expect([p.entered, p.panel]).toEqual([[], true]);
    },
    T
  );

  const LOST = {
    "the session record is missing": (p, on) => {
      p.recordGone = on;
    },
    "the gate's reading is old": (p, on) => {
      p.gateReads = !on;
    },
    "the gate cannot read the terminal": (p, on) => {
      p.gateReason = on ? "terminal_not_ready" : null;
    },
  } satisfies Record<string, (p: AttachedPane, on: boolean) => void>;

  for (const [name, unread, why, reason] of [
    [
      "a terminal the gate cannot read",
      (p) => {
        p.gateReason = "terminal_not_ready";
      },
      (p) => p.session.diagnostics().lastSend?.reason,
      "terminal_not_ready",
    ],
    [
      "a question with no session record",
      (p) => {
        p.recordGone = true;
        p.question = true;
      },
      (p) => anomalies(p).find((a) => a.startsWith("gate_dialog")),
      "gate_dialog_at_admission:question",
    ],
  ] satisfies [
    string,
    (p: AttachedPane) => void,
    (p: AttachedPane) => string | null | undefined,
    string,
  ][])
    test(
      `a prompt that met ${name}, and no panel, ends at its deadline`,
      async () => {
        const p = await idle();
        unread(p);
        await Bun.sleep(1_500);
        p.session.send("PLUM");
        await p.until(() => why(p) === reason, "what it waits for", 5_000);
        p.spendDeadline();
        await p.until(() => anomalies(p).includes("send_not_accepted"), "its end");
        expect([p.state, p.box, p.typed, p.cleared, p.escapes]).toEqual([
          "AWAITING_INPUT",
          "",
          "",
          0,
          0,
        ]);
      },
      T
    );

  /** Every activity the row shows in `ms`. */
  async function shown(p: AttachedPane, ms: number): Promise<(string | null)[]> {
    const seen = new Set<string | null>();
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) seen.add(p.activity);
    return [...seen];
  }

  for (const [name, lose] of Object.entries(LOST)) {
    test(
      `the wait for one the user touched goes on while ${name}`,
      async () => {
        const p = await commandPanel();
        await p.type(DOWN);
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        lose(p, true);
        const { deadline } = p;
        expect(await shown(p, 2_500)).toEqual([PANEL_WAITING]);
        expect(p.deadline).toBeGreaterThan(deadline + 2_000);
        expect([p.escapes, p.panel]).toEqual([0, true]);
        lose(p, false);
        p.panel = false;
        await p.until(() => anomalies(p).includes("panel_command"), "the end of the command");
      },
      T
    );

    test(
      `a prompt that waits for one the user opened types nothing while ${name}`,
      async () => {
        const p = await idle();
        p.panel = true;
        p.session.send("PLUM");
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        lose(p, true);
        // one send went before the gate saw the panel, and typed nothing
        expect(p.box).toBe("");
        const before = p.sends.length;
        expect(await shown(p, 2_500)).toEqual([PANEL_WAITING]);
        expect(p.sends.length).toBe(before);
        lose(p, false);
        p.panel = false;
        await p.until(() => p.state === "RUNNING" && p.sends.length > before, "the prompt");
        expect(p.sends.length).toBe(before + 1);
      },
      T
    );

    test(
      `a prompt queued behind one the user opened stays there while ${name}`,
      async () => {
        const p = await idle();
        p.panel = true;
        await p.until(() => p.activity === PANEL, "the panel");
        p.session.send("PLUM");
        await p.until(() => p.activity === PANEL_WAITING, "the wait");
        lose(p, true);
        expect(await shown(p, 2_500)).toEqual([PANEL_WAITING]);
        expect(p.sends).toEqual([]);
        lose(p, false);
        p.panel = false;
        await p.until(() => p.prompts.length > 0, "the prompt");
        expect(p.prompts).toEqual(["PLUM"]);
      },
      T
    );
  }
});

describe("the Enter of a command of claudish's", () => {
  const CLEAR = "\x15";
  type Opens = "panel" | "dialog";

  /** `/config` is typed, and something covered the box before its Enter. */
  async function covered(what: Opens): Promise<AttachedPane> {
    const p = await idle();
    p.onCommandTyped = () => {
      p.onCommandTyped = null;
      p[what] = true;
    };
    p.session.send("/config");
    await p.until(() => p[what], "the cover");
    await Bun.sleep(600);
    return p;
  }

  /** The user closes it and types before the gate reads the pane again. */
  async function closesAndTypes(
    p: AttachedPane,
    what: Opens,
    keys: readonly string[]
  ): Promise<void> {
    p.gateReads = false;
    p[what] = false;
    for (const key of keys) {
      await p.type(key);
      await Bun.sleep(60);
    }
    p.gateReads = true;
  }

  const NOT_CONFIRMED =
    "/config was not confirmed as run: the user pressed keys in the pane after it was typed, so they may have run it themselves";

  /** The command was typed once and gets no Enter; at its end the caller hears what is not known. */
  async function givenUp(p: AttachedPane): Promise<void> {
    await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the command");
    await Bun.sleep(1_000);
    expect([p.entered, p.prompts]).toEqual([[], ["/config"]]);
    p.spendDeadline();
    await p.until(() => p.state === "AWAITING_INPUT", "the next prompt's turn");
    expect([p.entered, p.prompts]).toEqual([[], ["/config"]]);
    expect(p.session.snapshot().detail).toBe(NOT_CONFIRMED);
  }

  /** The user closes the panel over `/config` and presses Enter on it before the gate looks again. */
  async function userRuns(p: AttachedPane): Promise<void> {
    p.gateReads = false;
    await p.type("\x1b");
    await Bun.sleep(60);
    await p.type("\r");
    p.gateReads = true;
    expect([p.ran, p.panel]).toEqual([["/config"], true]);
    await Bun.sleep(600);
  }

  test(
    "is not pressed for a command the user ran themselves, nor is it typed again",
    async () => {
      const p = await covered("panel");
      await userRuns(p);
      await p.type("\x1b");
      await givenUp(p);
      expect(p.ran).toEqual(["/config"]);
    },
    T
  );

  test(
    "a command the user ran before their pane went is not typed again behind its panel",
    async () => {
      const p = await covered("panel");
      await userRuns(p);
      p.attach(false);
      await givenUp(p);
      expect([p.ran, p.escapes, p.cleared]).toEqual([["/config"], 0, 0]);
    },
    T
  );

  test(
    "a first command the user ran themselves fails as not confirmed",
    async () => {
      const p = pane({ shape: "interactive", prompt: "/config" });
      p.attach();
      p.onCommandTyped = () => {
        p.panel = true;
      };
      p.boot();
      await p.until(() => p.panel, "the cover");
      await Bun.sleep(600);
      await userRuns(p);
      await p.type("\x1b");
      await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the command");
      p.spendDeadline();
      await p.until(() => p.state === "FAILED", "the failure");
      expect(p.prompts).toEqual(["/config"]);
      expect(p.session.snapshot().detail).toStartWith(NOT_CONFIRMED);
    },
    T
  );

  test(
    "a command drawn otherwise that the user ran themselves is not typed again",
    async () => {
      const p = await idle();
      p.drawsInstead = "/config ??";
      p.session.send("/config \u{1F468}");
      await p.until(() => p.box !== "", "the text");
      await Bun.sleep(3_000);
      await p.type("\r");
      await p.until(() => p.panel, "the user's panel");
      await Bun.sleep(600);
      await p.type("\x1b");
      await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the command");
      expect([p.ran, p.entered, p.prompts.length]).toEqual([["/config ??"], [], 1]);
    },
    T
  );

  for (const what of ["panel", "dialog"] as const)
    for (const [name, keys, box] of [
      ["text of theirs behind it", [" mine"], "/config mine"],
      ["a draft in its place", [`${CLEAR}my words`], "my words"],
    ] as const)
      test(
        `does not go after a ${what} with ${name}, and the command is given up once the box is empty`,
        async () => {
          const p = await covered(what);
          await closesAndTypes(p, what, keys);
          await p.until(() => p.activity === WAITING, "the wait");
          const { deadline } = p;
          await Bun.sleep(2_000);
          expect([p.entered, p.box, p.cleared, p.escapes]).toEqual([[], box, 0, 0]);
          expect(p.activity).toBe(WAITING);
          await p.type(CLEAR);
          await p.until(() => leftBox(p) || p.prompts.length > 1, "the end of the wait");
          // the wait cost the command none of its time
          expect(p.deadline).toBeGreaterThan(deadline + 2_000);
          await givenUp(p);
          expect(p.cleared).toBe(0);
        },
        T
      );

  test(
    "goes after a panel the user closed, once their Escape is known to have changed nothing",
    async () => {
      const p = await covered("panel");
      const at = Date.now();
      await p.type("\x1b");
      await p.until(() => p.entered.length > 0, "the Enter");
      expect(Date.now() - at).toBeGreaterThanOrEqual(1_500);
      expect([p.entered, p.prompts]).toEqual([["/config"], ["/config"]]);
    },
    T
  );

  const MENU = ["  ❯ /config   settings", "    /context  context use"];

  /** The user's Escape closes the panel over `/config`, and `menu` is over the command again. */
  async function menuBack(menu: string[], ...keys: string[]): Promise<AttachedPane> {
    const p = await covered("panel");
    p.menu = menu;
    p.gateReads = false;
    for (const key of ["\x1b", ...keys]) {
      await p.type(key);
      await Bun.sleep(60);
    }
    p.gateReads = true;
    return p;
  }

  for (const [name, menu, keys] of [
    ["the menu was moved to another command", MENU, ["\x1b[B"]],
    ["the menu shows no highlighted command", ["    /config   settings"], []],
  ] as const)
    test(
      `does not go after ${name}, and the command is given up once the box is empty`,
      async () => {
        const p = await menuBack([...menu], ...keys);
        await p.until(() => p.activity === WAITING || p.entered.length > 0, "the wait");
        await Bun.sleep(2_000);
        expect([p.entered, p.box, p.cleared, p.escapes]).toEqual([[], "/config", 0, 0]);
        expect(p.activity).toBe(WAITING);
        await p.type(CLEAR);
        await givenUp(p);
        expect([p.cleared, p.escapes]).toEqual([0, 0]);
      },
      T
    );

  for (const [name, menu] of [
    ["still on the command's own name", MENU],
    ["closed", []],
  ] as const)
    test(
      `goes after a key of the user's with the menu ${name}`,
      async () => {
        const p = await menuBack([...menu]);
        await p.until(() => p.entered.length > 0, "the Enter");
        expect([p.entered, p.prompts, p.escapes]).toEqual([["/config"], ["/config"], 0]);
      },
      T
    );

  test(
    "is not pressed for a box that emptied without a key of the user's, nor the line typed again",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.box = "";
      };
      p.session.send("/config");
      const left = () => p.session.snapshot().anomalies.includes("gate_command_left_box");
      await p.until(left, "the empty box");
      await Bun.sleep(1_000);
      expect([p.entered, p.prompts, p.sends.length]).toEqual([[], ["/config"], 1]);
    },
    T
  );

  test(
    "waits for a box that cannot be read, and goes once it shows the command",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.boxHidden = true;
      };
      p.session.send("/config");
      await p.until(() => p.box === "/config", "the text");
      await Bun.sleep(2_500);
      expect([p.entered, p.box, p.activity]).toEqual([[], "/config", null]);
      p.boxHidden = false;
      await p.until(() => p.entered.length > 0, "the Enter");
      expect([p.entered, p.prompts]).toEqual([["/config"], ["/config"]]);
    },
    T
  );

  test(
    "does not submit what the user typed before their pane went",
    async () => {
      const p = await covered("panel");
      await closesAndTypes(p, "panel", [" mine"]);
      p.attach(false);
      await p.until(() => p.entered.length > 0, "the command");
      expect(p.entered).toEqual(["/config"]);
    },
    T
  );

  test(
    "goes when the user's keys only wait behind it",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        void p.type("next");
      };
      p.session.send("/config");
      await p.until(() => p.entered.length > 0, "the Enter");
      expect(p.entered).toEqual(["/config"]);
    },
    T
  );

  test(
    "does not go once a key of the user's was written with no answer, whatever the box shows",
    async () => {
      const p = await covered("panel");
      p.losesKeys = true;
      expect(await p.type(" mine")).toEqual({ accepted: false, reason: "lost" });
      p.panel = false;
      await p.until(() => p.activity === WAITING, "the wait");
      await Bun.sleep(1_200);
      // the key lands now, and no frame shows it yet
      p.frameFollows = false;
      p.box = "/config mine";
      await Bun.sleep(1_500);
      expect([p.entered, p.box, p.cleared]).toEqual([[], "/config mine", 0]);
      p.frameFollows = true;
      p.losesKeys = false;
      await p.type(CLEAR);
      await givenUp(p);
    },
    T
  );

  test(
    "does not go on a screen from before the user's last key while nothing newer comes",
    async () => {
      const p = await covered("panel");
      p.panel = false;
      p.tick();
      p.frameFollows = p.gateReads = false;
      await p.type(" mine");
      await Bun.sleep(2_500);
      expect([p.entered, p.box]).toEqual([[], "/config mine"]);
    },
    T
  );

  test(
    "goes for a command that itself holds the words of a placeholder",
    async () => {
      for (const words of ["[Image #1]", "[Pasted text #1]"]) {
        const p = await idle();
        p.session.send(`/review ${words}`);
        await p.until(() => p.entered.length > 0, "the Enter");
        expect(p.entered).toEqual([`/review ${words}`]);
      }
    },
    T
  );

  const notAccepted = (p: AttachedPane) =>
    p.session.snapshot().anomalies.includes("send_not_accepted");

  test(
    "is given up at the end of its time in a box that cannot be read and no key of the user's went to",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.boxHidden = true;
      };
      p.session.send("/config");
      await p.until(() => p.box === "/config", "the text");
      await Bun.sleep(2_500);
      expect(p.activity).toBeNull();
      p.spendDeadline();
      await p.until(() => notAccepted(p), "the end of the command");
      expect([p.entered, p.box, p.cleared]).toEqual([[], "/config", 0]);
    },
    T
  );

  test(
    "text of claudish's own that is drawn otherwise is no draft of the user's: each send ends",
    async () => {
      const p = await idle();
      p.drawsInstead = "/status family ??";
      p.session.send("/status family \u{1F468}");
      await p.until(() => p.box !== "", "the text");
      await Bun.sleep(3_000);
      expect(p.activity).not.toBe(WAITING);
      p.spendDeadline();
      await p.until(() => notAccepted(p), "the end of the command");
      expect([p.entered, p.box, p.cleared]).toEqual([[], "/status family ??", 0]);
      expect(p.activity).toBe(LEFT_BEHIND);
      p.session.send("PLUM");
      await p.until(() => p.state !== "AWAITING_INPUT", "the next send");
      await Bun.sleep(1_000);
      p.spendDeadline();
      await p.until(() => p.state === "AWAITING_INPUT", "its end");
      expect(p.box).toBe("/status family ??");
      // a key of the user's makes the box theirs again
      await p.type("x");
      p.session.send("PLUM");
      await p.until(() => p.activity === WAITING, "the wait");
    },
    T
  );

  for (const [name, leave] of [
    [
      "is drawn otherwise",
      async (p) => {
        p.drawsInstead = "/status family ??";
        p.session.send("/status family \u{1F468}");
        await p.until(() => p.box !== "", "the text");
        await Bun.sleep(3_000);
      },
    ],
    [
      "could not be read until its time was over",
      async (p) => {
        p.onCommandTyped = () => {
          p.boxHidden = true;
        };
        p.session.send("/config");
        await p.until(() => p.box === "/config", "the text");
        await Bun.sleep(2_500);
      },
    ],
  ] satisfies [string, (p: AttachedPane) => Promise<void>][])
    test(
      `/exit waits until a command of claudish's own that ${name} has left the box`,
      async () => {
        const p = await idle();
        await leave(p);
        p.spendDeadline();
        await p.until(() => notAccepted(p), "the end of the command");
        p.boxHidden = false;
        p.session.send("/exit");
        await Bun.sleep(2_000);
        expect(p.prompts).not.toContain("/exit");
        expect(p.activity).toBe(LEFT_BEHIND);
        p.drawsInstead = null;
        await p.type(CLEAR);
        await p.until(() => p.prompts.includes("/exit"), "the exit");
        expect([p.prompts.length, p.cleared]).toEqual([2, 0]);
      },
      T
    );

  test(
    "/exit already on its way waits too, when a command of claudish's own is drawn late",
    async () => {
      const p = await idle();
      p.drawsInstead = "/status family ??";
      p.session.send("/status family \u{1F468}");
      await p.until(() => p.box !== "", "the text");
      p.box = "";
      p.spendDeadline();
      await p.until(() => notAccepted(p), "the end of the command");
      await Bun.sleep(500);
      p.session.send("/exit");
      await Bun.sleep(500);
      p.box = "/status family ??";
      await Bun.sleep(5_000);
      expect(p.prompts).not.toContain("/exit");
      expect(p.activity).toBe(LEFT_BEHIND);
      p.drawsInstead = null;
      await p.type(CLEAR);
      await p.until(() => p.prompts.includes("/exit"), "the exit");
      expect(p.cleared).toBe(0);
    },
    T
  );

  const exits = (p: AttachedPane) => p.prompts.filter((t) => t === "/exit").length;

  test(
    "/exit is sent once over claudish's own text in a session nobody sees",
    async () => {
      const p = pane({ shape: "interactive" });
      p.boot();
      await p.until(() => p.state === "AWAITING_INPUT", "the boot");
      // a dialog opens over the typed command, so its Enter is never pressed
      p.onCommandTyped = () => {
        p.unnamed = true;
      };
      p.session.send("/config");
      await p.until(() => p.box === "/config", "the text");
      await Bun.sleep(1_000);
      p.spendDeadline();
      await p.until(() => notAccepted(p), "the end of the command");
      p.unnamed = false;
      p.tick();
      expect([p.entered, p.box]).toEqual([[], "/config"]);
      p.session.send("/exit");
      await p.until(() => exits(p) > 0, "the exit");
      await Bun.sleep(1_000);
      expect([exits(p), p.box, p.cleared]).toEqual([1, "/config", 0]);
    },
    T
  );

  test(
    "/exit that waits for claudish's own text to leave the box is sent once the viewer is gone",
    async () => {
      const p = await idle();
      p.onCommandTyped = () => {
        p.boxHidden = true;
      };
      p.session.send("/config");
      await p.until(() => p.box === "/config", "the text");
      await Bun.sleep(2_500);
      p.spendDeadline();
      await p.until(() => notAccepted(p), "the end of the command");
      p.boxHidden = false;
      p.session.send("/exit");
      await Bun.sleep(1_000);
      expect([exits(p), p.activity]).toEqual([0, LEFT_BEHIND]);
      p.attach(false);
      await p.until(() => exits(p) > 0, "the exit");
      await Bun.sleep(1_000);
      expect([exits(p), p.box, p.cleared]).toEqual([1, "/config", 0]);
    },
    T
  );

  test(
    "is given up quickly by magmux when something covers the box, so that the box is read again",
    async () => {
      const p = await idle();
      p.session.send("/config");
      await p.until(() => p.entered.length > 0, "the Enter");
      const enter = p.sends.find((m) => ((m.keys as string[]) ?? []).includes("enter"));
      expect(enter?.readyTimeoutMs).toBe(250);
    },
    T
  );
});

describe("a conversation left for another", () => {
  const LEFT = { reason: "conversation_left" };

  test(
    "ends the session with the answer so far; nothing said there is read",
    async () => {
      const p = await answering();
      await p.until(() => p.session.turnAnswer(1) === "PEAR", "the answer so far");
      await Bun.sleep(400);
      p.record(crypto.randomUUID());
      await finished(p);
      expect(p.session.snapshot()).toMatchObject(LEFT);
      expect(p.recorded.at(-1)?.answer).toBe("PEAR");
    },
    T
  );

  test(
    "is EMPTY with no answer, and is seen also after the pane went",
    async () => {
      const p = await idle();
      await Bun.sleep(400);
      p.attach(false);
      p.record(crypto.randomUUID());
      await p.until(() => p.state === "EMPTY", "the end");
      expect(p.session.snapshot()).toMatchObject(LEFT);
    },
    T
  );

  test(
    "a session no pane ever showed runs on",
    async () => {
      const p = pane({ shape: "interactive" });
      p.boot();
      await p.until(() => p.state === "AWAITING_INPUT", "the boot");
      await Bun.sleep(400);
      p.record(crypto.randomUUID());
      await Bun.sleep(1_500);
      expect(p.state).toBe("AWAITING_INPUT");
    },
    T
  );
});
