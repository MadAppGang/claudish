/**
 * Model Parser - Unified syntax for provider@model:concurrency
 *
 * New syntax: provider@model[:concurrency]
 * Examples:
 *   openrouter@<vendor>/<model>  - Explicit OpenRouter
 *   google@<model>               - Direct Google API
 *   g@<model>                    - Direct Google API (shortcut)
 *   ollama@<model>:3             - Ollama with concurrency 3
 *   ollama@<model>:0             - Ollama with no limits
 *   oc/<model>                   - Legacy prefix syntax (explicit, deprecated)
 *
 * Provider shortcuts (case-insensitive) are each definition's `shortcuts` in
 * BUILTIN_PROVIDERS ({@link PROVIDER_SHORTCUTS}); `claudish --help` lists them.
 *
 * A name with no provider is not ROUTED here. The parser's answer only decides
 * whether it reaches `route()`, which calculates the chain from the user's rules
 * and the cloud models catalog; `proxyRouteDecision` (native-route.ts) is that
 * gate. What each form parses to:
 *   URL, `provider@model`, legacy prefix -> that provider, explicit: no chain
 *   a `nativeModelPatterns` match        -> that provider, a known `vendor/`
 *                                           stripped (`openai/<id>` → `<id>`);
 *                                           not explicit, so still routed
 *   `anthropic/<id>`                     -> native-anthropic; the proxy sends the
 *                                           id to OpenRouter verbatim
 *   `poe:<id>`                           -> poe; the proxy's Poe step serves it
 *   an unknown `vendor/`                 -> `unknown`; routed
 *   Claude Code's own names (`opus`, `claude-*`), `""`, `@model`
 *                                        -> native-anthropic: Claude Code's own
 *                                           auth, never routed
 *   anything else (`o4-mini`)            -> {@link AUTO_ROUTE_PROVIDER}; routed
 */

/**
 * The parser's answer for a bare name it cannot attribute to anyone: no `/`, no
 * native pattern matched, and not a name Claude Code owns (`o4-mini`,
 * `no-such-model-xyz`). It is NOT a claudish provider, and nothing may look it up
 * as one: `route()` decides which provider serves the name, from the user's rules
 * and the cloud models catalog.
 *
 * Why not `"unknown"`: that value already means "a `vendor/` with no known vendor"
 * (`foo/bar`) to `getMissingKeyError` and the advisor label, and it keeps that
 * meaning. `auto-route` is the code's existing word for "routing chooses" (the
 * stats invocation mode), and no provider or provider shortcut carries the name.
 */
export const AUTO_ROUTE_PROVIDER = "auto-route";

/**
 * Parsed model specification
 */
export interface ParsedModel {
  /**
   * Normalized provider name (lowercase). For a name with no explicit provider
   * this may also be one of the parser's own values, none of them a provider:
   * `custom-url`, `unknown` (a `vendor/` with no known vendor), or
   * {@link AUTO_ROUTE_PROVIDER} (a bare name `route()` decides).
   */
  provider: string;
  /** Model name/ID (without provider prefix) */
  model: string;
  /** Original full model string */
  original: string;
  /** Concurrency limit for local providers (undefined = use default, 0 = no limit) */
  concurrency?: number;
  /** Whether this used legacy syntax (for deprecation warnings) */
  isLegacySyntax: boolean;
  /** Whether provider was explicitly specified (vs auto-detected) */
  isExplicitProvider: boolean;
  /** `+pro` / `+standard` on the spec (removed from `model`). See `wire-markers.ts`. */
  mode?: WireMode;
  /** `#<speed>` on the spec (removed from `model`). */
  speed?: WireSpeed;
}

/**
 * Provider shortcut mappings — derived from BUILTIN_PROVIDERS.
 * Re-exported for backward compatibility.
 */
