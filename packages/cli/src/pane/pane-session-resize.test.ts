import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PaneSessionImpl, type PaneSessionOptions } from "./pane-session.js";
import {
  AUTO_ANSWER_LIMIT,
  FakeClient,
  REPLY_TIMEOUT,
  type RecordedRequest,
  SENDS_PER_LOST_SIZE,
  expectDeliveryUnavailable,
  okReply,
  settle,
  sizesOf,
  within,
} from "./test-helpers/fake-resize-client.js";

const fixtures: Array<{ session: PaneSessionImpl; root: string; clients: FakeClient[] }> = [];

function fixture() {
  const root = mkdtempSync("/tmp/prsz-");
  const configDir = join(root, "config");
  const ctlDir = join(root, "launch-ctl000");
  const turnDir = join(root, "launch-turn00");
  for (const dir of [configDir, ctlDir, turnDir]) mkdirSync(dir);
  const opts: PaneSessionOptions = {
    kind: "s",
    label: "resize-test",
    callerFlags: [],
    spawnModel: "resize-test",
    cwd: root,
    sessionUuid: crypto.randomUUID(),
    transcriptPath: join(root, "transcript.jsonl"),
    slotEnv: {},
    shape: "interactive",
    readAvailable: true,
    parentEnv: { HOME: root, CLAUDE_CONFIG_DIR: configDir },
    decide: () => "continue",
    onBlocked: () => "wait",
  };
  // Do not start(): magmux stays null, so onDisconnected cannot dial a socket.
  const session = new PaneSessionImpl(opts, {
    paneId: "resize-test",
    sockPath: join(root, "absent.sock"),
    root,
    ctlDir,
    turnDir,
  });
  const f = { session, root, clients: [] as FakeClient[] };
  fixtures.push(f);
  return {
    session,
    async attach(reconnect = false) {
      const client = new FakeClient();
      f.clients.push(client);
      await (session as any).attach(client, reconnect);
      return client;
    },
  };
}

function resizeRequest(client: FakeClient): RecordedRequest {
  const request = client.resizeRequests()[0];
  if (!request) throw new Error("resize() did not send a resize request");
  return request;
}

