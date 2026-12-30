/**
 * Who signs an image description, what its failure stops, what is remembered and
 * what it costs: `describeImages` over the real signing rule and the real sender,
 * with only the network replaced.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Context } from "hono";
import type { ChildAuthControl } from "../child-auth-types.js";
import {
  _debug_resetImageDescriptionWarnings,
  createImageDescribers,
} from "../handlers/image-describer.js";
import {
  _debug_resetClaudeAdvisorSpend,
  claudeAdvisorStatsEvent,
} from "../handlers/native-handler-advisor.js";
import { LOGIN_ONLY_SIGNING, type NativeSigning } from "../handlers/shared/anthropic-forward.js";
import { calculateCost } from "../handlers/shared/remote-provider-types.js";
import { _resetCatalogClient, _setCatalogEntriesForTest } from "../providers/catalog-client.js";
import { _debug_resetImageMemory, describeImages } from "./vision-proxy.js";

const MODEL = "claude-sonnet-5-5";
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
const SYSTEM = [{ type: "text", text: IDENTITY }];
const LOGIN = "Bearer sk-ant-oat01-fake-first";
const REFRESHED = "Bearer sk-ant-oat01-fake-second";
const INBOUND_KEY = "sk-ant-api03-fake-inbound";
const CONFIGURED_KEY = "sk-ant-api03-fake-configured";
const LAUNCH_KEY = "sk-ant-api03-fake-launch";

const CONTROLLED: ChildAuthControl = { controlled: true };
const UNCONTROLLED: ChildAuthControl = {
  controlled: false,
  reason: "user-auth-token",
  where: "environment",
};
const INBOUND: NativeSigning = { kind: "inbound", fallbackKey: async () => undefined };

interface Sent {
  authorization: string | null;
  apiKey: string | null;
  data: string;
  body: any;
}
type Reply = (sent: Sent, nth: number) => Response | Promise<Response>;

const described: Reply = (sent) =>
  Response.json({
    content: [{ type: "text", text: `about ${sent.data}` }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, output_tokens: 100 },
  });
const refusal = (status: number, type: string, message: string, headers: HeadersInit = {}) =>
  Response.json({ type: "error", error: { type, message } }, { status, headers });

function session(
  options: {
    childAuth?: ChildAuthControl;
    signing?: NativeSigning;
    key?: string;
    reply?: Reply;
    keyLookup?: boolean;
    env?: NodeJS.ProcessEnv;
    /** Awaited by the key lookup. */
    lookupWaits?: Promise<void>;
  } = {}
) {
  const sent: Sent[] = [];
  const warnings: string[] = [];
  const costs: number[] = [];
  let lookups = 0;
  const { noteLogin, describerFor } = createImageDescribers({
    ...(options.childAuth ? { childAuth: options.childAuth } : {}),
    keyLookup: options.keyLookup ?? true,
    anthropicKey: async () => {
      lookups++;
      await options.lookupWaits;
      return options.key;
    },
    env: options.env ?? {},
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe("https://api.anthropic.com/v1/messages");
      const body: any = await request.json();
      const entry: Sent = {
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
        data: body.messages[0].content[0].source.data,
        body,
      };
      sent.push(entry);
      return (options.reply ?? described)(entry, sent.length);
    }) as typeof fetch,
    warn: (message) => warnings.push(message),
  });
  const turn = (
    images: string[],
    headers: Record<string, string> = {},
    over: { system?: unknown; signal?: AbortSignal } = {}
  ) => {
    const c = {
      req: { header: (name: string) => headers[name.toLowerCase()], raw: { signal: over.signal } },
    } as unknown as Context;
    noteLogin(c);
    return describeImages(
      images.map((data) => ({
        type: "image_url" as const,
        image_url: { url: data.includes(":") ? data : `data:image/png;base64,${data}` },
      })),
      describerFor(c, "system" in over ? over.system : SYSTEM, options.signing ?? INBOUND),
      (cost) => costs.push(cost)
    );
  };
  return { sent, warnings, costs, turn, lookups: () => lookups };
}
const login = { authorization: LOGIN };
const dataOf = (sent: Sent[]) => sent.map((entry) => entry.data);
const signedBy = (sent: Sent[]) => sent.map((entry) => entry.apiKey ?? entry.authorization);

