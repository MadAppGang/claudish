import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EFFORT_LEVELS, isEffortLevel } from "./adapters/base-api-format.js";
import { isClaudishPlaceholderCredential } from "./auth/claudish-placeholder.js";
import { keySourcesSearched } from "./auth/credentials/key-sources.js";
import { setCredentialPromptRole } from "./auth/credentials/prompt-role.js";
import {
  CODE_MODE_ENV_VAR,
  CODE_MODE_SETTINGS,
  DEFAULT_CODE_MODE_SETTING,
  parseCodeModeSetting,
} from "./code-mode/policy.js";
import { ENV } from "./config.js";
import { realValueFor } from "./env-placeholder.js";
import { setStderrQuiet } from "./logger.js";
import {
  type ModelDoc,
  getAvailableModels,
  getModelsByProvider,
  getProviderList,
  getRecommendedModels,
  getTop100Models,
  loadModelInfo,
  searchModels,
} from "./model-loader.js";
import { parseModelParams } from "./model-params.js";
import { compareByReleaseDateDesc, isPickableProvider } from "./model-selector.js";
import { isModelVarSetByClaudish } from "./model-vars-env.js";
import {
  type CredentialLookup,
  type ProbeChainLink,
  type ProbeDroppedLink,
  probeChainFrom,
  refusedLinkOf,
  resultLinksFrom,
  routingFieldsFrom,
} from "./probe/probe-chain.js";
import { startProbeDebugLog } from "./probe/probe-debug-log.js";
import {
  type ModelResult as PrintableModelResult,
  printProbeResults,
} from "./probe/probe-results-printer.js";
import type {
  ProbeAppState,
  ProbeLinkState,
  ProbeModelResult,
  ProbeStepState,
} from "./probe/probe-tui-app.js";
import { startProbeTui } from "./probe/probe-tui-runtime.js";
import {
  getRunModelMapping,
  loadConfig,
  readCodeMode,
  readProOnUltracode,
} from "./profile-config.js";
import { usableProfileModels } from "./project-models.js";
import { API_KEY_MAP } from "./providers/api-key-map.js";
import { type KeyProvenance, resolveCredentialProvenance } from "./providers/api-key-provenance.js";
import { MODEL_CATALOG_NAME } from "./providers/catalog-name.js";
import { normalizeNativeModelSpec } from "./providers/claude-code-aliases.js";
import { parseContextWindow } from "./providers/context-window-limit.js";
import { ensureEndpointsRegistered } from "./providers/endpoint-registration.js";
import { explainRouteSettled } from "./providers/explain-route-settled.js";
import { describeMuseSigningSource } from "./providers/meta-muse/muse-credentials.js";
import {
  modelSpecForDisplay,
  parseListingEntry,
  parseModelChain,
  parseModelFlags,
  parseModelSpec,
  rawUrlForMessage,
} from "./providers/model-parser.js";
import { NATIVE_NOT_PROBED } from "./providers/native-route.js";
import { fetchOllamaModels } from "./providers/ollama-discovery.js";
import { type ProbeResult, describeProbeState, probeLink } from "./providers/probe-live.js";
import {
  type ProbeSendRefusal,
  type ProbeTarget,
  describeDropped,
  probeSendRefusal,
  probeTargets,
} from "./providers/probe-runner.js";
import {
  BUILTIN_PROVIDERS,
  type ProviderDefinition,
  getProviderByName,
} from "./providers/provider-definitions.js";
import { rawUrlSpecRefusal } from "./providers/provider-registry.js";
import { resolveProviderSlug } from "./providers/provider-slug-resolve.js";
import {
  type RouteExplanation,
  type RouteWarning,
  type RuleScope,
  TIER_LABEL,
} from "./providers/routing-rules.js";
import { nativeShortcutForVendor, renderRecommendedText } from "./recommended-listing.js";
import { setRecoveryFlagOverrides } from "./recovery/settings.js";
import { redactSecrets } from "./redact.js";
import { cliAnsi } from "./theme/ansi.js";
import type { ClaudishConfig, ModelTier } from "./types.js";
import { VERSION } from "./version.js";
// Re-export from centralized provider-resolver for backwards compatibility
export {
  resolveModelProvider,
  validateApiKeysForModels,
  getMissingKeyError,
  getMissingKeysError,
  getMissingKeyResolutions,
  requiresOpenRouterKey,
  isLocalModel,
  type ProviderCategory,
  type ProviderResolution,
} from "./providers/provider-resolver.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Get current version
 */
export function getVersion(): string {
  return VERSION;
}

/**
 * Clear writable claudish caches (pricing, LiteLLM, recommended models).
 * Called when --models-refresh flag is used.
 *
 * NOTE: We intentionally do NOT delete `cloud-models-catalog-v3.json`, the cloud
 * models catalog cache. Deleting it would force a cold re-warm on every
 * --models-refresh call. `all-models.json` is not ours to delete either: older
 * claudish builds still read it. The same holds for `recommended-models-cache.json`,
 * the pre-`-v2` recommended list that older builds still read and write.
 */
function clearAllModelCaches(): void {
  const cacheDir = join(homedir(), ".claudish");
  if (!existsSync(cacheDir)) return;

  const cachePatterns = ["pricing-cache.json", "recommended-models-cache-v2.json"];
  let cleared = 0;

  try {
    const files = readdirSync(cacheDir);
    for (const file of files) {
      if (cachePatterns.includes(file)) {
        unlinkSync(join(cacheDir, file));
        cleared++;
      }
    }
    if (cleared > 0) {
      console.error(`🗑️  Cleared ${cleared} cache file(s)`);
    }
  } catch (error) {
    console.error(`Warning: Could not clear caches: ${error}`);
  }
}

/**
 * Parse the --advisor flag value.
 * Format: "model1,model2,model3:collector"
 *   - Split on last ":" → advisors | collector
 *   - No ":" → default collector = "haiku"
 *   - Trailing ":" → no collector (raw concat)
 *   - Single advisor → no collector (passthrough)
 */
export function parseAdvisorFlag(value: string): {
  models: string[];
  collector: string | null;
  /**
   * True only when `collector` is the default `"haiku"` supplied above (2+
   * models, no ":"), not a collector the user typed. Startup drops a defaulted
   * collector that cannot be called, but refuses a named one (advisor-startup.ts).
   */
  collectorDefaulted: boolean;
} {
  const colonIdx = value.lastIndexOf(":");
  let advisorPart: string;
  let collectorPart: string | undefined;

  if (colonIdx >= 0) {
    advisorPart = value.slice(0, colonIdx);
    collectorPart = value.slice(colonIdx + 1).trim();
  } else {
    advisorPart = value;
    collectorPart = undefined;
  }

  const models = advisorPart
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let collector: string | null;
  if (models.length <= 1) {
    collector = null;
  } else if (collectorPart === undefined) {
    collector = "haiku";
  } else if (collectorPart === "") {
    collector = null;
  } else {
    collector = collectorPart;
  }

  return {
    models,
    collector,
    collectorDefaulted: models.length > 1 && collectorPart === undefined,
  };
}

// ─── The passthrough token rule, as a pure function ──────────────────────────
//
// `parseArgs` decides, token by token, what is claudish's own flag, what is a value,
// what is forwarded to Claude Code, and what is a positional PROMPT. That last class
// is the dangerous one for a caller that builds an argv for an interactive child: a
// positional token makes claudish run print mode (`-p`), so `--allowedTools Read Bash`
// — two values for one flag — silently becomes a one-shot run with the prompt "Bash".
//
// `classifyPassthroughTokens` states the same rule without running anything, so the MCP
// server can refuse such `claude_flags` before a spawn. `cli-passthrough-walker.test.ts`
// runs both on one table of inputs and scans `parseArgs`'s source for every flag it
// matches, so the two cannot drift.

/**
 * How many tokens one of claudish's own flags consumes, as `parseArgs` implements it:
 *
 * - `none`        — the flag alone.
 * - `value`       — the next token, whatever it looks like (`args[++i]`).
 * - `value-if-any`— the next token when one exists; with none, `parseArgs` does not
 *                   match the flag at all and forwards it to Claude Code.
 * - `optional`    — the next token when it does not start with `-`.
 * - `query`       — the next token when it does not start with `--`.
 * - `variadic`    — every following token up to the next one starting with `-`.
 *
 * The flags in `CLAUDISH_EXITING_FLAGS` end the process inside `parseArgs` (they print
 * and exit), so they are never compared against it; they are listed so the walker
 * still consumes their values correctly.
 */
export type ClaudishFlagArity =
  | "none"
  | "value"
  | "value-if-any"
  | "optional"
  | "query"
  | "variadic";

export const CLAUDISH_FLAG_ARITY: Readonly<Record<string, ClaudishFlagArity>> = {
  "--model": "value",
  "-m": "value",
  "--model-opus": "value",
  "--model-sonnet": "value",
  "--model-haiku": "value",
  "--model-subagent": "value",
  "--model-pinned": "none",
  "--claude-subscription-pin": "none",
  "--port": "value",
  "--auto-approve": "none",
  "-y": "none",
  "--no-auto-approve": "none",
  "--dangerous": "none",
  "--interactive": "none",
  "-i": "none",
  "--debug-claudish": "none",
  "-d": "none",
  "--recovery-ui": "none",
  "--no-recovery-ui": "none",
  "--recovery": "none",
  "--no-recovery": "none",
  "--no-debug-claudish": "none",
  "--log-debug": "none",
  "--log-level": "value",
  "--quiet": "none",
  "-q": "none",
  "--verbose": "none",
  "-v": "none",
  "--json": "none",
  "--monitor": "none",
  "--advisor": "value",
  "--stdin": "none",
  "--free": "none",
  "--models-refresh": "none",
  "--models-skip-update": "none",
  "--profile": "value",
  "--default-provider": "optional",
  "--anthropic-api-billing": "none",
  "--classifier-model": "value",
  "--classifier-provider": "value",
  "--model-params": "value",
  "--effort-override": "value",
  "--context-window": "value",
  "--pro-on-ultracode": "none",
  "--no-pro-on-ultracode": "none",
  "--code-mode": "value",
  "--accept-served-model": "none",
  "--op-env": "value",
  "--op": "value",
  "--cost-track": "none",
  "--cost-audit": "none",
  "--cost-reset": "none",
  "--version": "none",
  "--help": "none",
  "-h": "none",
  "--help-ai": "none",
  "--init": "none",
  "--probe": "variadic",
  "--models-top": "none",
  "--providers": "none",
  "--models": "query",
  "-s": "query",
  "--models-search": "query",
  "--summarize-tools": "none",
  "--log-off": "none",
  "--log-diag": "value-if-any",
  "--team": "value-if-any",
  "--mode": "value-if-any",
  "--keep": "none",
  "-f": "value-if-any",
  "--file": "value-if-any",
};

/** Flags `parseArgs` also accepts in `--flag=value` form, consuming nothing more. */
export const CLAUDISH_INLINE_VALUE_FLAGS = ["--default-provider", "--op-env", "--op"] as const;

/** Flags that make `parseArgs` print and exit, so no comparison can reach past them. */
export const CLAUDISH_EXITING_FLAGS = [
  "--log-debug",
  "--version",
  "--help",
  "-h",
  "--help-ai",
  "--init",
  "--probe",
  "--models-top",
  "--providers",
  "--models",
  "-s",
  "--models-search",
] as const;

/**
 * The value rule for a flag claudish does not know: it consumes the next token iff
 * that token exists and does not start with `-`. Shared by `parseArgs` and the walker.
 */
export function passthroughFlagTakesValue(next: string | undefined): boolean {
  return next !== undefined && !next.startsWith("-");
}

export type PassthroughTokenKind =
  | "claudish-flag"
  | "claudish-value"
  | "passthrough-flag"
  | "passthrough-value"
  | "separator"
  | "positional";

export interface ClassifiedToken {
  index: number;
  token: string;
  kind: PassthroughTokenKind;
}

export interface PassthroughClassification {
  tokens: ClassifiedToken[];
  /** Every positional token, including all tokens after a `--` separator. */
  positionals: string[];
  /** What `parseArgs` forwards to Claude Code, in order (its `claudeArgs`). */
  passthrough: string[];
  /** Index of a `--` separator, or null. */
  separatorAt: number | null;
}

/** How many tokens after index `i` one of claudish's own flags consumes. */
function claudishValueCount(
  arity: ClaudishFlagArity,
  tokens: readonly string[],
  i: number
): number {
  const next = tokens[i + 1];
  switch (arity) {
    case "value":
    case "value-if-any":
      return next === undefined ? 0 : 1;
    case "optional":
      return passthroughFlagTakesValue(next) ? 1 : 0;
    case "query":
      return next && !next.startsWith("--") ? 1 : 0;
    case "variadic": {
      let n = 0;
      while (i + 1 + n < tokens.length && !(tokens[i + 1 + n] as string).startsWith("-")) n++;
      return n;
    }
    default:
      return 0;
  }
}

/**
 * The arity `parseArgs` applies to `arg` with `next` following, or undefined when it
 * forwards `arg` to Claude Code. A bare `--resume` (no id) is claudish's session picker.
 */
function claudishArityFor(arg: string, next: string | undefined): ClaudishFlagArity | undefined {
  if (CLAUDISH_INLINE_VALUE_FLAGS.some((f) => arg.startsWith(`${f}=`))) return "none";
  if (arg === "--resume") return next === undefined || next.startsWith("-") ? "none" : undefined;
  if (!Object.hasOwn(CLAUDISH_FLAG_ARITY, arg)) return undefined;
  const arity = CLAUDISH_FLAG_ARITY[arg] as ClaudishFlagArity;
  // `parseArgs` matches these only when a value follows; alone, they fall through.
  return arity === "value-if-any" && next === undefined ? undefined : arity;
}

/**
 * Classify the token at `i` and any values it consumes. Returns the index of the next
 * unclassified token, or -1 when `tokens[i]` is a `--` separator.
 */
function classifyStep(
  tokens: readonly string[],
  i: number,
  push: (index: number, kind: PassthroughTokenKind) => void
): number {
  const arg = tokens[i] as string;
  const next = tokens[i + 1];
  const arity = claudishArityFor(arg, next);
  if (arity !== undefined) {
    push(i, "claudish-flag");
    const n = claudishValueCount(arity, tokens, i);
    for (let k = 1; k <= n; k++) push(i + k, "claudish-value");
    return i + n + 1;
  }
  if (arg === "--") return -1;
  if (!arg.startsWith("-")) {
    push(i, "positional");
    return i + 1;
  }
  push(i, "passthrough-flag");
  if (!passthroughFlagTakesValue(next)) return i + 1;
  push(i + 1, "passthrough-value");
  return i + 2;
}

function summarizeClassification(
  tokens: ClassifiedToken[],
  separatorAt: number | null
): PassthroughClassification {
  const forwarded = new Set<PassthroughTokenKind>([
    "passthrough-flag",
    "passthrough-value",
    "positional",
  ]);
  return {
    tokens,
    positionals: tokens.filter((t) => t.kind === "positional").map((t) => t.token),
    passthrough: tokens.filter((t) => forwarded.has(t.kind)).map((t) => t.token),
    separatorAt,
  };
}

/**
 * Classify `tokens` exactly as `parseArgs` would walk them, without side effects.
 *
 * A `--` makes every following token positional (`parseArgs` forwards them and marks a
 * positional prompt when any follow). A bare `--resume` (no value) is claudish's
 * session picker; `--resume <id>` is forwarded with its id.
 */