import { isClaudeCodeModelName, normalizeNativeModelSpec } from "./claude-code-aliases.js";
import {
  getLegacyPrefixPatterns as _getLegacyPrefixPatterns,
  getNativeModelPatterns as _getNativeModelPatterns,
  getShortcuts as _getShortcuts,
  isDirectApiProvider as _isDirectApiProvider,
  isLocalTransport,
} from "./provider-definitions.js";
import { type WireMarkers, splitWireMarkers } from "./wire-markers.js";
import type { WireMode, WireSpeed } from "./wire-request.js";

export const PROVIDER_SHORTCUTS: Record<string, string> = _getShortcuts();

/** The raw-URL provider: `http(s)://…` or `custom-url@http(s)://…`. It has no definition. */
export const CUSTOM_URL_PROVIDER = "custom-url";

/** A model spec that is a web address, with or without its provider name. */
const RAW_URL_SPEC = /^(?:custom-url@)?(https?:\/\/.*)$/i;

const PROVIDER_PREFIX = /^[^@]+@/;

/**
 * Whether a model spec names its provider: text before its first "@".
 *
 * A bare `includes("@")` is wrong because a wire id may itself start with "@"
 * (OpenRouter presets: `@preset/example`). That id names no provider, while
 * `or@@preset/example` does.
 */
export function hasProviderPrefix(spec: string): boolean {
  return PROVIDER_PREFIX.test(spec);
}

/**
 * Local providers (no API key needed) — derived from BUILTIN_PROVIDERS.
 */
export const LOCAL_PROVIDERS = {
  has(name: string): boolean {
    return isLocalTransport(name);
  },
};

/**
 * Providers that support direct API access — derived from BUILTIN_PROVIDERS.
 */
export const DIRECT_API_PROVIDERS = {
  has(name: string): boolean {
    return _isDirectApiProvider(name);
  },
};

/**
 * Native model prefixes — derived from BUILTIN_PROVIDERS.
 */
export const NATIVE_MODEL_PATTERNS = _getNativeModelPatterns();

/**
 * Legacy prefix patterns — derived from BUILTIN_PROVIDERS.
 */
export const LEGACY_PREFIX_PATTERNS = _getLegacyPrefixPatterns();

/**
 * Separator for a ROUTE CHAIN — an ordered list of explicit specs to try in turn:
 *
 *   zgo@minimax-m2.5+mm@MiniMax-M2.5+or@minimax/minimax-m2.5
 *
 * Why a chain form exists at all: `team` and `create_session` spawn child
 * claudish processes with an EXPLICIT spec rather than the bare name, because a
 * bare name makes the child re-resolve credentials and open its own 1Password SDK
 * client — and that handshake is arbitrated machine-wide, so N children racing it
 * means N-1 denials or N sequential dialogs (see `auth/credentials/prehydrate.ts`).
 * Explicitness is what buys one dialog per run. But an explicit spec is also a
 * chain of ONE, so those children had no fallback: `isRetryableError` is reachable
 * only from `FallbackHandler`, which is only built for a name the child routes
 * itself. A spent subscription, a rotated key, or a capability rejection killed the
 * model outright, where the same request served interactively would have fallen
 * through. This form carries the parent's whole chain across the process boundary
 * with every element still explicit, so both properties hold at once.
 *
 * `+` rather than `,` (already the advisor/team list separator) or `|` (needs shell
 * quoting when a user copies a spawn line out of a log). Verified against the live
 * catalog: 0 of 764 model ids contain a `+`.
 */
export const MODEL_CHAIN_SEPARATOR = "+";

/**
 * Split a `--model` value into its ordered candidates.
 *
 * A string with no separator yields a one-element array, so callers can treat
 * every model value as a chain without branching. Empty segments are dropped —
 * a trailing separator is a formatting artifact, not a request for a null
 * candidate.
 */