beforeEach(() => {
  _setCatalogEntriesForTest([
    { modelId: MODEL, aliases: [], releaseDate: "2026-09-28", supportsVision: true },
  ]);
});
afterEach(() => {
  _debug_resetImageMemory();
  _debug_resetImageDescriptionWarnings();
  _resetCatalogClient();
});

describe("who signs an image description", () => {
  test("a login-only launch claudish does not control asks nobody and reads no key", async () => {
    const s = session({
      childAuth: UNCONTROLLED,
      signing: LOGIN_ONLY_SIGNING,
      key: CONFIGURED_KEY,
    });
    expect(await s.turn(["a"], { ...login, "x-api-key": INBOUND_KEY })).toEqual([null]);
    expect(s.sent).toEqual([]);
    expect(s.lookups()).toBe(0);
  });

  test("a Claude API launch signs with its own key, never an inbound one", async () => {
    const s = session({
      childAuth: { controlled: false, reason: "proxy-auth", where: "environment" },
      signing: { kind: "launch-key", key: () => LAUNCH_KEY },
      key: CONFIGURED_KEY,
    });
    expect(await s.turn(["a"], { "x-api-key": INBOUND_KEY })).toEqual(["about a"]);
    expect(signedBy(s.sent)).toEqual([LAUNCH_KEY]);
    expect(s.lookups()).toBe(0);
  });

  test("a real inbound x-api-key signs before the configured key", async () => {
    const s = session({ childAuth: UNCONTROLLED, key: CONFIGURED_KEY });
    await s.turn(["a"], { "x-api-key": INBOUND_KEY });
    expect(signedBy(s.sent)).toEqual([INBOUND_KEY]);
    expect(s.lookups()).toBe(0);
  });

  test("a placeholder x-api-key never signs", async () => {
    const s = session({ childAuth: UNCONTROLLED });
    expect(await s.turn(["a"], { "x-api-key": "sk-ant-api03-placeholder-not-used-proxy" })).toEqual(
      [null]
    );
    expect(s.sent).toEqual([]);
  });

  test("with key lookup off only the request's own key may sign", async () => {
    const s = session({ childAuth: UNCONTROLLED, key: CONFIGURED_KEY, keyLookup: false });
    expect(await s.turn(["a"])).toEqual([null]);
    expect(await s.turn(["a"], { "x-api-key": INBOUND_KEY })).toEqual(["about a"]);
    expect(s.lookups()).toBe(0);
  });

  test("without a launch decision the login never signs", async () => {
    const withKey = session({ key: CONFIGURED_KEY });
    await withKey.turn(["a"], login);
    expect(signedBy(withKey.sent)).toEqual([CONFIGURED_KEY]);
    const loginOnly = session({ signing: LOGIN_ONLY_SIGNING, key: CONFIGURED_KEY });
    expect(await loginOnly.turn(["b"], login)).toEqual([null]);
    expect(loginOnly.sent).toEqual([]);
  });

  test("the login's request is the identity block, the prompt and the image", async () => {
    const s = session({ childAuth: CONTROLLED, key: CONFIGURED_KEY });
    await s.turn(["a"], { ...login, "x-api-key": INBOUND_KEY });
    expect(signedBy(s.sent)).toEqual([LOGIN]);
    expect(s.sent[0].body).toEqual({
      model: MODEL,
      max_tokens: 1024,
      system: [
        { type: "text", text: IDENTITY },
        { type: "text", text: expect.stringContaining("Describe this image in detail") },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "a" } },
          ],
        },
      ],
    });
  });

  test.each<[string, unknown]>([
    ["a string system", IDENTITY],
    ["no system", undefined],
    ["a first block of several lines", [{ type: "text", text: "one\ntwo" }]],
  ])("a login with %s makes no call and moves to no key", async (_what, system) => {
    const s = session({ childAuth: CONTROLLED, key: CONFIGURED_KEY });
    expect(await s.turn(["a"], { ...login, "x-api-key": INBOUND_KEY }, { system })).toEqual([null]);
    expect(s.sent).toEqual([]);
    expect(s.lookups()).toBe(0);
  });

  test("a session that sent a login never signs a later request with a key", async () => {
    const s = session({ childAuth: CONTROLLED, key: CONFIGURED_KEY });
    await s.turn(["a"], login);
    expect(await s.turn(["b"], { "x-api-key": INBOUND_KEY })).toEqual([null]);
    expect(await s.turn(["b"])).toEqual([null]);
    expect(signedBy(s.sent)).toEqual([LOGIN]);
    expect(s.lookups()).toBe(0);
  });

  test("a login that arrives while the key is looked up stops the metered call", async () => {
    const lookup = Promise.withResolvers<void>();
    const s = session({
      childAuth: CONTROLLED,
      key: CONFIGURED_KEY,
      lookupWaits: lookup.promise,
    });
    const keyed = s.turn(["a"]);
    await Bun.sleep(5);
    expect(s.lookups()).toBe(1);
    await s.turn([], login);
    lookup.resolve();
    expect(await keyed).toEqual([null]);
    expect(s.sent).toEqual([]);
    expect(s.warnings).toEqual([]);
    // Not remembered: the login describes it.
    expect(await s.turn(["a"], login)).toEqual(["about a"]);
  });

  test("a login that arrives during the first metered call stops the rest", async () => {
    const answer = Promise.withResolvers<void>();
    const s = session({
      childAuth: CONTROLLED,
      key: CONFIGURED_KEY,
      reply: async (sent, nth) => {
        await answer.promise;
        return described(sent, nth);
      },
    });
    const keyed = s.turn(["a", "b"]);
    await Bun.sleep(5);
    await s.turn([], login);
    answer.resolve();
    expect(await keyed).toEqual(["about a", null]);
    expect(signedBy(s.sent)).toEqual([CONFIGURED_KEY]);
  });

  test("with no describer there is no call and every image is null", async () => {
    expect(
      await describeImages(
        [{ type: "image_url", image_url: { url: "data:image/png;base64,a" } }],
        undefined
      )
    ).toEqual([null]);
  });
});

