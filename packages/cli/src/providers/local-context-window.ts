/**
 * The context window of a model on a local server, for a launch.
 *
 * Read by the same `LocalTransport` that serves the requests, so the window Claude
 * Code compacts by and the one claudish counts with cannot differ.
 */

import { LIVE_DISCOVERY_BOUND_MS } from "./model-discovery.js";
import { CUSTOM_URL_PROVIDER } from "./model-parser.js";
import { createUrlProvider, getRegisteredProviders, parseUrlModel } from "./provider-registry.js";
import { LocalTransport } from "./transport/local.js";

function transportOf(provider: string, model: string): LocalTransport | undefined {
  if (provider === CUSTOM_URL_PROVIDER) {
    const url = parseUrlModel(model);
    return url ? new LocalTransport(createUrlProvider(url), url.modelName) : undefined;
  }
  if (provider !== "ollama") return undefined;
  const config = getRegisteredProviders().find((registered) => registered.name === provider);
  return config ? new LocalTransport(config, model) : undefined;
}

/**
 * The window `model` has on Ollama or at a web address: the server's value, else the
 * one the transport counts with. Undefined for every other provider. A server that
 * does not answer holds the launch for {@link LIVE_DISCOVERY_BOUND_MS} at most.
 */
export async function localServerContextWindow(
  provider: string,
  model: string
): Promise<number | undefined> {
  const transport = transportOf(provider, model);
  if (!transport) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LIVE_DISCOVERY_BOUND_MS);
  });
  try {
    await Promise.race([transport.detectContextWindow(), bound]);
  } finally {
    clearTimeout(timer);
  }
  return transport.getContextWindow();
}
