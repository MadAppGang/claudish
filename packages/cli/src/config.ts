// Claudish configuration constants

export const DEFAULT_PORT_RANGE = { start: 3000, end: 9000 };

// Environment variable names
export const ENV = {
  OPENROUTER_API_KEY: "OPENROUTER_API_KEY",
  CLAUDISH_MODEL: "CLAUDISH_MODEL",
  CLAUDISH_PORT: "CLAUDISH_PORT",
  CLAUDISH_ACTIVE_MODEL_NAME: "CLAUDISH_ACTIVE_MODEL_NAME", // Set by claudish to show active model in status line
  // Contract published to ANY status line running inside a claudish session
  // (claudish's own, or a chained user/plugin line such as magus statusline).
  // A status line that sees either CLAUDISH_ACTIVE_MODEL_NAME or
  // CLAUDISH_TOKEN_FILE is running against a proxied, non-Anthropic account and
  // must not render Anthropic plan/rate-limit data.
  CLAUDISH_TOKEN_FILE: "CLAUDISH_TOKEN_FILE", // Absolute path to ~/.claudish/tokens-<port>.json for this session
  // The same path again, set ONLY by claude-runner when it publishes the session's own
  // file to Claude Code. A claudish started from that session's Bash tool inherits both;
  // equal values mean "a parent session's status-line file", never "your file".
  CLAUDISH_PUBLISHED_TOKEN_FILE: "CLAUDISH_PUBLISHED_TOKEN_FILE",
  CLAUDISH_PROVIDER_NAME: "CLAUDISH_PROVIDER_NAME", // Provider display name (e.g. "Alibaba Token Plan"); UNSET when not known at spawn time
  ANTHROPIC_MODEL: "ANTHROPIC_MODEL", // Claude Code standard env var for model selection
  ANTHROPIC_SMALL_FAST_MODEL: "ANTHROPIC_SMALL_FAST_MODEL", // Claude Code standard env var for fast model
  // Claude Code's marker for a session whose provider routing and credential belong
  // to the process that launched it: settings files can then set neither.
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  // Claude Code treats its base URL as Anthropic's own API only with this set to 1.
  CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
  // Set beside the two above when claudish itself set them, so a process that
  // inherits all three knows the pair is claudish's and not the user's.
  CLAUDISH_SET_HOST_ROUTING_VARS: "CLAUDISH_SET_HOST_ROUTING_VARS",
  // JSON record (name → value) of the ANTHROPIC_MODEL / ANTHROPIC_SMALL_FAST_MODEL
  // values claudish set in a child, so a process that inherits them can tell
  // claudish's values from the user's own.
  CLAUDISH_SET_MODEL_VARS: "CLAUDISH_SET_MODEL_VARS",
  // Claudish model mapping overrides (highest priority)
  CLAUDISH_MODEL_OPUS: "CLAUDISH_MODEL_OPUS",
  CLAUDISH_MODEL_SONNET: "CLAUDISH_MODEL_SONNET",
  CLAUDISH_MODEL_HAIKU: "CLAUDISH_MODEL_HAIKU",
  CLAUDISH_MODEL_SUBAGENT: "CLAUDISH_MODEL_SUBAGENT",
  // Claude Code standard model configuration (fallback if CLAUDISH_* not set)
  ANTHROPIC_DEFAULT_OPUS_MODEL: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  CLAUDE_CODE_SUBAGENT_MODEL: "CLAUDE_CODE_SUBAGENT_MODEL",
  // Auto-compaction window override — set to the main-thread model's REAL
  // per-backend context window so Claude Code compacts BEFORE a smaller-than-
  // advertised backend (e.g. the ChatGPT Codex OAuth cap on gpt-5.6-sol,
  // ~372K vs its 1.05M API spec) rejects the request. Claude Code clamps this
  // to [100K, its own understood window], so it can only compact earlier.
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  // The "its own understood window" half of that clamp. Claude Code resolves the
  // compaction point as min(CLAUDE_CODE_AUTO_COMPACT_WINDOW, maxContextTokens),
  // and for a model name it doesn't recognise — every proxied model — that
  // second term falls back to a hardcoded 200K. So the window override alone is
  // silently clamped to 200K. This var is the lever that moves the cap; Claude
  // Code honours it ONLY for model names that don't start with `claude-`, which
  // is exactly the pure-proxy case where claudish sets it.
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  // Local provider endpoints (OpenAI-compatible)
  OLLAMA_BASE_URL: "OLLAMA_BASE_URL", // Ollama server (default: http://localhost:11434)
  OLLAMA_HOST: "OLLAMA_HOST", // Alias for OLLAMA_BASE_URL
  LMSTUDIO_BASE_URL: "LMSTUDIO_BASE_URL", // LM Studio server (default: http://localhost:1234)
  VLLM_BASE_URL: "VLLM_BASE_URL", // vLLM server (default: http://localhost:8000)
  // Remote cloud provider API keys and endpoints
  GEMINI_API_KEY: "GEMINI_API_KEY", // Google Gemini API key (for g/, gemini/ prefixes)
  GEMINI_BASE_URL: "GEMINI_BASE_URL", // Custom Gemini API endpoint (default: https://generativelanguage.googleapis.com)
  OPENAI_API_KEY: "OPENAI_API_KEY", // OpenAI API key (for oai/ prefix - Direct API)
  OPENAI_BASE_URL: "OPENAI_BASE_URL", // Custom OpenAI API endpoint (default: https://api.openai.com)
  // Local model optimizations
  CLAUDISH_SUMMARIZE_TOOLS: "CLAUDISH_SUMMARIZE_TOOLS", // Summarize tool descriptions to reduce prompt size
  CLAUDISH_DIAG_MODE: "CLAUDISH_DIAG_MODE", // Diagnostic output mode: auto (default), logfile, off
  CLAUDISH_DEBUG: "CLAUDISH_DEBUG", // Always-on claudish debug logging (equivalent to -d / --debug-claudish)
  // Opt IN to using a real ANTHROPIC_API_KEY for native Claude models (metered
  // API billing) instead of the claude.ai subscription. Off by default.
  CLAUDISH_ANTHROPIC_API_BILLING: "CLAUDISH_ANTHROPIC_API_BILLING",
  // The API key clients of `claudish serve` must send. Read once at startup, then
  // removed from the environment.
  CLAUDISH_SERVE_TOKEN: "CLAUDISH_SERVE_TOKEN",
  // TEST HOOKS. Both are honoured by production code on purpose — a mock-upstream
  // e2e drives the real binary, where there is no module registry to patch, and a
  // flag the production code reads is the only stub that cannot leak into a
  // sibling test (the CLAUDISH_DISABLE_KEYCHAIN reasoning, see keychain.md).
  // See test-upstream.ts: LOOPBACK targets only, and the fault vocabulary is
  // armed only when the host override is also set.
  CLAUDISH_TEST_UPSTREAM: "CLAUDISH_TEST_UPSTREAM",
  CLAUDISH_ACCOUNTS_FAULT: "CLAUDISH_ACCOUNTS_FAULT",
  // Relocates ~/.claudish/accounts (state, locks, token files) for the
  // multi-process e2e, which drives the real built binary and so has no module
  // registry to patch. The CONFIG file is not affected: `--config` /
  // CLAUDISH_CONFIG remains its one authority.
  CLAUDISH_ACCOUNTS_DIR: "CLAUDISH_ACCOUNTS_DIR",
  // Forces the plaintext file token store. Honoured ONLY alongside
  // CLAUDISH_TEST_UPSTREAM, or where the platform has no Keychain — otherwise an
  // env var alone would move a macOS user's refresh tokens into plaintext.
  // NOTE: CLAUDISH_KEYCHAIN_FILE does NOT do this. It redirects `security` to a
  // throwaway keychain and exists so live verification has a safe target.
  CLAUDISH_ACCOUNT_STORE: "CLAUDISH_ACCOUNT_STORE",
  // Classifier passthrough (auto-mode permission classifier → native Anthropic)
  CLAUDISH_CLASSIFIER_PROVIDER: "CLAUDISH_CLASSIFIER_PROVIDER", // "anthropic" enables classifier passthrough
  CLAUDISH_CLASSIFIER_MODEL: "CLAUDISH_CLASSIFIER_MODEL", // native Claude model to rewrite the classifier onto (also enables)
  // Connection-recovery switches. CLAUDISH_RECOVERY turns the retry ladder
  // itself off (the CI / scripted `-p` escape: without it an unreachable
  // endpoint is held for the whole tier-1 deadline instead of failing at once).
  // CLAUDISH_RECOVERY_UI says whether claudish may own a surface on which the
  // reason is legible. Both accept 1/true and 0/false, like CLAUDISH_DEBUG.
  CLAUDISH_RECOVERY: "CLAUDISH_RECOVERY",
  CLAUDISH_RECOVERY_UI: "CLAUDISH_RECOVERY_UI",
  // Claude Code's own per-request client timeout. NOT claudish's variable — it
  // is READ, never written, because it is the hard ceiling any in-request hold
  // must land inside. See recovery/settings.ts's resolveTier1DeadlineMs.
  API_TIMEOUT_MS: "API_TIMEOUT_MS",
  // Internal markers set by the pane launcher on the claudish an MCP `team` slot,
  // `create_session` or CLI `team --mode json` starts inside a headless magmux
  // pane ("the pane child"), consumed by `pane/child-env.ts`. Never set by a user.
  //
  // CLAUDISH_PANE_CHILD is "1" inside ANY session a claudish owner started: the
  // pane child, its Claude Code and everything that starts. claude-runner KEEPS
  // it, and `inMcpSession()` reads it to hold nesting to one level.
  // CLAUDISH_PANE_ENV and CLAUDISH_PANE_CWD are carried by the launched pane child
  // only: claude-runner deletes them from Claude Code's environment
  // (`PANE_LAUNCH_VARS`), which is how `isPaneChild()` tells the child apart.
  CLAUDISH_PANE_CHILD: "CLAUDISH_PANE_CHILD", // "1" anywhere inside a claudish-started session
  CLAUDISH_PANE_ENV: "CLAUDISH_PANE_ENV", // JSON snapshot of the MCP server's environment; re-applied, then deleted
  CLAUDISH_PANE_CWD: "CLAUDISH_PANE_CWD", // realpath of the cwd the pane child must run in
  // The Claude Code conversation that delegated this pane child (the MCP server's
  // `parentSessionForCall`), set by the owner in `slotEnv` for `create_session` and
  // every `team` slot and judge. Read once by the child's AllowanceService, pattern-
  // checked, and written as the usage ledger's `parent`. A launch var: deleted from
  // Claude Code's environment (`PANE_LAUNCH_VARS`), and no env file can set it.
  CLAUDISH_PARENT_SESSION: "CLAUDISH_PARENT_SESSION",
  // Where pane sockets, records and launcher dirs live (default /tmp/claudish-mux-<uid>).
  // A location, like CLAUDISH_SESSIONS_DIR: test suites that start a real MCP server point
  // it at their own root so the startup sweep and the pane limit stay inside the test.
  CLAUDISH_PANE_ROOT: "CLAUDISH_PANE_ROOT",
} as const;

// OpenRouter API Configuration
export const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
export const OPENROUTER_HEADERS = {
  "HTTP-Referer": "https://claudish.com",
  "X-Title": "Claudish - OpenRouter Proxy",
} as const;
