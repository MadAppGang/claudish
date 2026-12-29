/**
 * The context window a launch tells Claude Code for a model on a local server:
 * `ollama@` and a model named by its web address.
 *
 * The server's own value is the window, and the one the transport counts with when
 * the server states none. The vendor's window in the cloud models catalog does not
 * describe a local load.
 *
 * Run: bun test packages/cli/src/claude-runner-local-window.test.ts
 */

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as modelCatalog from "./adapters/model-catalog.js";
import { computeMainThreadContextWindow } from "./claude-runner.js";
import { LIVE_DISCOVERY_BOUND_MS } from "./providers/model-discovery.js";
import { createUrlProvider, parseUrlModel } from "./providers/provider-registry.js";
import { LocalTransport } from "./providers/transport/local.js";
import type { ClaudishConfig } from "./types.js";

const VENDOR_WINDOW = 1_000_000;
const SERVED_WINDOW = 65_536;
const ENV_NAMES = ["OLLAMA_BASE_URL", "OLLAMA_HOST", "CLAUDISH_CONTEXT_WINDOW"] as const;

type ServerKind = "ollama" | "vllm" | "states-none" | "hangs";

const saved = new Map<string, string | undefined>();
const stops: Array<() => void> = [];
let catalogSpy: ReturnType<typeof spyOn<typeof modelCatalog, "lookupModelForProvider">>;

/** A server on 127.0.0.1 that answers its models and window as `kind` does. */
function serve(kind: ServerKind): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (kind === "hangs") return new Promise<Response>(() => {});
      if (kind === "ollama" && pathname === "/api/tags") {
        return Response.json({ models: [{ name: "m:latest" }] });
      }
      if (kind === "ollama" && pathname === "/api/show") {
        return Response.json({ model_info: { "llama.context_length": SERVED_WINDOW } });
      }
      if (pathname === "/v1/models") {
        return Response.json({
          data: [
            { id: "other", max_model_len: 8_192 },
            { id: "m", ...(kind === "vllm" ? { max_model_len: SERVED_WINDOW } : {}) },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  stops.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

function launchWindow(model: string): Promise<number> {
  return computeMainThreadContextWindow({ model } as ClaudishConfig);
}

/** The window the transport counts with before any server answered. */
function countedWindow(): number {
  const url = parseUrlModel("http://127.0.0.1:9/m")!;
  return new LocalTransport(createUrlProvider(url), url.modelName).getContextWindow();
}

beforeEach(() => {
  for (const name of ENV_NAMES) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  catalogSpy = spyOn(modelCatalog, "lookupModelForProvider").mockReturnValue(VENDOR_WINDOW);
});

afterEach(() => {
  catalogSpy.mockRestore();
  for (const stop of stops.splice(0)) stop();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("ollama@ uses the window its server states", async () => {
  process.env.OLLAMA_BASE_URL = serve("ollama");
  expect(await launchWindow("ollama@m")).toBe(SERVED_WINDOW);
  expect(await launchWindow("ollama@m:3")).toBe(SERVED_WINDOW);
});

test("a web address uses the window its server states, Ollama or vLLM", async () => {
  for (const origin of [serve("ollama"), serve("vllm")]) {
    for (const spec of [`${origin}/m`, `${origin}/v1/m`, `custom-url@${origin}/m`]) {
      expect(await launchWindow(spec), spec).toBe(SERVED_WINDOW);
    }
  }
});

test("the transport counts with the window the launch tells", async () => {
  for (const kind of ["ollama", "vllm", "states-none"] as const) {
    const spec = `${serve(kind)}/m`;
    const url = parseUrlModel(spec)!;
    const transport = new LocalTransport(createUrlProvider(url), url.modelName);
    await transport.refreshAuth();
    expect(await launchWindow(spec), kind).toBe(transport.getContextWindow());
  }
});

test("a server that states no window, or is off, gives the counted window", async () => {
  process.env.OLLAMA_BASE_URL = "http://127.0.0.1:9";
  expect(await launchWindow(`${serve("states-none")}/m`)).toBe(countedWindow());
  expect(await launchWindow("http://127.0.0.1:9/m")).toBe(countedWindow());
  expect(await launchWindow("ollama@m")).toBe(countedWindow());
});

test("a server that never answers delays the launch by the discovery bound at most", async () => {
  const started = Date.now();
  expect(await launchWindow(`${serve("hangs")}/m`)).toBe(countedWindow());
  expect(Date.now() - started).toBeLessThan(LIVE_DISCOVERY_BOUND_MS + 1_500);
});

test("--context-window applies to a web address", async () => {
  process.env.CLAUDISH_CONTEXT_WINDOW = "48000";
  expect(await launchWindow(`${serve("ollama")}/m`)).toBe(48_000);
});