export function classifyPassthroughTokens(tokens: readonly string[]): PassthroughClassification {
  const out: ClassifiedToken[] = [];
  const push = (index: number, kind: PassthroughTokenKind) =>
    out.push({ index, token: tokens[index] as string, kind });
  let separatorAt: number | null = null;
  let i = 0;
  while (i < tokens.length) {
    const after = classifyStep(tokens, i, push);
    if (after === -1) {
      separatorAt = i;
      break;
    }
    i = after;
  }
  if (separatorAt !== null) {
    push(separatorAt, "separator");
    for (let j = separatorAt + 1; j < tokens.length; j++) push(j, "positional");
  }
  return summarizeClassification(out, separatorAt);
}

/**
 * Parse CLI arguments and environment variables
 */
export async function parseArgs(args: string[]): Promise<ClaudishConfig> {
  const config: Partial<ClaudishConfig> & { claudeArgs: string[] } = {
    model: undefined, // Will prompt interactively if not provided
    autoApprove: true, // Auto-approve enabled by default (confirmed on first run)
    dangerous: false,
    interactive: false, // Single-shot mode by default
    debug: false, // No debug logging by default
    logLevel: "info", // Default to info level (structured logging with truncated content)
    quiet: undefined, // Will be set based on mode (true for single-shot, false for interactive)
    jsonOutput: false, // No JSON output by default
    monitor: false, // Monitor mode disabled by default
    stdin: false, // Read prompt from stdin instead of args
    freeOnly: false, // Show all models by default
    noLogs: false, // Always-on structural logging enabled by default
    diagMode: "auto" as const, // Auto-detect best diagnostic output mode
    claudeArgs: [],
  };

  // Check for environment variable overrides
  // Priority order: CLAUDISH_MODEL (Claudish-specific) > ANTHROPIC_MODEL (Claude Code standard)
  // CLI --model flag will override both (handled later in arg parsing)
  const claudishModel = process.env[ENV.CLAUDISH_MODEL];
  const anthropicModel = process.env[ENV.ANTHROPIC_MODEL];

  if (claudishModel) {
    config.model = claudishModel; // Claudish-specific takes priority
  } else if (anthropicModel && !isModelVarSetByClaudish(process.env, "ANTHROPIC_MODEL")) {
    // Fall back to Claude Code standard. A value a parent claudish set for its
    // own child (and recorded) is not the user's choice: a nested launch with
    // no --model does not start on the parent's model.
    config.model = anthropicModel;
  }

  // Parse model mappings from env vars
  // Priority: CLAUDISH_MODEL_* (highest) > ANTHROPIC_DEFAULT_* / CLAUDE_CODE_SUBAGENT_MODEL (fallback)
  // Each tier's source is kept beside it, for a launch that refuses the tier.
  const tierSources: NonNullable<ClaudishConfig["modelTierSources"]> = {};
  config.modelTierSources = tierSources;
  const tierFromEnv = (tier: ModelTier, names: readonly string[]): string | undefined => {
    for (const name of names) {
      const value = process.env[name];
      if (value) {
        tierSources[tier] = name;
        return value;
      }
    }
    return undefined;
  };
  config.modelOpus = tierFromEnv("opus", [
    ENV.CLAUDISH_MODEL_OPUS,
    ENV.ANTHROPIC_DEFAULT_OPUS_MODEL,
  ]);
  config.modelSonnet = tierFromEnv("sonnet", [
    ENV.CLAUDISH_MODEL_SONNET,
    ENV.ANTHROPIC_DEFAULT_SONNET_MODEL,
  ]);
  config.modelHaiku = tierFromEnv("haiku", [
    ENV.CLAUDISH_MODEL_HAIKU,
    ENV.ANTHROPIC_DEFAULT_HAIKU_MODEL,
  ]);
  config.modelSubagent = tierFromEnv("subagent", [
    ENV.CLAUDISH_MODEL_SUBAGENT,
    ENV.CLAUDE_CODE_SUBAGENT_MODEL,
  ]);

  const envPort = process.env[ENV.CLAUDISH_PORT];
  if (envPort) {
    const port = Number.parseInt(envPort, 10);
    if (!Number.isNaN(port)) {
      config.port = port;
    }
  }

  // Check for tool summarization env var
  const envSummarizeTools = process.env[ENV.CLAUDISH_SUMMARIZE_TOOLS];
  if (envSummarizeTools === "true" || envSummarizeTools === "1") {
    config.summarizeTools = true;
  }

  // Load diagMode + debug from settings file (lowest priority — env/CLI override)
  try {
    const fileConfig = loadConfig();
    if (fileConfig.diagMode && ["auto", "logfile", "off"].includes(fileConfig.diagMode)) {
      config.diagMode = fileConfig.diagMode;
    }
    // `"debug": true` in config.json makes every run behave like `-d`.
    if (fileConfig.debug === true) {
      config.debug = true;
    }
  } catch {}

  // Check for diagnostic mode env var (overrides settings file)
  const envDiagMode = process.env[ENV.CLAUDISH_DIAG_MODE]?.toLowerCase();
  if (envDiagMode && ["auto", "logfile", "off"].includes(envDiagMode)) {
    config.diagMode = envDiagMode as typeof config.diagMode;
  }

  // CLAUDISH_DEBUG env var (overrides settings file, still below the CLI flag).
  // Accepts 1/true to enable, 0/false to force-disable (so a globally-set
  // config.debug can be turned off for a single run via the environment).
  const envDebug = process.env[ENV.CLAUDISH_DEBUG]?.toLowerCase();
  if (envDebug === "1" || envDebug === "true") {
    config.debug = true;
  } else if (envDebug === "0" || envDebug === "false") {
    config.debug = false;
  }

  // If debug was enabled via config/env (not the CLI flag, which handles this
  // inline), default the log level to `debug` too — the `-d` flag does the same.
  // `--log-level` later in the arg loop still overrides this.
  if (config.debug && config.logLevel === "info") {
    config.logLevel = "debug";
  }

  // Every `--model` value, in argv order, for the listing-entry check after the loop.
  const modelValues: string[] = [];
  // The models of the first `--probe` list. Set: this run is a probe.
  let probeSpecs: string[] | undefined;
  // Arguments after that list that a probe leaves out: a later list, prompt text.
  const notProbed: string[] = [];

  // Parse command line arguments
  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === "--model" || arg === "-m") {
      const modelArg = args[++i];
      if (!modelArg) {
        console.error("--model requires a value");
        printAvailableModels();
        process.exit(1);
      }
      // A `--model` value may be a CHAIN (`zgo@m+mm@M`) — the ordered, already
      // credential-filtered candidate list a parent process pins onto a spawned
      // child (see MODEL_CHAIN_SEPARATOR). Split it HERE, at the boundary, and
      // keep `config.model` a single spec: every downstream consumer — key
      // validation, session naming, the status line, the env handed to Claude
      // Code — then behaves exactly as it does for an ordinary `--model`, and
      // only the proxy needs to know a chain exists. A plain value yields a
      // one-element chain, so this costs nothing in the common case.
      // Read before the split: an address inside a chain is refused, not cut.
      const addressRefusal = rawUrlSpecRefusal([modelArg]);
      if (addressRefusal) {
        console.error(`[claudish] Error: --model: ${addressRefusal}`);
        process.exit(1);
      }
      // Native SELECTORS (`internal`, `default`) are normalized to the tier they
      // select before anything downstream sees them — Claude Code exits 1 on the
      // selector and 0 on the tier. See normalizeNativeModelSpec.
      // Each `--model` replaces the model AND the chain: a later single spec
      // must not leave an earlier value's chain behind for the readers that
      // take `modelChain` before `model`.
      const chain = parseModelChain(modelArg).map(normalizeNativeModelSpec);
      config.model = chain[0]; // Accept any model ID
      if (chain.length > 1) config.modelChain = chain;
      else delete config.modelChain;
      modelValues.push(modelArg);
    } else if (arg === "--model-pinned") {
      // Written by a parent claudish on the pane child it spawns with a pinned
      // `--model` (pane-launch.ts): the pin is a routing chain the parent gathered
      // for a bare name, so its elements are routed hops. Parsed from any argv and
      // left out of `--help`; index.ts honours it only in a pane child
      // (`modelPinnedHonoured`) and drops it, with a debug line, anywhere else.
      config.modelPinned = true;
    } else if (arg === "--claude-subscription-pin") {
      // Written by the MCP server on run_prompt's print child for a `claude@`
      // spec, whose model reaches the child as the bare name: it keeps the
      // explicit choice of the Claude subscription across that boundary, so the
      // child signs login-only whatever API-billing opt-in it inherits. It only
      // ever narrows signing to the login, so it is honoured from any argv, and
      // left out of `--help`.
      config.claudeSubscriptionPin = true;
    } else if (arg === "--model-opus") {
      // Model mapping flags
      const val = args[++i];
      if (val) {
        config.modelOpus = val;
        tierSources.opus = "--model-opus";
      }
    } else if (arg === "--model-sonnet") {
      const val = args[++i];
      if (val) {
        config.modelSonnet = val;
        tierSources.sonnet = "--model-sonnet";
      }
    } else if (arg === "--model-haiku") {
      const val = args[++i];
      if (val) {
        config.modelHaiku = val;
        tierSources.haiku = "--model-haiku";
      }
    } else if (arg === "--model-subagent") {
      const val = args[++i];
      if (val) {
        config.modelSubagent = val;
        tierSources.subagent = "--model-subagent";
      }
    } else if (arg === "--port") {
      const portArg = args[++i];
      if (!portArg) {
        console.error("--port requires a value");
        process.exit(1);
      }
      const port = Number.parseInt(portArg, 10);
      if (Number.isNaN(port) || port < 1 || port > 65535) {
        console.error(`Invalid port: ${portArg}`);
        process.exit(1);
      }
      config.port = port;
    } else if (arg === "--auto-approve" || arg === "-y") {
      config.autoApprove = true;
    } else if (arg === "--no-auto-approve") {
      config.autoApprove = false;
    } else if (arg === "--dangerous") {
      config.dangerous = true;
    } else if (arg === "--interactive" || arg === "-i") {
      config.interactive = true;
    } else if (arg === "--debug-claudish" || arg === "-d") {
      config.debug = true;
      // Default to debug log level when --debug-claudish is enabled (can be overridden by --log-level)
      if (config.logLevel === "info") {
        config.logLevel = "debug";
      }
    } else if (arg === "--recovery-ui" || arg === "--no-recovery-ui") {
      // Whether claudish may own a surface — a magmux pane — on which a network
      // outage's reason is legible. The flag layer of the precedence chain
      // `flag > env > project > global > true` that `recovery/settings.ts`
      // implements; the same shape `--debug-claudish` uses two branches up.
      setRecoveryFlagOverrides({ recoveryUi: arg === "--recovery-ui" });
    } else if (arg === "--recovery" || arg === "--no-recovery") {
      // The master switch for the retry ladder ITSELF, independent of the UI.
      // Off restores the pre-recovery behaviour everywhere, byte for byte, which
      // is what makes it the documented CI switch: a scripted `-p` against a
      // dead endpoint goes back to failing in milliseconds instead of holding
      // the request for the whole tier-1 deadline.
      setRecoveryFlagOverrides({ recovery: arg === "--recovery" });
    } else if (arg === "--no-debug-claudish") {
      // Escape hatch when debug is globally enabled (config.json / CLAUDISH_DEBUG):
      // turn the debug file log off for this single run.
      config.debug = false;
    } else if (arg === "--log-debug") {
      // Renamed in v7.13.0. Fail loudly rather than forwarding an unknown flag
      // to `claude`, which would surface as a confusing error from the child.
      console.error(
        "--log-debug was renamed to --debug-claudish (it enables claudish's own debug log, not Claude Code's --debug)."
      );
      process.exit(1);
    } else if (arg === "--log-level") {
      const levelArg = args[++i];
      if (!levelArg || !["debug", "info", "minimal"].includes(levelArg)) {
        console.error("--log-level requires one of: debug, info, minimal");
        process.exit(1);
      }
      config.logLevel = levelArg as "debug" | "info" | "minimal";
    } else if (arg === "--quiet" || arg === "-q") {
      config.quiet = true;
    } else if (arg === "--verbose" || arg === "-v") {
      config.quiet = false;
      // Also remember it so we can forward --verbose to the child `claude` in
      // single-shot/print mode. Claude Code hard-errors on
      // `--print --output-format stream-json` WITHOUT `--verbose`, so a
      // machine consumer (e.g. madbench) that passes --verbose must have it
      // reach `claude`, not just claudish. Forwarded post-parse (see below)
      // once we know whether this is a single-shot session.
      config._sawVerbose = true;
    } else if (arg === "--json") {
      config.jsonOutput = true;
    } else if (arg === "--monitor") {
      config.monitor = true;
    } else if (arg === "--advisor") {
      const modelsArg = args[++i];
      if (!modelsArg) {
        console.error(
          "--advisor requires a comma-separated list of models (e.g., 'gemini-3-pro,grok-3')"
        );
        process.exit(1);
      }
      // The flag splits at its last ":", which every address holds.
      const address = /https?:\/\/[^\s,]+/i.exec(modelsArg)?.[0];
      if (address) {
        console.error(
          `[claudish] Error: --advisor takes no web address (${rawUrlForMessage(address)}). Declare the server under customEndpoints in ~/.claudish/config.json and use <name>@<model>.`
        );
        process.exit(1);
      }
      const parsed = parseAdvisorFlag(modelsArg);
      config.advisorModels = parsed.models;
      config.advisorCollector = parsed.collector;
      config.advisorCollectorDefaulted = parsed.collectorDefaulted;
      // NOT `config.monitor = true`. Monitor forces every request to
      // NativeHandler (proxy-server.ts:564), which made `--advisor --model
      // grok-4.6` serve grok from api.anthropic.com. The advisor is its own
      // independent flag now; the launch bits a no-model advisor session still
      // needs from monitor are handled by isAdvisorNativeSession().
      config.advisor = true;
    } else if (arg === "--stdin") {
      config.stdin = true;
    } else if (arg === "--free") {
      config.freeOnly = true;
    } else if (arg === "--models-refresh") {
      // Force-refresh model caches. Consumed by the --models-top/--models
      // branches below AND (after the launcher warm step lands) by
      // warmCatalogIfNeeded() to bypass the TTL check.
      config.forceUpdate = true;
    } else if (arg === "--models-skip-update") {
      // Skip the launcher catalog warm step entirely. No runtime effect yet —
      // wired up by a later commit that introduces warmCatalogIfNeeded().
      config.skipModelsUpdate = true;
    } else if (arg === "--profile") {
      const profileArg = args[++i];
      if (!profileArg) {
        console.error("--profile requires a profile name");
        process.exit(1);
      }
      config.profile = profileArg;
    } else if (arg === "--default-provider" || arg.startsWith("--default-provider=")) {
      // index.ts strips this flag and exports it as CLAUDISH_DEFAULT_PROVIDER
      // before parseArgs runs (applyDefaultProviderFlag), so this branch fires only
      // for a caller that skipped that step. It consumes the flag and its value so
      // neither leaks to Claude Code as a passthrough arg.
      if (arg === "--default-provider" && i + 1 < args.length && !args[i + 1].startsWith("-")) {
        i++;
      }
    } else if (arg === "--anthropic-api-billing") {
      config.anthropicApiBilling = true;
    } else if (arg === "--classifier-model") {
      // Opt-in: reroute Claude Code's auto-mode permission classifier to this
      // native Claude model on api.anthropic.com. Setting it also enables the
      // passthrough. Matched here (before the catch-all below) so it isn't
      // forwarded to Claude Code as a passthrough arg.
      const cmArg = args[++i];
      if (!cmArg) {
        console.error("--classifier-model requires a model id");
        process.exit(1);
      }
      config.classifierModel = cmArg;
    } else if (arg === "--classifier-provider") {
      const cpArg = args[++i];
      if (!cpArg) {
        console.error("--classifier-provider requires a provider name (e.g. anthropic)");
        process.exit(1);
      }
      config.classifierProvider = cpArg;
    } else if (arg === "--model-params") {
      // Extra request params deep-merged into the outbound payload AFTER the
      // adapter has shaped it, so these win over every adapter default.
      // Repeatable: later occurrences merge over earlier ones.
      const mpArg = args[++i];
      if (!mpArg) {
        console.error("--model-params requires k=v[,k=v...] (e.g. reasoning.mode=pro)");
        process.exit(1);
      }
      try {
        config.modelParams = parseModelParams(mpArg, config.modelParams ?? {});
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    } else if (arg === "--effort-override") {
      // NOT `--effort`. That name belongs to Claude Code and claudish forwards
      // it verbatim in claudeArgs (pinned by cli-passthrough.test.ts); claiming
      // it here would silently stop the child ever seeing it.
      //
      // The two are complementary. `--effort` tells Claude Code what to ASK
      // for, which arrives as output_config.effort and is then clamped to the
      // levels the model advertises. This pins the level VERBATIM and skips
      // that clamp. An escape hatch: the clamp is what keeps an unadvertised
      // level off the wire, so pinning past it can be rejected upstream.
      const effArg = args[++i];
      if (!effArg) {
        console.error(`--effort-override requires a level (${EFFORT_LEVELS.join(", ")})`);
        process.exit(1);
      }
      if (!isEffortLevel(effArg)) {
        console.error(
          `--effort-override "${effArg}" is not a canonical level (${EFFORT_LEVELS.join(", ")}). ` +
            "For a provider-specific value, use --model-params (e.g. --model-params reasoning_effort=<value>)."
        );
        process.exit(1);
      }
      config.effortOverride = effArg;
    } else if (arg === "--context-window") {
      const size = parseContextWindow(args[++i] ?? "");
      if (size === undefined) {
        console.error("--context-window requires a size in tokens (128000, 128k or 1m)");
        process.exit(1);
      }
      config.contextWindow = size;
    } else if (arg === "--pro-on-ultracode") {
      config.proOnUltracode = true;
    } else if (arg === "--no-pro-on-ultracode") {
      // Escape hatch when it is enabled via config/env: off for this run.
      config.proOnUltracode = false;
    } else if (arg === "--code-mode") {
      // Code mode for `openai-codex`: Claude Code's tools offered as one
      // freeform `exec` tool running a script. Precedence below.
      const cmArg = args[++i];
      const setting = parseCodeModeSetting(cmArg);
      if (!setting) {
        console.error(`--code-mode requires one of ${CODE_MODE_SETTINGS.join(", ")}`);
        process.exit(1);
      }
      config.codeMode = setting;
    } else if (arg === "--accept-served-model") {
      // Some connections serve reasoning-off with a DIFFERENT model (Kimi Code
      // k3: thinking off is served by K2.8 Preview — the catalog's
      // `served_model_changes` warning). Without this flag claudish keeps
      // reasoning on and says why; with it, it sends the disable. Exported as
      // env so child claudish processes inherit the choice.
      process.env.CLAUDISH_ACCEPT_SERVED_MODEL = "1";
    } else if (arg === "--op-env" || arg.startsWith("--op-env=")) {
      // The actual 1Password Environment read happens early in index.ts
      // (highest priority). Here we only consume the flag + its value so it
      // isn't forwarded to Claude Code as a passthrough arg. Both forms
      // (`--op-env <id>` and `--op-env=<id>`) are accepted, matching index.ts.
      const v = arg.startsWith("--op-env=") ? arg.slice("--op-env=".length) : args[++i];
      if (!v) {
        console.error("--op-env requires a 1Password Environment ID");
        process.exit(1);
      }
      config.opEnv = v;
    } else if (arg === "--op" || arg.startsWith("--op=")) {
      // The actual 1Password glob import happens early in index.ts
      // (applyOpImport), which strips --op from process.argv before parseArgs
      // runs. This defensive branch only fires if --op somehow reaches parseArgs
      // (e.g. a future code path that doesn't go through applyOpImport): consume
      // the flag + its value so it isn't forwarded to Claude Code as a
      // passthrough arg. Both forms (`--op <glob>` and `--op=<glob>`) accepted,
      // matching index.ts. NOTE: `--op-env` is handled above and `=== "--op"`
      // won't match it, so there's no startsWith collision here.
      const v = arg.startsWith("--op=") ? arg.slice("--op=".length) : args[++i];
      if (!v) {
        console.error("--op requires an op:// glob path");
        process.exit(1);
      }
      config.opImport = v;
    } else if (arg === "--cost-track") {
      // Enable cost tracking for this session
      config.costTracking = true;
      // In monitor mode, we'll track costs instead of proxying
      if (!config.monitor) {
        config.monitor = true; // Switch to monitor mode to track requests
      }
    } else if (arg === "--cost-audit") {
      // Special mode to just show cost analysis
      config.auditCosts = true;
    } else if (arg === "--cost-reset") {
      // Reset accumulated cost statistics
      config.resetCosts = true;
    } else if (arg === "--version") {
      await printVersion();
      process.exit(0);
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (arg === "--help-ai") {
      printAIAgentGuide();
      process.exit(0);
    } else if (arg === "--init") {
      await initializeClaudishSkill();
      process.exit(0);
    } else if (arg === "--probe") {
      // A probe is a diagnostic and never opens a credential dialog. `runCli`
      // already decided `never` from argv; this lowers it for any other caller
      // of parseArgs (`auth/credentials/prompt-role.ts`).
      setCredentialPromptRole("never");
      // Probe models — show fallback chain for each model
      const probeModels: string[] = [];
      while (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        probeModels.push(args[++i]);
      }
      // Support comma-separated: --probe minimax-m2.5,kimi-k2.5,gemini-3.1-pro-preview
      const expandedModels = probeModels.flatMap((m) =>
        m
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      );
      if (expandedModels.length === 0) {
        console.error("--probe requires at least one model name");
        console.error("Usage: claudish --probe minimax-m2.5 kimi-k2.5 gemini-3.1-pro-preview");
        console.error("   or: claudish --probe minimax-m2.5,kimi-k2.5,gemini-3.1-pro-preview");
        process.exit(1);
      }
      // Before anything prints: the probe shows each model as it was typed.
      const rawUrlRefusal = rawUrlSpecRefusal(expandedModels);
      if (rawUrlRefusal) {
        console.error(`[claudish] Error: ${rawUrlRefusal}`);
        process.exit(1);
      }
      // Run after the loop, so the flags that follow the models are parsed too.
      if (probeSpecs) notProbed.push(...expandedModels);
      else probeSpecs = expandedModels;
    } else if (arg === "--models-top") {
      // Show recommended/top models (curated Firebase catalog)
      const hasJsonFlag = args.includes("--json");
      // Read from cliConfig (set by the main argv loop). Fall back to args.includes
      // so behavior is preserved when --models-refresh appears AFTER --models-top in argv.
      const forceUpdate = config.forceUpdate || args.includes("--models-refresh");

      if (forceUpdate) clearAllModelCaches();

      await printRecommendedModels(hasJsonFlag, forceUpdate);
      process.exit(0);
    } else if (arg === "--providers") {
      // List every provider in the Firebase catalog + active-model count.
      const hasJsonFlag = args.includes("--json");
      try {
        const providers = await getProviderList();
        if (hasJsonFlag) {
          console.log(JSON.stringify({ providers, total: providers.length }, null, 2));
        } else {
          console.log(`\nProviders in the ${MODEL_CATALOG_NAME}:\n`);
          console.log("  Slug                 Active models");
          console.log(`  ${"─".repeat(40)}`);
          for (const { slug, count } of providers) {
            console.log(`  ${slug.padEnd(20)} ${String(count).padStart(5)}`);
          }
          console.log("\nUsage:  claudish --models --provider <slug>");
          console.log("        claudish -s <query>                    (fuzzy search)\n");
        }
        process.exit(0);
      } catch (err) {
        console.error(
          `Failed to fetch providers: ${err instanceof Error ? err.message : String(err)}`
        );
        process.exit(1);
      }
    } else if (arg === "--models" || arg === "-s" || arg === "--models-search") {
      // Check for optional search query (next arg that doesn't start with --)
      const nextArg = args[i + 1];
      const hasQuery = nextArg && !nextArg.startsWith("--");
      const query = hasQuery ? args[++i] : null;

      const hasJsonFlag = args.includes("--json");
      // Read from cliConfig (set by the main argv loop). Fall back to args.includes
      // so behavior is preserved when --models-refresh appears AFTER --models in argv.
      const forceUpdate = config.forceUpdate || args.includes("--models-refresh");

      // Pick up --provider <slug> anywhere in the argv. We DON'T consume it
      // from the loop — it's read-once here and harmless to let the outer
      // passthrough swallow it later because we exit before that.
      //
      // Both spellings are read. `--provider=x-ai` used to match nothing, so
      // the flag was silently dropped and the FULL top-100 printed — a wrong
      // answer that looks like a right one, which is the same failure class as
      // the empty-for-a-valid-slug case below.
      const providerIdx = args.indexOf("--provider");
      const inlineProvider = args.find((a) => a.startsWith("--provider="));
      let providerSlug: string | null = null;
      if (inlineProvider) {
        providerSlug = inlineProvider.slice("--provider=".length);
      } else if (providerIdx !== -1) {
        const next = args[providerIdx + 1];
        providerSlug = next && !next.startsWith("--") ? next : "";
      }
      if (providerSlug === "") {
        console.error("--provider needs a slug: claudish --models --provider <slug>");
        console.error("Run `claudish --providers` for the full list.");
        process.exit(1);
      }

      if (forceUpdate) clearAllModelCaches();

      if (query && providerSlug) {
        // --provider is a filter for the catalog browser; searches are
        // already Firebase-scoped and don't take a provider slug.
        console.error(
          "Use --provider together with --models (without a query) to filter the catalog."
        );
        console.error("For keyword search, drop --provider: claudish -s <query>");
        process.exit(1);
      }

      if (query) {
        // Search mode: on-demand Firebase substring search
        await searchAndPrintModels(query, hasJsonFlag);
      } else if (providerSlug) {
        // Provider filter: Firebase catalog trimmed to one provider
        await printByProvider(providerSlug, hasJsonFlag);
      } else {
        // Default --models = top100 ranked Firebase catalog + local footer
        await printTop100(hasJsonFlag);
      }
      process.exit(0);
    } else if (arg === "--summarize-tools") {
      // Summarize tool descriptions to reduce prompt size for local models
      config.summarizeTools = true;
    } else if (arg === "--log-off") {
      // Disable always-on structural logging to ~/.claudish/logs/
      config.noLogs = true;
    } else if (arg === "--log-diag" && i + 1 < args.length) {
      const mode = args[++i].toLowerCase();
      if (["auto", "logfile", "off"].includes(mode)) {
        config.diagMode = mode as typeof config.diagMode;
      }
    } else if (arg === "--team" && i + 1 < args.length) {
      const models = args[++i]
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      config.team = models;
    } else if (arg === "--mode" && i + 1 < args.length) {
      const mode = args[++i].toLowerCase();
      if (["default", "interactive", "json"].includes(mode)) {
        config.teamMode = mode as "default" | "interactive" | "json";
      }
    } else if (arg === "--keep") {
      config.teamKeep = true;
    } else if ((arg === "-f" || arg === "--file") && i + 1 < args.length) {
      config.inputFile = args[++i];
    } else if (arg === "--") {
      // Explicit separator: everything after -- passes directly to Claude Code.
      // This handles edge cases where a value starts with '-' (e.g. a system prompt
      // that begins with a dash, or a flag value that looks like a flag).
      const rest = args.slice(i + 1);
      config.claudeArgs.push(...rest);
      if (rest.length > 0) config._hasPositionalPrompt = true;
      break;
    } else if (arg === "--resume" && (i + 1 >= args.length || args[i + 1]!.startsWith("-"))) {
      // A BARE `--resume` (no session id) opens claudish's own picker.
      //
      // `--resume <id>` is untouched and still passes straight through, because that
      // form is unambiguous and Claude Code handles it. Only the id-less form is
      // intercepted, and intercepting it is a strict improvement: forwarded bare, it
      // makes Claude Code list the sessions of the CURRENT DIRECTORY only, which in a
      // worktree is the one place the session you want almost certainly is not.
      //
      // The flag is deliberately NOT pushed to `claudeArgs` here. The picker resolves a
      // concrete id and `index.ts` appends `--resume <id>` itself, so the child always
      // receives the explicit form.
      config._resumePicker = true;
    } else if (arg.startsWith("-")) {
      // Unknown flag: pass through to Claude Code with value consumed if present.
      // Value consumption rule: if the next token exists and does NOT start with '-',
      // treat it as this flag's value. This handles:
      //   --agent detective          → ['--agent', 'detective']
      //   --effort high              → ['--effort', 'high']
      //   --no-session-persistence   → ['--no-session-persistence']  (no value)
      //   --system-prompt "text"     → ['--system-prompt', 'text']
      //   --allowedTools Bash,Edit   → ['--allowedTools', 'Bash,Edit']
      config.claudeArgs.push(arg);
      // A passthrough -p/--print flag means the user wants single-shot/print
      // mode. Mark it so the interactive default below doesn't flip
      // interactive=true and launch the picker — which would then forward a
      // bare `-p` (no prompt) to the child `claude` and crash with
      // "Input must be provided either through stdin or as a prompt argument
      // when using --print".
      if (arg === "-p" || arg === "--print") {
        config._hasPrintFlag = true;
      }
      if (passthroughFlagTakesValue(args[i + 1])) {
        config.claudeArgs.push(args[++i]);
      }
    } else {
      // Positional argument (prompt text): pass through to Claude Code in order.
      // Example: claudish --model grok "hello world"
      //          → claudeArgs = ['hello world']
      config.claudeArgs.push(arg);
      config._hasPositionalPrompt = true;
      if (probeSpecs) notProbed.push(arg);
    }

    i++;
  }

  if (probeSpecs) {
    if (notProbed.length > 0) {
      // Up to the last `@`: a password can hold any character, a `/` or `,` included.
      const shown = notProbed.map((arg) =>
        redactSecrets(arg.replace(/:\/\/\S*@/g, "://***REDACTED***@"))
      );
      console.error(
        `[claudish] Not probed: ${shown.join(", ")}. Put every model directly after --probe.`
      );
    }
    startProbeDebugLog(config, args);
    const hasJsonFlag = args.includes("--json");
    const noProbeFlag = args.includes("--no-probe");
    let probeTimeoutMs = 40000;
    const probeTimeoutIdx = args.indexOf("--probe-timeout");
    if (probeTimeoutIdx !== -1 && probeTimeoutIdx + 1 < args.length) {
      const raw = args[probeTimeoutIdx + 1];
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isNaN(parsed) && parsed > 0) {
        probeTimeoutMs = parsed * 1000;
      }
    }
    // `--probe` exits inside parseArgs, so it never reaches runCli's
    // registration and never starts a proxy — the two places endpoints are
    // otherwise registered. Without this a bundled (or user-declared)
    // endpoint is absent from the very output whose job is to explain how a
    // model routes, which is the worst possible place for it to be missing.
    ensureEndpointsRegistered();
    await probeModelRouting(probeSpecs, hasJsonFlag, {
      live: !noProbeFlag,
      timeoutMs: probeTimeoutMs,
    });
    process.exit(0);
  }

  // A listing entry (`--model devin@`, `--model 'or@*'`) makes this a lineup
  // launch: the providers' models are listed in Claude Code's /model. The last
  // full spec starts it (none: Claude's default model), every earlier one is a
  // pinned row, and a chain cannot be combined with it. With no listing entry
  // nothing changes: the loop above already gave today's last-wins answer.
  if (modelValues.some((value) => parseListingEntry(value) !== null)) {
    const flags = parseModelFlags(modelValues);
    if (!flags.ok) {
      console.error(`[claudish] Error: ${redactSecrets(flags.message)}`);
      process.exit(1);
    }
    config.model = flags.value.start;
    delete config.modelChain;
    config._modelFlags = flags.value;
  }

  // Determine if this will be interactive mode BEFORE API key check
  // If no prompt provided and not explicitly interactive, default to interactive mode
  // Exception: --stdin mode reads prompt from stdin, so don't default to interactive
  // A "prompt" is a positional arg that appears outside of flag-value pairs.
  // Flags like "--session-id uuid --dangerously-skip-permissions" have no prompt,
  // so they should be interactive too.
  if (!config._hasPositionalPrompt && !config.stdin && !config._hasPrintFlag) {
    config.interactive = true;
  }

  // Forward --verbose to the child `claude` in single-shot mode. claudish
  // consumes --verbose/-v as its own log-verbosity flag (above), so it never
  // reaches `claude` on its own. But Claude Code HARD-ERRORS on
  // `--print --output-format stream-json` unless `--verbose` is also present,
  // so a machine consumer that passes --verbose expects it to reach `claude`.
  // Only forward in non-interactive mode (interactive `claude` rejects
  // --verbose), and dedupe against an explicit passthrough --verbose.
  if (
    config._sawVerbose &&
    !config.interactive &&
    !config.claudeArgs.includes("--verbose") &&
    !config.claudeArgs.includes("-v")
  ) {
    config.claudeArgs.push("--verbose");
  }

  // Remove any placeholder API keys so Claude Code uses its stored credentials.
  // A placeholder is claudish's OWN (a nested claudish session leaves one behind),
  // never a credential: captured into config.anthropicApiKey below it would be
  // handed to NativeHandler, which sends it to api.anthropic.com and gets a 401.
  // --monitor has always scrubbed it; `--advisor` keeps doing so now that it no
  // longer implies monitor.
  // Exact match only: a user's key that merely contains "placeholder" is theirs.
  if (
    (config.monitor || config.advisor) &&
    isClaudishPlaceholderCredential("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY)
  ) {
    delete process.env.ANTHROPIC_API_KEY;
  }

  // Handle monitor mode setup
  if (config.monitor) {
    // Monitor mode: proxies to real Anthropic API for monitoring/debugging
    // Uses Claude Code's native authentication (from `claude auth login`)
    if (!config.quiet) {
      console.log("[claudish] Monitor mode enabled - proxying to real Anthropic API");
      console.log("[claudish] Using Claude Code's native authentication");
      console.log("[claudish] Tip: Run with --debug-claudish to see request/response details");
    }
  }

  // Collect available API keys (NO validation here - validation happens in index.ts AFTER model selection)
  // This ensures we know which model the user wants before checking if they have the right key
  config.openrouterApiKey = process.env[ENV.OPENROUTER_API_KEY];
  // claudish's own placeholder, inherited from a proxied parent, is not a key.
  config.anthropicApiKey = realValueFor("ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY);

  // Set default for quiet mode if not explicitly set
  // Single-shot mode: quiet by default
  // Interactive mode: verbose by default
  // JSON output: always quiet
  if (config.quiet === undefined) {
    config.quiet = !config.interactive;
  }
  if (config.jsonOutput) {
    config.quiet = true; // JSON output mode is always quiet
  }

  // Apply profile model mappings (profile < CLI flags < env vars for override order)
  // Profile provides defaults, CLI flags override, env vars override CLI
  if (
    config.profile ||
    !config.modelOpus ||
    !config.modelSonnet ||
    !config.modelHaiku ||
    !config.modelSubagent
  ) {
    // A project profile's raw-URL tiers are dropped here (project-models.ts).
    const runMapping = getRunModelMapping(config.profile);
    const profileModels = usableProfileModels(runMapping);
    const profileSource =
      runMapping.profileName !== undefined ? `profile "${runMapping.profileName}"` : "a profile";

    // Apply profile models only if not set by CLI flags
    if (!config.modelOpus && profileModels.opus) {
      config.modelOpus = profileModels.opus;
      tierSources.opus = profileSource;
    }
    if (!config.modelSonnet && profileModels.sonnet) {
      config.modelSonnet = profileModels.sonnet;
      tierSources.sonnet = profileSource;
    }
    if (!config.modelHaiku && profileModels.haiku) {
      config.modelHaiku = profileModels.haiku;
      tierSources.haiku = profileSource;
    }
    if (!config.modelSubagent && profileModels.subagent) {
      config.modelSubagent = profileModels.subagent;
      tierSources.subagent = profileSource;
    }
  }

  // proOnUltracode precedence: CLI flag > CLAUDISH_PRO_ON_ULTRACODE env >
  // project ./.claudish.json > global config.json > false. Opt-in, default OFF
  // — a pro preset burns quota faster, so it must never turn itself on.
  if (config.proOnUltracode === undefined) {
    const envVal = process.env.CLAUDISH_PRO_ON_ULTRACODE;
    if (envVal !== undefined) {
      config.proOnUltracode = envVal === "1" || envVal.toLowerCase() === "true";
    } else {
      config.proOnUltracode = readProOnUltracode() === true;
    }
  }

  // codeMode precedence: --code-mode flag > CLAUDISH_CODE_MODE env > project
  // ./.claudish.json > global config.json > auto. An env value other than
  // auto/on/off states nothing and falls through to the config files.
  if (config.codeMode === undefined) {
    config.codeMode =
      parseCodeModeSetting(process.env[CODE_MODE_ENV_VAR]) ??
      readCodeMode() ??
      DEFAULT_CODE_MODE_SETTING;
  }

  return config as ClaudishConfig;
}

/** Format a ModelDoc numeric pricing block for display. */
function formatModelDocPricing(pricing: ModelDoc["pricing"]): string {
  if (!pricing) return "N/A";
  const input = typeof pricing.input === "number" ? pricing.input : undefined;
  const output = typeof pricing.output === "number" ? pricing.output : undefined;
  if (input === undefined && output === undefined) return "N/A";
  if ((input ?? 0) === 0 && (output ?? 0) === 0) return "FREE";
  const avg = ((input ?? 0) + (output ?? 0)) / 2;
  return `$${avg.toFixed(2)}/1M`;
}

/** Format a ModelDoc contextWindow (tokens) for display. */
function formatModelDocContext(ctx?: number): string {
  if (!ctx || ctx <= 0) return "N/A";
  if (ctx >= 1_000_000) return `${Math.round(ctx / 1_000_000)}M`;
  return `${Math.round(ctx / 1000)}K`;
}

/** Short capability badges for a ModelDoc. */
function formatModelDocCaps(caps?: ModelDoc["capabilities"]): string {
  if (!caps) return "·";
  const parts: string[] = [];
  if (caps.tools) parts.push("T");
  if (caps.thinking) parts.push("R");
  if (caps.vision) parts.push("V");
  return parts.length > 0 ? parts.join("") : "·";
}

/**
 * Search Firebase's model catalog and print results.
 * No local full-catalog cache — every call hits the network.
 */
async function searchAndPrintModels(query: string, jsonOutput: boolean): Promise<void> {
  let results: ModelDoc[];
  try {
    console.error(`🔄 Searching the ${MODEL_CATALOG_NAME} for "${query}"...`);
    results = await searchModels(query, 50);
  } catch (error) {
    console.error(
      `❌ Failed to reach the ${MODEL_CATALOG_NAME}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    console.error("   Check your network connection.");
    process.exit(1);
  }

  if (results.length === 0) {
    if (jsonOutput) {
      console.log(JSON.stringify({ query, count: 0, models: [] }, null, 2));
    } else {
      console.log(`No models found matching "${query}"`);
    }
    return;
  }

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          query,
          count: results.length,
          models: results.map((m) => ({
            id: m.modelId,
            provider: m.provider,
            contextWindow: m.contextWindow,
            pricing: m.pricing,
            capabilities: m.capabilities,
            aliases: m.aliases,
            status: m.status,
          })),
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`\nFound ${results.length} matching models:\n`);
  const sorted = [...results].sort(compareByReleaseDateDesc);
  renderModelDocTable(sorted, /* showRank */ false);
  console.log("");
  console.log("Caps: T = tools  R = reasoning  V = vision");
  console.log("");
  console.log("Use any model by its ID: claudish --model <model-id>");
  console.log("Provider shortcuts:      claudish --model or@<id> | google@<id> | oai@<id>");
}

/**
 * Render a flat list of `ModelDoc`s as an indented ranked table using the
 * existing `formatModelDoc*` helpers. Shared between `printTop100` and
 * `printByProvider`.
 */
function renderModelDocTable(models: Array<ModelDoc & { rank?: number }>, showRank: boolean): void {
  const header = showRank
    ? "  #    Model                          Provider    Pricing     Context  Caps  Released"
    : "       Model                          Provider    Pricing     Context  Caps  Released";
  console.log(header);
  console.log(`  ${"─".repeat(90)}`);
  for (const m of models) {
    const rankCell = showRank ? `${String(m.rank ?? "").padStart(3)}  ` : "     ";
    const rawId = m.modelId;
    const id = rawId.length > 30 ? `${rawId.substring(0, 27)}...` : rawId;
    const idPadded = id.padEnd(30);
    const prov = (m.provider || "").padEnd(10);
    const price = formatModelDocPricing(m.pricing).padEnd(10);
    const ctx = formatModelDocContext(m.contextWindow).padEnd(7);
    const caps = formatModelDocCaps(m.capabilities).padEnd(5);
    const released = m.releaseDate ?? "—";
    console.log(`  ${rankCell}${idPadded} ${prov} ${price} ${ctx} ${caps} ${released}`);
  }
}

/**
 * Probe local providers (Ollama daemon, LiteLLM proxy) and print a compact
 * footer. Best-effort — silent on network errors, never throws.
 */
async function printLocalProvidersFooter(): Promise<void> {
  console.log("\nLocal providers");
  console.log(`  ${"─".repeat(70)}`);

  // Ollama probe
  let ollamaLine = "  Ollama:    not running";
  try {
    const ollamaModels = await fetchOllamaModels();
    if (ollamaModels.length > 0) {
      const toolCount = ollamaModels.filter((m: any) => m.supportsTools).length;
      ollamaLine = `  Ollama:    ${ollamaModels.length} models installed (${toolCount} with tools) — use: claudish --model ollama@<name>`;
    }
  } catch {
    // Leave the default "not running" line.
  }
  console.log(ollamaLine);

  // LiteLLM probe — claudish no longer fetches LiteLLM's catalog (Firebase-only
  // catalog rule). Just show whether the env vars are set; users can list
  // models on their own LiteLLM instance.
  let litellmLine = "  LiteLLM:   not configured (set LITELLM_BASE_URL + LITELLM_API_KEY)";
  if (process.env.LITELLM_BASE_URL && process.env.LITELLM_API_KEY) {
    litellmLine = "  LiteLLM:   configured — use: claudish --model litellm@<group>";
  }
  console.log(litellmLine);
}

/**
 * Print the top-100 Firebase-ranked catalog plus a local-providers footer.
 * Replaces the legacy `printAllModels` which mixed Ollama + LiteLLM + the
 * curated recommended list in one wall of text.
 */
async function printTop100(jsonOutput: boolean): Promise<void> {
  let response: Awaited<ReturnType<typeof getTop100Models>>;
  try {
    response = await getTop100Models();
  } catch (error) {
    console.error(
      `❌ Failed to load top-100 models from the ${MODEL_CATALOG_NAME}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    console.error("   Check your network connection.");
    process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(response, null, 2));
    return;
  }

  console.log(
    `\nTop ${response.total} models from the ${MODEL_CATALOG_NAME} (pool: ${response.poolSize} eligible)\n`
  );

  if (response.models.length === 0) {
    console.log("  No eligible models in the catalog.");
  } else {
    const sorted = [...response.models].sort(compareByReleaseDateDesc);
    renderModelDocTable(sorted, /* showRank */ true);
    console.log("");
    console.log("  Caps: T = tools  R = reasoning  V = vision");
  }

  await printLocalProvidersFooter();

  console.log("");
  console.log("Filter by provider: claudish --models --provider <slug>");
  console.log("                    (e.g. opencode-zen, anthropic, openai, google, x-ai)");
  console.log("All providers:      claudish --providers");
  console.log("Search by keyword:  claudish -s <query>");
  console.log("Top recommended:    claudish --models-top");
  console.log("");
}

/**
 * Say what the typed token IS, rather than reporting an empty catalog.
 *
 * Three facts, each printed only when true: the near-miss slugs, the routing
 * prefix the token really belongs to, and where the full vocabulary lives. The
 * `--json` form carries the same three so a script does not have to scrape
 * prose, and both exit non-zero — this is a user error, not an empty result.
 */
function printUnknownProviderSlug(
  typedSlug: string,
  resolved: ReturnType<typeof resolveProviderSlug>,
  catalogSize: number,
  jsonOutput: boolean
): void {
  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          error: `"${typedSlug}" is not a provider slug in the model catalog`,
          provider: typedSlug,
          suggestions: resolved.suggestions.map((s) => s.slug),
          routingPrefixOwner: resolved.routingOwner,
          validSlugs: catalogSize,
        },
        null,
        2
      )
    );
    return;
  }

  console.error(`\n❌ "${typedSlug}" is not a provider slug in the model catalog.`);
  if (resolved.suggestions.length > 0) {
    const list = resolved.suggestions
      .map((s) => `${s.slug} (${s.count} active model${s.count === 1 ? "" : "s"})`)
      .join(", ");
    console.error(`\n   Did you mean: ${list}`);
  }
  if (resolved.routingOwner) {
    console.error(
      `\n   "${typedSlug}" IS a claudish routing prefix for the "${resolved.routingOwner}" provider —` +
        `\n   use it with --model: claudish --model ${typedSlug}@<model-id>` +
        "\n   Routing prefixes and catalog vendor slugs are different vocabularies."
    );
  }
  console.error(`\n   claudish --providers    lists all ${catalogSize} catalog slugs`);
  console.error(
    `   claudish -s ${typedSlug}${" ".repeat(Math.max(1, 12 - typedSlug.length))}searches model ids instead\n`
  );
}

