import { normalizeCodexModel } from "../adapters/codex-api-format.js";
import { resolveConnection } from "./connection-resolver.js";

/**
 * The id the ChatGPT backend gets for a model named on `openai-codex`: the
 * connection's wire id when the cloud models catalog has one, else the name,
 * either way without a vendor prefix. An account's `/models` rows are keyed by it.
 */
export function codexWireSlug(name: string, cachePath?: string): string {
  const found = resolveConnection("openai-codex", name, cachePath);
  return normalizeCodexModel(found.ok ? found.connection.externalModelId : name);
}
