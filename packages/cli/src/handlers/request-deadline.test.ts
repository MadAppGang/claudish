/**
 * A provider that accepts the call and then sends no answer until claudish's own
 * request deadline ends it.
 *
 * The network works, so the answer names the wait and not the network, and Claude
 * Code is told not to send the same request again. The statuses are read off a real
 * proxy's own URL and the attempts are counted at local servers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { probeLink } from "../providers/probe-live.js";
import {
  type ProxyHandle,
  endpointsConfig,
  envSnapshot,
  postMessage,
  startProxy,
} from "../recovery-contract/fixtures.js";
import { resetRecoveryClock, setRecoveryClock } from "../recovery/clock.js";

/** The lowest deadline there is: `API_TIMEOUT_MS` minus the 30 s margin, never under 15 s. */
const API_TIMEOUT_MS = 40_000;
const DEADLINE_MS = 15_000;
/** The deadline's clock runs this many times faster than real time. */
const CLOCK_SPEED = 5;

function speedUpClock(): void {
  const origin = performance.now();
  setRecoveryClock({
    now: () => origin + (performance.now() - origin) * CLOCK_SPEED,
    setTimeout: (fn, ms) => setTimeout(fn, ms / CLOCK_SPEED),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}

interface Upstream {
  port: number;
  calls: number;
  stop(): void;
}

/** Accepts every connection and never writes a byte; can stop listening after the first. */
function silentServer(options: { closesDoor?: boolean } = {}): Upstream {
  const held = new Set<object>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        held.add(socket);
        upstream.calls++;
        if (options.closesDoor) server.stop(false);
      },
      data() {},
      close(socket) {
        held.delete(socket);
      },
    },
  });
  const upstream: Upstream = { port: server.port, calls: 0, stop: () => server.stop(true) };
  return upstream;
}

function statusServer(status: number, message: string): Upstream {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      upstream.calls++;
      return Response.json({ error: { message } }, { status });
    },
  });
  const upstream: Upstream = {
    port: server.port as number,
    calls: 0,
    stop: () => server.stop(true),
  };
  return upstream;
}

type Answer = Awaited<ReturnType<typeof postMessage>>;

let restoreEnv: () => void;
const proxies: ProxyHandle[] = [];
const upstreams: Upstream[] = [];
let single: Answer;
let singleSilent: Upstream;
let chained: Answer;
let chainServers: Upstream[];
let unreachable: Answer;
let probed: Awaited<ReturnType<typeof probeLink>>;

const errorOf = (answer: Answer) => JSON.parse(answer.body).error;

// The four requests wait out the same deadline side by side, once for the file.
beforeAll(async () => {
  restoreEnv = envSnapshot(["API_TIMEOUT_MS", "CLAUDISH_RECOVERY"]);
  process.env.API_TIMEOUT_MS = String(API_TIMEOUT_MS);
  delete process.env.CLAUDISH_RECOVERY;
  speedUpClock();

  singleSilent = silentServer();
  const closing = silentServer({ closesDoor: true });
  const probeSilent = silentServer();
  chainServers = [
    statusServer(503, "endpoint is unavailable"),
    silentServer(),
    statusServer(200, "never asked"),
  ];
  upstreams.push(singleSilent, closing, probeSilent, ...chainServers);

  const named = (servers: Upstream[], prefix: string) =>
    servers.map(({ port }, i) => ({ name: `${prefix}${i + 1}`, port, model: `m${i + 1}` }));
  // One config for both proxies: the config override belongs to the process.
  const config = endpointsConfig([
    ...named([singleSilent, closing, probeSilent], "ep"),
    ...named(chainServers, "hop"),
  ]);
  const plain = await startProxy(config);
  proxies.push(plain);
  const modelChain = ["hop1@m1", "hop2@m2", "hop3@m3"];
  const chain = await startProxy(config, { model: modelChain[0], modelChain });
  proxies.push(chain);

  [single, unreachable, chained, probed] = await Promise.all([
    postMessage(plain.url, { model: "ep1@m1", stream: true }),
    postMessage(plain.url, { model: "ep2@m2" }),
    postMessage(chain.url, { model: "hop1@m1" }),
    probeLink(
      plain.url,
      { provider: "ep3", modelSpec: "ep3@m3", hasCredentials: true } as Parameters<
        typeof probeLink
      >[1],
      40_000
    ),
  ]);
}, 90_000);

afterAll(async () => {
  resetRecoveryClock();
  for (const proxy of proxies) await proxy.shutdown();
  for (const upstream of upstreams) upstream.stop();
  restoreEnv();
});

describe("a provider that sends no answer before the request deadline", () => {
  test("is answered 504 timeout_error, final for Claude Code, after one attempt", () => {
    expect(single.status).toBe(504);
    expect(single.headers.get("x-should-retry")).toBe("false");
    expect(errorOf(single).type).toBe("timeout_error");
    expect(singleSilent.calls).toBeLessThanOrEqual(2); // the call, and the reachability check
    expect(single.elapsedMs).toBeGreaterThanOrEqual((DEADLINE_MS - 1_000) / CLOCK_SPEED);
    expect(single.elapsedMs).toBeLessThan(DEADLINE_MS / CLOCK_SPEED + 5_000);
  });

  test("names the provider, the seconds waited and the setting that waits longer", () => {
    const { message } = errorOf(single);
    expect(message).toMatch(/ep1/i);
    expect(message).toMatch(/sent no answer within 1[0-5] s\b/);
    expect(message).toContain("API_TIMEOUT_MS=40000");
    expect(message).not.toMatch(/cannot reach|network connection|VPN|DNS/i);
  });

  test("behind an earlier failed hop is returned unchanged and calls no later hop", () => {
    expect(chained.status).toBe(504);
    expect(chained.headers.get("x-should-retry")).toBe("false");
    expect(errorOf(chained).type).toBe("timeout_error");
    expect(errorOf(chained).message).toMatch(/hop2.*sent no answer within \d+ s/i);
    expect(chained.body).not.toContain("endpoint is unavailable");
    expect(chainServers[0]?.calls).toBeGreaterThanOrEqual(1);
    expect(chainServers[2]?.calls).toBe(0);
  });

  test("a provider that no longer accepts a connection keeps the network wording", () => {
    expect(unreachable.status).toBe(424);
    expect(errorOf(unreachable).type).toBe("connection_error");
    expect(errorOf(unreachable).message).toMatch(/Cannot reach/);
    expect(errorOf(unreachable).message).not.toContain("API_TIMEOUT_MS");
  });

  test("the probe reports a timeout with the same message", () => {
    expect(probed.state).toBe("timeout");
    expect(probed.httpStatus).toBe(504);
    expect(probed.errorMessage).toMatch(/sent no answer within 1[0-5] s\b/);
    expect(probed.chainAction).toBe("stop");
    expect(probed.chainReason).toBe("request-deadline");
  });
});