export function parseModelChain(modelSpec: string): string[] {
  const parts = modelSpec
    .split(MODEL_CHAIN_SEPARATOR)
    .map((s) => s.trim())
    .filter(Boolean);
  // `+` also marks a request mode (`cx@gpt-6-sol+pro`, see `wire-markers.ts`).
  // A segment that is ONLY a mode word, optionally followed by `#<speed>` or
  // `:N`, is that marker on the spec before it, never a chain element: every
  // element a chain carries is an explicit `provider@model` spec.
  const merged: string[] = [];
  for (const part of parts) {
    if (merged.length > 0 && MODE_MARKER_SEGMENT.test(part)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}+${part}`;
    } else {
      merged.push(part);
    }
  }
  return merged.length > 0 ? merged : [modelSpec];
}

const MODE_MARKER_SEGMENT = /^(pro|standard)(#[a-z]+)?(:\d+)?$/i;

/**
 * True when a model spec routes to the raw-URL `custom-url` provider: some element of
 * its chain (`a+b+c`) resolves to `custom-url` (`https://host/…`, `custom-url@https://…`),
 * so claudish would connect to the host in the spec. Parsed with `parseModelSpec` itself,
 * not a prefix test, so it stays faithful to what routing does.
 *
 * The ONE check for a model chosen by a checkout rather than by the user: a working
 * directory's `.env` (`dotenv-allowlist.ts`) and a project `.claudish.json` profile
 * (`project-models.ts`) both refuse such a spec.
 */
export function modelSpecNamesRawUrl(modelSpec: string): boolean {
  return parseModelChain(modelSpec).some(
    (element) => parseModelSpec(element.trim()).provider === CUSTOM_URL_PROVIDER
  );
}

/**
 * Parse a model specification string
 *
 * Supports both new and legacy syntax:
 * - New: provider@model[:concurrency]
 * - Legacy: prefix/model or prefix:model
 *
 * NOTE: this parses ONE spec. A chain value (`a+b+c`) must be split with
 * {@link parseModelChain} first — the CLI does that at the argument boundary, so
 * everything downstream of arg parsing still sees a single spec.
 *
 * @param modelSpec - The model specification string
 * @returns Parsed model information
 */
export function parseModelSpec(modelSpec: string): ParsedModel {
  // Mode and speed markers are not part of any model id: strip them first, so
  // every consumer (routing, --probe, validation) sees the model alone. An
  // invalid marker is left in place and fails as an unknown model, or is
  // refused with its own message by the proxy, which splits markers strictly.
  let markers: WireMarkers | undefined;
  try {
    markers = splitWireMarkers(modelSpec);
  } catch {
    markers = undefined;
  }
  if (markers && (markers.mode || markers.speed)) {
    const parsed = parseModelSpecWithoutMarkers(markers.spec);
    return {
      ...parsed,
      original: modelSpec,
      ...(markers.mode ? { mode: markers.mode } : {}),
      ...(markers.speed ? { speed: markers.speed } : {}),
    };
  }
  return parseModelSpecWithoutMarkers(modelSpec);
}

function parseModelSpecWithoutMarkers(modelSpec: string): ParsedModel {
  const original = modelSpec;

  // Check for URL-style model (http:// or https://). Ahead of the @ syntax: an
  // address is kept whole, so a `:N` at its end stays part of the model name.
  const rawUrl = RAW_URL_SPEC.exec(modelSpec)?.[1];
  if (rawUrl !== undefined) {
    // `custom-url` is a raw-URL provider: claudish connects to the host in the spec. The
    // credential authority has no notion of where a model spec came from, so it cannot
    // deny a repo-chosen host on its own. The guarantee that a spec reaching here was not
    // chosen by an unreviewed checkout is enforced where a checkout can name a model:
    //   - `dotenv-allowlist.ts`: its `.env`, and every model variable of a claudish inside
    //     Claude Code, which the `env` of its `.claude/settings.json` can set;
    //   - `project-models.ts`: a profile in its `.claudish.json`;
    //   - `routing-rules.ts`: a routing rule never routes here (the credential filter);
    //   - `proxy-server.ts`: the model of a request, which Claude Code also takes from a
    //     settings file, an agent, a command or a skill. Only an address the launch chose
    //     is served (`rawUrlKey`).
    // An address must come from the user's terminal, a flag, a `claudish serve` slot or the user's
    // own config.
    return {
      provider: CUSTOM_URL_PROVIDER,
      model: rawUrl,
      original,
      isLegacySyntax: false,
      isExplicitProvider: true,
    };
  }

  // Check for new @ syntax: provider@model[:concurrency]
  const atMatch = modelSpec.match(/^([^@]+)@(.+)$/);
  if (atMatch) {
    const providerPart = atMatch[1].toLowerCase();
    let modelPart = atMatch[2];
    let concurrency: number | undefined;

    // Check for concurrency suffix on local providers
    const concurrencyMatch = modelPart.match(/^(.+):(\d+)$/);
    if (concurrencyMatch) {
      modelPart = concurrencyMatch[1];
      concurrency = Number.parseInt(concurrencyMatch[2], 10);
    }

    // Resolve provider shortcut
    const provider = PROVIDER_SHORTCUTS[providerPart] || providerPart;

    return {
      provider,
      model: modelPart,
      original,
      concurrency,
      isLegacySyntax: false,
      isExplicitProvider: true,
    };
  }

  // Check for legacy prefix patterns
  const lowerSpec = modelSpec.toLowerCase();
  for (const { prefix, provider, stripPrefix } of LEGACY_PREFIX_PATTERNS) {
    if (lowerSpec.startsWith(prefix)) {
      const model = stripPrefix ? modelSpec.slice(prefix.length) : modelSpec;

      // Check for concurrency suffix on local providers
      let concurrency: number | undefined;
      let modelName = model;
      if (LOCAL_PROVIDERS.has(provider)) {
        const concurrencyMatch = model.match(/^(.+):(\d+)$/);
        if (concurrencyMatch) {
          modelName = concurrencyMatch[1];
          concurrency = Number.parseInt(concurrencyMatch[2], 10);
        }
      }

      return {
        provider,
        model: modelName,
        original,
        concurrency,
        isLegacySyntax: true,
        isExplicitProvider: true,
      };
    }
  }

  // No explicit provider - try to detect native provider from model name
  for (const { pattern, provider } of NATIVE_MODEL_PATTERNS) {
    if (pattern.test(modelSpec)) {
      // For patterns that match "provider/model", strip the provider prefix
      const slashIndex = modelSpec.indexOf("/");
      const model = slashIndex > 0 ? modelSpec.slice(slashIndex + 1) : modelSpec;

      return {
        provider,
        model,
        original,
        isLegacySyntax: false,
        isExplicitProvider: false,
      };
    }
  }

  // Unknown vendor/model format - require explicit provider
  // Use openrouter@vendor/model if you want OpenRouter
  if (modelSpec.includes("/")) {
    return {
      provider: "unknown",
      model: modelSpec,
      original,
      isLegacySyntax: false,
      isExplicitProvider: false,
    };
  }

  // No "/" and no pattern matched. Claude Code's own names (`opus`, `opusplan`,
  // `sonnet[1m]`, `best`) are served on its own auth by the native passthrough.
  // `""` and `@model` are not model names at all: they keep the native answer
  // they always had, and the harness rejects them. Every other bare name
  // (`o4-mini`, a typo) is routed: the native passthrough serves none of them,
  // so sending one there only ever earned an Anthropic 404.
  return {
    provider: lastResortProvider(modelSpec),
    model: modelSpec,
    original,
    isLegacySyntax: false,
    isExplicitProvider: false,
  };
}

/**
 * The provider for a bare name no `/` and no pattern claimed: native-anthropic
 * for Claude Code's names and for `""` / `@model`, else {@link AUTO_ROUTE_PROVIDER}.
 * Trimmed, as `isClaudeCodeModelName` is, so a whitespace-only value counts as
 * empty.
 */
function lastResortProvider(modelSpec: string): string {
  const name = modelSpec.trim();
  const isNative = name === "" || name.startsWith("@") || isClaudeCodeModelName(name);
  return isNative ? "native-anthropic" : AUTO_ROUTE_PROVIDER;
}

/**
 * Check if a provider is a local provider
 */
export function isLocalProviderName(provider: string): boolean {
  return LOCAL_PROVIDERS.has(provider.toLowerCase());
}

/** A server the user runs or names by its address: requests to it have no price. */
export function isUnpricedServer(provider: string): boolean {
  return isLocalProviderName(provider) || provider === CUSTOM_URL_PROVIDER;
}

/**
 * Check if a provider supports direct API access
 */
export function isDirectApiProvider(provider: string): boolean {
  return DIRECT_API_PROVIDERS.has(provider.toLowerCase());
}

/**
 * Get deprecation warning for legacy syntax
 */
export function getLegacySyntaxWarning(parsed: ParsedModel): string | null {
  if (!parsed.isLegacySyntax) {
    return null;
  }

  const newSyntax = `${parsed.provider}@${parsed.model}`;
  return (
    `Deprecation warning: "${parsed.original}" uses legacy prefix syntax.\n` +
    `  Consider using: ${newSyntax}`
  );
}

/**
 * Format a model spec in the new syntax
 */
export function formatModelSpec(provider: string, model: string, concurrency?: number): string {
  let spec = `${provider}@${model}`;
  if (concurrency !== undefined) {
    spec += `:${concurrency}`;
  }
  return spec;
}

/**
 * A listing entry: a `--model` value that names a claudish provider and no
 * model, so the launch lists that provider's models in Claude Code's `/model`.
 * `devin@` lists every chat model a vendor's own provider or a subscription
 * serves (a gateway: its recommended ones); `or@*` lists every chat model.
 */
export interface ListingEntry {
  /** The provider shortcut as typed, lowercased; resolved after endpoint registration. */
  shortcut: string;
  scope: "recommended" | "all";
}

const LISTING_ENTRY = /^([^@\s/:+#]+)@(\*)?$/;

/** `devin@` → {shortcut:"devin", scope:"recommended"}, `or@*` → scope "all"; anything else null. */
export function parseListingEntry(value: string): ListingEntry | null {
  const match = LISTING_ENTRY.exec(value.trim());
  if (!match) return null;
  return { shortcut: (match[1] as string).toLowerCase(), scope: match[2] ? "all" : "recommended" };
}

/** Every `--model` value of one argv, split and classified. */
export interface ParsedModelFlags {
  /** The LAST full spec, native selectors normalized. */
  start?: string;
  /** Only when the deciding value was a routing chain (no listing entry). */
  chain?: string[];
  /** Every earlier full spec on a lineup launch, argv order. */
  pinned: string[];
  /** Listing entries in flag order; one per shortcut, `*` winning. */
  listings: ListingEntry[];
  /** True when at least one listing entry was given. */
  hasLineup: boolean;
}

export type ModelFlagsResult =
  | { ok: true; value: ParsedModelFlags }
  | { ok: false; message: string };

/**
 * A raw URL as a message may show it: "<a raw URL at ORIGIN>" and nothing past
 * the host, because its userinfo, path or query can carry a credential.
 */
export function rawUrlForMessage(rawUrl: string): string {
  try {
    return `<a raw URL at ${new URL(rawUrl).origin}>`;
  } catch {
    return "<a raw URL>";
  }
}

/** A path segment that names an API version: `v1`, `v3`, `v1beta`. */
const API_VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta)\d*)?$/i;

/** A web address split at its API version, path segments as written, or null for no address. */
export function splitRawUrl(
  modelSpec: string
): { url: URL; prefix: string[]; version: string | undefined; model: string[] } | null {
  const parsed = parseModelSpec(modelSpec);
  if (parsed.provider !== CUSTOM_URL_PROVIDER) return null;
  let url: URL;
  try {
    url = new URL(parsed.model);
  } catch {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  const versionAt = segments.findIndex((segment) => API_VERSION_SEGMENT.test(segment));
  return {
    url,
    prefix: segments.slice(0, Math.max(versionAt, 0)),
    version: segments[versionAt],
    model: segments.slice(versionAt + 1),
  };
}

/**
 * A model spec as the terminal, a log and Claude Code are shown it. A web address is
 * its origin and its model, `http://host:port/<model>`: a path before the model can
 * carry a credential. Every other spec is unchanged.
 */
export function modelSpecForDisplay(modelSpec: string): string {
  const parts = splitRawUrl(modelSpec);
  return parts ? `${parts.url.origin}/${parts.model.join("/")}` : modelSpec;
}

/** A model spec as a message or a log line may show it: each URL element by its origin only. */
export function modelSpecForMessage(value: string): string {
  return parseModelChain(value)
    .map((element) => {
      const parsed = parseModelSpec(element);
      return parsed.provider === CUSTOM_URL_PROVIDER ? rawUrlForMessage(parsed.model) : element;
    })
    .join("+");
}

/**
 * Why a full spec cannot be a pinned row of a lineup launch, or null. Reads the
 * parser only: a pinned row must name a claudish provider explicitly, and that
 * provider must be one whose models can be listed.
 */
function pinnedSpecRefusal(spec: string): string | null {
  const parsed = parseModelSpec(spec);
  if (parsed.provider === CUSTOM_URL_PROVIDER) {
    return `--model ${modelSpecForMessage(spec)}: a raw URL cannot be listed in /model. Declare the endpoint under customEndpoints and list it by name (--model <name>@).`;
  }
  if (parsed.provider === "native-anthropic") {
    return `--model ${spec}: a Claude model cannot be listed beside the start model, because Claude Code lists Claude's own models in /model already. Drop it, or give it as the last --model to start on it.`;
  }
  if (!parsed.isExplicitProvider) {
    if (parsed.provider === "unknown") {
      return `--model ${spec}: "${spec}" names no claudish provider to list. Use <provider>@${spec}, for example openrouter@${spec}.`;
    }
    return `--model ${spec}: a bare model name names no provider to list. Use <provider>@${spec}, or give it as the last --model to start on it.`;
  }
  return null;
}

/**
 * Split and classify every `--model` value of one argv. Pure: no provider
 * registry is read, so it runs before endpoint registration.
 *
 * With no listing entry the answer is today's: the LAST value decides,
 * `start` is its first element and `chain` its elements when it is a routing
 * chain; earlier values are ignored. With a listing entry the launch has a
 * lineup: the last full spec starts it, every earlier full spec is a pinned
 * row, and a routing chain or a full spec that cannot be a row is refused.
 */
export function parseModelFlags(values: readonly string[]): ModelFlagsResult {
  const listings: ListingEntry[] = [];
  const fullSpecs: string[][] = [];
  const raw: string[] = [];
  for (const value of values) {
    const entry = parseListingEntry(value);
    if (entry) {
      const earlier = listings.find((l) => l.shortcut === entry.shortcut);
      if (earlier) {
        if (entry.scope === "all") earlier.scope = "all";
      } else {
        listings.push(entry);
      }
      continue;
    }
    fullSpecs.push(parseModelChain(value).map(normalizeNativeModelSpec));
    raw.push(value);
  }

  if (listings.length === 0) {
    const last = fullSpecs[fullSpecs.length - 1];
    if (!last) return { ok: true, value: { pinned: [], listings: [], hasLineup: false } };
    return {
      ok: true,
      value: {
        start: last[0],
        ...(last.length > 1 ? { chain: last } : {}),
        pinned: [],
        listings: [],
        hasLineup: false,
      },
    };
  }

  for (let i = 0; i < fullSpecs.length; i++) {
    if ((fullSpecs[i] as string[]).length > 1) {
      return {
        ok: false,
        message: `--model ${modelSpecForMessage(raw[i] as string)}: a + routing chain cannot be combined with a listing entry. Give one model per --model.`,
      };
    }
  }
  const specs = fullSpecs.map((chain) => chain[0] as string);
  const pinned = specs.slice(0, -1);
  for (const spec of pinned) {
    const refusal = pinnedSpecRefusal(spec);
    if (refusal) return { ok: false, message: refusal };
  }
  return {
    ok: true,
    value: {
      ...(specs.length > 0 ? { start: specs[specs.length - 1] } : {}),
      pinned,
      listings,
      hasLineup: true,
    },
  };
}
