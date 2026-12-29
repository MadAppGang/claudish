/**
 * A session whose pane the user has in front of him: his keys, his input box, and when a session
 * ends while he may still be typing. The hidden rules hold again as soon as the pane is gone.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { AttachedPane, type AttachedPaneOptions } from "./test-helpers/attached-pane.js";

const T = 30_000;
const WAITING = "waiting: the user has a draft in the box";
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
      expect(p.activity).toBe("panel open in the pane");
      p.panel = false;
      await finished(p);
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
      // the user can type while claudish waits for him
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
    "refused until the first prompt is accepted, and after the end",
    async () => {
      const p = pane({ prompt: "the task" });
      p.attach();
      expect(await p.type("x")).toEqual({ accepted: false, reason: "starting" });
      p.holdSends = true;
      p.boot();
      await p.until(() => p.release !== null, "the first prompt's send");
      expect(await p.type("x")).toEqual({ accepted: false, reason: "starting" });
      p.release?.();
      await p.until(() => p.state === "RUNNING", "the accepted prompt");
      expect(await p.type("x")).toEqual({ accepted: true });
      p.session.cancel();
      expect(await p.type("x")).toEqual({ accepted: false, reason: "ended" });
      expect(p.typed).toBe("x");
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
      // the user answers the dialog himself
      expect(await p.type("2")).toEqual({ accepted: true });
      expect(p.typed).toBe("2");
      expect(p.session.snapshot().paneKeys).toBeNull();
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
