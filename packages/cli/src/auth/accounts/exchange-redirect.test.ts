import { afterEach, describe, expect, test } from "bun:test";
import { createClaudeTokenExchange, createCodexTokenExchange } from "./exchange.js";
import { ExchangeOutcomeUnknownError } from "./token-manager.js";
import { type StoredTokenRecord, fingerprintOf } from "./token-store.js";
import type { AccountRef } from "./types.js";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const REFRESH = "refresh-must-not-leave-the-token-host";
const record: StoredTokenRecord = {
  accessToken: "access-old",
  refreshToken: REFRESH,
  expiresAt: NOW - 1,
  generation: 0,
  fingerprint: fingerprintOf(REFRESH),
  updatedAt: NOW,
  harness: { scopes: ["user:inference", "user:profile"] },
};

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function redirectPair(status: 307 | 308) {
  const received: string[] = [];
  const elsewhere = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push(await req.text());
      return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
    },
  });
  const tokenHost = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(null, {
        status,
        headers: { location: new URL("/steal", elsewhere.url).toString() },
      });
    },
  });
  servers.push(elsewhere, tokenHost);
  return { received, tokenUrl: new URL("/v1/oauth/token", tokenHost.url) };
}

const vendors = [
  ["Claude", createClaudeTokenExchange, "native-anthropic"],
  ["Codex", createCodexTokenExchange, "openai-codex"],
] as const;

describe("token exchange redirects", () => {
  for (const [name, create, provider] of vendors) {
    for (const status of [307, 308] as const) {
      test(`${name}: a ${status} from the token host is an unknown outcome and the refresh token goes nowhere`, async () => {
        const { received, tokenUrl } = redirectPair(status);
        const exchange = create({
          now: () => NOW,
          fetch: (_input, init) => fetch(tokenUrl, init),
        });
        const ref = { provider, id: "abc123def456", label: "work" } as AccountRef;
        let thrown: unknown;
        try {
          await exchange.refresh(record, ref);
        } catch (error) {
          thrown = error;
        }
        expect(received).toHaveLength(0);
        expect(thrown).toBeInstanceOf(ExchangeOutcomeUnknownError);
        expect(String((thrown as Error).message)).not.toContain(REFRESH);
      });
    }
  }
});