afterEach(async () => {
  for (const { session, root, clients } of fixtures.splice(0)) {
    try {
      for (const client of clients) client.close();
      // start() was never called: there is no process/group/watcher to reap.
      // Keep shutdown's terminal transition, without its unrelated `ps` subprocess.
      (session as any).reapPromise = Promise.resolve();
      await session.shutdownReap("resize test cleanup");
      expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 5000);

describe("pane resize review regressions", () => {
  test("M1: reconnect applies a pending size queued during the previous screen wait", async () => {
    const { session, attach } = fixture();
    const first = await attach();
    const resized = session.resize(100, 40);
    resizeRequest(first).reply({
      ok: true,
      result: { cols: 100, rows: 40, changed: true, manual: true },
    });
    // Confirm the reply was consumed, with no frame to end the 1 s screen wait.
    expect(await within(() => (session as any).appliedSize?.cols === 100, 200)).toBe(true);
    expect((session as any).resizeDraining).toBe(true);
    expect(session.capture()).toMatchObject({ cols: 160 });
    first.emit("disconnected");
    expect(await session.resize(120, 45)).toMatchObject({ cols: 120, rows: 45, pending: true });
    const second = await attach(true);
    expect((session as any).resizeDraining).toBe(true);
    const received = await within(
      () =>
        second.requests.some(
          (r) => r.msg.type === "resize" && r.msg.cols === 120 && r.msg.rows === 45
        ),
      3000
    );
    await resized;
    expect(received, "fresh client must receive the pending 120x45 resize within 3 s").toBe(true);
  }, 5000);

  test("M2a: quiet window includes a redraw frame received before the resize reply", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const resized = session.resize(100, 40);
    client.emit("frame", {
      type: "frame",
      pane: 0,
      key: true,
      cols: 100,
      rows: 40,
      lines: [{ y: 0, t: "resize redraw" }],
    });
    const frameChangedAt = (session as any).screen.changedAt as number;
    expect(frameChangedAt).toBeGreaterThan(0);
    expect(session.capture()).toMatchObject({ cols: 100, rows: 40 });
    expect((session as any).inResizeQuiet(frameChangedAt)).toBe(true);
    await Bun.sleep(300);
    resizeRequest(client).reply({
      ok: true,
      result: { cols: 100, rows: 40, changed: true, manual: true },
    });
    await resized;
    expect(
      (session as any).inResizeQuiet(frameChangedAt),
      "pre-reply redraw must remain inside the quiet window"
    ).toBe(true);
  }, 5000);

  test("M2b: a timed-out resize retains its quiet window", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const call = settle(session.resize(100, 40));
    resizeRequest(client).reply(REPLY_TIMEOUT);
    expect(await within(call.done, 1000), "the call must settle after the first timeout").toBe(
      true
    );
    expectDeliveryUnavailable(call.result());
    expect(
      (session as any).inResizeQuiet(Date.now()),
      "a timeout may follow an applied resize and must retain the quiet window"
    ).toBe(true);
  }, 5000);
});

describe("a resize whose reply timed out", () => {
  test("the caller gets delivery_unavailable after the first timeout, before the second request is answered", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const call = settle(session.resize(100, 40));
    resizeRequest(client).reply(REPLY_TIMEOUT);
    expect(
      await within(() => client.resizeRequestsFor(100, 40).length >= 2, 1000),
      "a second 100x40 request must follow the timed-out one"
    ).toBe(true);
    // the test has not answered the second request, so a settled call did not wait for it
    expect(
      await within(call.done, 1000),
      "the call must settle while the second request is unanswered"
    ).toBe(true);
    expect(client.resizeRequests()[1].answered).toBe(false);
    expectDeliveryUnavailable(call.result());
    expect(sizesOf(client)).toEqual([
      [100, 40],
      [100, 40],
    ]);
  }, 5000);

  test("the worker sends the size again with no new resize call, and an ok reply to it sets the applied size", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const call = settle(session.resize(100, 40));
    resizeRequest(client).reply(REPLY_TIMEOUT);
    const resent = await within(() => client.resizeRequestsFor(100, 40).length >= 2, 1000);
    expect(sizesOf(client), "a second 100x40 request must follow the timed-out one").toEqual([
      [100, 40],
      [100, 40],
    ]);
    expect(resent).toBe(true);
    expect((session as any).appliedSize).toBeNull();
    client.resizeRequests()[1].reply(okReply(100, 40));
    expect(await within(() => (session as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect((session as any).appliedSize).toEqual({ cols: 100, rows: 40 });
    expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    // no third request follows the answered resend
    await Bun.sleep(200);
    expect(client.resizeRequests()).toHaveLength(2);
    expect((session as any).resizeDraining).toBe(false);
    expect(call.done()).toBe(true);
  }, 5000);

  test("a size stored while disconnected is sent again after its send on the new connection times out", async () => {
    const { session, attach } = fixture();
    const first = await attach();
    first.emit("disconnected");
    expect(await session.resize(120, 45)).toMatchObject({ cols: 120, rows: 45, pending: true });
    const second = await attach(true);
    expect(
      await within(() => second.resizeRequestsFor(120, 45).length >= 1, 3000),
      "the new connection must receive the stored 120x45"
    ).toBe(true);
    second.resizeRequests()[0].reply(REPLY_TIMEOUT);
    const resent = await within(() => second.resizeRequestsFor(120, 45).length >= 2, 1000);
    expect(sizesOf(second), "a second 120x45 request must follow the timed-out one").toEqual([
      [120, 45],
      [120, 45],
    ]);
    expect(resent).toBe(true);
    expect(first.resizeRequests()).toHaveLength(0);
    second.resizeRequests()[1].reply(okReply(120, 45));
    expect(await within(() => (session as any).appliedSize?.cols === 120, 500)).toBe(true);
  }, 8000);

  test("with every reply timing out, exactly two requests are sent for one size on one connection", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    client.resizeAnswer = REPLY_TIMEOUT;
    const call = settle(session.resize(100, 40));
    expect(await within(call.done, 1000), "the resize call must settle").toBe(true);
    expectDeliveryUnavailable(call.result());
    expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    // nothing further goes out once the one resend is spent
    await Bun.sleep(200);
    expect(sizesOf(client)).toEqual([
      [100, 40],
      [100, 40],
    ]);
    expect(client.resizeRequests()).toHaveLength(SENDS_PER_LOST_SIZE);
    expect(client.resizeRequests().every((r) => r.answered)).toBe(true);
    expect((session as any).resizeDraining).toBe(false);
    expect((session as any).resizeOwed()).toBe(false);
    // Guards the test data only: the fake answered every request by itself, so the count
    // above is where the worker stopped and not where the fake stopped answering.
    expect(SENDS_PER_LOST_SIZE).toBeLessThan(AUTO_ANSWER_LIMIT);
  }, 5000);

  test("after an ok reply, a new size whose reply times out is sent again", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const first = settle(session.resize(100, 40));
    resizeRequest(client).reply(REPLY_TIMEOUT);
    expect(await within(() => client.resizeRequestsFor(100, 40).length >= 2, 1000)).toBe(true);
    client.resizeRequests()[1].reply(okReply(100, 40));
    expect(await within(() => (session as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect(await within(first.done, 500)).toBe(true);
    expectDeliveryUnavailable(first.result());

    const second = settle(session.resize(120, 45));
    expect(await within(() => client.resizeRequestsFor(120, 45).length >= 1, 1000)).toBe(true);
    client.resizeRequestsFor(120, 45)[0].reply(REPLY_TIMEOUT);
    expect(await within(second.done, 1000)).toBe(true);
    expectDeliveryUnavailable(second.result());
    const resent = await within(() => client.resizeRequestsFor(120, 45).length >= 2, 1000);
    expect(sizesOf(client), "the timed-out 120x45 must be sent once more").toEqual([
      [100, 40],
      [100, 40],
      [120, 45],
      [120, 45],
    ]);
    expect(resent).toBe(true);
    client.resizeRequestsFor(120, 45)[1].reply(okReply(120, 45));
    expect(await within(() => (session as any).appliedSize?.cols === 120, 500)).toBe(true);
    expect((session as any).appliedSize).toEqual({ cols: 120, rows: 45 });
  }, 8000);

  test("on a new connection, a size whose reply times out is sent again after the previous connection spent its resend", async () => {
    const { session, attach } = fixture();
    const first = await attach();
    first.resizeAnswer = REPLY_TIMEOUT;
    const lost = settle(session.resize(100, 40));
    expect(await within(lost.done, 1000)).toBe(true);
    expectDeliveryUnavailable(lost.result());
    expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    expect(first.resizeRequestsFor(100, 40)).toHaveLength(SENDS_PER_LOST_SIZE);

    first.emit("disconnected");
    const second = await attach(true);
    expect(
      await within(() => second.resizeRequestsFor(100, 40).length >= 1, 3000),
      "the new connection must receive the 100x40 the previous one never confirmed"
    ).toBe(true);
    second.resizeRequests()[0].reply(REPLY_TIMEOUT);
    const resent = await within(() => second.resizeRequestsFor(100, 40).length >= 2, 1000);
    expect(
      sizesOf(second),
      "the timed-out 100x40 must be sent once more on this connection"
    ).toEqual([
      [100, 40],
      [100, 40],
    ]);
    expect(resent).toBe(true);
    expect(first.resizeRequests()).toHaveLength(SENDS_PER_LOST_SIZE);
    second.resizeRequests()[1].reply(okReply(100, 40));
    expect(await within(() => (session as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect((session as any).appliedSize).toEqual({ cols: 100, rows: 40 });
  }, 10000);

  test("an equal resize call after the timeout sends a request", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    client.resizeAnswer = REPLY_TIMEOUT;
    const lost = settle(session.resize(100, 40));
    expect(await within(lost.done, 1000)).toBe(true);
    expectDeliveryUnavailable(lost.result());
    expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    const sentBefore = client.resizeRequests().length;
    expect(sentBefore).toBe(SENDS_PER_LOST_SIZE);
    client.resizeAnswer = null;
    const again = settle(session.resize(100, 40));
    expect(
      await within(() => client.resizeRequests().length > sentBefore, 500),
      "the equal call must reach magmux"
    ).toBe(true);
    expect(client.resizeRequests()).toHaveLength(sentBefore + 1);
    const request = client.resizeRequests()[sentBefore];
    expect(request.msg).toMatchObject({ type: "resize", cols: 100, rows: 40 });
    request.reply(okReply(100, 40));
    expect(await within(again.done, 500)).toBe(true);
    expect(again.result()).toMatchObject({ ok: true, value: { cols: 100, rows: 40 } });
  }, 5000);
});

describe("a resize magmux refused", () => {
  test("the worker does not send the refused size again", async () => {
    const { session, attach } = fixture();
    const client = await attach();
    const appliedBefore = { ...(session as any).appliedSize };
    const call = settle(session.resize(100, 40));
    resizeRequest(client).reply({ ok: false, code: "resize_failed", error: "fake refusal" });
    expect(await within(call.done, 500)).toBe(true);
    expectDeliveryUnavailable(call.result());
    expect(await within(() => !(session as any).resizeDraining, 500)).toBe(true);
    expect((session as any).resizeOwed()).toBe(false);
    expect((session as any).appliedSize).toEqual(appliedBefore);
    await Bun.sleep(200);
    expect(client.resizeRequests()).toHaveLength(1);
    expect((session as any).resizeDraining).toBe(false);
  }, 5000);
});
