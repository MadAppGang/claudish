import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { CLI, MODEL, cleanEnv, put, temp } from "./test-helpers/claude-behaviour.js";

const slot = { slot: "local-test-slot", model: MODEL, provider: null };
const supplied = randomBytes(32).toString("base64url");
const tokenPattern = /clsh_[A-Za-z0-9_-]{43}/g;
const invalidCases = [
  ["too short", ["invalid", "short"].join("_")],
  ["contains punctuation", ["invalid", randomBytes(24).toString("base64url")].join(".")],
] as const;
const generatedCases = [
  ["unset", undefined],
  ["empty", ""],
] as const;
/** How long `serve` may take to answer or exit. A wait ends as soon as it does. */
const START_MS = 15_000;
/** How long `serve` may take to exit after SIGTERM before it is killed. */
const EXIT_MS = 5_000;
/** Three rounds of starts and stops. */
const SETUP_MS = 3 * (START_MS + EXIT_MS);
const STOP_MS = 2 * EXIT_MS;

let home: string;
let slotsPath: string;
let upstream: ReturnType<typeof Bun.serve>;
let upstreamCalls = 0;
let server: ReturnType<typeof launch>;
let readiness: boolean;
const started = new Map<string | undefined, Awaited<ReturnType<typeof captureStartup>>>();

beforeAll(async () => {
  home = temp();
  slotsPath = join(home, "slots.json");
  put(slotsPath, [slot]);
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      upstreamCalls++;
      return new Response("No upstream request expected", { status: 500 });
    },
  });

  for (const cases of [invalidCases, generatedCases]) {
    await Promise.all(
      cases.map(async ([, value]) => started.set(value, await captureStartup(value)))
    );
  }
  server = launch(supplied);
  readiness = await server.ready();
}, SETUP_MS);

afterAll(async () => {
  try {
    if (server) await server.stop();
  } finally {
    upstream?.stop(true);
    if (home) rmSync(home, { recursive: true, force: true });
  }
}, STOP_MS);

function launch(value: string | undefined) {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port;
  reservation.stop(true);

  const origin = `http://127.0.0.1:${port}`;
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      CLI,
      "serve",
      "--port",
      String(port),
      "--models",
      slotsPath,
    ],
    {
      cwd: home,
      env: {
        ...cleanEnv(home),
        CLAUDISH_TEST_UPSTREAM: upstream.url.origin,
        CLAUDISH_CATALOG_URL: upstream.url.origin + "/queryModels?catalog=slim",
        CLAUDISH_ANTHROPIC_API_BILLING: "1",
        ANTHROPIC_API_KEY: ["not", "an", "anthropic", "key"].join("_"),
        ...(value === undefined ? {} : { CLAUDISH_SERVE_TOKEN: value }),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();

  async function ready() {
    const deadline = performance.now() + START_MS;
    while (child.exitCode === null && performance.now() < deadline) {
      try {
        const response = await fetch(origin + "/health", {
          redirect: "manual",
          signal: AbortSignal.timeout(1_000),
        });
        if (response.status === 200 && (await response.json()).status === "ok") return true;
      } catch {
        // A listener that has not started yet refuses the connection.
      }
      await Promise.race([child.exited, Bun.sleep(10)]);
    }
    return false;
  }

  async function stop() {
    if (child.exitCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_MS);
    try {
      const [out, err, code] = await Promise.all([stdout, stderr, child.exited]);
      return { out, err, code };
    } finally {
      clearTimeout(timer);
    }
  }

  return { origin, ready, stop };
}

async function captureStartup(value: string | undefined) {
  const process = launch(value);
  let listening: boolean;
  let output: Awaited<ReturnType<typeof process.stop>>;
  try {
    listening = await process.ready();
  } finally {
    output = await process.stop();
  }
  return { ...output, listening, origin: process.origin };
}

test.each(invalidCases)(
  "rejects a CLAUDISH_SERVE_TOKEN with %s without printing it",
  (_name, value) => {
    const { listening, code, out, err } = started.get(value)!;
    expect(listening).toBe(false);
    expect(code, out + err).toBe(1);
    expect(err).toContain("CLAUDISH_SERVE_TOKEN");
    expect(err).toMatch(/at least 32|32 or more|32\+|\{32,\}/i);
    expect(err).toMatch(/A-Z.*a-z.*0-9|letters?.*digits?|alphanumeric/);
    expect(err).toMatch(/_|underscore/);
    expect(err).toMatch(/ -\b|\s-\s*$|_-\]|dash|hyphen/);
    expect(err + out).not.toContain(value);
  }
);

test.each(generatedCases)(
  "prints one generated token to stdout when CLAUDISH_SERVE_TOKEN is %s",
  (_name, value) => {
    const { listening, out, err } = started.get(value)!;
    expect(listening, err).toBe(true);
    const tokens = out.match(tokenPattern) ?? [];
    expect(tokens).toHaveLength(1);
    expect(err).not.toContain(tokens[0]!);
  }
);

test.each(["authorization", "x-api-key"])("accepts the supplied token via %s", async (header) => {
  expect(readiness).toBe(true);
  const value = header === "authorization" ? "Bearer " + supplied : supplied;
  const reply = await fetch(server.origin + "/v1/models", {
    headers: { [header]: value },
    redirect: "manual",
  });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toMatchObject({ data: [{ id: slot.slot }] });
  reply.headers.forEach((_value, name) => expect(name).not.toMatch(/^access-control-/));
});

test("refuses a client without the serve token before forwarding", async () => {
  expect(readiness).toBe(true);
  const before = upstreamCalls;
  const reply = await fetch(server.origin + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: slot.slot,
      max_tokens: 8,
      messages: [{ role: "user", content: "hi" }],
    }),
    redirect: "manual",
  });
  const body = await reply.text();
  expect(upstreamCalls).toBe(before);
  expect(reply.status).toBe(403);
  expect(JSON.parse(body)).toMatchObject({ type: "error", error: { type: "permission_error" } });
  expect(body).not.toContain(supplied);
  reply.headers.forEach((_value, name) => expect(name).not.toMatch(/^access-control-/));
});

test(
  "prints only the listening origin and never prints the supplied token",
  async () => {
    expect(readiness).toBe(true);
    const result = await server.stop();
    const output = result.out + result.err;
    expect(output).not.toContain(supplied);
    const listening = output.split("\n").find((line) => /\blistening\b/i.test(line));
    expect(listening, output).toBeDefined();
    expect(listening?.match(/http:\/\/127\.0\.0\.1:\d+[^\s"']*/g)).toEqual([server.origin]);
  },
  STOP_MS
);
