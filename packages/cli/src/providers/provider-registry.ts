/**
 * Provider Registry for Local LLM Providers
 *
 * Supports Ollama and other OpenAI-compatible local providers.
 * Extensible via configuration - no code changes needed to add new providers.
 *
 * New syntax: provider@model[:concurrency]
 * Legacy syntax: prefix/model or prefix:model (with deprecation warnings)
 */

import { getApiKey, getEndpoint as getConfigEndpoint } from "../profile-config.js";
import {
  CUSTOM_URL_PROVIDER,
  hasProviderPrefix,
  isLocalProviderName,
  modelSpecForDisplay,
  modelSpecNamesRawUrl,
  parseModelChain,
  parseModelSpec,
  rawUrlForMessage,
  splitRawUrl,
} from "./model-parser.js";

/**
 * Config-first URL resolution. ~/.claudish/config.json's `endpoints` map
 * wins over the env var, which wins over the static default. Same precedence
 * the TUI's URL editor expects, and matches the apiKeys behavior.
 */
function resolveBaseUrl(envVar: string, fallbackEnvVars: string[], staticDefault: string): string {
  for (const v of [envVar, ...fallbackEnvVars]) {
    const fromConfig = getConfigEndpoint(v);
    if (fromConfig) return fromConfig;
  }
  for (const v of [envVar, ...fallbackEnvVars]) {
    const fromEnv = process.env[v];
    if (fromEnv) return fromEnv;
  }
  return staticDefault;
}

function resolveApiKey(envVar: string): string | undefined {
  // Config wins (set via `s` key in TUI). Env is fallback.
  return getApiKey(envVar) || process.env[envVar] || undefined;
}

export { modelSpecForDisplay } from "./model-parser.js";

export interface LocalProvider {
  name: string;
  baseUrl: string;
  apiPath: string;
  envVar: string;
  prefixes: string[]; // Legacy prefixes for backwards compatibility
  /** Optional API key — sent as Bearer if set. Empty/undefined skips auth.
   *  Useful for LM Studio with "Reachable on local network" + auth enabled,
   *  vLLM started with --api-key, or remote Ollama via reverse proxy. */
  apiKey?: string;
}

export interface ResolvedProvider {
  provider: LocalProvider;
  modelName: string;
  concurrency?: number; // Concurrency limit from model spec
  isLegacySyntax?: boolean; // For deprecation warnings
}

export interface UrlParsedModel {
  /** The server's address, without the API version. */
  baseUrl: string;
  /** `/<version>/chat/completions`, on `baseUrl`. */
  apiPath: string;
  modelName: string;
}

// Built-in provider configurations
const getProviders = (): LocalProvider[] => [
  {
    name: "ollama",
    baseUrl: resolveBaseUrl("OLLAMA_BASE_URL", ["OLLAMA_HOST"], "http://localhost:11434"),
    apiPath: "/v1/chat/completions",
    envVar: "OLLAMA_BASE_URL",
    prefixes: ["ollama/", "ollama:"],
    apiKey: resolveApiKey("OLLAMA_API_KEY"),
  },
  {
    name: "lmstudio",
    baseUrl: resolveBaseUrl("LMSTUDIO_BASE_URL", [], "http://localhost:1234"),
    apiPath: "/v1/chat/completions",
    envVar: "LMSTUDIO_BASE_URL",
    prefixes: ["lmstudio/", "lmstudio:", "mlstudio/", "mlstudio:"], // mlstudio alias for common typo
    apiKey: resolveApiKey("LMSTUDIO_API_KEY"),
  },
  {
    name: "vllm",
    baseUrl: resolveBaseUrl("VLLM_BASE_URL", [], "http://localhost:8000"),
    apiPath: "/v1/chat/completions",
    envVar: "VLLM_BASE_URL",
    prefixes: ["vllm/", "vllm:"],
    apiKey: resolveApiKey("VLLM_API_KEY"),
  },
  {
    name: "mlx",
    baseUrl: resolveBaseUrl("MLX_BASE_URL", [], "http://127.0.0.1:8080"),
    apiPath: "/v1/chat/completions",
    envVar: "MLX_BASE_URL",
    prefixes: ["mlx/", "mlx:"],
    apiKey: resolveApiKey("MLX_API_KEY"),
  },
];

/**
 * Get all registered providers (refreshes env vars on each call)
 */
export function getRegisteredProviders(): LocalProvider[] {
  return getProviders();
}

/**
 * Resolve a model ID to a local provider
 *
 * Supports both new syntax (provider@model) and legacy syntax (prefix/model)
 */
export function resolveProvider(modelId: string): ResolvedProvider | null {
  const providers = getProviders();

  // Try new model parser first
  const parsed = parseModelSpec(modelId);

  // Check if parsed provider is a local provider
  if (isLocalProviderName(parsed.provider)) {
    const provider = providers.find((p) => p.name.toLowerCase() === parsed.provider.toLowerCase());

    if (provider) {
      return {
        provider,
        modelName: parsed.model,
        concurrency: parsed.concurrency,
        isLegacySyntax: parsed.isLegacySyntax,
      };
    }
  }

  // Legacy: check prefix patterns for backwards compatibility
  for (const provider of providers) {
    for (const prefix of provider.prefixes) {
      if (modelId.startsWith(prefix)) {
        // Check for concurrency suffix
        let modelName = modelId.slice(prefix.length);
        let concurrency: number | undefined;

        const concurrencyMatch = modelName.match(/^(.+):(\d+)$/);
        if (concurrencyMatch) {
          modelName = concurrencyMatch[1];
          concurrency = Number.parseInt(concurrencyMatch[2], 10);
        }

        return {
          provider,
          modelName,
          concurrency,
          isLegacySyntax: true,
        };
      }
    }
  }

  return null;
}