describe("what a failed description stops", () => {
  test.each<[string, number, string, string]>([
    ["401", 401, "authentication_error", "invalid bearer token"],
    ["403", 403, "permission_error", "not allowed"],
    [
      "a low balance answered 400",
      400,
      "invalid_request_error",
      "Your credit balance is too low to access the Anthropic API.",
    ],
    ["a low balance answered 429", 429, "rate_limit_error", "Your credit balance is too low."],
    [
      "a low balance named after a long text",
      400,
      "invalid_request_error",
      `${"The request could not be completed. ".repeat(10)}Your credit balance is too low.`,
    ],
  ])(
    "%s stops every call with that credential, not with a new one",
    async (_n, status, type, message) => {
      const s = session({
        childAuth: CONTROLLED,
        key: CONFIGURED_KEY,
        reply: (sent, nth) =>
          sent.authorization === LOGIN ? refusal(status, type, message) : described(sent, nth),
      });
      expect(await s.turn(["a", "b"], login)).toEqual([null, null]);
      expect(await s.turn(["a", "b", "c"], login)).toEqual([null, null, null]);
      expect(signedBy(s.sent)).toEqual([LOGIN]);

      expect(await s.turn(["a", "b"], { authorization: REFRESHED })).toEqual([
        "about a",
        "about b",
      ]);
      expect(signedBy(s.sent)).toEqual([LOGIN, REFRESHED, REFRESHED]);
      expect(s.lookups()).toBe(0);
    }
  );

  test("one bad image among good ones leaves the good descriptions, first or not", async () => {
    const s = session({
      childAuth: CONTROLLED,
      reply: (sent, nth) =>
        sent.data.startsWith("bad")
          ? refusal(400, "invalid_request_error", "Could not process image")
          : described(sent, nth),
    });
    expect(await s.turn(["bad1", "a", "bad2", "b"], login)).toEqual([
      null,
      "about a",
      null,
      "about b",
    ]);
    // The next turn carries the same history and asks nothing again.
    expect(await s.turn(["bad1", "a", "bad2", "b"], login)).toEqual([
      null,
      "about a",
      null,
      "about b",
    ]);
    expect(s.sent).toHaveLength(4);
  });

  test("an image that is too large and an answer with no text belong to the image", async () => {
    const s = session({
      childAuth: CONTROLLED,
      reply: (sent, nth) =>
        sent.data === "large"
          ? refusal(413, "request_too_large", "too large")
          : sent.data === "empty"
            ? Response.json({ content: [], usage: { input_tokens: 1, output_tokens: 0 } })
            : described(sent, nth),
    });
    expect(await s.turn(["empty", "large", "a"], login)).toEqual([null, null, "about a"]);
  });

  test.each<[string, () => Response]>([
    ["500", () => refusal(500, "api_error", "Internal server error")],
    ["529", () => refusal(529, "overloaded_error", "Overloaded")],
    ["404", () => refusal(404, "not_found_error", "model not found")],
    [
      "a real rate limit",
      () =>
        refusal(429, "rate_limit_error", "This request would exceed your account's rate limit.", {
          "anthropic-ratelimit-unified-status": "rejected",
        }),
    ],
    [
      "a timeout",
      () => {
        throw new DOMException("aborted", "AbortError");
      },
    ],
    [
      "a network failure",
      () => {
        throw new TypeError("connection refused");
      },
    ],
  ])(
    "%s on the first image sends no more in that request, and none of them again",
    async (_n, fail) => {
      const s = session({
        childAuth: CONTROLLED,
        reply: (sent, nth) => (nth === 1 ? fail() : described(sent, nth)),
      });
      expect(await s.turn(["a", "b", "c"], login)).toEqual([null, null, null]);
      expect(await s.turn(["a", "b", "c"], login)).toEqual([null, null, null]);
      expect(dataOf(s.sent)).toEqual(["a"]);
      // The credential is not refused: a new image is asked for.
      expect(await s.turn(["a", "d"], login)).toEqual([null, "about d"]);
    }
  );

  test("a refilling limit named after a long text is the service's on 429", async () => {
    const s = session({
      childAuth: CONTROLLED,
      reply: (sent, nth) =>
        nth === 1
          ? refusal(
              429,
              "rate_limit_error",
              `${"The request could not be completed. ".repeat(10)}You reached your usage limit.`
            )
          : described(sent, nth),
    });
    expect(await s.turn(["a"], login)).toEqual([null]);
    expect(await s.turn(["b"], login)).toEqual(["about b"]);
  });

  test("a 2xx answer that is not JSON stops the request, not only the image", async () => {
    const s = session({
      childAuth: CONTROLLED,
      reply: (sent, nth) =>
        nth === 1 ? new Response("<html>gateway</html>") : described(sent, nth),
    });
    expect(await s.turn(["a", "b"], login)).toEqual([null, null]);
    expect(dataOf(s.sent)).toEqual(["a"]);
  });

  test("the 429 shape refusal stops the request's images and not the credential", async () => {
    const s = session({
      childAuth: CONTROLLED,
      reply: (sent, nth) =>
        nth === 1 ? refusal(429, "rate_limit_error", "Error") : described(sent, nth),
    });
    expect(await s.turn(["a", "b"], login)).toEqual([null, null]);
    expect(await s.turn(["a", "b", "c"], login)).toEqual([null, null, "about c"]);
    expect(dataOf(s.sent)).toEqual(["a", "c"]);
  });

  test("the first unknown image goes alone, the rest together", async () => {
    const first = Promise.withResolvers<void>();
    const rest = Promise.withResolvers<void>();
    const s = session({
      childAuth: CONTROLLED,
      reply: async (sent, nth) => {
        await (nth === 1 ? first.promise : rest.promise);
        return described(sent, nth);
      },
    });
    const turn = s.turn(["a", "b", "c"], login);
    await Bun.sleep(5);
    expect(dataOf(s.sent)).toEqual(["a"]);
    first.resolve();
    await Bun.sleep(5);
    expect(dataOf(s.sent)).toEqual(["a", "b", "c"]);
    rest.resolve();
    expect(await turn).toEqual(["about a", "about b", "about c"]);
  });

  test("an image that is not base64 data is not sent and does not stop the others", async () => {
    const s = session({ childAuth: CONTROLLED });
    expect(await s.turn(["https://example.invalid/a.png", "a"], login)).toEqual([null, "about a"]);
    expect(dataOf(s.sent)).toEqual(["a"]);
  });
});

