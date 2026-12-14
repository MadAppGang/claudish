import { expect } from "bun:test";
import { ContractErrorException } from "../contract.js";
import type { MagmuxReply } from "../magmux-client.js";
import { MIN_MAGMUX_VERSION } from "../pane-launch.js";
import type { PaneResizeOutcome } from "../pane-session.js";

export type FakeRequest = Record<string, unknown>;
export type RecordedRequest = {
  msg: FakeRequest;
  timeoutMs?: number;
  /** true once this request got its reply, from the test or from the fake itself */
  answered: boolean;
  reply: (reply: MagmuxReply) => void;
};

/** How many resize requests `resizeAnswer` answers by itself; later ones stay unanswered. */
export const AUTO_ANSWER_LIMIT = 20;

/** Only the attach/resize client surface; no transport, process or module mocks. */
export class FakeClient {
  isClosed = false;
  readonly requests: RecordedRequest[] = [];
  /**
   * When set, every resize request gets this reply without the test answering it, up to
   * AUTO_ANSWER_LIMIT requests, so a worker that resends without end stalls and does not spin.
   */
  resizeAnswer: MagmuxReply | null = null;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly pending = new Set<(reply: MagmuxReply) => void>();

  on(event: string, cb: (event: unknown) => void): void {
    const callbacks = this.listeners.get(event) ?? [];
    callbacks.push(cb);
    this.listeners.set(event, callbacks);
  }

  emit(event: string, value: unknown = {}): void {
    if (event === "disconnected") this.isClosed = true;
    for (const cb of this.listeners.get(event) ?? []) cb(value);
  }

  request(msg: FakeRequest, timeoutMs?: number): Promise<MagmuxReply> {
    return new Promise((resolve) => {
      const record: RecordedRequest = { msg, timeoutMs, answered: false, reply: () => {} };
      const reply = (r: MagmuxReply) => {
        this.pending.delete(reply);
        record.answered = true;
        resolve(r);
      };
      record.reply = reply;
      this.requests.push(record);
      if (this.isClosed) {
        reply({ ok: false, code: "client_closed", error: "fake closed" });
      } else if (msg.type === "capabilities") {
        reply({
          ok: true,
          result: { protocol: 1, version: MIN_MAGMUX_VERSION, verbs: ["watch", "list", "resize"] },
        });
      } else if (msg.type === "watch" || msg.type === "list") {
        reply({ ok: true, result: { panes: [] } });
      } else if (msg.type === "resize") {
        this.pending.add(reply);
        if (this.resizeAnswer && this.resizeRequests().length <= AUTO_ANSWER_LIMIT)
          reply(this.resizeAnswer);
      } else {
        throw new Error(`unexpected fake request: ${String(msg.type)}`);
      }
    });
  }

  /** Every resize request this client received, oldest first. */
  resizeRequests(): RecordedRequest[] {
    return this.requests.filter((r) => r.msg.type === "resize");
  }

  /** The resize requests for one size. */
  resizeRequestsFor(cols: number, rows: number): RecordedRequest[] {
    return this.resizeRequests().filter((r) => r.msg.cols === cols && r.msg.rows === rows);
  }

  close(): void {
    this.isClosed = true;
    for (const reply of this.pending)
      reply({ ok: false, code: "client_closed", error: "fake closed" });
    this.emit("disconnected");
  }
}

/** Poll `predicate` every 10 ms for at most `ms`; answers its last reading. */
export async function within(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  return predicate();
}

export const REPLY_TIMEOUT: MagmuxReply = {
  ok: false,
  code: "client_timeout",
  error: "fake reply timeout",
};

/** The requests one size costs on one connection when no reply arrives: the send and one resend. */
export const SENDS_PER_LOST_SIZE = 1 + 1;

/** The size of every resize request a client received, oldest first. */
export const sizesOf = (client: FakeClient) =>
  client.resizeRequests().map((r) => [r.msg.cols, r.msg.rows]);

/** The ok reply of a magmux that already had the pane at this size. */
export const okReply = (cols: number, rows: number): MagmuxReply => ({
  ok: true,
  result: { cols, rows, changed: false, manual: true },
});

export type Settled = { ok: true; value: PaneResizeOutcome } | { ok: false; error: unknown };

/** A resize call's outcome as a value, so an expected rejection never escapes a test. */
export function settle(call: Promise<PaneResizeOutcome>): {
  done: () => boolean;
  result: () => Settled;
} {
  let result: Settled | null = null;
  call.then(
    (value) => {
      result = { ok: true, value };
    },
    (error) => {
      result = { ok: false, error };
    }
  );
  return {
    done: () => result !== null,
    result: () => {
      if (!result) throw new Error("the resize call has not settled");
      return result;
    },
  };
}

export function expectDeliveryUnavailable(outcome: Settled): void {
  if (outcome.ok) throw new Error(`resize answered ${JSON.stringify(outcome.value)}`);
  expect(outcome.error).toBeInstanceOf(ContractErrorException);
  expect((outcome.error as ContractErrorException).code).toBe("delivery_unavailable");
}