/**
 * Print the Firebase catalog filtered to a single provider slug. No local
 * footer — this view is explicitly scoped by the user and cross-cutting
 * probes would be noise.
 */
async function printByProvider(typedSlug: string, jsonOutput: boolean): Promise<void> {
  // Validate against the catalog's OWN vocabulary before querying it. An
  // unknown token used to produce "No active models found for provider X",
  // which states a fact about the catalog that is false for every token from a
  // different vocabulary — `moonshot` is a routing prefix, and the vendor is in
  // the catalog as `moonshotai`. See providers/provider-slug-resolve.ts.
  //
  // A failure to fetch the list is NOT a validation failure: `resolveProviderSlug`
  // fails open on an empty list, so a catalog outage degrades to the old
  // behaviour rather than to a confident rejection.
  let catalogProviders: Awaited<ReturnType<typeof getProviderList>> = [];
  try {
    catalogProviders = await getProviderList();
  } catch {
    // Fail open — the query below still runs.
  }

  const resolved = resolveProviderSlug(typedSlug, catalogProviders);
  if (resolved.kind === "unknown") {
    printUnknownProviderSlug(typedSlug, resolved, catalogProviders.length, jsonOutput);
    process.exit(1);
  }

  const providerSlug = resolved.canonical ?? typedSlug;
  let models: ModelDoc[];
  try {
    models = await getModelsByProvider(providerSlug);
  } catch (error) {
    console.error(
      `❌ Failed to load the provider list from the ${MODEL_CATALOG_NAME}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    console.error("   Check your network connection.");
    process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify({ provider: providerSlug, count: models.length, models }, null, 2));
    return;
  }

  if (models.length === 0) {
    // A KNOWN slug with nothing active is a different fact from an unknown
    // slug, and has a different remedy, so it keeps its own wording.
    console.log(
      `\nProvider "${providerSlug}" is in the catalog but has no active models right now.`
    );
    console.log("Try `claudish -s <query>` to search the full catalog.\n");
    return;
  }

  console.log(`\nProvider: ${providerSlug} (${models.length} active models)\n`);
  const sorted = [...models].sort(compareByReleaseDateDesc);
  renderModelDocTable(sorted, /* showRank */ false);
  console.log("");
  console.log("  Caps: T = tools  R = reasoning  V = vision");
  console.log("");
  console.log("Use any model:      claudish --model <model-id>");
  console.log("Provider shortcuts: claudish --model or@<id> | google@<id> | oai@<id>");
  console.log("");
}

/**
 * Print the Firebase-backed recommended models list (used by --models-top).
 */
async function printRecommendedModels(jsonOutput: boolean, forceUpdate: boolean): Promise<void> {
  let doc: Awaited<ReturnType<typeof getRecommendedModels>>;
  try {
    doc = await getRecommendedModels({ forceRefresh: forceUpdate });
  } catch (error) {
    console.error(
      `❌ Failed to load recommended models: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    process.exit(1);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(doc, null, 2));
    return;
  }

  console.log(renderRecommendedText(doc, nativeShortcutForVendor));
}