describe("what is remembered and shared", () => {
  test("a described image is not asked again, on a later turn or twice in one", async () => {
    const s = session({ childAuth: CONTROLLED });
    expect(await s.turn(["a", "a"], login)).toEqual(["about a", "about a"]);
    expect(await s.turn(["a", "b"], login)).toEqual(["about a", "about b"]);
    expect(dataOf(s.sent)).toEqual(["a", "b"]);
  });

  test("two requests at once with the same image share one call and one cost", async () => {
    const answer = Promise.withResolvers<void>();
    const s = session({
      childAuth: UNCONTROLLED,
      key: CONFIGURED_KEY,
      reply: async (sent, nth) => {
        await answer.promise;
        return described(sent, nth);
      },
    });
    const both = Promise.all([s.turn(["a"]), s.turn(["a"])]);
    await Bun.sleep(5);
    answer.resolve();
    expect(await both).toEqual([["about a"], ["about a"]]);
    expect(s.sent).toHaveLength(1);
    expect(s.costs).toHaveLength(1);
  });

  test("a refused login shared with a refreshed one is asked again with the refreshed one", async () => {
    const answer = Promise.withResolvers<void>();
    const s = session({
      childAuth: CONTROLLED,
      reply: async (sent, nth) => {
        if (sent.authorization === REFRESHED) return described(sent, nth);
        await answer.promise;
        return refusal(401, "authentication_error", "expired");
      },
    });
    const old = s.turn(["a"], login);
    await Bun.sleep(5);
    const refreshed = s.turn(["a"], { authorization: REFRESHED });
    await Bun.sleep(5);
    answer.resolve();
    expect(await old).toEqual([null]);
    expect(await refreshed).toEqual(["about a"]);
  });

  test("a client that goes away is not remembered and breaks no request sharing the call", async () => {
    const answer = Promise.withResolvers<void>();
    const client = new AbortController();
    const s = session({
      childAuth: CONTROLLED,
      reply: async (sent, nth) => {
        await answer.promise;
        return described(sent, nth);
      },
    });
    const gone = s.turn(["a", "b"], login, { signal: client.signal });
    await Bun.sleep(5);
    const sharing = s.turn(["a"], login);
    client.abort();
    answer.resolve();
    await gone;
    expect(await sharing).toEqual(["about a"]);
    expect(dataOf(s.sent)).toEqual(["a"]);
    expect(await s.turn(["a", "b"], login)).toEqual(["about a", "about b"]);
    expect(dataOf(s.sent)).toEqual(["a", "b"]);
  });
});

