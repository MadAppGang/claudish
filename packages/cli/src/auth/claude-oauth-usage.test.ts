/**
 * `fetchClaudeUsage`: a login's plan windows from Claude's usage endpoint, with
 * no model request. Served here by a loopback listener through
 * `CLAUDISH_TEST_UPSTREAM`; the token never reaches an answer or a reason.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, beforeAll, describe, expect, test } = await import("bun:test");
const { fetchClaudeUsage } = await import("./claude-oauth.js");
const { checkClaudeCodeFacts } = await import("./claude-code-facts-check.js");

const TOKEN = "sk-ant-oat-usage-secret-0123456789";

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
}
let answer: { status: number; body: string } = { status: 200, body: "{}" };
let seen: Seen[] = [];
let server: ReturnType<typeof Bun.serve>;
const previous = process.env.CLAUDISH_TEST_UPSTREAM;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((value, name) => {
        headers[name] = value;
      });
      seen.push({ method: req.method, path: `${url.pathname}${url.search}`, headers });
      return new Response(answer.body, { status: answer.status });
    },
  });
  process.env.CLAUDISH_TEST_UPSTREAM = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  if (previous === undefined) delete process.env.CLAUDISH_TEST_UPSTREAM;
  else process.env.CLAUDISH_TEST_UPSTREAM = previous;
  setKeychainTestDeps(null);
});

function serve(status: number, body: unknown): void {
  answer = { status, body: typeof body === "string" ? body : JSON.stringify(body) };
  seen = [];
}

const NOW = Date.parse("2026-12-01T10:00:00Z");

describe("fetchClaudeUsage", () => {
  test("reads the five-hour and seven-day windows as fractions with their resets", async () => {
    serve(200, {
      five_hour: { utilization: 23, resets_at: "2026-12-01T14:05:00Z" },
      seven_day: { utilization: 61.5, resets_at: "2026-12-04T09:00:00+00:00" },
      seven_day_opus: { utilization: 99, resets_at: "2026-12-04T09:00:00Z" },
      extra_usage: { is_enabled: false },
      something_new: 7,
    });
    const read = await fetchClaudeUsage(TOKEN, { now: () => NOW });
    expect(read).toEqual({
      ok: true,
      usage: {
        observedAt: NOW,
        windows: [
          {
            slot: "5h",
            displayId: "5h",
            lengthMinutes: 300,
            usedFraction: 0.23,
            resetAt: Date.parse("2026-12-01T14:05:00Z"),
          },
          {
            slot: "7d",
            displayId: "7d",
            lengthMinutes: 10_080,
            usedFraction: 0.615,
            resetAt: Date.parse("2026-12-04T09:00:00Z"),
          },
        ],
      },
    });
  });

  test("sends GET to the usage path with the bearer and the OAuth beta", async () => {
    serve(200, { seven_day: { utilization: 1, resets_at: null } });
    await fetchClaudeUsage(TOKEN);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.path).toBe("/api/oauth/usage?skip_spend=1");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]?.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
  });

  test("a window with no five-hour reading keeps the seven-day one; a null reset is left out", async () => {
    serve(200, { five_hour: null, seven_day: { utilization: 40, resets_at: null } });
    const read = await fetchClaudeUsage(TOKEN, { now: () => NOW });
    expect(read).toEqual({
      ok: true,
      usage: {
        observedAt: NOW,
        windows: [{ slot: "7d", displayId: "7d", lengthMinutes: 10_080, usedFraction: 0.4 }],
      },
    });
  });

  test.each([
    ["not JSON", "<html>oops</html>"],
    ["an array", "[1,2]"],
    ["no plan window", JSON.stringify({ extra_usage: {} })],
    ["a bad utilization", JSON.stringify({ five_hour: { utilization: "lots" } })],
    ["a negative utilization", JSON.stringify({ five_hour: { utilization: -3 } })],
  ])("%s gives no windows and does not throw", async (_name, body) => {
    serve(200, body);
    const read = await fetchClaudeUsage(TOKEN);
    expect(read.ok).toBe(false);
  });

  test("401 is unavailable with its status, no retry, and the body never in the reason", async () => {
    serve(401, { error: { message: `invalid bearer ${TOKEN}` } });
    const read = await fetchClaudeUsage(TOKEN);
    expect(read).toMatchObject({ ok: false, status: 401 });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(read)).not.toContain(TOKEN);
  });

  test("an answer that echoes the token gives no window carrying it", async () => {
    serve(200, { five_hour: { utilization: 5, resets_at: TOKEN } });
    const read = await fetchClaudeUsage(TOKEN);
    expect(JSON.stringify(read)).not.toContain(TOKEN);
  });
});

describe("the usage facts", () => {
  test("a binary without the usage read names each usage fact", () => {
    const names = checkClaudeCodeFacts("// @bun\nvar x=1;\0")
      .filter((m) => m.group === "usage")
      .map((m) => m.name);
    expect(names).toEqual([
      "usage URL",
      "usage request",
      "usage bearer and beta",
      "OAuth beta",
      "usage window fields",
      "usage window names",
    ]);
  });
});