// Legacy OpenRouter catalog updater was removed when claudish switched to
// Firebase for model information. The --models-top and --models commands
// now go directly through `getRecommendedModels()` in model-loader.ts.

/**
 * Print version information.
 *
 * Two renderings, because `--version` has two audiences:
 *  - piped or redirected (`VERSION=$(claudish --version)`, the Homebrew release
 *    test in release.yml) gets the single parseable line it always got, and no
 *    network call;
 *  - a TTY gets the wordmark, the version, and — if npm has a newer build — the
 *    update notice.
 *
 * The update lookup is cache-first (24h, shared with the startup check). On a
 * cold cache it makes ONE short attempt: `--version` must stay quick, so a slow
 * registry costs 1.5s and then prints nothing rather than stalling.
 */
async function printVersion(): Promise<void> {
  if (!process.stdout.isTTY) {
    console.log(`claudish version ${VERSION}`);
    return;
  }

  const { printLogo } = await import("./branding.js");
  printLogo(process.stdout, { version: VERSION, trailingBlankLine: false });

  const { getLatestVersionCached, isUpgrade, formatUpdateNotice } = await import(
    "./update-checker.js"
  );
  const latestVersion = await getLatestVersionCached({ timeoutMs: 1500 });
  if (latestVersion && isUpgrade(latestVersion, VERSION)) {
    console.log("");
    console.log(formatUpdateNotice(VERSION, latestVersion));
  }
  console.log("");
}

