import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ReplayPane, type ReplayPaneOptions } from "./replay-pane.js";
import {
  AUTO_ANSWER_LIMIT,
  FakeClient,
  REPLY_TIMEOUT,
  SENDS_PER_LOST_SIZE,
  expectDeliveryUnavailable,
  okReply,
  settle,
  sizesOf,
  within,
} from "./test-helpers/fake-resize-client.js";

const fixtures: Array<{ pane: ReplayPane; root: string; clients: FakeClient[] }> = [];

function fixture() {
  const root = mkdtempSync("/tmp/rrsz-");
  const configDir = join(root, "config");
  const ctlDir = join(root, "launch-ctl000");
  const turnDir = join(root, "launch-turn00");
  for (const dir of [configDir, ctlDir, turnDir]) mkdirSync(dir);
  const opts: ReplayPaneOptions = {
    claudeSessionId: crypto.randomUUID(),
    forkUuid: crypto.randomUUID(),
    claudeBinary: join(root, "absent-claude"),
    cwd: root,
    projectsRoot: join(configDir, "projects"),
    forkPath: join(configDir, "projects", "fork.jsonl"),
    removeProjectDir: false,
    configDir,
    size: { cols: 160, rows: 50 },
    parentEnv: { HOME: root, CLAUDE_CONFIG_DIR: configDir },
    label: "resize-test",
  };
  // Do not start(): no magmux or watcher exists, so a disconnect cannot dial a socket.
  const pane = new ReplayPane(opts, {
    paneId: "replay-resize-test",
    sockPath: join(root, "absent.sock"),
    root,
    ctlDir,
    turnDir,
  });
  const f = { pane, root, clients: [] as FakeClient[] };
  fixtures.push(f);
  return {
    pane,
    async attach(reconnect = false) {
      const client = new FakeClient();
      f.clients.push(client);
      await (pane as any).attach(client, reconnect);
      return client;
    },
  };
}

