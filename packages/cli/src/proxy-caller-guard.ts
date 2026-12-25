/**
 * Who may call claudish's local proxy.
 *
 * The proxy signs what it forwards with the user's credentials, and a loopback
 * bind keeps out other machines only: any web page the user opens and any local
 * process can reach the port. So every request must carry the proxy's caller
 * token, and a request a browser made is refused even with it.
 *
 * The token is the first path segment of the URL the proxy hands out
 * (`http://127.0.0.1:<port>/<token>`). Claude Code and every other client append
 * their route to a base URL, so they carry it without knowing it is there. A
 * client that is given its token separately (`claudish serve`) sends it as its
 * API key instead.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { getPath } from "hono/utils/url";
import { wrapAnthropicError } from "./handlers/shared/anthropic-error.js";
import { log } from "./logger.js";

/**
 * Loopback only: 127.0.0.0/8, `localhost` or `[::1]`, with any port or none. A
 * page that rebinds its own domain to 127.0.0.1 still sends that domain here.
 * Matched on the header's own text: a URL parser would accept userinfo
 * (`127.0.0.1@evil.example`) and read other spellings its own way.
 */
const LOOPBACK_HOST = /^(?:localhost|\[::1\]|127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})(?::\d*)?$/i;

/** A new caller token. Its fixed shape is one `redactSecrets` knows (`redact.ts`). */
export function newCallerToken(): string {
  return `clsh_${randomBytes(32).toString("base64url")}`;
}

export interface ProxyCallerGuard {
  /** The token this proxy accepts. */
  token: string;
  /** Hono's `getPath` option: the request path with a valid token segment cut off. */
  getPath: (request: Request) => string;
  /** Must be the proxy's FIRST middleware: a refused request reaches nothing else. */
  middleware: MiddlewareHandler;
}

/**
 * The guard of one proxy. `givenToken` is a token the caller chose; with it, and
 * only with it, a request may carry the token in `Authorization: Bearer` or
 * `x-api-key` instead of the path.
 */
export function createProxyCallerGuard(givenToken?: string): ProxyCallerGuard {
  // An empty token would match the empty first segment of `/`.
  if (givenToken === "") throw new Error("The proxy's caller token must not be empty");
  const token = givenToken ?? newCallerToken();

  // Equal-length digests, so the comparison takes the same time whatever was sent.
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const wanted = digest(token);
  const isToken = (text: string | undefined) =>
    text !== undefined && timingSafeEqual(digest(text), wanted);

  /** The path below a valid token segment, or null when the path carries none. */
  const pathBelowToken = (request: Request): string | null => {
    // Hono's own reader, which never throws. `new URL` throws on the relative
    // `request.url` Bun builds for an empty or malformed Host, and it would do
    // so before any middleware or error handler runs.
    const path = getPath(request);
    const end = path.indexOf("/", 1);
    if (!isToken(path.slice(1, end < 0 ? undefined : end))) return null;
    return end < 0 ? "/" : path.slice(end);
  };

  /**
   * Whether a credential header holds the token. Such a header is deleted, so it is
   * never forwarded. A header sent twice arrives as one value joined with commas, so
   * each part is compared.
   */
  const takeHeaderToken = (headers: Headers): boolean => {
    const parts = (name: string) => (headers.get(name) ?? "").split(",").map((p) => p.trim());
    const inBearer = parts("authorization").some((p) => isToken(/^Bearer\s+(\S+)$/i.exec(p)?.[1]));
    if (inBearer) headers.delete("authorization");
    const inApiKey = parts("x-api-key").some(isToken);
    if (inApiKey) headers.delete("x-api-key");
    return inBearer || inApiKey;
  };

  const refusalFor = (request: Request): string | null => {
    const { headers } = request;
    const localOnly = "Call it from a program on this machine, at http://127.0.0.1:<port>.";
    if (!LOOPBACK_HOST.test(headers.get("host") ?? "")) {
      return `the Host header is not a loopback address. ${localOnly}`;
    }
    const site = headers.get("sec-fetch-site");
    if (headers.has("origin") || (site !== null && site !== "none")) {
      return `it comes from a web page (an Origin or Sec-Fetch-Site header). ${localOnly}`;
    }
    const headerToken = givenToken !== undefined && takeHeaderToken(headers);
    if (headerToken || pathBelowToken(request) !== null) return null;
    if (request.method === "GET" && getPath(request) === "/health") return null;
    return givenToken !== undefined
      ? "it carries no valid caller token. Give the client the CLAUDISH_SERVE_TOKEN value, or " +
          "the token claudish serve printed at startup, as its API key. An older Claude Profiles " +
          "app sends no such token and needs an update."
      : "it carries no valid caller token. This proxy answers only the Claude Code session or " +
          "tool that started it.";
  };

  return {
    token,
    getPath: (request) => pathBelowToken(request) ?? getPath(request),
    middleware: async (c, next) => {
      const refusal = refusalFor(c.req.raw);
      if (refusal === null) return next();
      log(`[Proxy] Refused a ${c.req.method} request: ${refusal}`);
      return c.json(wrapAnthropicError(403, `claudish refused this request: ${refusal}`), 403);
    },
  };
}