/**
 * Probe model routing — show the routing chain `route()` calculates for each
 * model, and probe its hops.
 *
 * The chain comes from `explainRoute`, the function `route()` itself is derived
 * from, so `--probe` shows exactly the chain a request uses: the kept candidates
 * in order, then the candidates the credential, availability and membership
 * filters dropped, each with its outcome. Only kept candidates are probed
 * (`probeTargets`). A native link is never probed: it is the Claude subscription,
 * served on Claude Code's own login, which this process cannot forward
 * (`NATIVE_NOT_PROBED`). A bare Claude name also lists the model's other catalog
 * routes (the Claude API, gateways, re-serving subscriptions) after it, each
 * probed and marked `comparison`: a launch of the name never uses them.
 *
 * Two paths:
 * - JSON path (--json): prints the decisions as JSON to stdout
 * - TUI path (interactive): live-updating progress bars via OpenTUI React on stderr
 */
async function probeModelRouting(
  models: string[],
  jsonOutput: boolean,
  options: { live: boolean; timeoutMs: number } = { live: true, timeoutMs: 40000 }
): Promise<void> {
  type Wiring = {
    formatAdapter: string;
    declaredStreamFormat: string;
    modelTranslator: string;
    contextWindow: number;
    supportsVision: boolean;
    transportOverride: string | null;
    effectiveStreamFormat: string;
    /** How the catalog connection is called, from its wire; absent off-catalog. */
    wireSummary?: string;
  };

  /** One model in `--probe --json`: the routing decision, as `explainRoute` made it. */
  interface ChainProbe {
    model: string;
    /**
     * The parser's provider. Not a routing decision — a bare non-Claude name
     * reads `auto-route` here — so it is reported in JSON only and never rendered.
     */
    nativeProvider: string;
    /** An explicit target: `provider@model`, `poe:<id>` or `anthropic/<id>`. */
    isExplicit: boolean;
    routingSource: RouteExplanation["source"];
    /** `describeRouteExplanation`: the one line `--probe` and the config TUI share. */
    routingExplanation: string;
    via?: RouteExplanation["via"];
    matchedPattern?: string;
    ruleScope?: RuleScope;
    catalog?: RouteExplanation["catalog"];
    catalogSource?: RouteExplanation["catalogSource"];
    fallbackWithheld?: RouteExplanation["fallbackWithheld"];
    /** A bare Claude name: whether the catalog could be read for its comparison routes. */
    comparisonCatalog?: RouteExplanation["comparisonCatalog"];
    outcome: RouteExplanation["outcome"];
    warnings: RouteWarning[];
    /**
     * The kept hops in `route()`'s order. A native target: the Claude subscription's
     * not-probed link first, then its comparison links. `[]` = no route.
     */
    chain: ProbeChainLink[];
    /** Every other candidate, in chain order, with its outcome. Never probed. */
    dropped: ProbeDroppedLink[];
    /** An explicit target's probe, for readers that predate its one-item chain. */
    directProbe?: ProbeResult;
    wiring?: Wiring;
  }

  type LiveProxy = { url: string; shutdown: () => Promise<void> };

  /**
   * The Muse Code credential as a provenance record, through `effectiveLabel`
   * (the channel for a credential that is not an env var). `probe` is THIS
   * hop's own result: read after the request, its `signedWith` names the login
   * that signed it. Lines (`describeMuseSigningSource`):
   * `Key  Muse Code borrowed copy · Muse Code Power Usage  (signed this probe request)`,
   * `Key  Muse Code login rejected  (Meta rejected the Muse Code login (HTTP 401): …)`,
   * `Key  no claudish Muse Code login  (this process reads login files only, …)`.
   */
  function museKeyProvenance(probe?: ProbeResult): KeyProvenance {
    const muse = describeMuseSigningSource({
      ...(probe?.signedWith ? { signedWith: probe.signedWith } : {}),
      // Signed, then failed for another reason (a 5xx, a timeout): say how.
      ...(probe && probe.state !== "live" ? { failure: describeProbeState(probe) } : {}),
      probed: probe !== undefined,
    });
    return {
      envVar: "",
      hasValue: muse.present,
      effectiveMasked: null,
      effectiveSource: muse.detail,
      effectiveLabel: muse.label,
      layers: [],
    };
  }

  /**
   * The chain's provenance was read BEFORE the live requests. A muse@ hop's is
   * read again AFTER them, from that hop's own probe result, so its Key line
   * names the login that signed THAT request (or that it was rejected). Both
   * the `--json` and the TUI/printer paths call this once their probes settle.
   *
   * A read-at-use key (the Claude API's) is read only when its hop is sent, so
   * before the send its provenance can say only "not read yet"; read again
   * after, it names the source and masked value of the key that signed.
   */
  function refreshMuseProvenance(chain: ProbeChainLink[]): void {
    for (const link of chain) {
      if (link.provider === "meta-muse-code") link.provenance = museKeyProvenance(link.probe);
      else if (link.probe && getProviderByName(link.provider)?.vaultKeyReadAtUse === true) {
        const provenance = probeCredentials.provenanceFor(link.provider);
        if (provenance) link.provenance = provenance;
      }
    }
  }

  /**
   * The remedy a credential-less row shows.
   *
   * Reads it off the PROVENANCE rather than naming providers here: a record that
   * carries an `effectiveLabel` is one whose credential is not an environment
   * variable at all (Vertex, whose Google Cloud project comes from the ADC file
   * or `gcloud config`), and for those the variable name is the wrong
   * instruction — its `effectiveSource` is the sentence that names both
   * remedies. Everyone else keeps the bare variable name they always had.
   */
  function credentialHintFrom(
    provenance: KeyProvenance | undefined,
    envVar: string | undefined
  ): string | undefined {
    if (provenance?.effectiveLabel) return provenance.effectiveSource;
    return envVar;
  }

  /**
   * Where `--probe` reads a provider's credential remedy and key provenance. The
   * credential DECISION is not here: `explainRoute` asked the credential
   * authority, exactly as `route()` does, and a dropped candidate carries its
   * verdict. This only names the key a user would set.
   */
  const probeCredentials: CredentialLookup = {
    hintFor(provider) {
      if (getProviderByName(provider)?.isLocal) return "enable local provider in global config";
      // A dropped no-login muse@ row names the login fix, not an env var it has none of.
      if (provider === "meta-muse-code") return describeMuseSigningSource().detail;
      const keyInfo = API_KEY_MAP[provider];
      if (!keyInfo?.envVar) return undefined;
      return credentialHintFrom(
        resolveCredentialProvenance(provider, keyInfo.envVar, keyInfo.aliases),
        keyInfo.envVar
      );
    },
    provenanceFor(provider) {
      // muse@ signs with a login, never an env var: its Key line names the
      // source and the tier (contract §4.3 item 5), from files and process
      // state only, so a probe in role `never` asks no Keychain question.
      if (provider === "meta-muse-code") return museKeyProvenance();
      const keyInfo = API_KEY_MAP[provider];
      return keyInfo?.envVar
        ? resolveCredentialProvenance(provider, keyInfo.envVar, keyInfo.aliases)
        : undefined;
    },
    searchedFor(provider) {
      // A read-at-use key (the Claude API's) is found or not at send time, so its
      // row says where claudish looked when none was there.
      return getProviderByName(provider)?.vaultKeyReadAtUse === true
        ? keySourcesSearched().join(", ")
        : undefined;
    },
  };

  /** One model's decision, its rows, and the hops a probe sends requests down. */
  interface ModelProbe {
    modelInput: string;
    explanation: RouteExplanation;
    chain: ProbeChainLink[];
    dropped: ProbeDroppedLink[];
    /** Each kept hop's probe target, beside the chain link its result lands on. */
    targets: Array<{ target: ProbeTarget; link: ProbeChainLink }>;
  }

  /** The routing decision for one model (shared by both paths). */
  async function explainForProbe(modelInput: string): Promise<ModelProbe> {
    const explanation = await explainRouteSettled(modelInput, { comparison: true });
    const { chain, dropped } = probeChainFrom(explanation, probeCredentials);
    // Targets and probed links are both in chain order, so the i-th target is
    // the i-th probed link. Paired by POSITION: two hops may share a provider and
    // a wire id (`or@x#fast`, `or@x`). The Claude subscription's link is never
    // probed, so it has no target.
    const probed = chain.filter((link) => !link.notProbed);
    const targets = probeTargets(explanation).map((target, i) => ({ target, link: probed[i] }));
    // Shown, never sent: a target keeps the whole address.
    for (const link of chain) {
      link.modelSpec = modelSpecForDisplay(link.modelSpec);
      if (link.wireId) link.wireId = modelSpecForDisplay(link.wireId);
    }
    return { modelInput: modelSpecForDisplay(modelInput), explanation, chain, dropped, targets };
  }

  /**
   * Whether a target may be sent: a read-at-use key is read now, and one that
   * cannot be read (a reported failure or a thrown read), or is not there,
   * refuses the send for that target only (`probeSendRefusal`).
   */
  async function sendRefusalFor(target: ProbeTarget): Promise<ProbeSendRefusal | null> {
    const { credentials } = await import("./auth/credentials/authority.js");
    return probeSendRefusal(target.provider, (name) => credentials.resolveForUse(name));
  }

  /** A link whose send was refused leaves the chain and joins the dropped rows. */
  function dropRefusedLink(
    probe: ModelProbe,
    link: ProbeChainLink,
    refusal: ProbeSendRefusal
  ): ProbeDroppedLink {
    const hint =
      refusal.outcome === "no-credential" ? probeCredentials.hintFor(link.provider) : undefined;
    const entry: ProbeDroppedLink = {
      ...refusedLinkOf(link, refusal),
      ...(hint ? { credentialHint: hint } : {}),
    };
    probe.chain = probe.chain.filter((l) => l !== link);
    probe.dropped.push(entry);
    return entry;
  }

  /** One live request down one kept hop. `probeSpec` is final, so no second pinning. */
  function probeTarget(proxyUrl: string, target: ProbeTarget): Promise<ProbeResult> {
    return probeLink(
      proxyUrl,
      {
        provider: target.provider,
        modelSpec: target.probeSpec,
        hasCredentials: true,
        ...(target.hopOrigin ? { hopOrigin: target.hopOrigin } : {}),
      },
      options.timeoutMs
    ).catch(
      (e): ProbeResult => ({
        state: "error",
        latencyMs: 0,
        errorMessage: String(e instanceof Error ? e.message : e),
      })
    );
  }

  /** The JSON record for one model. */
  function chainProbeOf(probe: ModelProbe, wiring: Wiring | undefined): ChainProbe {
    const exp = probe.explanation;
    const directProbe = exp.source === "explicit" ? probe.chain[0]?.probe : undefined;
    return {
      model: probe.modelInput,
      nativeProvider: parseModelSpec(probe.modelInput).provider,
      isExplicit: exp.source === "explicit",
      routingSource: exp.source,
      routingExplanation: routingFieldsFrom(exp).routingExplanation,
      ...(exp.via ? { via: exp.via } : {}),
      ...(exp.matchedPattern !== undefined ? { matchedPattern: exp.matchedPattern } : {}),
      ...(exp.ruleScope ? { ruleScope: exp.ruleScope } : {}),
      ...(exp.catalog ? { catalog: exp.catalog } : {}),
      ...(exp.catalogSource ? { catalogSource: exp.catalogSource } : {}),
      ...(exp.fallbackWithheld ? { fallbackWithheld: exp.fallbackWithheld } : {}),
      ...(exp.comparisonCatalog ? { comparisonCatalog: exp.comparisonCatalog } : {}),
      outcome: exp.outcome,
      warnings: exp.warnings,
      chain: probe.chain,
      dropped: probe.dropped,
      ...(directProbe ? { directProbe } : {}),
      ...(wiring ? { wiring } : {}),
    };
  }

  /**
   * Compute wiring for the first kept hop. A native link has none to report: the
   * native passthrough forwards the request as is, through no adapter. A
   * comparison link is not a hop of the name's route, so it has none either.
   */
  async function computeWiring(
    chain: ProbeChainLink[],
    parsedModel: string
  ): Promise<Wiring | undefined> {
    const firstReadyRoute = chain.find((c) => c.hasCredentials && !c.notProbed && !c.comparison);
    if (!firstReadyRoute) return undefined;

    const providerName = firstReadyRoute.provider;
    const { resolveRemoteProvider } = await import("./providers/remote-provider-registry.js");
    const resolvedSpec = resolveRemoteProvider(firstReadyRoute.modelSpec);
    const modelName = resolvedSpec?.modelName || parsedModel;

    // A catalog connection is described by its WIRE: the same resolution the
    // request uses (`buildWireHandler`), so --probe cannot show a composition
    // the request does not have. This used to be a hand-written provider table
    // plus a model-name check, i.e. a second guess beside the request's own.
    const { resolveConnection } = await import("./providers/connection-resolver.js");
    const { describeConnectionWire } = await import("./providers/wire-handler.js");
    const { lookupModelForProvider } = await import("./adapters/model-catalog.js");
    const definitionName = providerName === "gemini" ? "google" : providerName;
    const resolution = resolveConnection(definitionName, modelName);
    if (resolution.ok) {
      const { wire } = resolution.connection;
      const byApi: Record<string, [string, string]> = {
        "chat-completions": [
          definitionName === "openrouter" ? "OpenRouterAPIFormat" : "OpenAIAPIFormat",
          "openai-sse",
        ],
        responses: ["CodexAPIFormat", "openai-responses-sse"],
        "anthropic-messages": ["AnthropicAPIFormat", "anthropic-sse"],
        gemini: ["GeminiAPIFormat", "gemini-sse"],
      };
      const [adapter, stream] =
        wire.status === "known" ? byApi[wire.api] : ["(tried in turn)", "(per API)"];
      return {
        formatAdapter: adapter,
        declaredStreamFormat: stream,
        modelTranslator: "wire",
        contextWindow: lookupModelForProvider(modelName, definitionName) ?? 0,
        supportsVision: false,
        transportOverride: null,
        effectiveStreamFormat: stream,
        wireSummary: describeConnectionWire(resolution.connection),
      };
    }

    // Not a catalog connection (dynamic subscription, local, LiteLLM, custom
    // endpoint): each has one fixed composition per provider.
    let formatAdapterName = "OpenAIAPIFormat";
    let declaredStreamFormat = "openai-sse";

    if (providerName === "antigravity") {
      formatAdapterName = "GeminiAPIFormat";
      declaredStreamFormat = "gemini-sse";
    } else if (providerName === "litellm") {
      formatAdapterName = "LiteLLMAPIFormat";
      declaredStreamFormat = "openai-sse";
    } else if (providerName === "devin") {
      // Must come BEFORE the final else. Without it `--probe dv@…` reports
      // OpenAIAPIFormat / openai-sse — exactly the kind of silent wiring lie
      // --probe exists to prevent.
      formatAdapterName = "DevinAPIFormat";
      declaredStreamFormat = "connect-proto";
    } else if (providerName === "meta-muse-code") {
      // `museCodeProfile`: Responses only, so --probe muse@… names that path.
      formatAdapterName = "CodexAPIFormat";
      declaredStreamFormat = "openai-responses-sse";
    } else {
      formatAdapterName = "OpenAIAPIFormat";
      declaredStreamFormat = "openai-sse";
    }

    // No dialect is picked by model name any more; the only profile that names
    // one is the Grok subscription.
    const modelTranslatorName = providerName === "grok-subscription" ? "GrokModelDialect" : "none";

    const TRANSPORT_OVERRIDES: Record<string, string> = {
      litellm: "openai-sse",
      openrouter: "openai-sse",
    };
    const transportOverride = TRANSPORT_OVERRIDES[providerName] || null;
    const effectiveStreamFormat = transportOverride || declaredStreamFormat;

    return {
      formatAdapter: formatAdapterName,
      declaredStreamFormat,
      modelTranslator: modelTranslatorName,
      contextWindow: lookupModelForProvider(modelName, definitionName) ?? 0,
      supportsVision: true,
      transportOverride,
      effectiveStreamFormat,
    };
  }

  // ── JSON path: one record per model, printed to stdout ──
  if (jsonOutput) {
    const { DIM, YELLOW, RESET } = cliAnsi();

    let liveProxy: LiveProxy | null = null;
    if (options.live) {
      try {
        const { findAvailablePort } = await import("./port-manager.js");
        const { createProxyServer } = await import("./proxy-server.js");
        const { LOGIN_ONLY_SIGNING } = await import("./handlers/shared/anthropic-forward.js");
        const probePort = await findAvailablePort(47600);
        console.error(
          `${DIM}Probing providers via live requests (may incur small cost, use --no-probe to skip)...${RESET}`
        );
        liveProxy = await createProxyServer(
          probePort,
          process.env.OPENROUTER_API_KEY,
          undefined,
          false,
          undefined, // no Anthropic key: a native link is never probed
          undefined,
          // Hooks never see --probe traffic. A probe proxy builds a hop marked
          // as routed the way real traffic builds a routing chain's hop.
          { quiet: true, hooks: false, probeProxy: true, nativeSigning: LOGIN_ONLY_SIGNING }
        );
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(
          `${YELLOW}Failed to start probe proxy (${msg}). Falling back to static probe.${RESET}`
        );
        liveProxy = null;
      }
    }

    try {
      const results: ChainProbe[] = [];

      for (const modelInput of models) {
        const probe = await explainForProbe(modelInput);

        // Kept hops only. Dropped candidates and a native link are never probed.
        if (liveProxy) {
          const url = liveProxy.url;
          const sent = await Promise.all(
            probe.targets.map(async ({ target }) => {
              const refusal = await sendRefusalFor(target);
              return refusal ? { refusal } : { result: await probeTarget(url, target) };
            })
          );
          probe.targets.forEach(({ link }, i) => {
            const outcome = sent[i];
            if ("result" in outcome) link.probe = outcome.result;
            else dropRefusedLink(probe, link, outcome.refusal);
          });
        }
        refreshMuseProvenance(probe.chain);

        const wiring = await computeWiring(probe.chain, probe.explanation.routedModel);
        results.push(chainProbeOf(probe, wiring));
      }

      console.log(JSON.stringify(results, null, 2));
    } finally {
      if (liveProxy) {
        try {
          await liveProxy.shutdown();
        } catch {
          /* ignore */
        }
      }
    }
    return;
  }

  // ── Interactive TUI path (OpenTUI React) ─────────────────────────
  const initialState: ProbeAppState = {
    steps: [],
    links: [],
    phase: "live",
    results: [],
    activeTab: "summary",
  };
  const tui = await startProbeTui(initialState);

  // THE TUI NOW OWNS stderr — nothing else may write there until it shuts down.
  //
  // `startProbeTui` renders to `process.stderr` on purpose, so `--json` keeps
  // stdout clean. `logStderr` writes there too, and a probe that fails calls it
  // once per failed hop from `composed-handler.ts`. Two writers, one terminal:
  // the handler's line lands inside the TUI's frame, the TUI repaints its own
  // cells over part of it, and what survives is a torn row. Measured on
  // `--probe qwen3.8-max`, where Alibaba PAYG answers 403 — the stray `[c` left
  // in the Alibaba PAYG row is the first two characters of `logStderr`'s
  // `[claudish] ` prefix, and the rest of that line overwrote the Qwen row above.
  //
  // Suppressed, not redirected: `logStderr` always calls `log()` too, so every
  // message still reaches the debug log (`--debug-claudish`), which is where a probe
  // failure should be read from anyway. The row itself carries the classified
  // reason via `ProbeResult.errorMessage`, so nothing the user needs is lost.
  setStderrQuiet(true);

  const addStep = (name: string, status: ProbeStepState["status"]): void => {
    tui.store.setState((prev) => ({
      ...prev,
      steps: [...prev.steps, { name, status }],
    }));
  };
  const updateStep = (name: string, status: ProbeStepState["status"]): void => {
    tui.store.setState((prev) => ({
      ...prev,
      steps: prev.steps.map((s) => (s.name === name ? { ...s, status } : s)),
    }));
  };
  const setLinks = (links: ProbeLinkState[]): void => {
    tui.store.setState((prev) => ({ ...prev, links }));
  };
  const updateLink = (id: string, patch: Partial<ProbeLinkState>): void => {
    tui.store.setState((prev) => ({
      ...prev,
      links: prev.links.map((l) => (l.id === id ? { ...l, ...patch } : l)),
    }));
  };

  let liveProxy: LiveProxy | null = null;
  try {
    // Step 1: Start live proxy (if enabled)
    if (options.live) {
      addStep("Starting probe proxy", "running");
      try {
        const { findAvailablePort } = await import("./port-manager.js");
        const { createProxyServer } = await import("./proxy-server.js");
        const { LOGIN_ONLY_SIGNING } = await import("./handlers/shared/anthropic-forward.js");
        const probePort = await findAvailablePort(47600);
        liveProxy = await createProxyServer(
          probePort,
          process.env.OPENROUTER_API_KEY,
          undefined,
          false,
          undefined, // no Anthropic key: a native link is never probed
          undefined,
          // Hooks never see --probe traffic. A probe proxy builds a hop marked
          // as routed the way real traffic builds a routing chain's hop.
          { quiet: true, hooks: false, probeProxy: true, nativeSigning: LOGIN_ONLY_SIGNING }
        );
        updateStep("Starting probe proxy", "done");
      } catch {
        updateStep("Starting probe proxy", "error");
        liveProxy = null;
      }
    }

    // Step 2: The routing decision per model — explainRoute loads the rules
    // itself, so it can name the scope of the rule that matched.
    addStep("Resolving routing chains", "running");
    const modelProbes: ModelProbe[] = [];
    for (const modelInput of models) {
      modelProbes.push(await explainForProbe(modelInput));
    }
    updateStep("Resolving routing chains", "done");

    // Step 3: One row per link, per model, in chain order (the Claude
    // subscription's link first for a bare Claude name, then its comparison
    // links), then the dropped candidates. Only the probed links are ever sent a
    // request; the rest are not probed.
    const liveRows: Array<{
      id: string;
      probe: ModelProbe;
      target: ProbeTarget;
      link: ProbeChainLink;
    }> = [];
    const rows: ProbeLinkState[] = [];
    for (const probe of modelProbes) {
      const model = probe.modelInput;
      const targetOf = new Map(probe.targets.map(({ target, link }) => [link, target]));
      probe.chain.forEach((link, i) => {
        if (link.notProbed) {
          rows.push({
            id: `${model}:native`,
            model,
            displayName: link.displayName,
            modelSpec: link.modelSpec,
            status: "not-probed",
            tone: "native",
            note: `◐ ${NATIVE_NOT_PROBED}`,
          });
          return;
        }
        const target = targetOf.get(link);
        if (!target) return;
        const id = `${model}:${i}:${target.provider}`;
        if (liveProxy) {
          liveRows.push({ id, probe, target, link });
          rows.push({
            id,
            model,
            displayName: target.displayName,
            modelSpec: target.probeSpec,
            status: "waiting",
          });
        } else {
          rows.push({
            id,
            model,
            displayName: target.displayName,
            modelSpec: target.probeSpec,
            status: "not-probed",
            tone: "ready",
            note: `○ ${link.label} · not probed (--no-probe)`,
          });
        }
      });
      probe.dropped.forEach((entry, i) => {
        rows.push({
          id: `${model}:dropped:${i}:${entry.provider}`,
          model,
          displayName: entry.displayName,
          modelSpec: entry.wireId,
          status: "not-probed",
          tone: "dropped",
          note: `– ${describeDropped(entry.outcome, entry.credentialHint, entry.detail, entry.searched)}`,
        });
      });
    }
    setLinks(rows);

    // Step 4: Live probing with progress bars — every kept hop concurrently,
    // updating its row as its result arrives.
    if (liveProxy) {
      const url = liveProxy.url;
      await Promise.all(
        liveRows.map(async ({ id, probe, target, link }) => {
          const refusal = await sendRefusalFor(target);
          if (refusal) {
            const entry = dropRefusedLink(probe, link, refusal);
            updateLink(id, {
              status: "not-probed",
              tone: "dropped",
              note: `– ${describeDropped(entry.outcome, entry.credentialHint, entry.detail, entry.searched)}`,
            });
            return;
          }
          updateLink(id, { status: "probing", startTime: Date.now() });
          const result = await probeTarget(url, target);
          if (result.state === "live") {
            updateLink(id, { status: "live", endTime: Date.now(), timing: result.timing });
          } else {
            updateLink(id, {
              status: "failed",
              endTime: Date.now(),
              error: describeProbeState(result),
            });
          }
          link.probe = result;
        })
      );
    }

    // Step 5: Compute wiring for each model while the progress UI is still up
    // (computeWiring does async imports we want to finish before the flip).
    // We build BOTH payloads from the same per-model data:
    //   - `printable` (PrintableModelResult) feeds the non-TTY static printer
    //     and the leaderboard-to-scrollback print on quit.
    //   - `results` (ProbeModelResult) feeds the interactive Details tab.
    const isLiveProbe = !!liveProxy;
    const printable: PrintableModelResult[] = [];
    const results: ProbeModelResult[] = [];
    for (const probe of modelProbes) {
      refreshMuseProvenance(probe.chain);
      const wiring = await computeWiring(probe.chain, probe.explanation.routedModel);
      const fields = routingFieldsFrom(probe.explanation);
      printable.push({
        model: probe.modelInput,
        ...fields,
        chain: probe.chain,
        dropped: probe.dropped,
        wiring,
      });
      results.push({
        model: probe.modelInput,
        isExplicit: probe.explanation.source === "explicit",
        ...fields,
        links: resultLinksFrom(probe.chain, probe.dropped),
        wiring,
      });
    }

    // TTY gate: `process.stdout.isTTY` is the discriminator that distinguishes a
    // bare interactive run (both std streams are a TTY) from a `… | cat` pipe
    // (stdout is piped, stderr stays a TTY). The literal `stderr.isTTY` would
    // route `… | cat` to the interactive path and hang forever waiting for `q`.
    const interactive = !!process.stdout.isTTY && !!process.stderr.isTTY;

    if (interactive) {
      // STAY INSIDE THE TUI: land results + flip to the "done" phase (tabs),
      // keep the app alive, and wait for the user to quit (q / Esc). Nothing is
      // dumped to stdout. The live proxy can shut down now — all probes are done.
      if (liveProxy) {
        try {
          await liveProxy.shutdown();
        } catch {
          /* ignore */
        }
        liveProxy = null;
      }
      tui.store.setResults(results);
      await tui.waitForQuit();
      await tui.shutdown();
      // Clean exit: nothing dumped to scrollback. Everything (Summary,
      // Leaderboard, Details) was viewable in the tabs while the app ran.
    } else {
      // Non-TTY / piped path — keep today's behavior. Shut down the renderer
      // cleanly BEFORE printing static output (avoids the OpenTUI in-place
      // reconciliation bug) and print the full static results table to stderr.
      if (liveProxy) {
        try {
          await liveProxy.shutdown();
        } catch {
          /* ignore */
        }
        liveProxy = null;
      }
      await tui.shutdown();
      printProbeResults(printable, isLiveProbe);
    }
  } finally {
    if (liveProxy) {
      try {
        await liveProxy.shutdown();
      } catch {
        /* ignore */
      }
    }
    await tui.shutdown();
    // Hand stderr back AFTER the renderer is torn down, and in the `finally` so
    // a throw mid-probe cannot leave the process permanently silent.
    setStderrQuiet(false);
  }
}