/**
 * Check if a model ID matches any local provider pattern
 */
export function isLocalProvider(modelId: string): boolean {
  // Try model parser first
  const parsed = parseModelSpec(modelId);
  if (isLocalProviderName(parsed.provider)) {
    return true;
  }

  // Check legacy prefix patterns
  if (resolveProvider(modelId) !== null) {
    return true;
  }

  // Check URL patterns
  if (parseUrlModel(modelId) !== null) {
    return true;
  }

  return false;
}

/**
 * Split a model named by its web address into the server and the model.
 *
 * With an API version in the path, everything before it is the server's address
 * and everything after it the model: `http://host/gw/v1/org/model`. Without one,
 * the whole path is the model, so a name with a slash works as typed
 * (`http://host:8000/org/model`) and the version is `v1`. A server behind a path
 * prefix is therefore named with its version.
 *
 * Null for a spec that is no address, and for an address that names no model
 * (`http://host/`, `http://host/v1`). User name, password and query are not in the
 * answer: {@link rawUrlSpecRefusal} refuses an address that carries them.
 */
export function parseUrlModel(modelId: string): UrlParsedModel | null {
  const parts = splitRawUrl(modelId);
  if (parts === null) return null;
  const { url, prefix, version = "v1", model } = parts;
  let modelName: string;
  try {
    modelName = model.map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  // The address of the chat endpoint itself names no model.
  if (!modelName || modelName === "chat/completions") return null;
  return {
    baseUrl: [url.origin, ...prefix].join("/"),
    apiPath: `/${version}/chat/completions`,
    modelName,
  };
}

/** What two spellings of one address have in common: server, path and model. Null for no address. */
export function rawUrlKey(spec: string): string | null {
  const parsed = parseUrlModel(spec);
  return parsed && JSON.stringify([parsed.baseUrl, parsed.apiPath, parsed.modelName]);
}

/**
 * A `--model` value as a resume command prints it. An address whose path is not shown
 * (`modelSpecForDisplay`) names another server without it, so it is not printed.
 */
export function modelSpecForResume(spec: string): string {
  const shown = modelSpecForDisplay(spec);
  return rawUrlKey(shown) === rawUrlKey(spec) ? shown : "<the same web address>";
}

/**
 * The refusal for a request that names an address the launch did not choose. The
 * request's model can come from a file of the working directory, and a model typed in
 * `/model` arrives the same way.
 */
export function unchosenRawUrlRefusal(spec: string): string {
  return (
    `the request names a model at ${splitRawUrl(spec)?.url.origin}, which this launch did not choose, so nothing was sent there. ` +
    "A project's settings or agent file can name a model, and claudish cannot tell that from one you typed in /model. " +
    "To use the address, start claudish with --model <address>, or give it a slot in the --models file of claudish serve."
  );
}

/**
 * Why a raw-URL spec among `specs` cannot be served, or null. The one check of every
 * surface that takes a model spec, so an address that names no model never reaches
 * another provider.
 *
 * An address with a user name, password or query is refused rather than sent
 * without them: claudish sends no credential to a raw URL, and the server's own
 * refusal would not say why. An address in a `+` chain is refused, so a plus sign in
 * a model's name never starts another provider. The message shows the address by its
 * origin only.
 */
export function rawUrlSpecRefusal(specs: readonly string[]): string | null {
  for (const spec of specs) {
    const address = parseModelChain(spec).find(modelSpecNamesRawUrl);
    if (address === undefined) continue;
    const reason = rawUrlProblem(spec, address);
    if (reason) return `${rawUrlForMessage(parseModelSpec(address).model)} ${reason}`;
  }
  return null;
}

function rawUrlProblem(spec: string, address: string): string | null {
  if (spec.includes("+")) {
    return "has a + beside it. A web address stands alone, never in a + chain. Write a + in the model's own name as %2B.";
  }
  const parts = splitRawUrl(address);
  if (parts && /%(?![0-9a-f]{2})/i.test(parts.url.pathname)) {
    return "has a % that starts no escape. Write a % in the model's name as %25.";
  }
  const parsed = parseUrlModel(address);
  if (!parts || !parsed) {
    const org = parts?.model.length === 0 && parts.prefix.length > 0;
    return (
      "names no model. Write the model after the address: http://host:port/<model>, or http://host:port/v1/<model>." +
      (org
        ? ` A model named like an API version needs the version before it: /v1/org/${parts.version}.`
        : "")
    );
  }
  const { url } = parts;
  if (url.username || url.password || url.search) {
    return "carries a user name, a password or a query, which claudish never sends to a raw URL. Remove it, or declare the server under customEndpoints in ~/.claudish/config.json with its apiKey or headers, and use <name>@<model>.";
  }
  if (url.hash || address.includes("#")) return "has a # part, which a web address cannot carry.";
  if (hasProviderPrefix(parsed.modelName)) {
    return "names a model with an @ inside, which claudish cannot send.";
  }
  return null;
}

/**
 * Create an ad-hoc provider config for URL-based models
 */
export function createUrlProvider(parsed: UrlParsedModel): LocalProvider {
  return {
    name: CUSTOM_URL_PROVIDER,
    baseUrl: parsed.baseUrl,
    apiPath: parsed.apiPath,
    envVar: "",
    prefixes: [],
  };
}
