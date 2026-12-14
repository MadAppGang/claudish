/**
 * The peer's wait for the owner's answer to a relayed replay verb. The owner is a raw endpoint
 * that answers a request only when the test says so, and the client's request timer runs on
 * fake timers, so a wait of many seconds costs no real time.
 */
import { afterEach, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { type Server, type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLAY_RESIZE_MAX_MS, RESIZE_REPLY_MS, RESIZE_SCREEN_MS } from "../pane/replay-pane.js";
import { ViewError } from "../pane/view-contract.js";
import { PEER_RESIZE_MS, PeerLink } from "./peer-link.js";
import { ViewClient } from "./view-client.js";

setDefaultTimeout(30_000);

interface HeldRequest {
  op: string;
  args: Record<string, unknown>;
  answer(result: unknown): void;
}

let server: Server | null = null;
let dir: string | null = null;
let client: ViewClient | null = null;
afterEach(() => {
  jest.useRealTimers();
  client?.close();
  client = null;
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

/** An owner endpoint that holds every request until the test answers it. */
async function heldOwner(): Promise<{ link: PeerLink; next: () => Promise<HeldRequest> }> {
  dir = mkdtempSync(join(tmpdir(), "pl-"));
  const path = join(dir, "owner.sock");
  const held: HeldRequest[] = [];
  let wake: (() => void) | null = null;
  server = createServer((sock: Socket) => {
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const m = JSON.parse(buf.slice(0, nl)) as {
          id: number;
          op: string;
          args: Record<string, unknown>;
        };
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        held.push({
          op: m.op,
          args: m.args,
          answer: (result) => sock.write(`${JSON.stringify({ id: m.id, ok: true, result })}\n`),
        });
        wake?.();
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((resolve) => server?.listen(path, resolve));
  client = await ViewClient.connect(path);
  const link = new PeerLink("owner.sock", client, () => {});
  return {
    link,
    // no timer in this wait: the test's timers are fake while a request is held
    next: async () => {
      while (held.length === 0)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      wake = null;
      return held.shift() as HeldRequest;
    },
  };
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function outcomeOf<T>(p: Promise<T>): Promise<Outcome<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function describeOutcome(o: Outcome<unknown>): string {
  if (o.ok) return "answered";
  return o.error instanceof ViewError ? `${o.error.code}: ${o.error.message}` : String(o.error);
}

/**
 * Runs every promise reaction a fired timer queued. A rejection crosses several reactions
 * between the client's timer and the test's own `finally`, and the timers are fake, so the
 * flush is a bounded run of microtask turns, far more than that chain is long.
 */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

const applied = {
  granted: false,
  view: null,
  resize: { session_id: "r1", cols: 100, rows: 30, changed: true, seq: 7 },
};

describe("a peer's replay.resize wait", () => {
  test("a resize the owner answers 16 s after it was sent ends with the applied size: the owner's first reply was lost at 10 s and the caller's own send took 6 s more", async () => {
    const { link, next } = await heldOwner();
    jest.useFakeTimers();
    const call = outcomeOf(link.resize("r1", 100, 30));
    const req = await next();
    expect(req.op).toBe("replay.resize");
    expect(req.args).toEqual({ replay_id: "r1", cols: 100, rows: 30 });
    jest.advanceTimersByTime(16_000);
    req.answer(applied);
    const got = await call;
    expect(describeOutcome(got)).toBe("answered");
    expect(got.ok && got.value).toEqual(applied);
  });

  test("a resize the owner answers at its worker's worst case ends with the applied size", async () => {
    const { link, next } = await heldOwner();
    jest.useFakeTimers();
    const call = outcomeOf(link.resize("r1", 100, 30));
    const req = await next();
    jest.advanceTimersByTime(REPLAY_RESIZE_MAX_MS);
    req.answer(applied);
    const got = await call;
    expect(describeOutcome(got)).toBe("answered");
    expect(got.ok && got.value).toEqual(applied);
  });

  test("an owner that never answers ends the call with server_gone once the wait is over, and not before", async () => {
    const { link, next } = await heldOwner();
    jest.useFakeTimers();
    let settled = false;
    const call = outcomeOf(link.resize("r1", 100, 30)).finally(() => {
      settled = true;
    });
    await next();
    jest.advanceTimersByTime(PEER_RESIZE_MS - 1);
    await settleMicrotasks();
    expect(settled, "the call ended before the wait was over").toBe(false);
    jest.advanceTimersByTime(1);
    const got = await call;
    expect(describeOutcome(got)).toBe(
      `server_gone: no answer to 'replay.resize' in ${PEER_RESIZE_MS} ms`
    );
  });

  test("the wait is above the worker's worst case, itself at least two reply waits and two screen waits", () => {
    // a call that arrives during a send waits for that send and for its own, each a reply wait
    // and at most one screen wait
    expect(REPLAY_RESIZE_MAX_MS).toBeGreaterThanOrEqual(2 * RESIZE_REPLY_MS + 2 * RESIZE_SCREEN_MS);
    expect(PEER_RESIZE_MS).toBeGreaterThan(REPLAY_RESIZE_MAX_MS);
  });
});