/** One row of `--help`'s provider shortcut table. */
export interface ProviderShortcutRow {
  /** Every shortcut the provider answers to before `@`. */
  shortcuts: string[];
  displayName: string;
  /** `local`, or the tier label routing gives the provider's hops. */
  kind: string;
}

/**
 * `--help`'s provider shortcut table, derived from the definitions: every
 * pickable built-in provider (`isPickableProvider`: it has shortcuts) with all of
 * its shortcuts, remote providers first, then local ones. A hand-written table
 * here missed seven providers and carried model ids that went stale.
 *
 * No model ids: which models a provider serves is the cloud models catalog's and
 * the account's to say, never a help screen's.
 */
export function providerShortcutRows(
  providers: readonly ProviderDefinition[] = BUILTIN_PROVIDERS
): ProviderShortcutRow[] {
  const pickable = providers.filter(isPickableProvider);
  const ordered = [
    ...pickable.filter((def) => !def.isLocal),
    ...pickable.filter((def) => def.isLocal),
  ];
  return ordered.map((def) => ({
    shortcuts: [...def.shortcuts],
    displayName: def.displayName,
    kind: def.isLocal ? "local" : def.tier ? TIER_LABEL[def.tier] : "",
  }));
}

/**
 * Print help message
 */
function printHelp(): void {
  // ── Color palette ─────────────────────────────────────────────────────────
  // Escapes come from the theme-aware cliAnsi() (classic on dark/unknown, deep
  // truecolor on a light page, empty under NO_COLOR); the local isTTY gate is
  // kept on top so `claudish --help | less` / redirecting to a file stays free
  // of escape codes even when NO_COLOR is unset.
  const useColor = !!process.stdout.isTTY && !process.env.NO_COLOR;
  const A = cliAnsi();
  const c = (esc: string) => (s: string) => (useColor && esc ? `${esc}${s}${A.RESET}` : s);
  const bold = c(A.BOLD);
  const dim = c(A.DIM);
  const cyan = c(A.CYAN); // section headers
  const green = c(A.GREEN); // commands / flags
  const yellow = c(A.YELLOW); // values / placeholders
  const magenta = c(A.MAGENTA); // provider shortcuts
  const blue = c(A.BLUE); // env var names
  // Section header helper — a colored, underlined title with a leading rule mark.
  const h = (title: string) => bold(cyan(`▌ ${title}`));

  // Padded before colouring: an escape sequence has no width on screen.
  const shortcutRows = providerShortcutRows();
  const shortcutsOf = (row: ProviderShortcutRow) => row.shortcuts.join(", ");
  const shortcutWidth = Math.max(...shortcutRows.map((row) => shortcutsOf(row).length));
  const nameWidth = Math.max(...shortcutRows.map((row) => row.displayName.length));
  const shortcutTable = shortcutRows
    .map(
      (row) =>
        `    ${magenta(shortcutsOf(row).padEnd(shortcutWidth))} ${dim("->")} ${row.displayName.padEnd(nameWidth)}  ${dim(row.kind)}`
    )
    .join("\n");

  console.log(`
${bold("claudish")} ${dim("·")} Run Claude Code with any AI model
${dim("OpenRouter · Gemini · OpenAI · xAI · MiniMax · Kimi · GLM · Z.AI · Sakana · Poe · LiteLLM · Local")}

${h("USAGE")}
  ${green("claudish")}                                ${dim("# Interactive mode (default, model selector)")}
  ${green("claudish")} ${yellow("[OPTIONS] <claude-args...>")}     ${dim("# Single-shot mode (requires --model)")}
  ${green("claudish")} ${green("--team")} ${yellow("a,b,c")} ${yellow('"prompt"')}          ${dim("# Run models in parallel (magmux grid)")}
  ${green("claudish")} ${green("--team")} ${yellow("a,b,c")} ${green("-f")} ${yellow("input.md")}       ${dim("# Team mode with file input")}

${h("MODEL ROUTING")}
  ${bold("New syntax:")} ${yellow("provider@model[:concurrency]")}
    ${magenta("google@<model>")}                   ${dim("Direct Google API (explicit)")}
    ${magenta("openrouter@<vendor>/<model>")}      ${dim("OpenRouter (explicit)")}
    ${magenta("oai@<model>")}                      ${dim("Direct OpenAI API (shortcut)")}
    ${magenta("ollama@<model>:3")}                 ${dim("Local Ollama, 3 concurrent requests")}
    ${magenta("ollama@<model>:0")}                 ${dim("Local Ollama, no limits")}

  ${bold("Provider shortcuts:")} ${dim("(<shortcut>@<model>)")}
${shortcutTable}

  ${bold("Bare names")} are routed from the cloud models catalog: subscriptions first, then the vendor's own
  API, then gateways, then the fallback. ${green("claudish --probe")} ${yellow("<model>")} shows the chain a request uses.

  ${dim("A defaultProvider (--default-provider / CLAUDISH_DEFAULT_PROVIDER / config) is the last hop for")}
  ${dim('bare names that match no rule. "" disables it.')}
  ${dim("Claude Code's own names (opus, sonnet, claude-*) are served on Claude Code's own auth.")}

${h("OPTIONS")}
  ${green("-i, --interactive")}        Run in interactive mode (default when no prompt given)
  ${green("-m, --model")} ${yellow("<model>")}      Model to use (required for single-shot mode)
                           ${dim("--model <provider>@ (no model) lists that provider's models in /model;")}
                           ${dim("--model '<provider>@*' lists every model a gateway serves. Repeat --model")}
                           ${dim("to list several; the last <provider>@<model> starts the session.")}
  ${green("--profile")} ${yellow("<name>")}         Use named profile for model mapping (default profile if omitted)
  ${green("--default-provider")} ${yellow("<name>")} Fallback provider for bare model names (claudish provider or customEndpoints key)
                           ${dim('"" disables it. Precedence: this flag > CLAUDISH_DEFAULT_PROVIDER env > config.json')}
                           ${dim("(the global config or the --config file; a project .claudish.json is not read)")}
  ${green("--anthropic-api-billing")}  Use your real ANTHROPIC_API_KEY for native Claude models
                           ${dim("(metered API billing). Default: the key is hidden so Claude Code")}
                           ${dim("uses your claude.ai subscription. Env: CLAUDISH_ANTHROPIC_API_BILLING")}
                           ${dim("Config: anthropicApiBilling: true")}
  ${green("--config")} ${yellow("<file>")}          Use THIS config file for the run, fully replacing the machine
                           ${dim("global (~/.claudish/config.json) AND project (.claudish.json).")}
                           ${dim("A file naming no op:// source never touches 1Password (no prompt).")}
                           ${dim("Env vars still resolve first. Env: CLAUDISH_CONFIG")}
  ${green("--op")} ${yellow("<op://glob>")}         Load API keys from a 1Password item glob (SDK-based, no op CLI)
  ${green("--op")} ${yellow("<glob>")} ${green("--list")}      Preview which fields the glob would import (names only, no values)
  ${green("--op-env")} ${yellow("<id>")}            Load env vars from a 1Password Environment (highest priority)
  ${green("--port")} ${yellow("<port>")}            Proxy server port (default: random)
  ${green("-d, --debug-claudish")}     Enable claudish debug logging to file (logs/claudish_*.log)
                           ${dim('Always-on: CLAUDISH_DEBUG=1 env var or "debug": true in config.json')}
  ${green("--no-debug-claudish")}      Force debug logging off for this run (when globally enabled)
  ${green("--log-off")}                Disable always-on structural logging (~/.claudish/logs/)
  ${green("--log-diag")} ${yellow("<mode>")}        Diagnostic output: auto (default), logfile, off
                           ${dim('Also: CLAUDISH_DIAG_MODE env var or "diagMode" in config.json')}
  ${green("--log-level")} ${yellow("<level>")}      Log verbosity: debug (full), info (truncated), minimal (labels)
  ${green("-q, --quiet")}              Suppress [claudish] log messages (default in single-shot mode)
  ${green("-v, --verbose")}            Show [claudish] log messages (default in interactive mode)
  ${green("--json")}                   Output JSON for tool integration (implies --quiet)
  ${green("--stdin")}                  Read prompt from stdin (large prompts / piping)
  ${green("--free")}                   Show only FREE models in the interactive selector
  ${green("--monitor")}                Monitor mode - proxy to REAL Anthropic API and log traffic
  ${green("--advisor")} ${yellow('"m1,m2[:collector]"')}  Multi-model advisor replacement (works with any --model)
  ${green("--model-params")} ${yellow('"k=v,..."')}  Extra request params merged into the payload (e.g. reasoning.mode=pro)
  ${green("--effort-override")} ${yellow("<level>")}  Pin reasoning effort verbatim, skipping the per-model clamp
  ${green("--context-window")} ${yellow("<size>")}  Largest context window (128000, 128k, 1m), for local models
  ${green("--pro-on-ultracode")}       Apply the model's catalog preset while in ultracode (opt-in)
  ${green("--no-pro-on-ultracode")}    Force that off for this run (when enabled in config/env)
  ${green("--code-mode")} ${yellow("<auto|on|off>")}  cx@ tools as one exec script tool (default auto; env CLAUDISH_CODE_MODE)
  ${green("--accept-served-model")}     Allow a reasoning-off that the connection serves with another model
  ${green("-y, --auto-approve")}       Skip permission prompts (--dangerously-skip-permissions)
  ${green("--no-auto-approve")}        Explicitly enable permission prompts (default)
  ${green("--dangerous")}              Pass --dangerouslyDisableSandbox to Claude Code
  ${green("--cost-track")}             Enable cost tracking for API usage
  ${green("--cost-audit")}             Show cost analysis report
  ${green("--cost-reset")}             Reset accumulated cost statistics
  ${green("--version")}                Show version information
  ${green("-h, --help")}               Show this help message
  ${green("--help-ai")}                Show AI agent usage guide (file-based patterns, sub-agents)
  ${green("--init")}                   Install Claudish skill in current project (.claude/skills/)
  ${green("--")}                       Separator: everything after passes directly to Claude Code

${h("MODEL DISCOVERY")}
  ${green("--models")}                              Top 100 ranked (${MODEL_CATALOG_NAME} + local providers)
  ${green("--models --provider")} ${yellow("<slug>")}                Filter the catalog to one provider
                                          ${dim("e.g. --provider opencode-zen, anthropic, openai")}
  ${green("--providers")}                           Every provider + active-model count
  ${green("-s, --models-search")} ${yellow("<query>")}             Fuzzy search: id, brand synonyms (chatgpt,
                                          ${dim("claude, grok), gateways (zen, oc, codex), caps")}
  ${green("--models-top")}                          Curated recommended models (flagship + fast)
  ${green("--probe")} ${yellow("<models...>")}                    Show each model's routing chain and send each hop
                                          ${dim("a real 1-token request (may incur tiny cost)")}
  ${green("--no-probe")}                            Show the routing chain without the 1-token requests
  ${green("--probe-timeout")} ${yellow("<secs>")}                 Per-link timeout for live probes (default: 40)
  ${green("--models-refresh")}                      Force refresh the ${MODEL_CATALOG_NAME}
  ${green("--models-skip-update")}                  Skip the launcher catalog warm step (offline)
  ${green("--json")}                                JSON output (with --models / --models-top / --probe)

${h("TEAM MODE")}
  ${green("--team")} ${yellow("<models>")}           Run multiple models in parallel (comma-separated)
                           ${dim('Example: --team <model>,<model> "prompt"')}
  ${green("--mode")} ${yellow("<mode>")}             Team mode: default (grid), interactive, json
  ${green("-f, --file")} ${yellow("<path>")}         Read prompt from file (use with --team or single-shot)

${h("MODEL MAPPING")} ${dim("(per-role override)")}
  ${green("--model-opus")} ${yellow("<model>")}      Model for Opus role (planning, complex tasks)
  ${green("--model-sonnet")} ${yellow("<model>")}    Model for Sonnet role (default coding)
  ${green("--model-haiku")} ${yellow("<model>")}     Model for Haiku role (fast tasks, background)
  ${green("--model-subagent")} ${yellow("<model>")}  Model for sub-agents (Task tool)

${h("SUBCOMMANDS")}
  ${green("claudish config")}                        Open the interactive config TUI (profiles,
                                          ${dim("providers, routing, 1Password)")}
  ${green("claudish providers")} ${yellow("[--json]")}             Show provider credential status (no key material)
  ${green("claudish serve")} ${yellow("--port <n> --models <p>")}  Run the Claude Desktop redirect gateway
  ${green("claudish subscription models antigravity")} ${yellow("--raw --json")}
                                          Print the raw Antigravity fetchAvailableModels
                                          ${dim("body as one JSON line (for models-index)")}
  ${green("claudish subscription probe antigravity")} ${yellow("--model <id> --request-file <path> --raw --json")}
                                          Send the file's Gemini request once through the
                                          Antigravity login (generateContent, no retry, model
                                          ${dim("id unchanged); print the raw answer as one JSON line")}
  ${green("claudish subscription models devin")} ${yellow("--raw --json")}
                                          Print Devin's decoded GetCliModelConfigs rows and
                                          ${dim("allowed model uids as one JSON line (for models-index)")}
  ${green("claudish subscription probe devin")} ${yellow("--model <uid> --request-file <path> --raw --json")}
                                          Send the file's Anthropic Messages request once through
                                          the Devin login (GetChatMessage, no retry, uid unchanged);
                                          ${dim("print the decoded answer as one JSON line")}
  ${green("claudish update")}                        Check for updates and install the latest version

  ${bold("Profiles:")}
    ${green("claudish init")} ${yellow("[--local|--global]")}        Setup wizard - create config + first profile
    ${green("claudish profile list")} ${yellow("[scope]")}          List all profiles (both scopes by default)
    ${green("claudish profile add")} ${yellow("[scope]")}           Add a new profile
    ${green("claudish profile remove")} ${yellow("[name] [scope]")}  Remove a profile
    ${green("claudish profile use")} ${yellow("[name] [scope]")}     Set default profile
    ${green("claudish profile show")} ${yellow("[name] [scope]")}    Show profile details
    ${green("claudish profile edit")} ${yellow("[name] [scope]")}    Edit a profile
    ${dim("scope = --local (.claudish.json) | --global (~/.claudish/config.json) | (prompted)")}

  ${bold("Accounts:")} ${dim("claude, codex: several accounts each; antigravity, grok, kimi, muse: one login each")}
    ${green("claudish login|add")} ${yellow("[provider] [account]")}   Sign an account in again, or add a new one
                                          ${dim("--enable, --rename <new> (no browser); --from-claude-code (claude)")}
    ${green("claudish remove")} ${yellow("[provider] [account]")}      Remove an account or a login ${dim("(--disable keeps it; --yes)")}
    ${green("claudish switch")} ${yellow("[provider] [account]")}      codex: use it first; claude: change Claude Code's login
                                          ${dim("--resume settles an unfinished switch; --follow on|off")}
    ${green("claudish usage")} ${yellow("[provider] [account]")}       What is left now ${dim("(--json, --refresh, --forecast)")}
    ${green("claudish stats")} ${yellow("[provider] [account]")}       What was spent, from the usage ledger ${dim("(--json, --since)")}
    ${dim("<account> is a label or the account's email; with none, a terminal opens a list to choose from.")}
    ${dim("--id <generated-id> may replace or confirm it. Removing the legacy Codex login requires --delete-file.")}
    ${dim("switch claude changes the login of every Claude Code on that config directory, sessions started")}
    ${dim("outside claudish included. --refresh contacts no vendor: claudish never spends quota to measure it.")}
    ${dim("Exit codes: 0 done or cancelled, 1 refused, 2 usage error, 3 outcome unknown.")}

${h("1PASSWORD")} ${dim("(SDK-based — no op CLI needed for secrets)")}
  ${dim("Auth via OP_SERVICE_ACCOUNT_TOKEN, or OP_ACCOUNT / onepasswordAccount config (DesktopAuth).")}
  ${green("--op")} ${yellow("<glob> --list")}        Preview which fields a glob would import (names only)
  ${green("--op")} ${yellow("<glob>")} ${yellow("[...args]")}      Resolve a glob into env vars, then run a session
                           ${dim("Inline op import requires a GLOB (self-names via field labels)")}
                           ${dim('Example: claudish --op "op://Jack/Keys/**" --model <model> "task"')}
  ${green("--op-env")} ${yellow("<id>")}             Load a 1Password Environment (highest-priority source)
  ${dim("Persistent setup (single refs, sets, environments, account): claudish config -> 1Password tab")}

${h("MACOS KEYCHAIN")} ${dim("(local, encrypted at rest, no desktop-app handshake)")}
  ${green("claudish keychain status")}          Backend state and how many keys are stored
  ${green("claudish keychain list")}            Stored variables, with ${dim("••••1234")} identification tails
  ${green("claudish keychain import")}          Copy keys from env vars / 1Password into the keychain
                           ${dim("--from env|1password|all   --only VAR,VAR   --dry-run   --yes")}
  ${green("claudish keychain set")} ${yellow("<ENV_VAR>")}    Store one key (prompted, or piped on stdin — never in argv)
  ${green("claudish keychain rm")} ${yellow("<ENV_VAR>")}     Remove one key
  ${green("claudish keychain enable")}${dim("|")}${green("disable")}  Turn the backend on/off (moves no secrets)
  ${dim("Resolution order: env var -> alias -> config.json -> macOS Keychain -> 1Password")}
  ${dim("The config TUI's Providers tab writes to the keychain by default on macOS.")}

${h("CLAUDE CODE FLAG PASSTHROUGH")}
  ${dim("Any unrecognized flag is forwarded to Claude Code. Claudish flags can appear in any order.")}
    ${green("claudish")} --model ${yellow("<model>")} ${yellow("--agent test")} ${yellow('"task"')}     ${dim("# --agent passes through")}
    ${green("claudish")} --model ${yellow("<model>")} ${yellow("--effort high")} --stdin ${yellow('"task"')}  ${dim("# --effort passes, --stdin stays")}
    ${green("claudish")} --model ${yellow("<model>")} ${yellow("--permission-mode plan")} -i  ${dim("# works in interactive too")}
  ${dim("Use -- when a Claude Code flag value starts with '-':")}
    ${green("claudish")} --model ${yellow("<model>")} ${green("--")} ${yellow('--system-prompt "-verbose mode" "task"')}

${h("CUSTOM MODELS & ENDPOINTS")}
  ${dim("An explicit provider@ takes any model id, including one --models does not list:")}
    ${green("claudish")} --model ${yellow("openrouter@<vendor>/<model>")} ${yellow('"task"')}
  ${dim("Named custom endpoints live in ~/.claudish/config.json under 'customEndpoints' and route via @:")}
    ${green("claudish")} --model ${yellow("my-vllm@<model>")} ${yellow('"task"')}

${h("MODES")}
  ${green("•")} ${bold("Interactive")} ${dim("(default):")} shows model selector, starts a persistent session
  ${green("•")} ${bold("Single-shot")} ${dim("(--model):")} runs one task headless and exits

${h("NOTES")}
  ${yellow("•")} Permission prompts are ${bold("ENABLED")} by default (normal Claude Code behavior)
  ${yellow("•")} Use ${green("-y")} / ${green("--auto-approve")} to skip permission prompts
  ${yellow("•")} Model selector appears ONLY in interactive mode when ${green("--model")} not specified
  ${yellow("•")} ${green("--dangerous")} disables the sandbox — use with extreme caution

${h("ENVIRONMENT VARIABLES")}
  ${dim("Claudish auto-loads a .env file from the current directory.")}

  ${bold("Claude Code installation:")}
  ${blue("CLAUDE_PATH")}                     Custom path to Claude Code binary
                                  ${dim("Search: CLAUDE_PATH -> ~/.claude/local/claude -> PATH")}

  ${bold("API keys")} ${dim("(at least one required for cloud models):")}
  ${blue("OPENROUTER_API_KEY")}              OpenRouter (default backend)
  ${blue("GEMINI_API_KEY")}                  Google Gemini ${dim("(g@, gemini@; alias GOOGLE_API_KEY)")}
  ${blue("OPENAI_API_KEY")}                  OpenAI ${dim("(oai@)")}
  ${blue("OPENAI_CODEX_API_KEY")}            OpenAI Codex / Responses API ${dim("(cx@, codex@)")}
  ${blue("XAI_API_KEY")}                     xAI / Grok ${dim("(x-ai@, grok@)")}
  ${blue("MINIMAX_API_KEY")}                 MiniMax ${dim("(mm@, mmax@)")}
  ${blue("MINIMAX_CODING_API_KEY")}          MiniMax Coding Plan ${dim("(mmc@)")}
  ${blue("MOONSHOT_API_KEY")}                Kimi / Moonshot ${dim("(kimi@, moon@; alias KIMI_API_KEY)")}
  ${blue("KIMI_CODING_API_KEY")}             Kimi Coding Plan ${dim("(kc@)")}
  ${blue("ZHIPU_API_KEY")}                   GLM / Zhipu ${dim("(glm@, zhipu@; alias GLM_API_KEY)")}
  ${blue("GLM_CODING_API_KEY")}              GLM Coding Plan ${dim("(gc@; alias ZAI_CODING_API_KEY)")}
  ${blue("ZAI_API_KEY")}                     Z.AI ${dim("(z-ai@, zai@)")}
  ${blue("DEEPSEEK_API_KEY")}                DeepSeek ${dim("(ds@)")}
  ${blue("SAKANA_API_KEY")}                  Sakana Fugu ${dim("(sakana@, fugu@)")}
  ${blue("SAKANA_SUBSCRIPTION_API_KEY")}     Sakana Fugu Subscription ${dim("(sc@; separate subscription key)")}
  ${blue("OLLAMA_API_KEY")}                  OllamaCloud ${dim("(oc@, llama@)")}
  ${blue("OPENCODE_API_KEY")}                OpenCode Zen ${dim("(zen@)")}
  ${blue("OPENCODE_GO_API_KEY")}             OpenCode Zen Go plan ${dim("(zgo@, zengo@; separate plan key)")}
  ${blue("POE_API_KEY")}                     Poe ${dim("(poe@)")}
  ${blue("LITELLM_API_KEY")}                 LiteLLM ${dim("(litellm@, ll@; needs LITELLM_BASE_URL)")}
  ${blue("VERTEX_PROJECT")}                  Vertex AI project ID ${dim("(v@; optional — ADC quota project or `gcloud config get project` is used otherwise)")}
  ${blue("VERTEX_LOCATION")}                 Vertex AI region ${dim("(default: us-central1)")}
  ${blue("ANTHROPIC_API_KEY")}               Placeholder (prevents Claude Code dialog)
  ${blue("ANTHROPIC_AUTH_TOKEN")}            Placeholder (prevents Claude Code login screen)

  ${bold("Custom / base-URL overrides:")}
  ${blue("GEMINI_BASE_URL")}                 Custom Gemini endpoint
  ${blue("OPENAI_BASE_URL")}                 Custom OpenAI / Azure endpoint
  ${blue("MINIMAX_BASE_URL")}                Custom MiniMax endpoint
  ${blue("MOONSHOT_BASE_URL")}               Custom Kimi / Moonshot endpoint ${dim("(alias KIMI_BASE_URL)")}
  ${blue("ZHIPU_BASE_URL")}                  Custom GLM / Zhipu endpoint ${dim("(alias GLM_BASE_URL)")}
  ${blue("SAKANA_BASE_URL")}                 Custom Sakana endpoint ${dim("(default: https://api.sakana.ai)")}
  ${blue("LITELLM_BASE_URL")}                LiteLLM gateway base URL ${dim("(required for ll@)")}
  ${blue("OLLAMACLOUD_BASE_URL")}            OllamaCloud ${dim("(default: https://ollama.com)")}
  ${blue("OPENCODE_BASE_URL")}               OpenCode Zen ${dim("(default: https://opencode.ai/zen)")}

  ${bold("Local providers:")}
  ${blue("OLLAMA_BASE_URL")}                 Ollama server ${dim("(default: http://localhost:11434; alias OLLAMA_HOST)")}
  ${blue("LMSTUDIO_BASE_URL")}               LM Studio server ${dim("(default: http://localhost:1234)")}
  ${blue("VLLM_BASE_URL")}                   vLLM server ${dim("(default: http://localhost:8000)")}
  ${blue("MLX_BASE_URL")}                    MLX server ${dim("(default: http://127.0.0.1:8080)")}

  ${bold("Claudish settings:")}
  ${blue("CLAUDISH_MODEL")}                  Default model ${dim("(--model overrides it; ANTHROPIC_MODEL is read when unset)")}
  ${blue("CLAUDISH_DEFAULT_PROVIDER")}       Fallback provider for bare names; empty disables it ${dim("(see --default-provider)")}
  ${blue("CLAUDISH_PORT")}                   Default proxy port
  ${blue("CLAUDISH_CONTEXT_WINDOW")}         Override context window size
  ${blue("CLAUDISH_DIAG_MODE")}              Diagnostic output: auto / logfile / off
  ${blue("CLAUDISH_DEBUG")}                  Always enable debug logging: 1 / true ${dim("(same as -d)")}
  ${blue("CLAUDISH_ANTHROPIC_API_BILLING")}  Bill native Claude to your API key ${dim("(see --anthropic-api-billing)")}
  ${blue("CLAUDISH_MCP_TOOLS")}              MCP tool gating: all / low-level / agentic / session / debug
  ${blue("CLAUDISH_SERVE_TOKEN")}            API key a claudish serve client must send ${dim("(32+ letters, digits, _ or -; unset: one is printed)")}
  ${blue("CLAUDISH_MODEL_OPUS")}             Override model for Opus role
  ${blue("CLAUDISH_MODEL_SONNET")}           Override model for Sonnet role
  ${blue("CLAUDISH_MODEL_HAIKU")}            Override model for Haiku role
  ${blue("CLAUDISH_MODEL_SUBAGENT")}         Override model for sub-agents
  ${blue("NO_COLOR")}                        Set to disable colored output

  ${bold("1Password auth:")}
  ${blue("OP_SERVICE_ACCOUNT_TOKEN")}        Service-account token (preferred for headless)
  ${blue("OP_ACCOUNT")}                      Account URL for DesktopAuth ${dim("(e.g. my-team.1password.com)")}

${h("EXAMPLES")}
  ${dim("# Interactive (default) - model selector")}
  ${green("claudish")}
  ${green("claudish")} --free                          ${dim("# only FREE models")}

  ${dim("# Explicit provider routing")}
  ${green("claudish")} --model ${magenta("google@<model>")} ${yellow('"implement auth"')}
  ${green("claudish")} --model ${magenta("oai@<model>")} ${yellow('"add tests for login"')}
  ${green("claudish")} --model ${magenta("openrouter@<vendor>/<model>")} ${yellow('"any vendor via OpenRouter"')}

  ${dim("# Bare name: routed from the cloud models catalog")}
  ${green("claudish")} --probe ${yellow("<model>")}                  ${dim("# show the chain it gets")}
  ${green("claudish")} --model ${yellow("<model>")} ${yellow('"implement auth"')}

  ${dim("# Per-role model mapping")}
  ${green("claudish")} --model-opus ${magenta("oai@<model>")} --model-sonnet ${magenta("google@<model>")}

  ${dim("# stdin for large prompts (diffs, code review)")}
  ${dim("git diff |")} ${green("claudish")} --stdin --model ${magenta("oai@<model>")} ${yellow('"Review these changes"')}

  ${dim("# Local models with concurrency control")}
  ${green("claudish")} --model ${magenta("ollama@<model>:3")} ${yellow('"3 concurrent requests"')}
  ${green("claudish")} --model ${magenta("lms@<model>")} ${yellow('"LM Studio shortcut"')}
  ${green("claudish")} --model ${yellow('"http://localhost:8000/<model>"')} ${yellow('"any OpenAI-compatible URL"')}

  ${dim("# Autonomous (no prompts, no sandbox) — use with caution")}
  ${green("claudish")} -y --dangerous ${yellow('"refactor entire codebase"')}

${h("MORE INFO")}
  ${dim("GitHub:")}     ${blue("https://github.com/MadAppGang/claude-code")}
  ${dim("OpenRouter:")} ${blue("https://openrouter.ai")}
`);
}

