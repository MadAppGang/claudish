/**
 * The network guard: a `bun test` process may fetch from this machine only.
 *
 * The exceptions are two reserved ranges no host can ever hold: names under `.invalid`
 * (RFC 2606) and 192.0.2.0/24 (RFC 5737, TEST-NET-1). The recovery tests need the operating
 * system's own answer to a name that does not resolve and to a connection nobody takes, and
 * a loopback server can give neither. Other reserved names (`.test`, `.example`) are
 * refused: no test needs them, and a private resolver may answer them.
 *
 * `installNetworkGuard()` replaces `globalThis.fetch` before any test file loads. A
 * request to any other host is refused, and so are a `fetch.preconnect` to one and a
 * request through a proxy on one (`fetch`'s `proxy` option). The refusal alone would not
 * be seen: model discovery, for one, catches a failed request and answers an empty list, so
 * the test that made it stays green. So each refused request is also recorded, and a global
 * `afterEach` fails the test it finds one after, naming the address and the claudish code
 * that asked for it.
 *
 * Measured on Bun 1.3.10 and 1.5.0:
 * - A throw in a preload's `afterEach` fails the test that just ended, inside
 *   `describe.concurrent` too.
 * - A preload's `afterAll` runs once per process, after the last file's own `afterAll`,
 *   and a throw there fails the run. `process.on("exit")` never fires under `bun test`.
 * - Nothing runs after that last hook: the process exits with its timers and requests
 *   pending.
 *
 * So a request made after its test ended still turns the run red. It fails whichever test
 * ends next, or the last hook when none does; the stack names the code that made it. In a
 * concurrent group it fails the first test of the group to end.
 *
 * A file that stubs `globalThis.fetch` and puts the original back puts this guard back.
 *
 * NOT covered: `Bun.fetch` (a read-only property, so nothing can replace it;
 * `scripts/test-preload-network.test.ts` refuses its use in the source instead),
 * the untyped `fetch({ url })` form, a proxy named by an environment variable, `node:http`,
 * `undici`, WebSocket and raw sockets, a redirect from a loopback server to another host, and
 * a child process that is not itself `bun test`.
 */
import { afterAll, afterEach, jest } from "bun:test";
import { dirname, sep } from "node:path";

type FetchArgs = Parameters<typeof fetch>;

interface RefusedRequest {
  /** Origin and path, after `proxy ` for one. Never the user, query, headers or body. */
  address: string;
  /** The first claudish stack frame, as `file:line:column`. */
  caller: string | null;
  /** The first test-file frame, when the stack still reaches one. */
  testFile: string | null;
}

const REPO_ROOT = dirname(import.meta.dir) + sep;
const LOCAL_PROTOCOLS = new Set(["data:", "file:", "blob:"]);

/** How long the last hook lets work a test left behind reach its request. */
const LAST_REQUESTS_MS = 50;

const refused: RefusedRequest[] = [];

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    // `URL` has already turned every spelling of an IPv4 address into four numbers.
    /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

/** A host reserved so that nobody ever answers there (see the module comment). */
function isUnreachableByDesign(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host.endsWith(".invalid") || /^192\.0\.2\.\d+$/.test(host);
}

/** The refused address of `url`, or null when the request may go ahead. */
function refusedAddress(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null; // not a URL: the real fetch reports it
  }
  if (LOCAL_PROTOCOLS.has(parsed.protocol)) return null;
  if (isLoopback(parsed.hostname) || isUnreachableByDesign(parsed.hostname)) return null;
  // Not `origin`, which is "null" for a scheme like s3:. `host` holds no user or password.
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

/**
 * The refused address of `fetch`'s `proxy` option, or null when it names no proxy or an
 * allowed one. Bun takes a string, a `URL` or an object with `url`.
 *
 * An address `URL` reads no host from is refused unquoted: in `user:password@host:3128`,
 * written without its scheme, the password is part of the path.
 */
function refusedProxy(proxy: unknown): string | null {
  const text = String((proxy as { url?: unknown } | null | undefined)?.url ?? proxy ?? "");
  if (text === "") return null;
  const host = URL.canParse(text) ? new URL(text).host : "";
  const address = host === "" ? "(an address with no readable host)" : refusedAddress(text);
  return address === null ? null : `proxy ${address}`;
}

function urlOf(input: FetchArgs[0]): string {
  return input instanceof Request ? input.url : String(input);
}

/** Who asked: read from the stack, which Bun carries across `await`. */
function callers(): Pick<RefusedRequest, "caller" | "testFile"> {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  const frames: string[] = [];
  for (const line of stack.split("\n")) {
    const at = line.indexOf(REPO_ROOT);
    if (at === -1 || line.includes(import.meta.path) || line.includes("/node_modules/")) continue;
    frames.push(line.slice(at + REPO_ROOT.length).replace(/\)$/, ""));
  }
  return {
    caller: frames[0] ?? null,
    testFile: frames.find((frame) => /\.test\.tsx?:/.test(frame)) ?? null,
  };
}

function refuse(address: string): Error {
  refused.push({ address, ...callers() });
  return new Error(`Refused by the test network guard: ${address} is not a loopback address`);
}

function describeRequest({ address, caller, testFile }: RefusedRequest): string {
  const from = caller ?? "code outside the repository's stack frames";
  const through = testFile && testFile !== caller ? `, reached from ${testFile}` : "";
  return `  ${address}\n    requested by ${from}${through}`;
}

/** Throw when a request was refused since the last call. */
function failOnRefused(): void {
  if (refused.length === 0) return;
  const lines = [...new Set(refused.splice(0).map(describeRequest))];
  throw new Error(
    `A test made a network request, which the test preload refused:\n${lines.join("\n")}\n` +
      "Stub the request in the test that causes it. It can be an earlier test than the one " +
      "reported, when that test did not wait for its request."
  );
}

export function installNetworkGuard(): void {
  const realFetch = globalThis.fetch;
  const realPreconnect = realFetch.preconnect;

  const guardedFetch = (input: FetchArgs[0], init?: FetchArgs[1]): Promise<Response> => {
    const { unix, proxy } = (init ?? {}) as { unix?: string; proxy?: unknown };
    const address = (unix ? null : refusedAddress(urlOf(input))) ?? refusedProxy(proxy);
    return address === null ? realFetch(input, init) : Promise.reject(refuse(address));
  };
  const preconnect: typeof realPreconnect = (url, options) => {
    const address = refusedAddress(String(url));
    if (address !== null) throw refuse(address);
    realPreconnect(url, options);
  };
  globalThis.fetch = Object.assign(guardedFetch, { preconnect });

  afterEach(failOnRefused);
  afterAll(async () => {
    // A file may end with fake timers installed, under which the sleep would never end.
    jest.useRealTimers();
    await Bun.sleep(LAST_REQUESTS_MS);
    failOnRefused();
  });
}
