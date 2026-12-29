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
  isLocalProviderName,
  parseModelChain,
  parseModelSpec,
  rawUrlForMessage,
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

/** A path segment that names an API version: `v1`, `v3`, `v1beta`. */
const API_VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta)\d*)?$/i;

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
  const parsed = parseModelSpec(modelId);
  if (parsed.provider !== CUSTOM_URL_PROVIDER) return null;

  try {
    const url = new URL(parsed.model);
    const segments = url.pathname.split("/").filter(Boolean);
    const versionAt = segments.findIndex((segment) => API_VERSION_SEGMENT.test(segment));
    const modelName = segments
      .slice(versionAt + 1)
      .map(decodeURIComponent)
      .join("/");
    if (!modelName) return null;

    const prefix = segments
      .slice(0, Math.max(versionAt, 0))
      .map((segment) => `/${segment}`)
      .join("");
    const version = segments[versionAt] ?? "v1";
    return {
      baseUrl: `${url.protocol}//${url.host}${prefix}`,
      apiPath: `/${version}/chat/completions`,
      modelName,
    };
  } catch {
    return null;
  }
}

/**
 * Why a raw-URL spec among `specs` (each may be a `+` chain) cannot be served, or
 * null. The one check of every surface that takes a model spec, so an address
 * that names no model never reaches another provider.
 *
 * An address with a user name, password or query is refused rather than sent
 * without them: claudish sends no credential to a raw URL, and the server's own
 * refusal would not say why. The message shows the address by its origin only.
 */
export function rawUrlSpecRefusal(specs: readonly string[]): string | null {
  for (const spec of specs) {
    for (const element of parseModelChain(spec)) {
      const parsed = parseModelSpec(element);
      if (parsed.provider !== CUSTOM_URL_PROVIDER) continue;
      const shown = rawUrlForMessage(parsed.model);
      if (parseUrlModel(element) === null) {
        return `${shown} names no model. Write the model after the address: http://host:port/<model>, or http://host:port/v1/<model>.`;
      }
      const url = new URL(parsed.model);
      if (url.username || url.password || url.search) {
        return `${shown} carries a user name, a password or a query, which claudish never sends to a raw URL. Remove it, or declare the server under customEndpoints in ~/.claudish/config.json with its apiKey or headers, and use <name>@<model>.`;
      }
    }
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