/**
 * Print AI agent usage guide
 */
function printAIAgentGuide(): void {
  try {
    const guidePath = join(__dirname, "../AI_AGENT_GUIDE.md");
    const guideContent = readFileSync(guidePath, "utf-8");
    console.log(guideContent);
  } catch (error) {
    console.error("Error reading AI Agent Guide:");
    console.error(error instanceof Error ? error.message : String(error));
    console.error("\nThe guide should be located at: AI_AGENT_GUIDE.md");
    console.error("You can also view it online at:");
    console.error(
      "https://github.com/MadAppGang/claude-code/blob/main/mcp/claudish/AI_AGENT_GUIDE.md"
    );
    process.exit(1);
  }
}

/**
 * Initialize Claudish skill in current project
 */
async function initializeClaudishSkill(): Promise<void> {
  console.log("🔧 Initializing Claudish skill in current project...\n");

  // Get current working directory
  const cwd = process.cwd();
  const claudeDir = join(cwd, ".claude");
  const skillsDir = join(claudeDir, "skills");
  const claudishSkillDir = join(skillsDir, "claudish-usage");
  const skillFile = join(claudishSkillDir, "SKILL.md");

  // Check if skill already exists
  if (existsSync(skillFile)) {
    console.log("✅ Claudish skill already installed at:");
    console.log(`   ${skillFile}\n`);
    console.log("💡 To reinstall, delete the file and run 'claudish --init' again.");
    return;
  }

  // Get source skill file from Claudish installation
  const sourceSkillPath = join(__dirname, "../skills/claudish-usage/SKILL.md");

  if (!existsSync(sourceSkillPath)) {
    console.error("❌ Error: Claudish skill file not found in installation.");
    console.error(`   Expected at: ${sourceSkillPath}`);
    console.error("\n💡 Try reinstalling Claudish:");
    console.error("   npm install -g claudish@latest");
    process.exit(1);
  }

  try {
    // Create directories if they don't exist
    if (!existsSync(claudeDir)) {
      mkdirSync(claudeDir, { recursive: true });
      console.log("📁 Created .claude/ directory");
    }

    if (!existsSync(skillsDir)) {
      mkdirSync(skillsDir, { recursive: true });
      console.log("📁 Created .claude/skills/ directory");
    }

    if (!existsSync(claudishSkillDir)) {
      mkdirSync(claudishSkillDir, { recursive: true });
      console.log("📁 Created .claude/skills/claudish-usage/ directory");
    }

    // Copy skill file
    copyFileSync(sourceSkillPath, skillFile);
    console.log("✅ Installed Claudish skill at:");
    console.log(`   ${skillFile}\n`);

    // Print success message with next steps
    console.log("━".repeat(60));
    console.log("\n🎉 Claudish skill installed successfully!\n");
    console.log("📋 Next steps:\n");
    console.log("1. Reload Claude Code to discover the skill");
    console.log("   - Restart Claude Code, or");
    console.log("   - Re-open your project\n");
    console.log("2. Use Claudish with external models:");
    console.log('   - User: "use Grok to implement feature X"');
    console.log("   - Claude will automatically use the skill\n");
    console.log("💡 The skill enforces best practices:");
    console.log("   ✅ Mandatory sub-agent delegation");
    console.log("   ✅ File-based instruction patterns");
    console.log("   ✅ Context window protection\n");
    console.log("📖 For more info: claudish --help-ai\n");
    console.log("━".repeat(60));
  } catch (error) {
    console.error("\n❌ Error installing Claudish skill:");
    console.error(error instanceof Error ? error.message : String(error));
    console.error("\n💡 Make sure you have write permissions in the current directory.");
    process.exit(1);
  }
}

/**
 * Print a terse model hint when `--model` is passed without a value.
 * Backed by the sync recommended-models loader — no network calls here.
 */
function printAvailableModels(): void {
  try {
    const basicModels = getAvailableModels();
    const modelInfo = loadModelInfo();
    console.log("\nAvailable models (type `claudish --models-top` for full table):\n");
    for (const model of basicModels) {
      const info = modelInfo[model];
      if (!info) continue;
      console.log(`  ${model}`);
      console.log(`    ${info.name} - ${info.description}`);
    }
    console.log("");
  } catch (error) {
    console.error(
      `Failed to load available models: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