afterEach(async () => {
  for (const { pane, root, clients } of fixtures.splice(0)) {
    try {
      // start() was never called: there is nothing to reap. Mark the replay finished
      // without finish(), whose reap inspects the process table.
      (pane as any).isFinal = true;
      for (const client of clients) client.close();
      expect(await within(() => !(pane as any).resizeDraining, 500)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 5000);

describe("a replay resize whose reply timed out", () => {
  test("the caller gets delivery_unavailable after the first timeout, before the second request is answered", async () => {
    const { pane, attach } = fixture();
    const client = await attach();
    const call = settle(pane.resize(100, 40));
    expect(await within(() => client.resizeRequests().length >= 1, 500)).toBe(true);
    client.resizeRequests()[0].reply(REPLY_TIMEOUT);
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
    const { pane, attach } = fixture();
    const client = await attach();
    const call = settle(pane.resize(100, 40));
    expect(await within(() => client.resizeRequests().length >= 1, 500)).toBe(true);
    client.resizeRequests()[0].reply(REPLY_TIMEOUT);
    const resent = await within(() => client.resizeRequestsFor(100, 40).length >= 2, 1000);
    expect(sizesOf(client), "a second 100x40 request must follow the timed-out one").toEqual([
      [100, 40],
      [100, 40],
    ]);
    expect(resent).toBe(true);
    expect((pane as any).appliedSize).toBeNull();
    client.resizeRequests()[1].reply(okReply(100, 40));
    expect(await within(() => (pane as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect((pane as any).appliedSize).toEqual({ cols: 100, rows: 40 });
    expect(await within(() => !(pane as any).resizeDraining, 500)).toBe(true);
    // no third request follows the answered resend
    await Bun.sleep(200);
    expect(client.resizeRequests()).toHaveLength(2);
    expect((pane as any).resizeDraining).toBe(false);
    expect(call.done()).toBe(true);
  }, 5000);

  test("with every reply timing out, exactly two requests are sent for one size on one connection", async () => {
    const { pane, attach } = fixture();
    const client = await attach();
    client.resizeAnswer = REPLY_TIMEOUT;
    const call = settle(pane.resize(100, 40));
    expect(await within(call.done, 1000), "the resize call must settle").toBe(true);
    expectDeliveryUnavailable(call.result());
    expect(await within(() => !(pane as any).resizeDraining, 500)).toBe(true);
    // nothing further goes out once the one resend is spent
    await Bun.sleep(200);
    expect(sizesOf(client)).toEqual([
      [100, 40],
      [100, 40],
    ]);
    expect(client.resizeRequests()).toHaveLength(SENDS_PER_LOST_SIZE);
    expect(client.resizeRequests().every((r) => r.answered)).toBe(true);
    expect((pane as any).resizeDraining).toBe(false);
    expect((pane as any).resizeOwed()).toBe(false);
    // Guards the test data only: the fake answered every request by itself, so the count
    // above is where the worker stopped and not where the fake stopped answering.
    expect(SENDS_PER_LOST_SIZE).toBeLessThan(AUTO_ANSWER_LIMIT);
  }, 5000);

  test("after an ok reply, a new size whose reply times out is sent again", async () => {
    const { pane, attach } = fixture();
    const client = await attach();
    const first = settle(pane.resize(100, 40));
    expect(await within(() => client.resizeRequests().length >= 1, 500)).toBe(true);
    client.resizeRequests()[0].reply(REPLY_TIMEOUT);
    expect(await within(() => client.resizeRequestsFor(100, 40).length >= 2, 1000)).toBe(true);
    client.resizeRequests()[1].reply(okReply(100, 40));
    expect(await within(() => (pane as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect(await within(first.done, 500)).toBe(true);
    expectDeliveryUnavailable(first.result());

    const second = settle(pane.resize(120, 45));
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
    expect(await within(() => (pane as any).appliedSize?.cols === 120, 500)).toBe(true);
    expect((pane as any).appliedSize).toEqual({ cols: 120, rows: 45 });
  }, 8000);

  test("on a new connection, a size whose reply times out is sent again after the previous connection spent its resend", async () => {
    const { pane, attach } = fixture();
    const first = await attach();
    first.resizeAnswer = REPLY_TIMEOUT;
    const lost = settle(pane.resize(100, 40));
    expect(await within(lost.done, 1000)).toBe(true);
    expectDeliveryUnavailable(lost.result());
    expect(await within(() => !(pane as any).resizeDraining, 500)).toBe(true);
    expect(first.resizeRequestsFor(100, 40)).toHaveLength(SENDS_PER_LOST_SIZE);

    // No magmux process exists, so the disconnect starts no redial: the test attaches the next client.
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
    expect(await within(() => (pane as any).appliedSize?.cols === 100, 500)).toBe(true);
    expect((pane as any).appliedSize).toEqual({ cols: 100, rows: 40 });
  }, 10000);
});

describe("a replay resize magmux refused", () => {
  test("the worker does not send the refused size again", async () => {
    const { pane, attach } = fixture();
    const client = await attach();
    const appliedBefore = structuredClone((pane as any).appliedSize);
    const call = settle(pane.resize(100, 40));
    expect(await within(() => client.resizeRequests().length >= 1, 500)).toBe(true);
    client.resizeRequests()[0].reply({ ok: false, code: "resize_failed", error: "fake refusal" });
    expect(await within(call.done, 500)).toBe(true);
    expectDeliveryUnavailable(call.result());
    expect(await within(() => !(pane as any).resizeDraining, 500)).toBe(true);
    expect((pane as any).resizeOwed()).toBe(false);
    expect((pane as any).appliedSize).toEqual(appliedBefore);
    await Bun.sleep(200);
    expect(client.resizeRequests()).toHaveLength(1);
    expect((pane as any).resizeDraining).toBe(false);
  }, 5000);
});