describe("a call another request started", () => {
  test("its service failure stops the joining request without giving up its unsent images", async () => {
    const answer = Promise.withResolvers<void>();
    const s = session({
      childAuth: CONTROLLED,
      reply: async (sent, nth) => {
        if (nth > 1) return described(sent, nth);
        await answer.promise;
        return refusal(529, "overloaded_error", "Overloaded");
      },
    });
    const starter = s.turn(["a", "b"], login);
    await Bun.sleep(5);
    const joiner = s.turn(["a", "c"], login);
    await Bun.sleep(5);
    answer.resolve();
    expect(await starter).toEqual([null, null]);
    expect(await joiner).toEqual([null, null]);
    expect(dataOf(s.sent)).toEqual(["a"]);
    // The starter gave up its own waiting image; the joiner's is still asked for.
    expect(await s.turn(["b", "c"], login)).toEqual([null, "about c"]);
  });

  test("a request whose client left gives up none of its unsent images", async () => {
    const answer = Promise.withResolvers<void>();
    const client = new AbortController();
    const s = session({
      childAuth: CONTROLLED,
      reply: async (sent, nth) => {
        if (nth > 1) return described(sent, nth);
        await answer.promise;
        return refusal(529, "overloaded_error", "Overloaded");
      },
    });
    const gone = s.turn(["a", "b"], login, { signal: client.signal });
    await Bun.sleep(5);
    client.abort();
    answer.resolve();
    expect(await gone).toEqual([null, null]);
    expect(await s.turn(["b"], login)).toEqual(["about b"]);
  });

  test("a request whose client already left asks for no credential", async () => {
    const s = session({ childAuth: UNCONTROLLED, key: CONFIGURED_KEY });
    expect(await s.turn(["a"], {}, { signal: AbortSignal.abort() })).toEqual([null]);
    expect(s.lookups()).toBe(0);
    expect(s.sent).toEqual([]);
  });
});

