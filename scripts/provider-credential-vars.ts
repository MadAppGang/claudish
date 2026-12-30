/**
 * The environment variables a provider credential or a provider base URL is read from,
 * and the one switch that lets a test run keep them.
 *
 * Literals with no imports, like `session-env-vars.ts`: the bun test preload loads this
 * file before every test file, and loading the provider definitions there would run
 * production modules ahead of the module-scope snapshots tests rely on.
 * `scripts/test-preload-credentials.test.ts` compares both lists with the names derived
 * from the provider definitions
 * (`packages/cli/src/test-helpers/provider-credential-env.ts`), so a new provider fails
 * that test until its names are here. Importing this file has NO side effect.
 *
 * Read by `scripts/test-preload.ts` (in-process, first layer) and
 * `scripts/guard-real-config.ts` (the child's OS environment, second layer).
 */
type Env = Record<string, string | undefined>;

/** Credential names no provider definition and no credential source of claudish declares. */
export const HARNESS_CREDENTIAL_VARS = [
  // Claude Code's own login token: a Claude Code started by a test would sign with it.
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

/** Every fixed name a credential source of claudish reads. */
export const PROVIDER_CREDENTIAL_VARS = [
  "AIMLAPI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "BASETEN_API_KEY",
  "CEREBRAS_API_KEY",
  "CHUTES_API_KEY",
  "COHERE_API_KEY",
  "DASHSCOPE_API_KEY",
  "DEEPINFRA_API_KEY",
  "DEEPSEEK_API_KEY",
  "FEATHERLESS_API_KEY",
  "FIREWORKS_API_KEY",
  "GEMINI_API_KEY",
  "GLM_API_KEY",
  "GLM_CODING_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GROQ_API_KEY",
  "HYPERBOLIC_API_KEY",
  "INFERENCE_NET_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODING_API_KEY",
  "LITELLM_API_KEY",
  "LMSTUDIO_API_KEY",
  "META_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CODING_API_KEY",
  "MISTRAL_API_KEY",
  "MLX_API_KEY",
  "MOONSHOT_API_KEY",
  "MOONSHOT_CN_API_KEY",
  "NANOGPT_API_KEY",
  "NEBIUS_API_KEY",
  "NOVITA_API_KEY",
  "OLLAMA_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "OPENCODE_API_KEY",
  "OPENCODE_GO_API_KEY",
  "OPENROUTER_API_KEY",
  "PARASAIL_API_KEY",
  "PERPLEXITY_API_KEY",
  "POE_API_KEY",
  "QWEN_CODING_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "REQUESTY_API_KEY",
  "SAKANA_API_KEY",
  "SAKANA_CODING_API_KEY",
  "SAKANA_SUBSCRIPTION_API_KEY",
  "SAMBANOVA_API_KEY",
  "SCALEWAY_API_KEY",
  "TOGETHER_API_KEY",
  "TUNING_ENGINES_API_KEY",
  "UPSTAGE_API_KEY",
  "VENICE_API_KEY",
  "VERTEX_PROJECT",
  "VLLM_API_KEY",
  "WINDSURF_API_KEY",
  "WRITER_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "ZHIPU_API_KEY",
] as const;

/** Every base-URL override a provider definition declares. */
export const PROVIDER_BASE_URL_VARS = [
  "DASHSCOPE_BASE_URL",
  "DEEPSEEK_BASE_URL",
  "GEMINI_BASE_URL",
  "GLM_BASE_URL",
  "GROK_PROXY_URL",
  "KIMI_BASE_URL",
  "LITELLM_BASE_URL",
  "LMSTUDIO_BASE_URL",
  "META_BASE_URL",
  "MINIMAX_BASE_URL",
  "MINIMAX_CODING_BASE_URL",
  "MISTRAL_BASE_URL",
  "MLX_BASE_URL",
  "MOONSHOT_BASE_URL",
  "OLLAMACLOUD_BASE_URL",
  "OLLAMA_BASE_URL",
  "OLLAMA_HOST",
  "OPENAI_BASE_URL",
  "OPENAI_CODEX_BASE_URL",
  "OPENCODE_BASE_URL",
  "OPENCODE_GO_BASE_URL",
  "QWEN_CODING_PLAN_BASE_URL",
  "QWEN_TOKEN_PLAN_BASE_URL",
  "SAKANA_BASE_URL",
  "TUNING_ENGINES_BASE_URL",
  "VLLM_BASE_URL",
  "WINDSURF_API_SERVER_URL",
  "ZAI_BASE_URL",
  "ZHIPU_BASE_URL",
] as const;

/** The key variable of a user's own endpoint: matched by shape, its name is in the config. */
const CUSTOM_ENDPOINT_KEY = /^CUSTOM_[A-Z0-9_]+_KEY$/;

export function isCustomEndpointKeyVar(name: string): boolean {
  return CUSTOM_ENDPOINT_KEY.test(name);
}

/**
 * Did the operator ask for the live tests? They need a real key and the network, so
 * `CLAUDISH_TEST_LIVE=1` keeps both. Only a person sets it, for one run; no script or
 * workflow does. `CLAUDISH_SKIP_LIVE_E2E=1` wins over it: a run that skips the live tests
 * has no use for either, and its other tests would sign with the real keys.
 *
 * The one place this is decided: the preload, the config guard and the tests' own
 * `LIVE_TESTS` (`packages/cli/src/test-helpers/live-tests.ts`) all ask here.
 */
export function liveTestsRequested(env: Env): boolean {
  return env.CLAUDISH_TEST_LIVE === "1" && env.CLAUDISH_SKIP_LIVE_E2E !== "1";
}

/** Delete every provider credential and base-URL variable from `env`. */
export function removeProviderCredentialVars(env: Env): void {
  const names = [
    ...HARNESS_CREDENTIAL_VARS,
    ...PROVIDER_CREDENTIAL_VARS,
    ...PROVIDER_BASE_URL_VARS,
    ...Object.keys(env).filter(isCustomEndpointKeyVar),
  ];
  for (const name of names) delete env[name];
}