describe("what a description costs and says", () => {
  test("a login call's stats never carry the metered spend of the same model", () => {
    _debug_resetClaudeAdvisorSpend();
    const answer = {
      upstreamStatus: 200,
      latencyMs: 1,
      usage: { input_tokens: 1000, output_tokens: 100 },
    };
    const metered = claudeAdvisorStatsEvent(MODEL, "api-key", answer, "vision");
    const onLogin = claudeAdvisorStatsEvent(MODEL, "oauth", answer, "vision");
    _debug_resetClaudeAdvisorSpend();
    expect(metered.estimated_cost).toBeGreaterThan(0);
    expect(onLogin).toMatchObject({ estimated_cost: 0, is_free_model: true, output_tokens: 100 });
  });

  test("a metered call reports its cost at the Claude API's price; a login call reports none", async () => {
    const metered = session({ childAuth: UNCONTROLLED, key: CONFIGURED_KEY });
    await metered.turn(["a"]);
    const price = calculateCost("anthropic", MODEL, 1000, 100);
    expect(price).toBeGreaterThan(0);
    expect(metered.costs).toEqual([price]);

    const onLogin = session({ childAuth: CONTROLLED });
    await onLogin.turn(["b"], login);
    expect(onLogin.costs).toEqual([]);
  });

  test("a metered answer with no text still cost its tokens", async () => {
    const s = session({
      childAuth: UNCONTROLLED,
      key: CONFIGURED_KEY,
      reply: () =>
        Response.json({ content: [], usage: { input_tokens: 1000, output_tokens: 100 } }),
    });
    expect(await s.turn(["a"])).toEqual([null]);
    expect(s.costs).toEqual([calculateCost("anthropic", MODEL, 1000, 100)]);
  });

  test("one warning per key source, naming the source and never the key", async () => {
    const s = session({ childAuth: UNCONTROLLED, key: CONFIGURED_KEY });
    await s.turn(["a", "b"]);
    await s.turn(["c"]);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain("ANTHROPIC_API_KEY");
    expect(s.warnings[0]).toContain("billed per token");

    await s.turn(["d"], { "x-api-key": INBOUND_KEY });
    await s.turn(["e"], { "x-api-key": INBOUND_KEY });
    expect(s.warnings).toHaveLength(2);
    for (const warning of s.warnings) {
      expect(warning).not.toContain(CONFIGURED_KEY);
      expect(warning).not.toContain(INBOUND_KEY);
    }
  });

  test("a login call warns about nothing", async () => {
    const s = session({ childAuth: CONTROLLED, key: CONFIGURED_KEY });
    await s.turn(["a"], login);
    expect(s.warnings).toEqual([]);
  });
});
