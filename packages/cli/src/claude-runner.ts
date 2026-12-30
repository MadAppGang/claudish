import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isatty } from "node:tty";
import { lookupModelForProvider } from "./adapters/model-catalog.js";
import { claudeCodeConfigDir } from "./auth/claude-code-facts.js";
import {
  type ClaudeCodeLoginDeps,
  type KeychainCredentialProbe,
  defaultKeychainAnthropicProbe,
  hasClaudeCodeLogin,
} from "./auth/claude-code-login.js";
import {
  CLAUDISH_PLACEHOLDER_API_KEY,
  CLAUDISH_PLACEHOLDER_AUTH_TOKEN,
  isClaudishPlaceholderCredential,
} from "./auth/claudish-placeholder.js";
import type { ChildAuthControl, ChildAuthSource } from "./child-auth-types.js";
import { classifierPassthroughEnabled } from "./classifier-passthrough.js";
import { ENV } from "./config.js";
import { applyProxyFastModeGates, scrubInheritedFastModeGates } from "./fast-mode-gates.js";
import { CLAUDE_LOGIN_BEARER } from "./handlers/shared/anthropic-forward.js";
import {
  HARNESS_GATEWAY_OFF_VAR,
  type HarnessGatewaySetting,
  applyHarnessGateway,
  harnessGatewayNotice,
  harnessGatewaySettingsConflict,
  managedBaseUrlFindings,
  resolveHarnessGateway,
  scrubInheritedHarnessGatewayTarget,
} from "./harness-gateway.js";
import { getHookEngine } from "./hooks/index.js";
import { InProcessSink, setProcessSink } from "./hooks/injection/sinks.js";
import { sessionHooksNeedBinding } from "./hooks/session/binding.js";
import { InteractiveDriver } from "./hooks/session/interactive-driver.js";
import {
  driverLeadingArgs,
  planInteractiveSurfaces,
  sessionFlagsOf,
} from "./hooks/session/interactive-launch.js";
import { type NoSurfaceSession, startNoSurfaceSession } from "./hooks/session/no-surface.js";
import {
  applyHostManagedMarker,
  applyHostRouting,
  scrubInheritedHostRouting,
} from "./host-routing-env.js";
import {
  STRIPPED_CHILD_VARS,
  magmuxPaneCapability,
  planMagmuxWrap,
} from "./launcher/magmux-wrapper.js";
import type { ModelPickerSources } from "./launcher/model-lineup.js";
// Aliased: runClaudeWithProxy declares its own local `log` (a quiet-aware
// console printer), and an unaliased import would be shadowed inside it.
import { log as debugLog, logStderr } from "./logger.js";
import { type ModelVarsScrub, recordModelVars, scrubInheritedModelVars } from "./model-vars-env.js";
import { PANE_LAUNCH_VARS, isPaneChild } from "./pane/child-env.js";
import { flagsRemoveRead } from "./pane/pane-launch.js";
import { killStillLiveMembers, snapshotDescendants, waitForExit } from "./process-tree.js";
import { loadConfig } from "./profile-config.js";
import { contextWindowLimit } from "./providers/context-window-limit.js";
import { LIVE_DISCOVERY_BOUND_MS, discoverContextWindow } from "./providers/model-discovery.js";
import { isUnpricedServer, modelSpecForDisplay, parseModelSpec } from "./providers/model-parser.js";
import { nativeRouteFor } from "./providers/native-route.js";
import { getProviderByName } from "./providers/provider-definitions.js";
import { route } from "./providers/routing-rules.js";
import {
  installRecoveryUi,
  recoveryOverlayHeld,
  shutdownRecoveryUi,
} from "./recovery/magmux-ui.js";
import { applyRetryWatchdog, recoverySurfaceAllowed } from "./recovery/settings.js";
import { projectsDir } from "./session/session-discovery.js";
import { assignedTokenFile, resolveTokenFilePath } from "./session/token-file.js";
import { signalExitCode } from "./signal-exit-code.js";
import { claimSignalExit } from "./signal-owner.js";
import { setClaudeCodeRunning } from "./telemetry.js";
import { beginTerminalIsolation } from "./terminal-isolation.js";
import { getThemeMode } from "./theme/theme-mode.js";
import type { ClaudeLaunch, ClaudishConfig } from "./types.js";

/** The `modelPicker` value claudish hands Claude Code on a launch with a /model lineup. */
type ModelPickerValue = NonNullable<ClaudishConfig["modelLineup"]>["picker"];

/**
 * Terminal-isolation state for the running session. Module-level because the
 * firewall must be lifted from two places — the normal exit path and the signal
 * handler — and the signal handler is installed as a separate function.
 */
let restoreTerminal: (() => void) | null = null;

/**
 * Lift the terminal firewall.
 *
 * Deliberately prints NOTHING, not even a summary count: the terminal is the
 * one channel that must stay pristine, and a trailing "N messages suppressed"
 * line is noise the user can act on only by reading a log anyway. Suppressed
 * output is not lost — it is recorded to the durable session log at
 * ~/.claudish/logs/claudish_<timestamp>.log (see the "[Suppressed]" prefix in
 * the sink below; the ephemeral ~/.claudish/diag-<pid>.log is unlinked at
 * cleanup and cannot be the system of record).
 *
 * The user-facing channel for a real failure is the HTTP response body: the
 * proxy returns a 400 with an actionable message, which Claude Code renders in
 * its own native error UI, in the transcript, where the user is already looking.
 */
function releaseTerminalIsolation(): void {
  if (!restoreTerminal) return;
  restoreTerminal();
  restoreTerminal = null;
}

/**
 * Check if any resolved model mapping targets a native Anthropic model: the
 * proxy's native decision, a name Claude Code owns (`claude-*`, `opus`,
 * `opusplan`, `sonnet[1m]`, …) or `claude@` before one. A `claude@` whose inner
 * name is not Claude Code's (`claude@gpt-6`) does not count: nothing serves it,
 * so it must not switch a launch onto native auth. When true, placeholder auth tokens must
 * NOT be set — Claude Code needs its real subscription credentials so
 * NativeHandler can forward them to api.anthropic.com. Any other bare name
 * (`o4-mini`) is routed by the proxy, so it does not count.
 *
 * A launch that only lists providers (`--model devin@`, no full spec, no tier)
 * counts too: it starts on Claude's default model ({@link startsOnClaudeSubscription}).
 */
export function hasNativeAnthropicMapping(config: ClaudishConfig): boolean {
  const models = [
    config.model,
    config.modelOpus,
    config.modelSonnet,
    config.modelHaiku,
    config.modelSubagent,
  ];
  return models.some((m) => m && nativeRouteFor(m) !== null) || startsOnClaudeSubscription(config);
}

/**
 * A launch with listing entries (`--model devin@`) and no start model: no full
 * `--model` spec, no routing chain, no profile tier, not `--monitor`. Claude
 * Code starts on Claude's default model, on the user's own Claude login, and
 * the listed providers' models are picked from `/model`.
 */
export function startsOnClaudeSubscription(config: ClaudishConfig): boolean {
  if ((config.modelListings?.length ?? 0) === 0) return false;
  if (config.monitor) return false;
  if (config.model || (config.modelChain?.length ?? 0) > 0) return false;
  const tiers = [config.modelOpus, config.modelSonnet, config.modelHaiku, config.modelSubagent];
  return !tiers.some((m) => typeof m === "string" && m.length > 0);
}

/**
 * One debug line naming how a Claude launch's child is authenticated: which
 * credential variables it holds (absent, claudish's placeholder, or set),
 * whether it is host-managed, and who signs its requests. Names and states
 * only, never a value: `keySource` is where the Claude API launch's key was
 * found (`macOS Keychain`), a label.
 */
export function claudeLaunchAuthLine(
  launch: ClaudeLaunch,
  env: Record<string, string | undefined>,
  keySource?: string
): string {
  const state = (name: string): string => {
    const value = env[name];
    if (!value) return "absent";
    return isClaudishPlaceholderCredential(name, value) ? "placeholder" : "set";
  };
  const hostManaged = env[ENV.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST] ? "1" : "0";
  const signer =
    launch === "subscription" ? "login-only" : `proxy(${keySource ?? "unknown source"})`;
  const loginMethod = launch === "api" ? " forceLoginMethod=console" : "";
  return (
    `[claude-runner] child auth: launch=${launch} ` +
    `ANTHROPIC_API_KEY=${state("ANTHROPIC_API_KEY")} ` +
    `ANTHROPIC_AUTH_TOKEN=${state("ANTHROPIC_AUTH_TOKEN")} ` +
    `host-managed=${hostManaged}${loginMethod} signer=${signer}`
  );
}

// The Claude Code login probe lives in a leaf module the pickers can import;
// re-exported here for the launcher's existing importers.
export { type KeychainCredentialProbe, defaultKeychainAnthropicProbe };

/**
 * Does the user explicitly want their real ANTHROPIC_API_KEY used, accepting
 * metered API billing instead of their claude.ai subscription?
 *
 * Opt-IN only — see the native-anthropic branch in runClaudeWithProxy for why
 * the default is to hide the key. Precedence (highest first):
 *   1. `--anthropic-api-billing` CLI flag
 *   2. `CLAUDISH_ANTHROPIC_API_BILLING` env var (any value except 0/false/"")
 *   3. `anthropicApiBilling: true` in ~/.claudish/config.json
 *
 * A config read failure must never block launch, so it degrades to "not opted
 * in" — the safe direction, since that only ever avoids spending money.
 *
 * A launch whose user named the Claude subscription explicitly (`claude@<id>`
 * as a pane child's model or as any tier, kept as `claudeSubscriptionPin`)
 * never opts in: an explicit
 * subscription spec is not consent to the metered API, whatever the flag, the
 * environment or the config file says.
 */
export function wantsAnthropicApiBilling(
  config: Pick<ClaudishConfig, "anthropicApiBilling" | "claudeSubscriptionPin">,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (config.claudeSubscriptionPin) return false;
  if (config.anthropicApiBilling) return true;

  const raw = env[ENV.CLAUDISH_ANTHROPIC_API_BILLING];
  if (raw !== undefined && raw !== "" && raw !== "0" && raw.toLowerCase() !== "false") return true;

  try {
    return loadConfig().anthropicApiBilling === true;
  } catch {
    return false;
  }
}

/**
 * Should an incidental real ANTHROPIC_API_KEY be hidden from the spawned Claude
 * Code, so the session bills to the claude.ai subscription instead of the
 * metered API?
 *
 * Never when there is no key, or when API billing is opted in. Always on a
 * launch with a native Claude role mapping: Claude Code talks to Anthropic for
 * that role, and the key would override the user's login.
 *
 * On a classifier-only passthrough launch (no native mapping), only when Claude
 * Code holds a login of its own ({@link hasClaudeCodeLogin}, presence only, no
 * secret read). A key left in the child signs more than the classifier call: the
 * vision proxy forwards the inbound `x-api-key` to Anthropic for image
 * descriptions, and a launch with role mappings and no default model passes an
 * unmapped Claude name through on the inbound credential. With the key hidden
 * and a login present, the classifier and a passed-through Claude name bill the
 * subscription instead. The vision proxy does not: it reads only `x-api-key`
 * (`extractAuthHeaders` in handlers/composed-handler.ts, services/vision-proxy.ts),
 * never the login bearer, so it has no key and the images sent to a non-vision
 * main model are stripped. The startup notice says so
 * ({@link hiddenAnthropicKeyNotice}). With no login the key may be the user's
 * ONLY Anthropic credential, and hiding it would strand the classifier request
 * at the login gate `hasResolvableAnthropicAuth` exists to avoid, so it stays.
 *
 * `loginDeps` defaults to reading `env`, the child's environment.
 *
 * Split out of runClaudeWithProxy purely so this rule is testable — that
 * function spawns a process and cannot be exercised directly.
 */
export function shouldHideIncidentalAnthropicKey(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv = process.env,
  loginDeps: ClaudeCodeLoginDeps = { env }
): boolean {
  if (!env.ANTHROPIC_API_KEY) return false;
  const nativeMapping = hasNativeAnthropicMapping(config);
  if (!nativeMapping && !classifierPassthroughEnabled(config)) return false;
  if (wantsAnthropicApiBilling(config, env)) return false;
  if (nativeMapping) return true;
  return hasClaudeCodeLogin(loginDeps);
}

/**
 * The startup notice for a real ANTHROPIC_API_KEY hidden from the child
 * ({@link shouldHideIncidentalAnthropicKey}). `nativeMapping` is true on a
 * launch with a native Claude role mapping. On a classifier-only launch the
 * notice also says image descriptions are off: the vision proxy signs only with
 * the inbound `x-api-key`, which the child no longer sends.
 */
export function hiddenAnthropicKeyNotice(config: ClaudishConfig, nativeMapping: boolean): string {
  return (
    `[claudish]   ANTHROPIC_API_KEY found but hidden so it can't override ${nativeMapping ? "that subscription" : "your Claude Code subscription"} · ` +
    (nativeMapping ? "" : "image descriptions for a non-vision main model are off · ") +
    (config.claudeSubscriptionPin
      ? "use anthropic@<id> to bill the Claude API instead"
      : "use --anthropic-api-billing (or anthropicApiBilling: true) to bill the API instead")
  );
}

// claudish's placeholder credentials live in a leaf module the credential layer
// can import; re-exported here for the launcher's existing importers.
export {
  CLAUDISH_PLACEHOLDER_API_KEY,
  CLAUDISH_PLACEHOLDER_AUTH_TOKEN,
  isClaudishPlaceholderCredential,
};

/**
 * Pure proxy mode's placeholder credentials. The token alone suppresses Claude Code's
 * login (verified on Claude Code 2.1.304). An env ANTHROPIC_API_KEY raises "Detected a
 * custom API key" on a config that has not answered it, and a headless pane cannot
 * answer, so the pane child sets no key at all and deletes an inherited one. Other
 * launches keep the pair unchanged.
 */
export function applyProxyPlaceholderAuth(
  env: Record<string, string | undefined>,
  paneChild: boolean = isPaneChild()
): void {
  env.ANTHROPIC_AUTH_TOKEN = CLAUDISH_PLACEHOLDER_AUTH_TOKEN;
  if (paneChild) delete env.ANTHROPIC_API_KEY;
  else env.ANTHROPIC_API_KEY = CLAUDISH_PLACEHOLDER_API_KEY;
}

/**
 * Remove claudish's OWN placeholder credentials that were inherited from a parent
 * proxied session.
 *
 * The proxy-auth branch of runClaudeWithProxy puts the placeholders in the child
 * Claude Code env, and from there they leak into every process that session
 * starts: tool shells, tmux panes, nested claudish runs, `team` slots. A claudish
 * launched from such an env with a native Claude model would forward
 * `Authorization: Bearer <placeholder>` to api.anthropic.com and get 401 on every
 * request.
 *
 * Only an EXACT match is removed. Any other value is the user's own credential and
 * is left alone. Mutates `env` in place and returns the names it deleted, never
 * the values.
 */
export function scrubInheritedClaudishPlaceholders(env: NodeJS.ProcessEnv): { removed: string[] } {
  const removed: string[] = [];
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const) {
    if (isClaudishPlaceholderCredential(name, env[name])) {
      delete env[name];
      removed.push(name);
    }
  }
  return { removed };
}

/**
 * A launch on the user's own login removes the host-routing pair a parent proxy-auth
 * session set: under the host marker Claude Code ignores the stored claude.ai login.
 * A pair the user set (no claudish marker) stays.
 */
function removeInheritedHostRouting(env: NodeJS.ProcessEnv): void {
  const { removed } = scrubInheritedHostRouting(env);
  if (removed.length > 0) {
    debugLog(`[claude-runner] Removed inherited host-routing variables: ${removed.join(", ")}`);
  }
}

/** Set, non-empty, and not claudish's own placeholder. */
function isRealAnthropicEnvCredential(
  env: NodeJS.ProcessEnv,
  name: "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN"
): boolean {
  const value = env[name];
  return Boolean(value) && !isClaudishPlaceholderCredential(name, value);
}

/**
 * Does the environment carry a resolvable Anthropic credential? Used to decide
 * whether classifier passthrough can safely preserve Claude Code's real auth
 * (skipping the placeholder key) without stranding Claude Code at a login gate.
 * Checks, in order: env tokens (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN), then a
 * Claude Code login (`hasClaudeCodeLogin`: a real CLAUDE_CODE_OAUTH_TOKEN, the OAuth
 * credentials file, or — on macOS — the login Keychain item, existence-only; the
 * secret is never read). Deps are injectable for hermetic tests.
 */
export function hasResolvableAnthropicAuth(deps: ClaudeCodeLoginDeps = {}): boolean {
  const env = deps.env ?? process.env;
  // claudish's own placeholders leak from a parent proxied session into every
  // process it starts. They authenticate nothing, so they do not count.
  if (
    isRealAnthropicEnvCredential(env, "ANTHROPIC_API_KEY") ||
    isRealAnthropicEnvCredential(env, "ANTHROPIC_AUTH_TOKEN")
  ) {
    return true;
  }
  return hasClaudeCodeLogin(deps);
}

/**
 * Should claudish preserve Claude Code's REAL Anthropic auth — i.e. NOT set a
 * placeholder key and NOT force console login, so NativeHandler can forward the
 * user's Claude Max OAuth to api.anthropic.com?
 *
 * True for native-Anthropic model mappings (--model-sonnet claude-sonnet-5, etc.),
 * AND for classifier passthrough when Anthropic credentials are actually
 * resolvable — the latter guard prevents a pure-Codex user who enables the flag
 * without any Anthropic creds from being stranded at the login gate (we keep the
 * placeholder and warn instead; see runClaudeWithProxy).
 */
function shouldPreserveNativeAuth(config: ClaudishConfig): boolean {
  return (
    hasNativeAnthropicMapping(config) ||
    (classifierPassthroughEnabled(config) && hasResolvableAnthropicAuth())
  );
}

/**
 * `--advisor` with NO main model named: the session's main loop is still a plain
 * native Claude session, and it must LAUNCH like one.
 *
 * `--advisor` used to set `config.monitor`, and four monitor-gated launch sites
 * were the only reason such a session could start at all: the interactive picker,
 * the "model required" abort, `ANTHROPIC_MODEL`, and native auth. Decoupling the
 * advisor from monitor without this predicate would break exactly that
 * configuration — `claudish --advisor "X" -p "task"` would exit(1) before
 * starting. Everything else about monitor (notably forcing all traffic to
 * NativeHandler, proxy-server.ts:564) is deliberately NOT inherited.
 *
 * A named `--model` or `--model "a,b"` chain means the main loop belongs to that
 * provider, so none of the four bits apply.
 */
export function isAdvisorNativeSession(config: ClaudishConfig): boolean {
  return Boolean(config.advisor) && !config.model && !config.modelChain;
}

/**
 * "Proxy mode" = claudish points Claude Code at its local proxy with a placeholder
 * API key (see the auth block in runClaudeWithProxy). In this mode the session
 * authenticates via ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN, so a user/project/local
 * setting of `forceLoginMethod: "claudeai"` would block it at startup.
 *
 * The inverse — native-Anthropic models, classifier passthrough (with resolvable
 * creds), --monitor, or a no-model `--advisor` session — uses the user's REAL
 * claude.ai subscription credentials, so we must NOT touch their login method there.
 */
export function isProxyAuthMode(config: ClaudishConfig): boolean {
  return !config.monitor && !isAdvisorNativeSession(config) && !shouldPreserveNativeAuth(config);
}

// The decision's types live in a module with no imports, so the advisor
// handlers that take a decision do not pull this launcher (and through it the
// pane launcher and cli.ts) into every program that imports a handler.
export type { ChildAuthControl, ChildAuthSource } from "./child-auth-types.js";

/** Injectable reads for {@link childAuthControl}; defaults read the real files. */
export interface ChildAuthControlDeps {
  readFile?: (path: string) => string;
  /** What a path is: a directory, a file, or nothing. Finds the `.git` entry. */
  pathKind?: (path: string) => "dir" | "file" | undefined;
  cwd?: string;
  home?: string;
  /**
   * The Claude Code login probes {@link shouldHideIncidentalAnthropicKey} uses.
   * Their `env` defaults to the child's (with `HOME` from `home` when given) and
   * their `cwd` to `cwd`.
   */
  loginDeps?: ClaudeCodeLoginDeps;
}

/**
 * Does claudish itself control the child's Anthropic auth on this launch?
 *
 * The advisor may sign its own Claude call with the bearer Claude Code sends
 * only when that bearer can be nothing but Claude Code's claude.ai login. The
 * request cannot prove it: the `oauth-2025-04-20` beta that login requests
 * carry is client-declared (`ANTHROPIC_BETAS` adds it to any bearer) and the
 * server does not require it (measured 2026-10-21, S0). So the decision is
 * made HERE, at launch, from what this launch hands the child, and every other
 * launch keeps the bearer off the advisor path.
 *
 * Controlled only when ALL hold, as far as claudish can see before spawning:
 *   1. a native-auth launch (`isProxyAuthMode` false), so no placeholder pair;
 *   2. no user ANTHROPIC_AUTH_TOKEN and no real ANTHROPIC_API_KEY reaches the
 *      child. The monitor / no-model `--advisor` branch deletes both
 *      (`runClaudeWithProxy`, "Handle API key and model based on mode"); the
 *      native-mapping branch scrubs only claudish's placeholders, keeps a
 *      user's token, and hides an API key only per
 *      `shouldHideIncidentalAnthropicKey`;
 *   3. ANTHROPIC_CUSTOM_HEADERS carries no auth header;
 *   4. no Claude Code settings layer claudish can read — managed settings, the
 *      user file (`$CLAUDE_CONFIG_DIR/settings.json` when set, else
 *      `~/.claude/settings.json`), the project file, the project-local files (the main checkout's and the working directory's,
 *      {@link localSettingsFiles}), and every `--settings` value in either spelling —
 *      names an `apiKeyHelper` or sets an Anthropic credential in its `env`
 *      block, and no `--settings` value the child receives is unreadable.
 *
 * What it cannot see, and therefore does not claim: settings delivered by a
 * mechanism claudish does not read (an MDM profile, a file Claude Code adds
 * later). Mirrors the env builder without editing it: the two must change
 * together.
 */
export function childAuthControl(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv = process.env,
  deps: ChildAuthControlDeps = {}
): ChildAuthControl {
  // A Claude API launch hands the child claudish's placeholder token, and the
  // proxy signs every request with the launch's key: the bearer it sends is
  // never a login.
  if (config.claudeLaunch === "api" || isProxyAuthMode(config)) {
    return { controlled: false, reason: "proxy-auth", where: "environment" };
  }
  // The shouldPreserveNativeAuth branch keeps what the monitor branch deletes.
  if (!config.monitor && !isAdvisorNativeSession(config)) {
    if (isRealAnthropicEnvCredential(env, "ANTHROPIC_AUTH_TOKEN")) {
      return { controlled: false, reason: "user-auth-token", where: "environment" };
    }
    if (
      isRealAnthropicEnvCredential(env, "ANTHROPIC_API_KEY") &&
      !shouldHideIncidentalAnthropicKey(config, env, childLoginDeps(env, deps))
    ) {
      return { controlled: false, reason: "user-api-key", where: "environment" };
    }
  }
  if (customHeadersCarryAuth(env.ANTHROPIC_CUSTOM_HEADERS)) {
    return {
      controlled: false,
      reason: "custom-headers",
      where: "environment",
      sendsApiKey: customHeaderAuthNames(env.ANTHROPIC_CUSTOM_HEADERS).has("x-api-key"),
    };
  }
  for (const { where, settings } of readableClaudeSettingsLayers(config, env, deps)) {
    const reason = settings === null ? "settings-unreadable" : settingsAuthSource(settings);
    if (reason === "custom-headers" && settings) {
      const sendsApiKey = customHeaderAuthNames(settingsCustomHeaders(settings)).has("x-api-key");
      return { controlled: false, reason, where, sendsApiKey };
    }
    if (reason) return { controlled: false, reason, where };
  }
  return { controlled: true };
}

/**
 * The login probes for the child: the injected ones, reading the child's
 * environment (its `HOME` replaced by an injected home) from the launch's
 * working directory unless they name their own.
 */
function childLoginDeps(env: NodeJS.ProcessEnv, deps: ChildAuthControlDeps): ClaudeCodeLoginDeps {
  const childEnv = deps.home === undefined ? env : { ...env, HOME: deps.home };
  return {
    env: childEnv,
    ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
    ...deps.loginDeps,
  };
}

/**
 * One thing a Claude Code settings layer (or the launch environment) does to
 * the credential the child signs with. `where` is a path, `--settings` (with its
 * occurrence), or `environment`; never a value.
 */
export interface SettingsFinding {
  where: string;
  kind:
    | "api-key"
    | "api-key-helper"
    | "auth-token"
    | "custom-headers-auth"
    | "base-url"
    | "unreadable";
}

/**
 * EVERY credential finding of EVERY layer `childAuthControl` reads (managed,
 * the one user file, project, project-local, every `--settings`
 * occurrence), each layer independently: a token in a layer does not hide a
 * helper in it, and an earlier layer does not hide a later one. A `--settings`
 * value that cannot be read or parsed is an `unreadable` finding, the one the
 * merge drops included: the merge reads that value again later, and a value
 * this check could not read is never assumed to hand the child nothing. The launch
 * environment's ANTHROPIC_CUSTOM_HEADERS is one more layer, `environment`. Its
 * own ANTHROPIC_API_KEY is not a finding: every launch branch deletes or hides
 * it before spawning.
 *
 * `childAuthControl` keeps its first-match loop: it answers one question,
 * controlled or not. This answers the Claude subscription's: may any of these
 * hand the child an API key to sign with instead of the login?
 */
export function settingsCredentialFindings(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv = process.env,
  deps: ChildAuthControlDeps = {}
): SettingsFinding[] {
  const findings: SettingsFinding[] = [];
  if (customHeadersSignWithKey(env.ANTHROPIC_CUSTOM_HEADERS)) {
    findings.push({ where: "environment", kind: "custom-headers-auth" });
  }
  const layers = claudeSettingsLayers(
    config.claudeArgs ?? [],
    env,
    deps,
    settingsArgScopeOf(config)
  );
  for (const layer of layers) {
    // A `--settings` file is named by its path, which the user can open and edit.
    const where = layer.file ?? layer.where;
    if (layer.settings === null) {
      findings.push({ where, kind: "unreadable" });
      continue;
    }
    for (const kind of settingsFindingKinds(layer.settings)) findings.push({ where, kind });
  }
  return findings;
}

/**
 * The `--settings` occurrences (either spelling) that set `forceLoginMethod:
 * "claudeai"`, as `where` labels, never a value. A `--settings` value sits at
 * the same CLI tier as claudish's overlay and the merge keeps the user's own
 * `forceLoginMethod`, so such a value overrides the overlay's `console`; lower
 * tiers (user, project, local) are outranked by the overlay.
 */
export function settingsArgsForcingClaudeAi(
  config: ClaudishConfig,
  deps: ChildAuthControlDeps = {}
): string[] {
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
  const occurrences = settingsArgOccurrences(config.claudeArgs ?? []);
  const found: string[] = [];
  occurrences.forEach((occurrence, i) => {
    if (!occurrence.value) return;
    const settings = readSettingsSource(occurrence.value, readFile);
    if (settings?.forceLoginMethod !== "claudeai") return;
    found.push(occurrences.length > 1 ? `--settings (occurrence ${i + 1})` : "--settings");
  });
  return found;
}

/** Every finding one parsed settings object holds, in a fixed order. */
function settingsFindingKinds(settings: Record<string, unknown>): SettingsFinding["kind"][] {
  const env =
    settings.env && typeof settings.env === "object"
      ? (settings.env as Record<string, unknown>)
      : {};
  const realValue = (name: "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY"): boolean => {
    const value = env[name];
    return (
      typeof value === "string" &&
      value.trim().length > 0 &&
      !isClaudishPlaceholderCredential(name, value)
    );
  };
  const kinds: SettingsFinding["kind"][] = [];
  if (realValue("ANTHROPIC_API_KEY")) kinds.push("api-key");
  if (typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim()) {
    kinds.push("api-key-helper");
  }
  if (customHeadersSignWithKey(env.ANTHROPIC_CUSTOM_HEADERS)) kinds.push("custom-headers-auth");
  if (realValue("ANTHROPIC_AUTH_TOKEN")) kinds.push("auth-token");
  if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim()) {
    kinds.push("base-url");
  }
  return kinds;
}

/**
 * True when an ANTHROPIC_CUSTOM_HEADERS value (one `Name: value` per line)
 * attaches a key to every request: an `x-api-key`, or an `authorization` that
 * is not a Claude login bearer.
 */
function customHeadersSignWithKey(value: unknown): boolean {
  if (typeof value !== "string" || !value) return false;
  for (const line of value.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const headerValue = line.slice(colon + 1).trim();
    if (name === "x-api-key") return true;
    if (name === "authorization" && !CLAUDE_LOGIN_BEARER.test(headerValue)) return true;
  }
  return false;
}

/** One `--settings` occurrence in the passthrough args, in either spelling. */
interface SettingsArgOccurrence {
  /** Index of the flag token in the args. */
  index: number;
  /** The value; undefined when the flag is the last token. */
  value: string | undefined;
  /** `separate` = `--settings <v>` (two tokens); `inline` = `--settings=<v>`. */
  spelling: "separate" | "inline";
}

/**
 * Every `--settings` occurrence in argv order, in both spellings Claude Code
 * accepts. `--settings=<v>` is split on the first `=` only, so a value that
 * itself contains `=` survives.
 */
function settingsArgOccurrences(args: readonly string[]): SettingsArgOccurrence[] {
  const out: SettingsArgOccurrence[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === "--settings") {
      out.push({ index, value: args[index + 1], spelling: "separate" });
      index++; // the next token is this flag's value, never a flag of its own
    } else if (token.startsWith("--settings=")) {
      out.push({ index, value: token.slice("--settings=".length), spelling: "inline" });
    }
  }
  return out;
}

/**
 * Which passthrough `--settings` values a settings discovery reads.
 * `"first"`: the value after the first `--settings` token, the launch with no
 * listing entry. `"every"`: every occurrence in both spellings, argv order, the
 * ones {@link mergeEverySettingsArg} merges on a launch with a /model lineup.
 */
export type SettingsArgScope = "first" | "every";

/** The scope that matches what `mergeUserSettingsIfPresent` will merge for this launch. */
export function settingsArgScopeOf(config: Pick<ClaudishConfig, "modelLineup">): SettingsArgScope {
  return config.modelLineup?.picker ? "every" : "first";
}

/** How a settings discovery reads this launch. Every field defaults to the running process. */
export interface SettingsDiscoveryOptions {
  /** Which `--settings` values the merge takes; {@link settingsArgScopeOf} for a launch. */
  scope?: SettingsArgScope;
  /** The environment the child inherits (`CLAUDE_CONFIG_DIR`, `HOME`). */
  env?: NodeJS.ProcessEnv;
  deps?: ChildAuthControlDeps;
}

/** The settings layers a discovery reads: those the child receives, launched from `cwd`. */
function discoverySettingsLayers(
  claudeArgs: readonly string[],
  cwd: string,
  { scope = "first", env = process.env, deps = {} }: SettingsDiscoveryOptions
): SettingsLayer[] {
  return claudeSettingsLayers(claudeArgs, env, { ...deps, cwd }, scope).filter(
    (layer) => !layer.droppedByMerge
  );
}

/** The auth header names (lowercase) an ANTHROPIC_CUSTOM_HEADERS value (one `Name: value` per line) sets. */
function customHeaderAuthNames(value: unknown): Set<"authorization" | "x-api-key"> {
  const names = new Set<"authorization" | "x-api-key">();
  if (typeof value !== "string" || !value) return names;
  for (const line of value.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === "authorization" || name === "x-api-key") names.add(name);
  }
  return names;
}

/** True when an ANTHROPIC_CUSTOM_HEADERS value sets an auth header. */
function customHeadersCarryAuth(value: unknown): boolean {
  return customHeaderAuthNames(value).size > 0;
}

/** The `ANTHROPIC_CUSTOM_HEADERS` a settings object's `env` block sets, if any. */
function settingsCustomHeaders(settings: Record<string, unknown>): unknown {
  return settings.env && typeof settings.env === "object"
    ? (settings.env as Record<string, unknown>).ANTHROPIC_CUSTOM_HEADERS
    : undefined;
}

/** The non-login credential source one settings object declares, or null. */
function settingsAuthSource(settings: Record<string, unknown>): ChildAuthSource | null {
  const env =
    settings.env && typeof settings.env === "object"
      ? (settings.env as Record<string, unknown>)
      : {};
  const realValue = (name: "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY"): boolean => {
    const value = env[name];
    return (
      typeof value === "string" &&
      value.trim().length > 0 &&
      !isClaudishPlaceholderCredential(name, value)
    );
  };
  if (realValue("ANTHROPIC_AUTH_TOKEN")) return "settings-auth-token";
  if (typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim()) {
    return "api-key-helper";
  }
  if (realValue("ANTHROPIC_API_KEY")) return "settings-api-key";
  if (customHeadersCarryAuth(env.ANTHROPIC_CUSTOM_HEADERS)) return "custom-headers";
  return null;
}

/**
 * Every Claude Code settings layer claudish can read for this launch, parsed.
 * A missing, unreadable or malformed settings FILE is skipped (Claude Code does
 * not apply a file it cannot parse either). `where` is the path, or `--settings`.
 *
 * `--settings` values follow the launcher exactly (`runClaudeWithProxy`), under
 * the launch's {@link SettingsArgScope}. Scope `"first"`:
 * `mergeUserSettingsIfPresent` takes only the FIRST two-token `--settings <v>`
 * (`indexOf`), merges it into claudish's temp file and splices it out — when it
 * cannot be parsed it is dropped, so the child never sees it and it is skipped
 * here too. Every other occurrence (a later `--settings <v>`, any
 * `--settings=<v>`) is forwarded to the child verbatim with the passthrough
 * args, so each one is inspected, and one claudish cannot read or parse is
 * returned with `settings: null` — the child may still apply it, and unknown
 * provenance never counts as controlled (A1). Scope `"every"` (a launch with a
 * /model lineup): {@link mergeEverySettingsArg} merges and splices EVERY
 * occurrence, so each readable one is a merged layer and each unreadable one is
 * dropped.
 */
function readableClaudeSettingsLayers(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv,
  deps: ChildAuthControlDeps
): SettingsLayer[] {
  return claudeSettingsLayers(
    config.claudeArgs ?? [],
    env,
    deps,
    settingsArgScopeOf(config)
  ).filter((layer) => !layer.droppedByMerge);
}

/**
 * {@link readableClaudeSettingsLayers}, plus each `--settings` value the merge
 * splices out because it cannot be read or parsed, marked `droppedByMerge`.
 * `scope` names the values the merge takes, the same rule
 * {@link mergeUserSettingsIfPresent} follows for this launch.
 */
function claudeSettingsLayers(
  claudeArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: ChildAuthControlDeps,
  scope: SettingsArgScope
): SettingsLayer[] {
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
  // Claude Code finds its home in `HOME` first, so a non-empty `env.HOME` wins
  // over `homedir()`; an injected home wins over both.
  const home = deps.home ?? (env.HOME ? env.HOME : homedir());
  const cwd = deps.cwd ?? process.cwd();
  // A layer `--setting-sources` turns off hands the child nothing, so it is not
  // inspected. Managed settings and every `--settings` value apply whatever it says.
  const enabled = enabledSettingSources(claudeArgs);
  const on = (source: SettingSource): boolean => enabled === null || enabled.has(source);
  const files: Array<[string, SettingsTier]> = [
    [managedSettingsPath(), "managed"],
    ...(on("user")
      ? [[userSettingsFile(env.CLAUDE_CONFIG_DIR, home, cwd), "user"] as [string, SettingsTier]]
      : []),
    ...(on("project")
      ? [[join(cwd, ".claude", "settings.json"), "project"] as [string, SettingsTier]]
      : []),
    ...(on("local") ? localSettingsFiles(cwd, readFile, deps.pathKind ?? statPathKind) : []),
  ];
  const layers: SettingsLayer[] = [];
  for (const [file, tier] of files) {
    const settings = readSettingsSource(file, readFile);
    if (settings) layers.push({ where: file, settings, tier });
  }
  const occurrences = settingsArgOccurrences(claudeArgs);
  const first = occurrences.find((o) => o.spelling === "separate");
  const isMerged = (occurrence: SettingsArgOccurrence): boolean =>
    scope === "every" || occurrence === first;
  occurrences.forEach((occurrence, i) => {
    // `where` never carries the value: an inline `--settings` may hold a secret.
    const where = occurrences.length > 1 ? `--settings (occurrence ${i + 1})` : "--settings";
    // Merge's own guard: a missing or empty value is neither merged nor read.
    if (!occurrence.value) return;
    const settings = readSettingsSource(occurrence.value, readFile);
    const file = isInlineSettings(occurrence.value) ? {} : { file: occurrence.value };
    if (isMerged(occurrence) && !settings) {
      layers.push({ where, settings, tier: "cli", droppedByMerge: true, ...file });
      return;
    }
    const mergedMark = isMerged(occurrence) ? { merged: true as const } : {};
    layers.push({ where, settings, tier: "cli", ...file, ...mergedMark });
  });
  return layers;
}

/**
 * The user settings file Claude Code loads, measured on 2.1.325: ONE file.
 * `CLAUDE_CONFIG_DIR` unset: `<home>/.claude/settings.json`. Any string value,
 * empty and whitespace-only included, is taken exactly as given and resolved
 * against `cwd`: `""` loads `<cwd>/settings.json`, and `"<cfg> "` loads
 * `<cfg> /settings.json` (`resolve` keeps the space). The directory is
 * NFC-normalized first, as the binary does, so a decomposed `cafe\u0301` reads
 * the composed `caf\u00e9` path. The directory is {@link claudeCodeConfigDir}'s.
 */
export function userSettingsFile(configDir: string | undefined, home: string, cwd: string): string {
  return join(
    claudeCodeConfigDir({ CLAUDE_CONFIG_DIR: configDir, HOME: home }, cwd),
    "settings.json"
  );
}

/**
 * The project-local settings files Claude Code loads for a launch from `cwd`,
 * measured on Claude Code 2.1.325: `.claude/settings.local.json` at the
 * repository's MAIN checkout (for a linked worktree, the checkout that owns the
 * common Git directory, never the worktree itself), plus the legacy file in the
 * working directory. Outside Git only the working directory's file. Project
 * settings (`settings.json`) load from the working directory alone.
 */
export function localSettingsFiles(
  cwd: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): Array<[string, SettingsTier]> {
  const cwdFile = join(cwd, ".claude", "settings.local.json");
  const root = mainCheckoutRoot(cwd, readFile, pathKind);
  const rootFile = root === undefined ? undefined : join(root, ".claude", "settings.local.json");
  const files = rootFile && rootFile !== cwdFile ? [rootFile, cwdFile] : [cwdFile];
  return files.map((file) => [file, "local"]);
}

/**
 * The main checkout of the Git repository holding `cwd`, read from the files
 * alone (no `git` process): the first `.git` walking up from `cwd`. A `.git`
 * directory makes its parent the root. A `.git` file (`gitdir: <path>`, a
 * linked worktree) points at a Git directory whose `commondir` names the common
 * Git directory; the root is that directory's parent. A `.git` file with no
 * readable `commondir` keeps its own directory as the root, and so does one whose
 * `commondir` `pathKind` does not call a file: a named pipe is never read, since
 * a read with no writer blocks. No `.git` at all: undefined.
 */
export function mainCheckoutRoot(
  cwd: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    const entry = join(dir, ".git");
    const kind = pathKind(entry);
    if (kind === "dir") return dir;
    if (kind === "file") return linkedCheckoutRoot(dir, entry, readFile, pathKind);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The main checkout a `.git` FILE at `entry` (in `dir`) leads to through its Git
 * directory's `commondir`, else `dir` ({@link mainCheckoutRoot}).
 */
function linkedCheckoutRoot(
  dir: string,
  entry: string,
  readFile: (path: string) => string,
  pathKind: (path: string) => "dir" | "file" | undefined
): string {
  const gitDir = gitDirOfFile(entry, readFile);
  if (gitDir === undefined) return dir;
  const commondir = join(gitDir, "commondir");
  if (pathKind(commondir) !== "file") return dir;
  let common: string;
  try {
    common = readFile(commondir).trim();
  } catch {
    return dir;
  }
  return common ? dirname(resolve(gitDir, common)) : dir;
}

/** The Git directory a `.git` file's `gitdir:` line names, resolved against the file's directory. */
function gitDirOfFile(entry: string, readFile: (path: string) => string): string | undefined {
  let text: string;
  try {
    text = readFile(entry);
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? resolve(dirname(entry), match[1]) : undefined;
}

/**
 * {@link ChildAuthControlDeps.pathKind} on the real file system. Only a regular
 * file is a "file": a named pipe, socket or device is undefined, as a missing
 * path is, since reading a pipe with no writer blocks.
 */
export function statPathKind(path: string): "dir" | "file" | undefined {
  try {
    const stat = statSync(path);
    if (stat.isDirectory()) return "dir";
    return stat.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A settings layer's place in Claude Code's precedence, highest first:
 * managed, then the command line (`--settings`), local, project, user.
 */
type SettingsTier = "managed" | "cli" | "local" | "project" | "user";

const SETTINGS_TIER_ORDER: readonly SettingsTier[] = ["managed", "cli", "local", "project", "user"];

/** One settings layer the child may apply; `settings` is null when it could not be read. */
interface SettingsLayer {
  where: string;
  settings: Record<string, unknown> | null;
  tier: SettingsTier;
  /** A `--settings` value the merge takes but cannot read, so it splices it out. */
  droppedByMerge?: true;
  /** A readable `--settings` value the merge folds into claudish's file. */
  merged?: true;
  /** A `--settings` value that names a file: its path. Absent for inline JSON, which may hold a secret. */
  file?: string;
}

/**
 * What the settings layers the child applies do to its `CLAUDE_CODE_OAUTH_TOKEN`,
 * by presence only (the value is never kept or returned):
 *
 * - `set`: the highest tier that names it gives a non-empty value, so the child
 *   holds a Claude login token whatever the launch environment says;
 * - `cleared`: that tier gives an empty value, which replaces the launch
 *   environment's;
 * - `absent`: no layer names it; the launch environment's value stands;
 * - `unknown`: a layer at or above the deciding tier could not be read, or two
 *   layers of the deciding tier disagree.
 *
 * Reads the same layers as `childAuthControl` (managed, user, project, local,
 * every `--settings`), with `--setting-sources` honoured. The launch is not
 * host-managed when this matters, so Claude Code applies the settings `env`
 * block over the inherited environment (`settings-env.md`).
 */
export type SettingsLoginToken = "set" | "cleared" | "absent" | "unknown";

export function settingsClaudeLoginToken(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv = process.env,
  deps: ChildAuthControlDeps = {}
): SettingsLoginToken {
  const layers = readableClaudeSettingsLayers(config, env, deps);
  for (const tier of SETTINGS_TIER_ORDER) {
    let unreadable = false;
    let nonEmpty = false;
    let empty = false;
    for (const layer of layers) {
      if (layer.tier !== tier) continue;
      if (layer.settings === null) {
        unreadable = true;
        continue;
      }
      const block = layer.settings.env;
      if (!block || typeof block !== "object") continue;
      const value = (block as Record<string, unknown>).CLAUDE_CODE_OAUTH_TOKEN;
      if (typeof value !== "string") continue;
      if (value.trim().length > 0) nonEmpty = true;
      else empty = true;
    }
    if (unreadable || (nonEmpty && empty)) return "unknown";
    if (nonEmpty) return "set";
    if (empty) return "cleared";
  }
  return "absent";
}

/** A non-managed tier's rank in Claude Code's precedence, higher wins. */
const NON_MANAGED_TIER_RANK: Readonly<Record<Exclude<SettingsTier, "managed">, number>> = {
  user: 0,
  project: 1,
  local: 2,
  cli: 3,
};

/**
 * What the settings layers this launch's Claude Code loads say about
 * `modelPicker` and `availableModels`: the same layers `childAuthControl`
 * reads (managed, user, project, local with `--setting-sources` honoured,
 * every passthrough `--settings`). Claude Code takes `modelPicker` from the
 * highest layer that sets it, with no merge: among non-managed layers the
 * command line beats local, local beats project, project beats user, and a
 * later `--settings` occurrence beats an earlier one (measured on Claude Code
 * 2.1.325 for an `env` key; the same order for `modelPicker` is inferred, not
 * measured). A managed `modelPicker`
 * beats claudish's own `--settings` value, and `availableModels` in any layer
 * may hide rows; both are named so the launch can say so. Files only, no network.
 */
export function modelPickerSources(
  config: ClaudishConfig,
  env: NodeJS.ProcessEnv = process.env,
  deps: ChildAuthControlDeps = {}
): ModelPickerSources {
  let user: ModelPickerSources["user"] = null;
  let userRank = -1;
  let managed: string | null = null;
  const availableModels: string[] = [];
  const layers = claudeSettingsLayers(
    config.claudeArgs ?? [],
    env,
    deps,
    settingsArgScopeOf(config)
  );
  layers.forEach((layer, index) => {
    const settings = layer.settings;
    if (settings === null) return;
    const where = layer.file ?? layer.where;
    if ("availableModels" in settings) availableModels.push(where);
    if (!("modelPicker" in settings)) return;
    if (layer.tier === "managed") {
      managed = where;
      return;
    }
    const rank = NON_MANAGED_TIER_RANK[layer.tier] * 10_000 + index;
    if (rank < userRank) return;
    userRank = rank;
    const picker = settings.modelPicker;
    const record =
      picker && typeof picker === "object" && !Array.isArray(picker)
        ? (picker as Record<string, unknown>)
        : {};
    user = {
      where,
      options: Array.isArray(record.options) ? record.options : [],
      ...("replaceBuiltInOptions" in record
        ? { replaceBuiltInOptions: record.replaceBuiltInOptions }
        : {}),
    };
  });
  return { user, managed, availableModels };
}

/**
 * The passthrough `--settings` occurrences (1-based, argv order, either
 * spelling) whose value claudish cannot read or parse. An occurrence with no
 * value is not one: it hands Claude Code nothing.
 */
export function unreadableSettingsArgs(
  config: ClaudishConfig,
  deps: ChildAuthControlDeps = {}
): number[] {
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf-8"));
  return settingsArgOccurrences(config.claudeArgs ?? []).flatMap((occurrence, i) =>
    occurrence.value && readSettingsSource(occurrence.value, readFile) === null ? [i + 1] : []
  );
}

/** A settings file tier `--setting-sources` can turn on or off. */
export type SettingSource = "user" | "project" | "local";

/**
 * The file tiers Claude Code loads under the passthrough `--setting-sources`
 * (comma-separated `user`, `project`, `local`; either spelling, the last
 * occurrence wins), or null when the flag is absent or carries no value, which
 * means every tier loads. `--setting-sources ""` loads none of them. Managed
 * settings and `--settings` values are outside this flag's reach.
 */
export function enabledSettingSources(args: readonly string[]): Set<SettingSource> | null {
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--setting-sources") {
      const next = args[i + 1];
      // A following flag is not this flag's value (the passthrough parser rule).
      if (next === undefined || next.startsWith("-")) {
        value = undefined;
        continue;
      }
      value = next;
      i++;
    } else if (token.startsWith("--setting-sources=")) {
      value = token.slice("--setting-sources=".length);
    }
  }
  if (value === undefined) return null;
  const sources = new Set<SettingSource>();
  for (const part of value.split(",")) {
    const name = part.trim();
    if (name === "user" || name === "project" || name === "local") sources.add(name);
  }
  return sources;
}

/** True for a `--settings` value given as inline JSON rather than a file path. */
function isInlineSettings(source: string): boolean {
  return source.trimStart().startsWith("{");
}

/**
 * One settings source, parsed: inline JSON (a `--settings` value starting with
 * `{`) or a file path. Null when it cannot be read or is not a JSON object.
 */
function readSettingsSource(
  source: string,
  readFile: (path: string) => string
): Record<string, unknown> | null {
  try {
    const raw = isInlineSettings(source) ? source : readFile(source);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * OS-specific path to Claude Code's *managed* settings file — the highest-precedence
 * tier, which "cannot be overridden by anything" (not even our --settings overlay).
 * https://code.claude.com/docs/en/settings
 */
export function managedSettingsPath(): string {
  if (isWindows()) {
    return join(
      process.env.PROGRAMDATA || "C:\\ProgramData",
      "ClaudeCode",
      "managed-settings.json"
    );
  }
  if (process.platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  return "/etc/claude-code/managed-settings.json";
}

/**
 * Read-only check: does the OS managed-settings policy force the claude.ai login
 * method? If so, an API-key/proxy session is blocked at startup and NOTHING claudish
 * writes can override it. Best-effort — any read/parse failure returns false (absent).
 */
export function managedSettingsForcesClaudeAi(
  readFile: typeof readFileSync = readFileSync
): boolean {
  try {
    // A missing file throws ENOENT here, which the catch maps to "absent" — no separate
    // existsSync pre-check needed (and it would bypass the injected reader in tests).
    const raw = readFile(managedSettingsPath(), "utf-8");
    const parsed = JSON.parse(raw as string) as { forceLoginMethod?: unknown };
    return parsed.forceLoginMethod === "claudeai";
  } catch {
    // Missing/unreadable/permission-denied/garbled → treat as "no managed block we can see".
    return false;
  }
}

// Use process.platform directly to ensure runtime evaluation
// (module-level constants can be inlined by bundlers at build time)
function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Create a cross-platform Node.js script for status line
 * This replaces the bash script to work on Windows
 */
export function createStatusLineScript(tokenFilePath: string): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || tmpdir();
  const claudishDir = join(homeDir, ".claudish");
  // pid + timestamp, like the settings file: unique across same-millisecond launches.
  const scriptPath = join(claudishDir, `status-${process.pid}-${Date.now()}.js`);

  // Escape backslashes for Windows paths in the script
  const escapedTokenPath = tokenFilePath.replace(/\\/g, "\\\\");

  // Bake the DETECTED theme into the generated script: it runs later inside
  // Claude Code and cannot detect the terminal theme itself. Dark/unknown emits
  // the classic bright codes byte-identical to before; a positively-detected
  // light theme emits deep truecolor accents that stay readable on a white page.
  const light = getThemeMode() === "light";
  const cyanCode = light ? "38;2;14;116;144" : "96";
  const yellowCode = light ? "38;2;161;98;7" : "93";
  const greenCode = light ? "38;2;21;128;61" : "92";
  const redCode = light ? "38;2;220;38;38" : "91";
  const magentaCode = light ? "38;2;147;51;234" : "95";

  const script = `
const fs = require('fs');
const path = require('path');

const CYAN = "\\x1b[${cyanCode}m";
const YELLOW = "\\x1b[${yellowCode}m";
const GREEN = "\\x1b[${greenCode}m";
const RED = "\\x1b[${redCode}m";
const MAGENTA = "\\x1b[${magentaCode}m";
const DIM = "\\x1b[2m";
const RESET = "\\x1b[0m";
const BOLD = "\\x1b[1m";

// Format token count with k/M suffix
function formatTokens(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\\.0$/, '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\\.0$/, '') + 'k';
  return String(n);
}

// The window Claude Code will actually enforce, which is not always the model's spec
// window: it compacts at min(CLAUDE_CODE_AUTO_COMPACT_WINDOW, maxContextTokens), and
// maxContextTokens falls back to a fixed default for model names it does not know —
// every model claudish proxies. This script runs inside Claude Code's environment, so
// it reads the governing values first-hand.
function effectiveWindow(specWindow) {
  if (!(specWindow > 0)) return 0;
  const num = (v, dflt) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  let w = specWindow;
  const maxCtx = num(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, ${CLAUDE_CODE_DEFAULT_MAX_CONTEXT});
  if (maxCtx > 0 && maxCtx < w) w = maxCtx;
  const autoCompact = num(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 0);
  if (autoCompact > 0 && autoCompact < w) w = autoCompact;
  return w;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  try {
    let dir = path.basename(process.cwd());
    if (dir.length > 15) dir = dir.substring(0, 12) + '...';

    let ctx = 100, cost = 0, inputTokens = 0, contextWindow = 0;
    let model = process.env.CLAUDISH_ACTIVE_MODEL_NAME || 'unknown';
    const isLocal = process.env.CLAUDISH_IS_LOCAL === 'true';

    let isFree = false, isEstimated = false, providerName = '';
    try {
      const tokens = JSON.parse(fs.readFileSync('${escapedTokenPath}', 'utf-8'));
      cost = tokens.total_cost || 0;
      ctx = tokens.context_left_percent ?? -1;
      inputTokens = tokens.input_tokens || 0;
      contextWindow = typeof tokens.context_window === 'number' ? tokens.context_window : 0;
      isFree = tokens.is_free || false;
      isEstimated = tokens.is_estimated || false;
      providerName = tokens.provider_name || '';
      if (tokens.model_name) model = tokens.model_name;
      // Plan usage for the subscription actually being spent. Replaces the old
      // scalar quota_remaining, which only ever covered a single model.
      var plan = tokens.plan;
      // The pool's allowance label (allowance §3.3): epochs only, formatted here.
      var allowance = tokens.allowance;
    } catch (e) {
      try {
        const json = JSON.parse(input);
        cost = json.total_cost_usd || 0;
      } catch {}
    }

    let costDisplay;
    if (isLocal) {
      costDisplay = 'LOCAL';
    } else if (isFree) {
      costDisplay = 'FREE';
    } else if (isEstimated) {
      costDisplay = '~$' + cost.toFixed(3);
    } else {
      costDisplay = '$' + cost.toFixed(3);
    }
    const modelDisplay = providerName ? providerName + ' ' + model : model;
    // Format context display as progress bar: [████░░░░░░] 116k/1M
    const effWindow = effectiveWindow(contextWindow);
    if (effWindow > 0 && inputTokens > 0) {
      ctx = Math.max(0, Math.min(100, Math.round(((effWindow - inputTokens) / effWindow) * 100)));
    }
    let ctxDisplay = '';
    if (ctx < 0 || effWindow <= 0) {
      // Unknown context window — show token count only
      ctxDisplay = inputTokens > 0 ? formatTokens(inputTokens) + ' tokens' : 'N/A';
    } else if (inputTokens > 0) {
      const usedPct = 100 - ctx; // ctx is "left", so used = 100 - left
      const barWidth = 15;
      const filled = Math.round((usedPct / 100) * barWidth);
      const empty = barWidth - filled;
      const bar = '█'.repeat(filled) + '░'.repeat(empty);
      // When Claude Code enforces less than the model advertises, show both — the
      // gap is the whole reason this line exists.
      const clamped = effWindow < contextWindow ? ' of ' + formatTokens(contextWindow) : '';
      ctxDisplay = '[' + bar + '] ' + formatTokens(inputTokens) + '/' + formatTokens(effWindow) + clamped;
    } else if (effWindow > 0) {
      ctxDisplay = '[' + '░'.repeat(15) + '] 0/' + formatTokens(effWindow);
    } else {
      ctxDisplay = ctx + '%';
    }
    let quotaDisplay = '';
    if (plan && Array.isArray(plan.windows)) {
      // Show the window closest to its limit — the one that cuts you off first.
      let worst = null;
      for (const w of plan.windows) {
        if (!w || typeof w.used_pct !== 'number') continue;
        if (!worst || w.used_pct > worst.used_pct) worst = w;
      }
      if (worst) {
        const usedPct = Math.round(worst.used_pct);
        const qColor = usedPct < 50 ? GREEN : usedPct < 80 ? YELLOW : RED;
        quotaDisplay = ' ' + DIM + '•' + RESET + ' ' + qColor + worst.id + ':' + usedPct + '%' + RESET;
      }
    }
    let allowanceDisplay = '';
    if (allowance && typeof allowance.level === 'string') {
      const fmtAt = (sec) => {
        const d = new Date(sec * 1000);
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' +
          String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };
      const start = allowance.gapStartSec, end = allowance.gapEndSec;
      const hasGap = typeof start === 'number' && typeof end === 'number';
      if (allowance.level === 'critical' && hasGap) {
        allowanceDisplay = RED + '⛔ blocked ' + fmtAt(start) + '–' + fmtAt(end) + RESET;
      } else if (allowance.level === 'warn' && hasGap) {
        allowanceDisplay = YELLOW + '⚠ gap ' + fmtAt(start) + ' ' + Math.round((end - start) / 3600) + 'h' + RESET;
      } else if (allowance.level === 'ok' && typeof allowance.remainingPct === 'number') {
        const left = Math.round(allowance.remainingPct);
        const aColor = left > 50 ? GREEN : left > 20 ? YELLOW : RED;
        allowanceDisplay = aColor + 'pool ' + left + '%' + RESET;
      }
      if (allowanceDisplay) allowanceDisplay = ' ' + DIM + '•' + RESET + ' ' + allowanceDisplay;
    }
    console.log(\`\${CYAN}\${BOLD}\${dir}\${RESET} \${DIM}•\${RESET} \${YELLOW}\${modelDisplay}\${RESET} \${DIM}•\${RESET} \${GREEN}\${costDisplay}\${RESET} \${DIM}•\${RESET} \${MAGENTA}\${ctxDisplay}\${RESET}\${quotaDisplay}\${allowanceDisplay}\`);
  } catch (e) {
    console.log('claudish');
  }
});
`;

  writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

/** A token file older than this is from a dead session and is safe to remove. */
export const STALE_TOKEN_FILE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Upper bound on how many directory entries the opportunistic sweep will stat.
 * ~/.claudish accumulates one token file per port ever bound (2601 on the
 * developer's machine at the time of writing), and this runs on the launch
 * path — it must be cheap and predictably bounded, not exhaustive. Whatever the
 * sweep doesn't reach this run, it reaches the next one.
 */
const MAX_TOKEN_FILES_SCANNED = 4000;

/**
 * Blank the port-keyed token file before Claude Code starts.
 *
 * `~/.claudish/tokens-<port>.json` is keyed by PORT, not by session, and nothing
 * used to initialise it. Ports get reused, so a new session that happened to
 * bind a port some long-dead run had used inherited that run's numbers: a fresh
 * LM Studio-free session displayed `cli • LMStudio qtoken@qwen3.7-plus • $0.000 •
 * 0% (36k/32k)`, where every figure came from a five-week-old leftover file.
 *
 * The zeroed record is deliberately NEUTRAL rather than pre-populated: no
 * `provider_name` and no `model_name`, so the status line falls back to
 * `$CLAUDISH_ACTIVE_MODEL_NAME` and renders no provider label until the first
 * real response arrives. `context_window: "unknown"` / `context_left_percent:
 * -1` is the same "not known yet" pair TokenTracker itself writes, which the
 * status line renders as `N/A`.
 *
 * Best-effort: an I/O failure here must never block a launch.
 */
export function initializeTokenFile(tokenFilePath: string): void {
  try {
    mkdirSync(dirname(tokenFilePath), { recursive: true });
    writeFileSync(
      tokenFilePath,
      JSON.stringify({
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        total_cost: 0,
        context_window: "unknown",
        context_left_percent: -1,
        updated_at: Date.now(),
        is_free: false,
        is_estimated: false,
      }),
      "utf-8"
    );
  } catch (e) {
    debugLog(`[claude-runner] Could not initialize token file ${tokenFilePath}: ${e}`);
  }
}

/**
 * Write the launch window into a token file no response has written yet, so the
 * status line shows the window from the first frame instead of `N/A`. A file the
 * proxy already wrote, an unknown window or a file in a missing folder is left as it is.
 *
 * An ASSIGNED file (a team slot's `stats/<id>.json`) is never blanked by the runner, so
 * it does not exist yet at launch while its folder does. It gets a window-only record:
 * no token fields, so a parent's reader (`readTokenStatsAt`) still sees a child that
 * has not answered, and the tracker's first write replaces it whole.
 */
export function seedTokenFileWindow(tokenFilePath: string, window: number | null): void {
  if (!window || window <= 0) return;
  try {
    if (!existsSync(tokenFilePath)) {
      if (!existsSync(dirname(tokenFilePath))) return;
      writeFileSync(
        tokenFilePath,
        JSON.stringify({
          context_window: window,
          context_left_percent: 100,
          updated_at: Date.now(),
        }),
        { encoding: "utf-8", flag: "wx" }
      );
      return;
    }
    const record = JSON.parse(readFileSync(tokenFilePath, "utf-8"));
    if (record.input_tokens !== 0 || record.context_window !== "unknown") return;
    writeFileSync(
      tokenFilePath,
      JSON.stringify({ ...record, context_window: window, context_left_percent: 100 }),
      "utf-8"
    );
  } catch (e) {
    debugLog(`[claude-runner] Could not seed token file ${tokenFilePath}: ${e}`);
  }
}

/**
 * Remove `tokens-*.json` files whose mtime is older than `STALE_TOKEN_FILE_MS`.
 *
 * Purely opportunistic housekeeping for the orphans the port-keyed naming leaves
 * behind. Anything newer than the cutoff is left alone — a concurrent claudish
 * on another port owns a live file, and deleting it would blank a running
 * session's status line.
 *
 * Never throws; returns the number of files removed (for tests/logging).
 */
export function cleanupStaleTokenFiles(
  dir: string,
  now: number = Date.now(),
  maxAgeMs: number = STALE_TOKEN_FILE_MS
): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0;
  }

  const cutoff = now - maxAgeMs;
  let scanned = 0;
  for (const name of entries) {
    if (scanned >= MAX_TOKEN_FILES_SCANNED) break;
    if (!name.startsWith("tokens-") || !name.endsWith(".json")) continue;
    scanned++;
    const full = join(dir, name);
    try {
      if (statSync(full).mtimeMs >= cutoff) continue;
      unlinkSync(full);
      removed++;
    } catch {
      // Raced with another process, or not ours to delete. Skip it.
    }
  }

  if (removed > 0) {
    debugLog(`[claude-runner] Removed ${removed} stale token file(s) from ${dir}`);
  }
  return removed;
}

/**
 * What Claude Code assumes a model's context window is when it has never heard of
 * the model — which is every model claudish proxies.
 *
 * In Claude Code 2.1.220 the resolver ends:
 *
 *   let n = env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
 *   if (n !== undefined && n > 0 && !model.startsWith("claude-")) return n
 *   return 200_000                              // ← this constant
 *
 * Numerically equal to `MIN_AUTO_COMPACT_WINDOW` today, but a DIFFERENT quantity:
 * that one is the arm-predicate cutoff below which configuring a window turns
 * auto-compaction off. They are free to drift, so they get separate names.
 *
 * Used only to render an honest status line and the /model lineup's
 * smaller-window note — never to set anything.
 */
export const CLAUDE_CODE_DEFAULT_MAX_CONTEXT = 200_000;

/**
 * Seconds a chained user status-line command is allowed to run.
 *
 * Applied via `timeout`/`gtimeout` when either is on PATH, and skipped when
 * neither is (see `buildChainedStatusCommand`). Claude Code re-renders the status
 * line on a short cadence, so a script that blocks forever would wedge the line
 * permanently; 3s is far longer than any reasonable status script and short
 * enough that a hang is a blip rather than a freeze.
 */
export const USER_STATUS_LINE_TIMEOUT_SECONDS = 3;

/**
 * Parse a `--settings` value. Claude Code accepts either an inline JSON object
 * or a path to a JSON file, and so must we. Throws on unreadable/invalid input.
 */
function parseSettingsArg(value: string): Record<string, unknown> {
  if (value.trimStart().startsWith("{")) {
    return JSON.parse(value) as Record<string, unknown>;
  }
  return JSON.parse(readFileSync(value, "utf-8")) as Record<string, unknown>;
}

/**
 * The values `key` takes in the highest of `tiers` ({@link SETTINGS_TIER_ORDER})
 * whose readable layers name it, or undefined when no layer does. A key is a
 * whole value, never deep-merged, so a higher tier replaces a lower one. Two
 * values come back when two layers of one tier name the key (the main
 * checkout's and the working directory's `settings.local.json`, or several
 * `--settings`), in layer order, so the caller decides what a disagreement
 * means. Claude Code applies the later of two `--settings` values (measured on
 * 2.1.325 for an `env` key); the order of the two `settings.local.json` files
 * is not measured.
 */
function highestTierValues(
  layers: readonly SettingsLayer[],
  key: string,
  tiers: readonly SettingsTier[]
): unknown[] | undefined {
  for (const tier of SETTINGS_TIER_ORDER) {
    if (!tiers.includes(tier)) continue;
    const values: unknown[] = [];
    for (const layer of layers) {
      if (layer.tier === tier && layer.settings !== null && key in layer.settings) {
        values.push(layer.settings[key]);
      }
    }
    if (values.length > 0) return values;
  }
  return undefined;
}

/**
 * Find the status-line command the user would have seen had claudish not been
 * in the picture, so it can be CHAINED rather than clobbered.
 *
 * Reads the settings layers Claude Code loads for this launch
 * ({@link claudeSettingsLayers}: `--setting-sources` honoured, the user file
 * under `CLAUDE_CONFIG_DIR`, the main checkout's `settings.local.json`) and takes
 * the highest of: the `--settings` values claudish merges, local, project, user.
 * `options.scope` names the merged values ({@link settingsArgScopeOf}); among
 * several the later one in argv order wins, as in the merge. A `--settings`
 * value the merge does not take is forwarded verbatim, so its status line
 * replaces the chained one in the child anyway; managed settings were never
 * consulted.
 * Only `type: "command"` can be chained — an `agent`-type or absent status line
 * has no stdout for us to append to, so those keep claudish's own line.
 *
 * Returns null (→ claudish's line, unchanged) on anything unexpected, including
 * two layers of one tier that disagree: this runs on the launch path and a
 * malformed settings file must never be fatal.
 */
export function discoverUserStatusLineCommand(
  claudeArgs: string[] = [],
  cwd: string = process.cwd(),
  options: SettingsDiscoveryOptions = {}
): string | null {
  try {
    const layers = discoverySettingsLayers(claudeArgs, cwd, options).filter(
      (layer) => layer.tier !== "cli" || layer.merged
    );
    // Merged `--settings` values are applied in argv order, the later one winning
    // (measured on Claude Code 2.1.325 for an `env` key; inferred for `statusLine`).
    const merged = highestTierValues(layers, "statusLine", ["cli"]);
    if (merged) return chainableCommandOf(merged.at(-1));
    const values = highestTierValues(layers, "statusLine", ["local", "project", "user"]);
    if (!values) return null;
    const commands = values.map(chainableCommandOf);
    return commands.every((command) => command === commands[0]) ? commands[0] : null;
  } catch {
    return null;
  }
}

/** The chainable command inside a resolved `statusLine` value, or null. */
function chainableCommandOf(statusLine: unknown): string | null {
  if (!statusLine || typeof statusLine !== "object") return null;
  const { type, command } = statusLine as { type?: unknown; command?: unknown };
  if (type !== "command" || typeof command !== "string") return null;

  const trimmed = command.trim();
  if (!trimmed) return null;

  // Refuse to chain a claudish-generated line onto itself. A previous session's
  // temp settings can end up copied into a user settings file, and chaining
  // would then render the model/cost/context segment twice.
  if (trimmed.includes("CLAUDISH_ACTIVE_MODEL_NAME") || trimmed.includes("CLAUDISH_IS_LOCAL")) {
    return null;
  }

  return trimmed;
}

/**
 * Wrap the user's status-line command so its output comes first and claudish's
 * segment is appended to it, instead of replacing it.
 *
 * Properties this has to have, each learned from how the pieces actually behave:
 *
 *  - **stdin is read exactly once, then replayed.** Claude Code pipes a JSON
 *    payload (model, workspace, cost…) into the status command, and the user's
 *    script reads it — `~/.claude/statusline-command.sh` style scripts jq it for
 *    the model name. A pipeline can only consume that stream once, so the
 *    wrapper captures it into `$JSON` and feeds the same bytes back to the user
 *    command via `printf '%s'`.
 *  - **The user's command is single-quoted**, with embedded quotes escaped, so
 *    spaces, `$`, backticks and quotes in it cannot break the wrapper or get
 *    expanded a second time by our shell.
 *  - **Failure is invisible.** stderr goes to /dev/null and the exit status is
 *    ignored; an empty capture (missing command, non-zero exit, no output) falls
 *    through to claudish's segment alone. The status line must never show an
 *    error, and must never disappear.
 *  - **ANSI is passed through byte for byte** — `$(...)` + `printf '%s'` neither
 *    strips nor re-wraps the user's colour codes.
 *  - **Multi-line output keeps its shape**: only the LAST line gets the suffix.
 *  - **No directory segment, and no model name.** claudish's own line leads with
 *    the basename of the cwd and names the model, but a custom status line
 *    already shows location/branch AND the model — repeating either wastes width
 *    and reads as a duplicate. Chaining appends only what is genuinely claudish's
 *    and genuinely absent from the user's line: provider, cost, context.
 */
export function buildChainedStatusCommand(
  userCommand: string,
  claudishBody: string,
  claudishSegment: string
): string {
  const quotedUser = `'${userCommand.replace(/'/g, `'\\''`)}'`;
  const ESC = "\u001b";
  // Literal ESC bytes (JSON-encoded as \u001b in the settings file) rather than
  // a printf subshell — this runs on every status-line repaint.
  const separator = `SEP=' ${ESC}[2m•${ESC}[0m '`;

  // `timeout` is NOT part of the macOS base system (it arrives with Homebrew
  // coreutils, sometimes only as `gtimeout`), so the guard is discovered at
  // render time with the `command -v` builtin — no fork, and it follows the PATH
  // the status line actually runs under. When neither exists we run the user's
  // command unguarded rather than inventing a background-kill scheme: a
  // watchdog-and-wait dance in a script that fires several times a second is a
  // worse failure mode than the hang it protects against, and Claude Code has
  // its own ceiling on how long it waits for a status line.
  const runUser = `if command -v timeout >/dev/null 2>&1; then _CT="timeout ${USER_STATUS_LINE_TIMEOUT_SECONDS}"; elif command -v gtimeout >/dev/null 2>&1; then _CT="gtimeout ${USER_STATUS_LINE_TIMEOUT_SECONDS}"; else _CT=""; fi; USER_OUT=$(printf '%s' "$JSON" | $_CT bash -c ${quotedUser} 2>/dev/null)`;

  // `${USER_OUT##*$'\n'}` is everything after the last newline (the last line);
  // `${USER_OUT%$'\n'*}` is everything before it. Equal to the whole capture ⇒
  // single-line output, the common case.
  const emit = `if [ -n "$USER_OUT" ]; then LAST="\${USER_OUT##*$'\\n'}"; if [ "$LAST" = "$USER_OUT" ]; then printf '%s%s%s\\n' "$USER_OUT" "$SEP" "$SEG"; else printf '%s\\n%s%s%s\\n' "\${USER_OUT%$'\\n'*}" "$LAST" "$SEP" "$SEG"; fi; else printf '%s\\n' "$SEG"; fi`;

  // `$(...)` around the segment, not a bare printf: the chained segment is a
  // conditional (the provider field is omitted when unknown), and command
  // substitution runs a compound statement just as happily as a single command.
  return `JSON=$(cat); ${runUser}; ${claudishBody}; SEG=$(${claudishSegment}); ${separator}; ${emit}`;
}

/**
 * Create a temporary settings file with custom status line for this instance
 * This ensures each Claudish instance has its own status line without affecting
 * global Claude Code settings or other running instances
 *
 * Note: We use ~/.claudish/ instead of system temp directory to avoid Claude Code's
 * file watcher trying to watch socket files in /tmp (which causes UNKNOWN errors)
 */
export function createTempSettingsFile(
  _modelDisplay: string,
  port: string,
  proxyAuthMode: boolean,
  userStatusLineCommand?: string | null,
  modelPicker?: ModelPickerValue
): {
  path: string;
  statusLine: { type: string; command: string; padding: number };
  tokenFilePath: string;
} {
  const homeDir = process.env.HOME || process.env.USERPROFILE || tmpdir();
  const claudishDir = join(homeDir, ".claudish");

  // Ensure .claudish directory exists
  try {
    mkdirSync(claudishDir, { recursive: true });
  } catch {
    // Directory may already exist
  }

  // The pid keeps the name unique across processes started in the same millisecond
  // (madbench, team slots): with the timestamp alone they shared one file and each
  // Claude Code loaded the last writer's status line and hooks.
  const tempPath = join(claudishDir, `settings-${process.pid}-${Date.now()}.json`);

  // The file the proxy's TokenTracker writes: one a parent ASSIGNED (a team slot's or
  // MCP session's own CLAUDISH_TOKEN_FILE), else `tokens-<port>.json` in .claudish.
  // An enclosing claudish session's PUBLISHED file (inherited by a claudish run from its
  // Bash tool) is not an assignment — see assignedTokenFile. Resolved by the same
  // function as the tracker and the summary, so the status line can never be pointed at
  // a file the tracker does not write.
  const assignedFile = assignedTokenFile(process.env) !== null;
  const tokenFilePath = resolveTokenFilePath(port);

  // Sweep the orphans FIRST (so this session's fresh file is never a candidate),
  // then blank the file for the port we are about to use. Without this the
  // status line can show a dead session's provider, cost and context — the file
  // is keyed by port, and ports are recycled. An assigned file is the parent's to
  // read, unique to this child, so it is left for the tracker to create: a blank
  // record would read as "answered with zero tokens".
  cleanupStaleTokenFiles(claudishDir);
  if (!assignedFile) initializeTokenFile(tokenFilePath);

  let statusCommand: string;

  if (isWindows()) {
    // Windows: Use Node.js script for cross-platform compatibility
    const scriptPath = createStatusLineScript(tokenFilePath);
    statusCommand = `node "${scriptPath}"`;
  } else {
    // Unix: Use optimized bash script
    // ANSI color codes for visual enhancement. The DETECTED theme is baked in
    // at generation time — the script runs later inside Claude Code and cannot
    // detect the theme itself. Dark/unknown emits the classic bright codes
    // byte-identical to before; a positively-detected light theme emits deep
    // truecolor accents that stay readable on a white page.
    const light = getThemeMode() === "light";
    const CYAN = light ? "\\033[38;2;14;116;144m" : "\\033[96m";
    const YELLOW = light ? "\\033[38;2;161;98;7m" : "\\033[93m";
    const GREEN = light ? "\\033[38;2;21;128;61m" : "\\033[92m";
    const MAGENTA = light ? "\\033[38;2;147;51;234m" : "\\033[95m";
    const RED = light ? "\\033[38;2;220;38;38m" : "\\033[91m";
    const DIM = "\\033[2m";
    const RESET = "\\033[0m";
    const BOLD = "\\033[1m";

    // Plan usage for the subscription being spent, extracted WITHOUT jq — this
    // variant is deliberately dependency-free, unlike the magus statusline
    // plugin which may assume jq.
    //
    // The file is written by claudish's own `JSON.stringify`, so the shape is
    // predictable: `"windows":[{"id":"7d","used_pct":66,"resets_at":"…"}]`. The
    // `grep -o` pulls each id/percent pair, `sed` flips it to "66 7d", and
    // `sort -rn | head -1` picks the window nearest its limit — the one that
    // will stop the user working. No plan key, or no numeric window, leaves
    // PLAN_DISPLAY empty and the segment is omitted entirely rather than
    // printing a dangling separator.
    //
    // Optional whitespace is tolerated after each colon to match the style of
    // the other extractions here, which survive a pretty-printed file.
    //
    // The one real fragility: this depends on `id` being ADJACENT to `used_pct`,
    // which holds because both adapters build the object in that order and
    // JSON.stringify preserves insertion order. If a future adapter emits them
    // apart, the pattern stops matching and the plan segment silently
    // disappears — a missing segment, never a wrong number. That is the right
    // way round for a status line, and `status-line-context.test.ts` executes
    // this script so the regression is visible in CI rather than in a user's bar.
    // A float `used_pct` truncates to its integer part, which is also harmless;
    // `toUsedPct()` rounds today, so it never arises.
    const readPlanBash = `PLAN_PAIR=$(echo "$TOKENS" | grep -o '"id": *"[^"]*", *"used_pct": *[0-9]*' | sed 's/"id": *"\\([^"]*\\)", *"used_pct": *\\([0-9]*\\)/\\2 \\1/' | sort -rn | head -1); if [ -n "$PLAN_PAIR" ]; then PLAN_PCT="\${PLAN_PAIR%% *}"; PLAN_ID="\${PLAN_PAIR#* }"; case "$PLAN_PCT" in ''|*[!0-9]*) PLAN_PCT="" ;; esac; [ -n "$PLAN_PCT" ] && PLAN_DISPLAY="$PLAN_ID:$PLAN_PCT%"; fi;`;

    // The pool's allowance label (allowance §3.3), from the `allowance` key:
    // `{level, remainingPct, gapStartSec, gapEndSec}`, epochs in seconds.
    // Relative text is never stored, so the time is formatted HERE, at render
    // time, in local time: `pool 58%` (green/yellow/red at 50/80 % used),
    // `⚠ gap Thu 14:00 43h`, `⛔ blocked Thu 14:00–Sat 09:00`. `date -r` is BSD,
    // `date -d @` GNU. No key, or a level without its numbers, prints nothing.
    const readAllowanceBash = `ALLOW=$(echo "$TOKENS" | grep -o '"allowance": *{[^}]*}'); if [ -n "$ALLOW" ]; then A_LEVEL=$(echo "$ALLOW" | grep -o '"level": *"[a-z]*"' | cut -d'"' -f4); A_PCT=$(echo "$ALLOW" | grep -o '"remainingPct": *[0-9]*' | grep -o '[0-9]*$'); A_S=$(echo "$ALLOW" | grep -o '"gapStartSec": *[0-9]*' | grep -o '[0-9]*$'); A_E=$(echo "$ALLOW" | grep -o '"gapEndSec": *[0-9]*' | grep -o '[0-9]*$'); if [ "$A_LEVEL" = "critical" ] && [ -n "$A_S" ] && [ -n "$A_E" ]; then ALLOW_COLOR='${RED}'; ALLOW_DISPLAY="⛔ blocked $(fmt_at "$A_S")–$(fmt_at "$A_E")"; elif [ "$A_LEVEL" = "warn" ] && [ -n "$A_S" ] && [ -n "$A_E" ]; then ALLOW_COLOR='${YELLOW}'; ALLOW_DISPLAY="⚠ gap $(fmt_at "$A_S") $(( (A_E - A_S + 1800) / 3600 ))h"; elif [ "$A_LEVEL" = "ok" ] && [ -n "$A_PCT" ]; then if [ "$A_PCT" -gt 50 ]; then ALLOW_COLOR='${GREEN}'; elif [ "$A_PCT" -gt 20 ]; then ALLOW_COLOR='${YELLOW}'; else ALLOW_COLOR='${RED}'; fi; ALLOW_DISPLAY="pool $A_PCT%"; fi; fi;`;
    const fmtAtBash = `fmt_at() { LC_ALL=C date -r "$1" '+%a %H:%M' 2>/dev/null || LC_ALL=C date -d "@$1" '+%a %H:%M' 2>/dev/null; }`;

    // Both cost and context percentage come from our token file
    // Helper function to format tokens with k/M suffix (pure bash, no awk)
    const formatTokensBash = `fmt_tok() { local n=\${1:-0}; if [ "$n" -ge 1000000 ]; then echo "$((n/1000000))M"; elif [ "$n" -ge 1000 ]; then echo "$((n/1000))k"; else echo "$n"; fi; }`;
    // Two independent fixes live in this one script; both must hold.
    //
    // (a) Report the window Claude Code will ACTUALLY enforce, not the model's spec
    //     window. Claude Code compacts at min(CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    //     maxContextTokens), and maxContextTokens falls back to a hardcoded 200,000
    //     for any model name it does not recognise — which is every model claudish
    //     proxies. So the model's real window can be silently halved on arrival, and
    //     a status line that shows only the spec window reports free space the
    //     session cannot use. This script runs inside Claude Code's environment, so
    //     eff_win() reads the governing values directly rather than have them plumbed
    //     through the proxy; when they clamp, say so out loud. The percentage is
    //     RECOMPUTED from the live EFF_WIN and input tokens instead of trusting the
    //     token file's stored context_left_percent, which is measured against the
    //     spec window and decays with session age.
    //
    // (b) Three reader properties, each learned the hard way:
    //
    //      1. Fields are read into a scratch `V` and only committed when non-empty,
    //         with `;` (not `&&`) between top-level steps. Chained with `&&`, ONE
    //         field that doesn't match aborts every field after it: `context_window`
    //         holds the string "unknown" whenever the window is unresolved, the
    //         numeric grep then emits nothing, and under GNU grep that non-zero exit
    //         silently dropped provider_name and model_name too. (macOS BSD grep
    //         exits 0, which is why it was invisible locally.)
    //      2. Only newlines are stripped, never spaces. `tr -d ' '` mangled every
    //         value containing one — "Alibaba Token Plan" rendered as "QwenPlan". The patterns
    //         instead tolerate optional whitespace after each colon, so a
    //         pretty-printed token file still parses.
    //      3. The "unknown" sentinel keeps working: an unmatched numeric field leaves
    //         CTX_WIN at its 0 default, eff_win 0 returns 0, and the first display
    //         branch renders a bare token count (or N/A), never a bogus percentage.
    const effWinBash = `eff_win() { local w=\${1:-0}; local m=\${CLAUDE_CODE_MAX_CONTEXT_TOKENS:-}; local a=\${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-}; case "$m" in ''|*[!0-9]*) m=${CLAUDE_CODE_DEFAULT_MAX_CONTEXT};; esac; case "$a" in ''|*[!0-9]*) a=0;; esac; case "$w" in ''|*[!0-9]*) w=0;; esac; if [ "$w" -gt 0 ]; then if [ "$m" -gt 0 ] && [ "$m" -lt "$w" ]; then w=$m; fi; if [ "$a" -gt 0 ] && [ "$a" -lt "$w" ]; then w=$a; fi; fi; echo "$w"; }`;
    // The command is assembled from three reusable pieces so the chained variant
    // (see buildChainedStatusCommand) can reuse the state reader verbatim and swap
    // only the rendering: no leading directory segment, no model name (the user's
    // own line already shows it), and the result captured into a variable instead
    // of printed.
    const dirPrelude = `DIR=$(basename "$(pwd)"); [ \${#DIR} -gt 15 ] && DIR="\${DIR:0:12}..." || true; `;
    const readState = `CTX=-1; COST="0"; IS_FREE="false"; IS_EST="false"; PROVIDER=""; TOKEN_MODEL=""; IN_TOK=0; CTX_WIN=0; PLAN_DISPLAY=""; ALLOW_DISPLAY=""; ALLOW_COLOR=""; ${formatTokensBash}; ${effWinBash}; ${fmtAtBash}; if [ -f "${tokenFilePath}" ]; then TOKENS=$(cat "${tokenFilePath}" 2>/dev/null | tr -d '\\n\\r'); V=$(echo "$TOKENS" | grep -o '"context_left_percent": *-\\?[0-9]*' | grep -o '\\-\\?[0-9]*'); [ -n "$V" ] && CTX="$V"; V=$(echo "$TOKENS" | grep -o '"total_cost": *[0-9.]*' | cut -d: -f2 | tr -d ' '); [ -n "$V" ] && COST="$V"; V=$(echo "$TOKENS" | grep -o '"input_tokens": *[0-9]*' | grep -o '[0-9]*'); [ -n "$V" ] && IN_TOK="$V"; V=$(echo "$TOKENS" | grep -o '"context_window": *[0-9]*' | grep -o '[0-9]*'); [ -n "$V" ] && CTX_WIN="$V"; V=$(echo "$TOKENS" | grep -o '"is_free": *[a-z]*' | cut -d: -f2 | tr -d ' '); [ -n "$V" ] && IS_FREE="$V"; V=$(echo "$TOKENS" | grep -o '"is_estimated": *[a-z]*' | cut -d: -f2 | tr -d ' '); [ -n "$V" ] && IS_EST="$V"; V=$(echo "$TOKENS" | grep -o '"provider_name": *"[^"]*"' | cut -d'"' -f4); [ -n "$V" ] && PROVIDER="$V"; V=$(echo "$TOKENS" | grep -o '"model_name": *"[^"]*"' | cut -d'"' -f4); [ -n "$V" ] && TOKEN_MODEL="$V"; ${readPlanBash} ${readAllowanceBash} fi; if [ "$CLAUDISH_IS_LOCAL" = "true" ]; then COST_DISPLAY="LOCAL"; elif [ "$IS_FREE" = "true" ]; then COST_DISPLAY="FREE"; elif [ "$IS_EST" = "true" ]; then COST_DISPLAY=$(printf "~\\$%.3f" "$COST"); else COST_DISPLAY=$(printf "\\$%.3f" "$COST"); fi; MODEL_DISPLAY="\${TOKEN_MODEL:-$CLAUDISH_ACTIVE_MODEL_NAME}"; if [ -n "$PROVIDER" ]; then MODEL_DISPLAY="$PROVIDER $MODEL_DISPLAY"; fi; EFF_WIN=$(eff_win $CTX_WIN); if [ "$EFF_WIN" -gt 0 ] 2>/dev/null && [ "$IN_TOK" -gt 0 ] 2>/dev/null; then CTX=$(( ((EFF_WIN - IN_TOK) * 200 / EFF_WIN + 1) / 2 )); if [ "$CTX" -lt 0 ]; then CTX=0; fi; fi; if [ "$CTX" -lt 0 ] 2>/dev/null || [ "$EFF_WIN" -le 0 ] 2>/dev/null; then if [ "$IN_TOK" -gt 0 ] 2>/dev/null; then CTX_DISPLAY="$(fmt_tok $IN_TOK) tokens"; else CTX_DISPLAY="N/A"; fi; elif [ "$IN_TOK" -gt 0 ] 2>/dev/null; then if [ "$EFF_WIN" -lt "$CTX_WIN" ] 2>/dev/null; then CTX_DISPLAY="$CTX% ($(fmt_tok $IN_TOK)/$(fmt_tok $EFF_WIN) of $(fmt_tok $CTX_WIN))"; else CTX_DISPLAY="$CTX% ($(fmt_tok $IN_TOK)/$(fmt_tok $EFF_WIN))"; fi; elif [ "$EFF_WIN" -gt 0 ] 2>/dev/null; then CTX_DISPLAY="$CTX% (0/$(fmt_tok $EFF_WIN))"; else CTX_DISPLAY="$CTX%"; fi`;
    // Plan segment, appended only when there is a number to show. Built as a
    // separate printf so the no-plan case emits nothing at all — most providers
    // expose no usage surface, so absence is the common path, and a trailing
    // "• " with nothing after it would be the visible cost of getting it wrong.
    const planSuffix = `if [ -n "$PLAN_DISPLAY" ]; then printf " ${DIM}•${RESET} ${GREEN}%s${RESET}" "$PLAN_DISPLAY"; fi; if [ -n "$ALLOW_DISPLAY" ]; then printf " ${DIM}•${RESET} $ALLOW_COLOR%s${RESET}" "$ALLOW_DISPLAY"; fi`;

    const segmentWithDir = `printf "${CYAN}${BOLD}%s${RESET} ${DIM}•${RESET} ${YELLOW}%s${RESET} ${DIM}•${RESET} ${GREEN}%s${RESET} ${DIM}•${RESET} ${MAGENTA}%s${RESET}" "$DIR" "$MODEL_DISPLAY" "$COST_DISPLAY" "$CTX_DISPLAY"; ${planSuffix}; printf "\\n"`;
    // The CHAINED segment deliberately drops the model name that
    // segmentWithDir shows. It is appended to the user's OWN status line, which
    // already renders the model — printing it again produced
    // "… qtoken@qwen3.8-max … • qtoken@qwen3.8-max • $0.000 • N/A". The provider
    // ("Alibaba Token Plan") is the part the user's line cannot know, so it takes the
    // slot instead. When the token file hasn't reported one yet (a fresh
    // session, before the first response), the field is omitted ENTIRELY rather
    // than falling back to the model name or emitting an empty segment with a
    // dangling separator.
    const segmentNoDirWithProvider = `printf "${YELLOW}%s${RESET} ${DIM}•${RESET} ${GREEN}%s${RESET} ${DIM}•${RESET} ${MAGENTA}%s${RESET}" "$PROVIDER" "$COST_DISPLAY" "$CTX_DISPLAY"; ${planSuffix}; printf "\\n"`;
    const segmentNoDirNoProvider = `printf "${GREEN}%s${RESET} ${DIM}•${RESET} ${MAGENTA}%s${RESET}" "$COST_DISPLAY" "$CTX_DISPLAY"; ${planSuffix}; printf "\\n"`;
    const segmentNoDir = `if [ -n "$PROVIDER" ]; then ${segmentNoDirWithProvider}; else ${segmentNoDirNoProvider}; fi`;

    statusCommand = userStatusLineCommand
      ? buildChainedStatusCommand(userStatusLineCommand, readState, segmentNoDir)
      : `JSON=$(cat); ${dirPrelude}${readState}; ${segmentWithDir}`;
  }

  const statusLine = {
    type: "command",
    command: statusCommand,
    padding: 0,
  };

  // claudish points Claude Code at its local proxy via ANTHROPIC_BASE_URL and
  // injects a placeholder ANTHROPIC_API_KEY so Claude Code authenticates against
  // the proxy instead of prompting for a claude.ai login. Claude Code then warns
  // "claude.ai connectors are disabled because ANTHROPIC_API_KEY ... is set" on
  // every session — harmless noise that reads like an error to users. claude.ai
  // org connectors are irrelevant when routing through the proxy, so disable them
  // outright, which removes the warning. (Verified: setting this suppresses the
  // message; users can still override via their own --settings, which is merged
  // on top of this temp file.)
  const settings = buildClaudishSettingsOverlay(
    statusLine,
    proxyAuthMode,
    isPaneChild(),
    modelPicker
  );

  // 0600: mergeUserSettingsIfPresent later writes the caller's --settings into this
  // file, and that layer can carry settings.local.json `env` secrets (mcp-sessions.md,
  // inherited-settings layer). The name is unique per pid+ms, so this is a create
  // and `mode` takes effect.
  writeFileSync(tempPath, JSON.stringify(settings, null, 2), { encoding: "utf-8", mode: 0o600 });
  // tokenFilePath is RETURNED rather than recomputed by the caller: the child env
  // publishes it as CLAUDISH_TOKEN_FILE, and two independent `join(claudishDir,
  // \`tokens-${port}.json\`)` expressions could silently diverge.
  return { path: tempPath, statusLine, tokenFilePath };
}

/**
 * Delete, from the environment built for Claude Code, the inherited variables that
 * must not reach it. Called right after that environment is assembled.
 *
 * Interactive launches lose every `STRIPPED_CHILD_VARS` key. `CLAUDE_CODE_CHILD_SESSION`
 * is set by Claude Code for its Bash-tool children; a claudish started from one (a
 * user in a tool shell, a `team --grid` pane, an MCP pane) passed it on, and an
 * interactive Claude Code that inherits it prints "Transcript saving is off" and
 * writes no transcript. Only the magmux-wrap path stripped it before. Print mode is
 * left as it was.
 *
 * Every launch loses `CLAUDISH_PANE_ENV`, `CLAUDISH_PANE_CWD`, `CLAUDISH_HOOK_INBOX`
 * and `CLAUDISH_HOOK_SESSION` (`PANE_LAUNCH_VARS`). They describe THIS claudish (an
 * MCP pane child), not Claude Code; inherited, a claudish started from the slot's Bash
 * tool would take itself for the pane child (re-apply a stale environment snapshot,
 * chdir), and the model's Bash tool would see the hook inbox path. They stay in this
 * process's own `process.env`, which `isPaneChild()`, `magmuxPaneCapability()` and the
 * child's proxy read.
 *
 * `CLAUDISH_PANE_CHILD` is KEPT. It says "this session was started by a claudish
 * owner", which is true of everything the session starts: a claudish run from its
 * Bash tool refuses to nest (`assertNotNested`), and the claudish MCP server its
 * plugins start registers no session tools. Deleting it here silently re-enables a
 * claudish MCP session inside a claudish MCP session.
 */
export function scrubChildEnv(
  env: Record<string, string | undefined>,
  opts: { interactive: boolean }
): void {
  if (opts.interactive) {
    for (const key of STRIPPED_CHILD_VARS) delete env[key];
  }
  for (const key of PANE_LAUNCH_VARS) delete env[key];
}

/**
 * Build the claudish `--settings` overlay object. This loads at the CLI-args precedence
 * tier, above the user/project/local settings files, so keys here override those three.
 *
 * - `disableClaudeAiConnectors` suppresses the proxy-mode connector warning.
 * - `forceLoginMethod: "console"` is added ONLY in proxy mode: the session authenticates
 *   via the placeholder ANTHROPIC_API_KEY, and a user/project/local
 *   `forceLoginMethod: "claudeai"` would block that at startup. In native-Anthropic /
 *   --monitor mode we leave it out so the user's real claude.ai subscription keeps working.
 * - `skipDangerousModePermissionPrompt: true` is added ONLY in an MCP pane child
 *   (`isPaneChild()`: `CLAUDISH_PANE_CHILD=1` AND `CLAUDISH_PANE_CWD`). The pane runs
 *   `--dangerously-skip-permissions`, and its one-time confirmation dialog defaults to
 *   "No, exit": nobody is at a headless pane to answer it, so every slot would fail at
 *   boot. Verified to suppress the dialog at this tier. Gated on `isPaneChild()`, not
 *   the session flag alone, so no other launch changes.
 * - `editorMode: "normal"` is added ONLY in an MCP pane child, for the same reason
 *   and on the same gate. A user `editorMode: "vim"` puts the REPL box in vim
 *   INSERT mode, where the Enter claudish sends to submit the typed prompt is
 *   swallowed: the prompt sits in the box and the slot fails `prompt_not_accepted`.
 *   Interactive use outside a pane keeps the user's editorMode. magmux 0.16.0 forces
 *   the same value for its panes; once that is the minimum, this key can go.
 * - `wheelScrollAccelerationEnabled: false` is added ONLY in an MCP pane child, on the
 *   same gate, and forced like `editorMode`. `scroll_session` / `team(mode:"scroll")`
 *   forward a row count as that many SGR wheel events in ONE magmux send. With Claude
 *   Code's default acceleration a burst ramps: 50 wheel events moved 237 rows
 *   (MTL-369 step 1, Claude Code 2.1.316). With it off, each event moves one row, so
 *   `by` maps to rows (± 1). Interactive use outside a pane keeps the user's value.
 * - `tui: "fullscreen"` is added ONLY in an MCP pane child, on the same gate, and forced
 *   like `editorMode`. `scroll_session` / `team(mode:"scroll")` forward wheel events,
 *   which only Claude Code's fullscreen view handles. With no `tui` key the view is chosen
 *   by Claude Code's install and feature gates, so a pane child scrolled only when the
 *   user's own settings said fullscreen. An environment `CLAUDE_CODE_NO_FLICKER` set false, or
 *   `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN` still outranks the setting (measured order in
 *   Claude Code 2.1.319). Interactive use outside a pane keeps the user's value.
 *
 * - `modelPicker` is added ONLY on a launch with a /model lineup: the user's own
 *   rows and the listed providers' models, set last. Claude Code takes the whole
 *   value from the highest layer that sets it (no merge), so this one replaces
 *   any lower layer's, `replaceBuiltInOptions` included: the value never carries
 *   that key, so Claude's own rows stay.
 *
 * Claude Code merges settings sources per key, so every other key of the user's
 * settings files still applies; this overlay only wins on the keys it sets.
 *
 * (The OS *managed* tier can't be overridden — that case aborts before we get here.)
 */
export function buildClaudishSettingsOverlay(
  statusLine: { type: string; command: string; padding: number },
  proxyAuthMode: boolean,
  paneChild: boolean = isPaneChild(),
  modelPicker?: ModelPickerValue
): Record<string, unknown> {
  const settings: Record<string, unknown> = { statusLine, disableClaudeAiConnectors: true };
  if (proxyAuthMode) {
    settings.forceLoginMethod = "console";
  }
  if (paneChild) {
    settings.skipDangerousModePermissionPrompt = true;
    settings.editorMode = "normal";
    settings.wheelScrollAccelerationEnabled = false;
    settings.tui = "fullscreen";
  }
  if (modelPicker) settings.modelPicker = modelPicker;
  return settings;
}

/**
 * The keys claudish sets in a merged `--settings` value: its status line, and the
 * defaults and pane-child keys {@link buildClaudishSettingsOverlay} sets. Mutates
 * `userSettings`.
 */
function applyClaudishSettingsKeys(
  userSettings: Record<string, unknown>,
  statusLine: { type: string; command: string; padding: number },
  proxyAuthMode: boolean,
  paneChild: boolean
): void {
  // Install the claudish statusLine. This replaces any statusLine the user's
  // --settings carried — but it is not a loss: discoverUserStatusLineCommand()
  // already read that same value (it is the top precedence tier it consults),
  // so when it is a `type: "command"` line the statusLine being installed here
  // is the CHAINED one that runs the user's command first.
  userSettings.statusLine = statusLine;

  // Default claude.ai connectors off (suppresses the proxy-mode warning) —
  // but let the user override it if they explicitly set the field.
  if (!("disableClaudeAiConnectors" in userSettings)) {
    userSettings.disableClaudeAiConnectors = true;
  }

  // In proxy mode, force the console login method so the placeholder-API-key session
  // isn't blocked by a claude.ai-forcing user/project/local setting — unless the user's
  // own --settings explicitly sets forceLoginMethod, in which case respect their choice.
  if (proxyAuthMode && !("forceLoginMethod" in userSettings)) {
    userSettings.forceLoginMethod = "console";
  }

  // In an MCP pane child, suppress the dangerous-mode confirmation (see
  // buildClaudishSettingsOverlay) unless the caller's --settings decides it.
  if (paneChild && !("skipDangerousModePermissionPrompt" in userSettings)) {
    userSettings.skipDangerousModePermissionPrompt = true;
  }

  // In an MCP pane child, keep the REPL box out of vim mode so the submit Enter
  // reaches it (see buildClaudishSettingsOverlay). Forced over the caller's
  // --settings: a pane child in vim mode cannot accept a prompt at all.
  if (paneChild) {
    userSettings.editorMode = "normal";
  }

  // In an MCP pane child, one wheel event must move one row, or scroll_session's
  // row count ramps (see buildClaudishSettingsOverlay). Forced over the caller's
  // --settings, like editorMode.
  if (paneChild) {
    userSettings.wheelScrollAccelerationEnabled = false;
  }

  // In an MCP pane child, run the fullscreen view, the only one that handles
  // scroll_session's wheel events (see buildClaudishSettingsOverlay). Forced over
  // the caller's --settings, like editorMode.
  if (paneChild) {
    userSettings.tui = "fullscreen";
  }
}

/**
 * If the user passed --settings in claudeArgs, read their settings file,
 * inject the claudish statusLine into it, write a merged file, and remove
 * --settings from claudeArgs so Claude Code does not receive it twice.
 *
 * The tempSettingsPath is always written by createTempSettingsFile() first.
 * This function REPLACES its content with the merged result when a user
 * settings file exists.
 *
 * Mutates: config.claudeArgs (removes --settings and path if found)
 * Mutates: tempSettingsPath file content (replaces with merged JSON)
 *
 * On a launch with a /model lineup (`modelPicker` given) EVERY passthrough
 * `--settings` occurrence is merged instead, see {@link mergeEverySettingsArg}.
 */
export function mergeUserSettingsIfPresent(
  config: ClaudishConfig,
  tempSettingsPath: string,
  statusLine: { type: string; command: string; padding: number },
  proxyAuthMode: boolean,
  paneChild: boolean = isPaneChild(),
  modelPicker?: ModelPickerValue
): void {
  if (modelPicker) {
    mergeEverySettingsArg(
      config,
      tempSettingsPath,
      statusLine,
      proxyAuthMode,
      paneChild,
      modelPicker
    );
    return;
  }
  const idx = config.claudeArgs.indexOf("--settings");
  if (idx === -1 || !config.claudeArgs[idx + 1]) {
    // No --settings in passthrough args; nothing to merge.
    return;
  }

  const userSettingsValue = config.claudeArgs[idx + 1];

  try {
    // Claude Code accepts --settings as either a file path or an inline JSON string.
    const userSettings = parseSettingsArg(userSettingsValue);

    applyClaudishSettingsKeys(userSettings, statusLine, proxyAuthMode, paneChild);

    // Overwrite the temp settings file with the merged result. It can carry the
    // caller's settings.local.json `env` secrets (mcp-sessions.md, inherited-settings
    // layer), so keep it 0600. `mode` applies only when a file is created, so chmod
    // an existing overlay FIRST: the secrets never land in a wider file, and a chmod
    // failure falls into the warn path below instead of writing them.
    chmodSync(tempSettingsPath, 0o600);
    writeFileSync(tempSettingsPath, JSON.stringify(userSettings, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
  } catch {
    // User settings unreadable or invalid JSON — claudish temp file keeps its own statusLine.
    if (!config.quiet) {
      console.warn(`[claudish] Warning: could not merge user settings: ${userSettingsValue}`);
    }
  }

  // Always remove --settings from claudeArgs: either we merged successfully (our temp file
  // contains the merged result), or the user's settings were invalid (let the temp file win
  // rather than passing an unreadable path to Claude Code for a second error).
  config.claudeArgs.splice(idx, 2);
}

/**
 * The merge on a launch with a /model lineup. Claude Code would receive any
 * `--settings` left in the passthrough args after claudish's own, and of two
 * values it applies the later one's key (measured on Claude Code 2.1.325 with
 * an `env` key, in both spellings; the same order for `modelPicker` is
 * inferred), so a forwarded user value would replace the lineup's
 * `modelPicker`. So EVERY occurrence, in either spelling, is merged here in
 * argv order (a later occurrence's key replaces an earlier one's, as Claude
 * Code does), the
 * claudish keys are applied, `modelPicker` is set last, the one file is
 * written, and every occurrence is spliced out: Claude Code receives exactly one
 * `--settings`, claudish's. An occurrence claudish cannot read refuses the
 * launch earlier (`decideModelListings`); one that fails here anyway is dropped
 * with a warning naming its occurrence, never its value.
 */
function mergeEverySettingsArg(
  config: ClaudishConfig,
  tempSettingsPath: string,
  statusLine: { type: string; command: string; padding: number },
  proxyAuthMode: boolean,
  paneChild: boolean,
  modelPicker: ModelPickerValue
): void {
  const occurrences = settingsArgOccurrences(config.claudeArgs);
  // No --settings: the overlay already carries the claudish keys and modelPicker.
  if (occurrences.length === 0) return;

  const merged: Record<string, unknown> = {};
  let mergedAny = false;
  occurrences.forEach((occurrence, i) => {
    if (!occurrence.value) return;
    const label = occurrences.length > 1 ? `--settings (occurrence ${i + 1})` : "--settings";
    // The parser the settings layers use, so the merge and the discoveries agree on what is readable.
    const parsed = readSettingsSource(occurrence.value, (path) => readFileSync(path, "utf-8"));
    if (parsed === null) {
      if (!config.quiet)
        console.warn(`[claudish] Warning: could not merge user settings: ${label}`);
      return;
    }
    Object.assign(merged, parsed);
    mergedAny = true;
  });

  if (mergedAny) {
    applyClaudishSettingsKeys(merged, statusLine, proxyAuthMode, paneChild);
    merged.modelPicker = modelPicker;
    try {
      // 0600 for the same reason as the single-value merge: the caller's settings
      // can carry `env` secrets.
      chmodSync(tempSettingsPath, 0o600);
      writeFileSync(tempSettingsPath, JSON.stringify(merged, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
    } catch {
      if (!config.quiet) {
        console.warn("[claudish] Warning: could not write the merged --settings file");
      }
    }
  }

  // Last occurrence first, so earlier indices stay valid.
  for (const occurrence of [...occurrences].reverse()) {
    const width = occurrence.spelling === "separate" && occurrence.value !== undefined ? 2 : 1;
    config.claudeArgs.splice(occurrence.index, width);
  }
}

/**
 * Run Claude Code CLI with the proxy server
 */
/**
 * Below this, setting `CLAUDE_CODE_AUTO_COMPACT_WINDOW` DISABLES auto-compaction
 * instead of tightening it.
 *
 * Claude Code's arm predicate takes an extra branch once the window comes from a
 * non-default source (env/settings), and that branch bails outright on a small
 * window:
 *
 *   if (!hasConfiguredWindow(model, opt)) return tokens >= threshold(...)
 *   const { window } = resolveWindow(model, opt)
 *   if (window < 200_000) return false          // ← auto-compact silently OFF
 *   return tokens >= threshold(...)
 *
 * With the var unset the window's source stays "auto", that branch never runs,
 * and native auto-compaction behaves normally. So for any backend whose real
 * window is under 200K, staying silent is strictly safer than being precise.
 * (Claude Code also floors the configured value at 100K, so anything we set
 * below that is ignored regardless.)
 *
 * Verified against Claude Code 2.1.220.
 */
export const MIN_AUTO_COMPACT_WINDOW = 200_000;

/**
 * Claude Code's ceiling for `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. A larger value is
 * clamped to it, but Claude Code also prints a warning on EVERY launch:
 *
 *   CLAUDE_CODE_AUTO_COMPACT_WINDOW="1050000" is too large, so Claude Code
 *   treats it as the 1M maximum. ...
 *
 * Measured 2026-10-20, Claude Code 2.1.304: `cx@gpt-6.1-sol` (catalog window
 * 1,050,000) and `muse@muse-spark-1.3` (1,007,997). Sending the ceiling changes
 * no compaction point, since Claude Code uses it anyway, and drops the warning.
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS` printed no warning at the same values, so it
 * keeps the real window.
 */
export const MAX_AUTO_COMPACT_WINDOW = 1_000_000;

/**
 * Resolve ONE model spec's launch context window on its routed provider, plus
 * the bare model id. Returns null when the spec is unroutable. In order:
 *
 * 1. A stored dynamic models catalog for the routed provider answers, with no fetch.
 * 2. With no stored list, the cloud models catalog's window (the routed
 *    connection's, else the model's default) answers at once, while one
 *    background refresh of the list starts.
 * 3. With no window in either, live discovery is awaited for at most
 *    {@link LIVE_DISCOVERY_BOUND_MS}. Its window answers if it arrives in time;
 *    otherwise the window is unknown (null).
 *
 * A provider with `unknownContextWindow` skips the first two steps: live
 * discovery answers, else that default.
 */
async function resolveLocalContextWindow(
  spec: string,
  cachePath: string | undefined
): Promise<{ modelId: string; window: number | null } | null> {
  const parsed = parseModelSpec(spec);
  let provider = parsed.provider;
  let wireId = parsed.model;
  if (!parsed.isExplicitProvider) {
    // Bare name: resolve the backend the proxy will actually pick — the same
    // (memoized, process-shared) routing the proxy runs on the first request.
    // `background`: a launch never waits on a provider's discovery endpoint; it
    // reads the account's stored model lists and starts their refreshes.
    const plan = await route(spec, undefined, undefined, undefined, { network: "background" });
    if (plan.kind !== "ok") return null;
    provider = plan.primary.provider;
    wireId = parseModelSpec(plan.primary.modelSpec).model;
  }
  const definition = getProviderByName(provider);
  const limit = definition?.isLocal ? contextWindowLimit() : undefined;
  const capped = (window: number): number => Math.min(window, limit ?? window);
  if (definition?.unknownContextWindow !== undefined) {
    const served = await discoverContextWindow(provider, wireId, {
      network: "bounded",
      upTo: limit ?? definition.unknownContextWindow,
    });
    return {
      modelId: parsed.model,
      window: capped(served ?? limit ?? definition.unknownContextWindow),
    };
  }
  // A served list wins over the catalog: for subscription endpoints the real
  // window depends on the caller's tier (Kimi's k3 is 1M only on Allegretto+).
  // Providers without a modelDiscovery descriptor answer undefined with no
  // network call, so steps 1 and 3 stay free for everyone else.
  const win =
    (await discoverContextWindow(provider, wireId, { network: "cached-first" })) ??
    lookupModelForProvider(parsed.model, provider, cachePath) ??
    (wireId !== parsed.model ? lookupModelForProvider(wireId, provider, cachePath) : undefined) ??
    (await discoverContextWindow(provider, wireId, { network: "bounded" }));
  const known = typeof win === "number" && win > 0 ? win : undefined;
  return {
    modelId: parsed.model,
    window: known !== undefined ? capped(known) : (limit ?? null),
  };
}

/**
 * Real context window (tokens) for the model serving Claude Code's MAIN
 * conversation thread — the value for `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.
 *
 * Auto-compaction guards the main thread, which runs on ONE model: the `--model`
 * default, or an explicit `--opus`/`--sonnet` role mapping. We take the MIN
 * window across those models so the thread never overflows whichever backend
 * serves it. The `haiku` and `subagent` slots are EXCLUDED: they carry short,
 * isolated contexts, so a tiny window there must not drag the main thread's
 * compaction point down.
 *
 * Each window is resolved on the provider the proxy routes to (a bare name goes
 * through `route()`), never hardcoded:
 *
 * 1. A stored dynamic models catalog for that provider answers, with no fetch.
 * 2. With no stored list, the cloud models catalog's window (the routed
 *    connection's, else the model's default) answers at once, while one
 *    background refresh of the list starts.
 * 3. With no window in either, live discovery is awaited for at most
 *    {@link LIVE_DISCOVERY_BOUND_MS}; its window answers if it arrives in time.
 *
 * Returns 0 when no window is known, which `resolveContextWindowEnv` turns into
 * no variables, so Claude Code keeps its default 200K.
 */
export async function computeMainThreadContextWindow(
  config: ClaudishConfig,
  cachePath?: string
): Promise<number> {
  const specs = [config.model, config.modelOpus, config.modelSonnet].filter(
    (s): s is string => typeof s === "string" && s.length > 0
  );
  if (specs.length === 0) return 0;

  let min = Number.POSITIVE_INFINITY;
  // Model ids the local slim catalog had nothing for. That cache is
  // OpenRouter-derived and capped, so plan-exclusive and preview models
  // (`qwen3.8-max-preview`, say) are simply absent from it — and a miss here
  // used to mean a 1M-token model got compacted at Claude Code's hardcoded 200K.
  const unresolved: string[] = [];
  for (const spec of specs) {
    // A signal ends the launch before Claude Code starts, so nothing reads this result,
    // and each further lookup can wait out time the caller's teardown needs.
    if (signalShutdownExitCode() !== null) break;
    try {
      const resolved = await resolveLocalContextWindow(spec, cachePath);
      if (!resolved) continue;
      if (resolved.window !== null) min = Math.min(min, resolved.window);
      else unresolved.push(resolved.modelId);
    } catch {
      // A routing/catalog hiccup for one slot must never block launch.
    }
  }

  // No per-model cloud lookup for `unresolved`. Asking the same cloud one id
  // at a time returns the same answer N round-trips more slowly: the models the
  // slim catalog has no window for are overwhelmingly not chat models at all
  // (embeddings, ASR, TTS, video). A genuine chat model missing its window is a
  // models-index gap to fix there — see TASK_model_behavior_metadata_gaps.md —
  // and surfacing it as "unknown" keeps that gap visible instead of papering
  // over it on every launch.
  return Number.isFinite(min) ? min : 0;
}

/** The env claudish hands Claude Code to describe the main thread's context. */
export interface ContextWindowEnv {
  /** Variables to merge into the child environment. */
  vars: Record<string, string>;
  /** Message for the user, or undefined when there is nothing worth saying. */
  notice?: string;
}

/**
 * Decide what to tell Claude Code about the main-thread model's context window.
 *
 * Two DIFFERENT levers, and the well-known one is useless without the other:
 * Claude Code resolves the compaction point as
 * `min(CLAUDE_CODE_AUTO_COMPACT_WINDOW, maxContextTokens(model))`, and for a
 * model name it has never heard of — every model claudish proxies —
 * `maxContextTokens` falls back to a hardcoded 200K. So passing only the window
 * override is silently clamped: a 1M-window Kimi subscription compacted at 200K
 * no matter what we sent, while the status line counted "% until auto-compact"
 * down against the clamped 180K. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` moves the cap.
 * Verified against Claude Code 2.1.220 (`SZc` resolves the max, `aY` applies the
 * `Math.min`).
 *
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is set whenever the window is KNOWN, including
 * below `MIN_AUTO_COMPACT_WINDOW`: an accurate small window makes Claude Code
 * compact before a 128K backend overflows, where its 200K default overshoots.
 * That path leaves the window "unconfigured" from Claude Code's perspective
 * (its window source stays `"auto"`), so it does NOT trip the small-window bail
 * documented on `MIN_AUTO_COMPACT_WINDOW`. Claude Code also ignores the var
 * entirely for model names starting with `claude-`, so it can never disturb a
 * native Anthropic session.
 *
 * A user-set value for either var always wins — this only fills gaps.
 */
export function resolveContextWindowEnv(
  realWindow: number,
  processEnv: NodeJS.ProcessEnv = process.env
): ContextWindowEnv {
  const vars: Record<string, string> = {};
  if (!(realWindow > 0)) return { vars };

  if (!processEnv[ENV.CLAUDE_CODE_MAX_CONTEXT_TOKENS]) {
    vars[ENV.CLAUDE_CODE_MAX_CONTEXT_TOKENS] = String(realWindow);
  }

  if (processEnv[ENV.CLAUDE_CODE_AUTO_COMPACT_WINDOW]) return { vars };

  if (realWindow >= MIN_AUTO_COMPACT_WINDOW) {
    vars[ENV.CLAUDE_CODE_AUTO_COMPACT_WINDOW] = String(
      Math.min(realWindow, MAX_AUTO_COMPACT_WINDOW)
    );
    return {
      vars,
      notice:
        `[claudish] Auto-compact window: ${realWindow.toLocaleString()} tokens ` +
        "(Claude Code compacts before the backend's real limit)",
    };
  }

  // Setting the window var here would be WORSE than leaving it unset — see
  // MIN_AUTO_COMPACT_WINDOW. CLAUDE_CODE_MAX_CONTEXT_TOKENS still carries the
  // real window, so native auto-compaction now fires against the true limit
  // instead of Claude Code's 200K default.
  return {
    vars,
    notice:
      `[claudish] Model's real context window (${realWindow.toLocaleString()}) is below ` +
      `Claude Code's ${MIN_AUTO_COMPACT_WINDOW.toLocaleString()}-token auto-compact floor — ` +
      "leaving CLAUDE_CODE_AUTO_COMPACT_WINDOW unset so native auto-compaction stays on.",
  };
}

/**
 * Claude Code's gate for the experimental advisor tool. Kept local rather than in
 * `ENV` because it is a CHILD-only var: claudish never reads it for itself, it
 * only decides whether to hand one to the spawned session.
 */
export const ADVISOR_TOOL_ENV_VAR = "CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL";

/** Where the child's advisor-tool env var came from. */
export interface AdvisorToolEnv {
  /** Variables to merge into the child environment. Empty unless claudish set one. */
  vars: Record<string, string>;
  /**
   * `claudish` — we set it; `inherited` — the parent environment already had a
   * value and it reaches the child untouched; `off` — `--advisor` was not given.
   * The startup notice (advisor-startup.ts, printed by index.ts) reports which;
   * nothing prints it here.
   */
  source: "claudish" | "inherited" | "off";
}

/**
 * Decide the advisor-tool env var for the spawned Claude Code.
 *
 * The literal MUST be `"1"`. Claude Code parses this with a strict boolean reader
 * that accepts only `1`/`true`/`yes`/`on` after trim+lowercase — `"2"` is FALSE —
 * so a wrong value is a silent no-op, not an error.
 *
 * A value the user already exported is never clobbered: the child env spreads
 * `process.env` unfiltered, so leaving it out of `vars` is what forwards theirs
 * unchanged. "Already exported" means PRESENT, including an explicitly empty
 * value — that is the user's business, and the notice will say "inherited" so it
 * is discoverable rather than mysterious.
 */
export function resolveAdvisorToolEnv(
  config: ClaudishConfig,
  processEnv: NodeJS.ProcessEnv = process.env
): AdvisorToolEnv {
  if (!config.advisor) return { vars: {}, source: "off" };
  if (processEnv[ADVISOR_TOOL_ENV_VAR] !== undefined) return { vars: {}, source: "inherited" };
  return { vars: { [ADVISOR_TOOL_ENV_VAR]: "1" }, source: "claudish" };
}

/**
 * Claude Code's switch for the server-side auto-mode classifier. Documented at
 * https://code.claude.com/docs/en/permission-modes#server-side-classifier-review
 * and https://code.claude.com/docs/en/auto-mode-classifier-billing; Anthropic
 * calls it temporary.
 */
export const AUTO_MODE_SERVER_ENV_VAR = "CLAUDE_CODE_AUTO_MODE_SERVER";

/**
 * Turn Claude Code's server-side auto-mode classifier off under classifier
 * passthrough, so auto mode keeps sending the separate classifier request that
 * passthrough exists to reroute.
 *
 * Since Claude Code 2.1.278, auto mode by default asks the API to review
 * actions inside the MAIN-LOOP request: it sends the `dangerous-tool-use-*`
 * beta and a `safeguards` body field, and reads `safeguard_results` back. It
 * then sends no classifier request at all. Under passthrough the main loop
 * goes to a foreign provider, which never returns `safeguard_results`. Claude
 * Code 2.1.322 under `-p` then refuses every checked action. Its debug log
 * says "the server-side classifier does not run for this session
 * (server_no_result) and no local one judges in its place", and the session
 * ends with "auto mode could not check some actions Claude tried". The proxy
 * never sees a classifier request, so it reports "classifier passthrough was
 * enabled but NO classifier request was seen this session".
 *
 * With the variable at `0`, Claude Code sends its own classifier request
 * again, and `isAutoModeClassifierRequest` routes it to native Anthropic.
 * Measured working up to 2.1.322 and on 2.1.354 (`-p` and interactive). On
 * 2.1.326 through 2.1.332 it was seen not to work: those sessions had no
 * local classifier, and at `0` auto mode reported "Claude Code no longer has
 * a check of its own to use instead" and asked for approval, or refused under
 * `-p`. Whether a session has a local classifier may depend on the account
 * and not only on the version. Setting the variable does no harm where there
 * is none, since the server path fails the same way without it.
 *
 * Forwarding the `safeguards` review to Anthropic is not an alternative: on
 * 2.1.354 the API refuses a review request a proxy composes (400 "Unexpected
 * value(s) `subagent-review-2026-11-17` for the `anthropic-beta` header";
 * without that beta, 400 "`tool_use` ids were found without `tool_result`
 * blocks immediately after").
 *
 * Monitor mode is excluded because everything there is already native, so the
 * server-side review works. A value the user exported is never clobbered;
 * leaving it out of `vars` forwards theirs, the same rule as
 * {@link resolveAdvisorToolEnv}.
 */
export function resolveAutoModeServerEnv(
  config: ClaudishConfig,
  processEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  if (config.monitor || !classifierPassthroughEnabled(config, processEnv)) return {};
  if (processEnv[AUTO_MODE_SERVER_ENV_VAR] !== undefined) return {};
  return { [AUTO_MODE_SERVER_ENV_VAR]: "0" };
}

/**
 * The advisor model claudish names for the SPAWNED Claude Code.
 *
 * It exists for one reason: to get past Claude Code's own gate. The function that
 * builds the advisor tool spec opens `if(!eA()||!e)return;` where `e` is the
 * advisor MODEL, and there is no default anywhere — with no `--advisor <model>`,
 * no `advisorModel` setting and no `/advisor` command, `e` is `undefined`, so no
 * tool entry and no advisor system prompt are emitted at all (research:
 * `claude-code-gate-v2.md` §0, §4). That is why every real run reported
 * "request offers N tool(s) but no advisor".
 *
 * **This model is never actually consulted.** claudish intercepts the advisor
 * call and answers it with its own multi-model panel, so the name only has to be
 * one Claude Code ACCEPTS, not one anybody wants an answer from.
 *
 * `sonnet` is verified acceptable against that document: it is one of the three
 * public aliases in the `/advisor` picker's own list (`Cmo=["fable","opus",
 * "sonnet"]`, §2) and one of the three Claude Code's own warning text tells users
 * to switch to (§7). It clears the advisor-model checks: `Tr()` (account
 * entitlement) passes for a public alias; the fable/credits refusal
 * (`Wg && dve()`) applies only to `claude-fable-*`; and rank >= 2 (`Gcn`) plus the
 * base/advisor rank pairing (`ofe`) are short-circuited outright by
 * `CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL`, which `resolveAdvisorToolEnv`
 * has already set (§8).
 */
export const CLAUDISH_CHILD_ADVISOR_MODEL = "sonnet";

/** Where the child's advisor MODEL came from. Mirrors `AdvisorToolEnv.source`. */
export interface AdvisorModelArg {
  /** Argv to append for the child. Empty unless claudish is the one naming a model. */
  args: string[];
  /** The model that will be in effect, whoever chose it. Undefined only when `off`. */
  model?: string;
  /**
   * `claudish` — we named {@link CLAUDISH_CHILD_ADVISOR_MODEL}; `inherited` — the
   * user's own Claude Code settings already define `advisorModel` and we passed
   * nothing, so theirs stands; `off` — `--advisor` was not given on this launch.
   * The startup notice (advisor-startup.ts) reports which; nothing prints it here.
   */
  source: "claudish" | "inherited" | "off";
}

/**
 * The `advisorModel` the user's own Claude Code settings resolve to, or undefined.
 *
 * Reads the same settings layers `childAuthControl` reads
 * ({@link readableClaudeSettingsLayers}: managed, every `--settings`, local,
 * project, user, with `--setting-sources` honoured) — one settings reader, not
 * two — and takes the highest tier that names the key, the OS *managed* tier
 * first because it is the one tier nothing can override. A tier that sets the
 * key to a non-string or an empty string CLEARS it rather than being skipped,
 * because that is what Claude Code's own reader does:
 * `typeof e.advisorModel==="string" && e.advisorModel!=="" ? … : undefined`.
 *
 * Inside the command-line tier the child applies its `--settings` values in
 * argv order, the later one winning (measured on Claude Code 2.1.325 for an
 * `env` key, in both spellings; inferred for `advisorModel`): claudish's own
 * file (holding the merged
 * values, `options.scope` naming which) comes first, then every forwarded value
 * in the order given. So the value of the last of them that names the key is the one
 * returned, and a later empty value clears an earlier model. When two layers of
 * another tier disagree (the main checkout's and the working directory's
 * `settings.local.json`, whose order is not measured), any value they name is
 * returned: the caller then adds no `--advisor` flag, and the child's own
 * resolution decides.
 *
 * Never throws: this runs on the launch path, and a malformed settings file must
 * not be able to stop a session from starting.
 */
export function discoverUserAdvisorModel(
  claudeArgs: string[] = [],
  cwd: string = process.cwd(),
  options: SettingsDiscoveryOptions = {}
): string | undefined {
  try {
    const layers = discoverySettingsLayers(claudeArgs, cwd, options);
    const asModel = (value: unknown): string | undefined =>
      typeof value === "string" && value !== "" ? value : undefined;
    for (const tier of SETTINGS_TIER_ORDER) {
      if (tier === "cli") {
        const applied = highestTierValues(inChildArgvOrder(layers), "advisorModel", [tier]);
        if (applied) return asModel(applied.at(-1));
        continue;
      }
      const values = highestTierValues(layers, "advisorModel", [tier]);
      if (values) return values.map(asModel).find((value) => value !== undefined);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * `layers` with the `--settings` values in the order the child receives them:
 * the merged value first (it travels in claudish's own file, the first
 * `--settings` of the child's argv), then the forwarded ones as given.
 */
function inChildArgvOrder(layers: readonly SettingsLayer[]): SettingsLayer[] {
  const merged = layers.filter((layer) => layer.tier === "cli" && layer.merged);
  const rest = layers.filter((layer) => !(layer.tier === "cli" && layer.merged));
  return [...merged, ...rest];
}

/**
 * Decide the advisor-MODEL argv for the spawned Claude Code.
 *
 * The `--advisor <model>` FLAG is used rather than writing `advisorModel` into the
 * temp `--settings` overlay, because the child reads the flag first and falls back
 * to the settings key only when the flag is absent (research §4: `bi=Oe??MWt()`),
 * and the research found no print-mode exclusion for it — `-p` drives the same
 * engine, and the flag is on Claude Code's recognised-flag lists, so it cannot be
 * mistaken for the positional prompt. It also takes exactly one value, so it does
 * not swallow anything that follows.
 *
 * The user's own choice is never overridden: when their settings already define
 * `advisorModel`, claudish adds NO flag, so their value is what the child resolves.
 * With `--advisor` absent nothing is added at all — no flag, no settings key.
 */
export function resolveAdvisorModelArg(
  config: ClaudishConfig,
  cwd: string = process.cwd()
): AdvisorModelArg {
  if (!config.advisor) return { args: [], source: "off" };

  const userChoice = discoverUserAdvisorModel(config.claudeArgs, cwd, {
    scope: settingsArgScopeOf(config),
  });
  if (userChoice) return { args: [], model: userChoice, source: "inherited" };

  return {
    args: ["--advisor", CLAUDISH_CHILD_ADVISOR_MODEL],
    model: CLAUDISH_CHILD_ADVISOR_MODEL,
    source: "claudish",
  };
}

/**
 * Child stderr lines claudish answers for, and therefore does not pass on.
 *
 * ONE entry, and the bar for a second is high: claudish must be able to say
 * both that the line is certainly wrong-headed and that nothing downstream
 * needs it. Swallowing a child's stderr is how a real failure goes missing.
 *
 * `[claude-code:unrecognized_model]` is Claude Code reporting that a model id
 * is absent from its own table. Running a model that is absent from that table
 * is claudish's entire purpose, so the line is guaranteed noise on every
 * foreign route — and it is error-shaped, so it lands directly above the real
 * failure in `team`'s `errors/NN.log` and in the `stderrSnippet` a diagnosing
 * reader opens first.
 *
 * It cannot be fixed at the source. Measured 2026-09-17:
 *   - a bare catalog name does not help; ANY id outside Claude Code's table
 *     warns, and every foreign model claudish routes is outside it;
 *   - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` only moves it, from
 *     `query_source: generate_session_title` to `query_source: sdk`;
 *   - `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1` do not touch it.
 */
const CHILD_STDERR_NOISE = [/^\[claude-code:unrecognized_model\]/];

/** Whether claudish answers for this child stderr line instead of relaying it. */
export function isSuppressibleChildStderrLine(line: string): boolean {
  return CHILD_STDERR_NOISE.some((re) => re.test(line));
}

/**
 * Relay a child's stderr verbatim, minus the lines in {@link CHILD_STDERR_NOISE}.
 *
 * PRINT MODE ONLY. In an interactive session the child owns the terminal and its
 * stderr is the TTY it is painting; putting a pipe in that path risks the output
 * corruption `terminal-output-isolation` documents, to remove one cosmetic line.
 * Not a trade worth making, so the interactive path keeps `inherit` untouched.
 *
 * Line-buffered because a filter that reads raw chunks would match a prefix
 * split across a chunk boundary as two unmatched fragments and pass the noise
 * through anyway. The tail is flushed on `end` so a child that dies mid-line
 * still gets its last, unterminated bytes out — that fragment is often the
 * crash.
 *
 * Suppressed lines are written to the session log, so the record is moved out of
 * the way rather than destroyed.
 */
export function relayChildStderr(stream: NodeJS.ReadableStream): void {
  let buffered = "";

  const emit = (line: string): void => {
    if (isSuppressibleChildStderrLine(line)) {
      // `debugLog`, NOT `logStderr`. In print mode there is no diag sink, so
      // `logStderr` falls through to `process.stderr` and re-emits the very line
      // being suppressed, one prefix heavier. `debugLog` writes only to the session
      // logs, and the `[Suppressed]` prefix is what carries it into the
      // always-on log (logger's `isStructuralLogWorthy` matches it).
      debugLog(`[Suppressed] claude-code-stderr: ${line.trimEnd()}`);
      return;
    }
    process.stderr.write(`${line}\n`);
  };

  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) emit(line);
  });
  const flush = (): void => {
    if (buffered.length === 0) return;
    const tail = buffered;
    buffered = "";
    // No trailing newline: reproduce what the child actually wrote.
    if (isSuppressibleChildStderrLine(tail)) {
      debugLog(`[Suppressed] claude-code-stderr: ${tail}`);
    } else {
      process.stderr.write(tail);
    }
  };
  stream.on("end", flush);
  stream.on("close", flush);
  // A read error must not take the session down, and must not be silent either.
  // This one DOES go to stderr: it means the diagnostic channel itself broke,
  // which the user has to know, and it is claudish speaking rather than a
  // relayed child line. `logStderr` supplies the `[claudish]` prefix.
  stream.on("error", (err) => {
    flush();
    logStderr(`child stderr relay ended: ${err}`);
  });
}

/**
 * The model id claudish hands Claude Code for this launch, or undefined when
 * Claude Code picks its own. Use the actual model spec (no translation), so any
 * model works. A profile launch with tiers and no `--model` sets none, so the
 * proxy can match tier names (opus/sonnet/haiku) and apply its mappings; so do
 * `--monitor` and `--advisor` with no main model, which are native sessions (the
 * "unknown" placeholder would become ANTHROPIC_MODEL=unknown and Anthropic 400s
 * the very first request). A launch that only lists providers starts on
 * Claude's default model, so it sets none either.
 */
export function childModelIdOf(config: ClaudishConfig): string | undefined {
  const hasProfileMappings =
    config.modelOpus || config.modelSonnet || config.modelHaiku || config.modelSubagent;
  return (
    config.model ||
    (hasProfileMappings ||
    config.monitor ||
    isAdvisorNativeSession(config) ||
    startsOnClaudeSubscription(config)
      ? undefined
      : "unknown")
  );
}

/**
 * The model variables claudish sets in this launch's Claude Code child: the
 * launch model as `ANTHROPIC_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL`, the id a
 * Claude launch gives Claude Code (`claudeLaunchModel`) on a monitor session.
 *
 * A launch with listing entries sets no `ANTHROPIC_SMALL_FAST_MODEL`: Claude
 * Code's background requests then follow the model picked in `/model` instead
 * of staying on the start model.
 */
export function childModelVarsFor(
  config: ClaudishConfig
): Partial<Record<"ANTHROPIC_MODEL" | "ANTHROPIC_SMALL_FAST_MODEL", string>> {
  const modelId = childModelIdOf(config);
  // An address is shown without its path: the proxy replaces the id with the launch model.
  const id =
    config.monitor || isAdvisorNativeSession(config)
      ? (config.claudeLaunchModel ?? modelId)
      : modelId && modelSpecForDisplay(modelId);
  if (!id) return {};
  if ((config.modelListings?.length ?? 0) > 0) return { ANTHROPIC_MODEL: id };
  return { ANTHROPIC_MODEL: id, ANTHROPIC_SMALL_FAST_MODEL: id };
}

/**
 * True when the launch's Claude Code child keeps the user's own Claude login:
 * not a proxy-auth launch, and not the Claude API launch (whose child holds
 * only claudish's placeholder token).
 */
export function childKeepsLogin(config: ClaudishConfig): boolean {
  return !isProxyAuthMode(config) && config.claudeLaunch !== "api";
}

/**
 * Remove from `env` the inherited model variables this launch does not set
 * itself (`scrubInheritedModelVars`), and return what was removed and what
 * stays. Mutates `env`; pass a copy to preview the child's result.
 */
export function scrubChildModelVars(
  config: ClaudishConfig,
  env: Record<string, string | undefined>
): ModelVarsScrub {
  const set = childModelVarsFor(config);
  return scrubInheritedModelVars(
    env,
    { model: Boolean(set.ANTHROPIC_MODEL), smallFast: Boolean(set.ANTHROPIC_SMALL_FAST_MODEL) },
    { keepsLogin: childKeepsLogin(config) }
  );
}

/** What the caller runs at fixed points of one Claude Code launch. */
export interface RunHooks {
  /** Awaited once, after the temp settings path is in Claude Code's argv and before spawn. Never rejects. */
  beforeSpawn?(settingsPath: string): Promise<void>;
  /** Called once, synchronously, right after Claude Code (or the magmux wrap) is spawned. */
  onChildSpawned?(pid: number): void;
  /** Called by a signal shutdown's deadline only, before `onCleanup` and `process.exit`. */
  onDeadline?(): void;
}

export async function runClaudeWithProxy(
  config: ClaudishConfig,
  proxyUrl: string,
  onCleanup?: () => void,
  hooks: RunHooks = {}
): Promise<number> {
  const advisorNativeSession = isAdvisorNativeSession(config);
  const modelId = childModelIdOf(config);

  // Extract port from proxy URL for token file path
  const portMatch = proxyUrl.match(/:(\d+)/);
  const port = portMatch ? portMatch[1] : "unknown";

  // Proxy mode authenticates via the placeholder API key, so a claude.ai-forcing
  // login policy would block the session. Compute it once, then neutralize it.
  const proxyAuthMode = isProxyAuthMode(config);
  // A Claude API launch authenticates with claudish's placeholder token too, so
  // it gets the same console login method; the proxy signs with the real key.
  const forceConsoleLogin = proxyAuthMode || config.claudeLaunch === "api";

  // The OS *managed* settings tier cannot be overridden by our --settings overlay.
  // If it forces claude.ai login while we're in proxy mode, Claude Code will refuse
  // to start with an API key — fail fast with a clear reason instead of a confusing
  // downstream error. (Native-Anthropic/--monitor sessions use the real subscription,
  // so a claude.ai policy is fine there and we don't check. A no-model --advisor
  // session is one of those — isProxyAuthMode excludes it — because it survives
  // this policy today under monitor and must not start aborting on it. A FOREIGN
  // main model with --advisor IS proxy auth, so it gains the clear abort.)
  if (forceConsoleLogin && managedSettingsForcesClaudeAi()) {
    console.error(
      "[claudish] Error: your organization's managed Claude Code settings force the " +
        'claude.ai login method (forceLoginMethod: "claudeai").\n' +
        "  claudish routes Claude Code through its local proxy using API-key auth, which " +
        "that policy blocks at startup, and managed settings cannot be overridden.\n" +
        "  Ask your Claude Code administrator to relax this policy, or run a native " +
        "Anthropic model (which uses your real claude.ai subscription)."
    );
    onCleanup?.();
    return 1;
  }

  // `harnessGateway.url`: a loopback gateway in front of the proxy. A monitor
  // session (and the no-model advisor session, which takes the monitor branch)
  // keeps the proxy URL and ignores the key. A value that breaks the loopback
  // rule refuses the launch here, before Claude Code starts. The proxy is already
  // listening and user hook modules are already loaded by then; the caller stops
  // the proxy on the exit code.
  const globalConfig = loadConfig();
  // MCP run_prompt's print child is marked to ignore the key too.
  const gatewayHeldOff = process.env[HARNESS_GATEWAY_OFF_VAR] === "1";
  const gatewayEligible = !config.monitor && !advisorNativeSession && !gatewayHeldOff;
  const harnessGateway: HarnessGatewaySetting = gatewayEligible
    ? resolveHarnessGateway(globalConfig)
    : { kind: "off" };
  if (harnessGateway.kind === "invalid") {
    console.error(`[claudish] Error: ${harnessGateway.message}.`);
    onCleanup?.();
    return 1;
  }
  if (!gatewayEligible && globalConfig.harnessGateway !== undefined) {
    debugLog(
      gatewayHeldOff
        ? `[claude-runner] harnessGateway ignored: ${HARNESS_GATEWAY_OFF_VAR}=1`
        : "[claude-runner] harnessGateway ignored: a monitor session keeps the proxy URL"
    );
  }
  // Read here because mergeUserSettingsIfPresent splices --settings out of claudeArgs.
  // A host-managed child is not asked: settings cannot replace its base URL.
  let gatewayConflict: string | null = null;
  if (harnessGateway.kind === "on" && shouldPreserveNativeAuth(config)) {
    // Imported here: the module imports this one, and reading the policy can run plutil.
    const { readManagedPolicy, realManagedPaths } = await import(
      "./mcp-session/inherited-settings.js"
    );
    const policy = readManagedPolicy(realManagedPaths(), process.env, process.cwd());
    gatewayConflict = harnessGatewaySettingsConflict([
      ...settingsCredentialFindings(config),
      ...managedBaseUrlFindings(policy),
    ]);
  }

  // Chain, don't clobber: find the status line the user would otherwise have
  // seen so claudish's segment can be appended to it. Must run BEFORE
  // mergeUserSettingsIfPresent, which splices --settings out of claudeArgs.
  const userStatusLineCommand = discoverUserStatusLineCommand(config.claudeArgs, process.cwd(), {
    scope: settingsArgScopeOf(config),
  });

  // Same timing constraint as the status line: this reads the user's --settings
  // value, which mergeUserSettingsIfPresent splices out of claudeArgs below.
  const advisorModelArg = resolveAdvisorModelArg(config);

  // ONE modelPicker value, carried by both writers of the temp settings file:
  // the overlay, and the merge of the user's --settings that replaces it.
  const modelPicker = config.modelLineup?.picker;

  // Create temporary settings file with custom status line for this instance
  const {
    path: tempSettingsPath,
    statusLine,
    tokenFilePath,
  } = createTempSettingsFile(
    modelId ?? "default",
    port,
    forceConsoleLogin,
    userStatusLineCommand,
    modelPicker
  );

  // From the moment the file exists: a signal before this line would leave it behind
  // and end the process without the caller's teardown. Claude Code is attached below.
  const signalShutdown = setupSignalHandlers(
    tempSettingsPath,
    config.quiet,
    onCleanup,
    hooks.onDeadline
  );

  // Merge user's --settings into our temp settings file if user provided one
  mergeUserSettingsIfPresent(
    config,
    tempSettingsPath,
    statusLine,
    forceConsoleLogin,
    isPaneChild(),
    modelPicker
  );

  // Build claude arguments
  const claudeArgs: string[] = [];

  // Add settings file flag (our merged temp file, applies to this instance only)
  claudeArgs.push("--settings", tempSettingsPath);

  // Name an advisor model so Claude Code actually BUILDS the advisor tool. Empty
  // unless `--advisor` was given and the user's own settings name no advisorModel
  // (see resolveAdvisorModelArg). Pushed here, ahead of -p and the passthrough
  // args, so its single value can never be confused with the positional prompt.
  claudeArgs.push(...advisorModelArg.args);

  // Interactive mode - no automatic arguments
  if (config.interactive) {
    // In interactive mode, add permission skip if enabled
    if (config.autoApprove) {
      claudeArgs.push("--dangerously-skip-permissions");
    }
    if (config.dangerous) {
      claudeArgs.push("--dangerouslyDisableSandbox");
    }
    // Forward user-provided passthrough args (e.g. --permission-mode, --effort, --add-dir)
    claudeArgs.push(...config.claudeArgs);
  } else {
    // Single-shot mode - add all arguments
    // Add -p flag FIRST to enable headless/print mode (non-interactive, exits after task).
    // Skip if the caller already passed -p/--print through (they are synonyms; adding
    // both is harmless to Claude Code but produces a confusing duplicated arg line).
    if (!config.claudeArgs.includes("-p") && !config.claudeArgs.includes("--print")) {
      claudeArgs.push("-p");
    }
    if (config.autoApprove) {
      claudeArgs.push("--dangerously-skip-permissions");
    }
    if (config.dangerous) {
      claudeArgs.push("--dangerouslyDisableSandbox");
    }
    // Add JSON output format if requested
    if (config.jsonOutput) {
      claudeArgs.push("--output-format", "json");
    }
    // Add user-provided args as-is (including prompt and any Claude Code flags)
    claudeArgs.push(...config.claudeArgs);
  }

  // Every spelling the parser takes: ollama@m, ollama/m, ollama:m, http://host/m
  const isLocalModel = modelId ? isUnpricedServer(parseModelSpec(modelId).provider) : false;

  // Environment variables for Claude Code
  // For display: show profile name before first request; token file model_name takes over after
  const modelDisplayName = modelId ? modelSpecForDisplay(modelId) : config.profile || "default";
  // Resolved BEFORE the env literal so the "set by claudish" / "inherited from
  // your environment" distinction is recorded rather than lost in a spread. The
  // startup notice that reports it is printed by index.ts before this runs.
  const advisorToolEnv = resolveAdvisorToolEnv(config);
  const env: Record<string, string> = {
    ...process.env,
    // Point Claude Code to our local proxy
    ANTHROPIC_BASE_URL: proxyUrl,
    // Set active model ID for status line (actual OpenRouter model ID)
    [ENV.CLAUDISH_ACTIVE_MODEL_NAME]: modelDisplayName,
    // Indicate if this is a local model (for status line to show "LOCAL" instead of cost)
    CLAUDISH_IS_LOCAL: isLocalModel ? "true" : "false",
    // Publish this session's token file so ANY status line — claudish's own or a
    // chained user/plugin one — can read live usage from the same source instead
    // of guessing a path, and can tell that the session is proxied (and therefore
    // that Anthropic plan/rate-limit numbers describe the wrong account).
    [ENV.CLAUDISH_TOKEN_FILE]: tokenFilePath,
    // ...and marked as published, so a claudish started from this session's Bash tool
    // keeps a file of its own instead of writing into ours (assignedTokenFile).
    [ENV.CLAUDISH_PUBLISHED_TOKEN_FILE]: tokenFilePath,
    // Turn on Claude Code's experimental advisor tool under --advisor. The value
    // is `"1"` and nothing else (see resolveAdvisorToolEnv), and this spread is
    // empty when the parent environment already carries one — the `...process.env`
    // above then forwards the user's value untouched.
    ...advisorToolEnv.vars,
    // Keep auto mode's classifier a separate request that passthrough can
    // reroute (see resolveAutoModeServerEnv).
    ...resolveAutoModeServerEnv(config),
  };
  scrubChildEnv(env, { interactive: Boolean(config.interactive) });
  // A launch from inside a gateway session inherits that session's X-Target-URL,
  // which names the parent's proxy; with the gateway off it would misroute.
  scrubInheritedHarnessGatewayTarget(env);
  delete env[HARNESS_GATEWAY_OFF_VAR];

  // Printed with the launch banners below, so an interactive session shows it and
  // --quiet hides it; logStderr would send it to the diag file in an interactive one.
  let gatewayNotice: string | undefined;
  if (gatewayConflict) {
    gatewayNotice = gatewayConflict;
    debugLog(`[claude-runner] ${gatewayNotice}`);
  } else if (harnessGateway.kind === "on") {
    applyHarnessGateway(env, harnessGateway.url, proxyUrl);
    gatewayNotice = harnessGatewayNotice(harnessGateway.url, shouldPreserveNativeAuth(config));
    debugLog(`[claude-runner] ${gatewayNotice}`);
  }

  // Can this launch put a recovery banner on screen at all? Asked HERE, before
  // the child environment is finalised, because the answer gates the watchdog
  // below — and asked through a side-effect-free function so asking is free and
  // repeatable. `planMagmuxWrap` further down consumes the same predicate, so
  // "may we wrap" and "may we amplify the client's retries" cannot drift.
  const paneCapability = magmuxPaneCapability({
    interactive: Boolean(config.interactive),
    stdoutIsTty: Boolean(process.stdout.isTTY),
  });

  // The client half of "retry forever". Tier 1 holds one request for the
  // derived deadline and then hands the retry back as a 503; how far recovery
  // actually reaches is decided by Claude Code's willingness to re-ask, which
  // this sets. The arithmetic, the accepted cost, the side effect on claudish's
  // OTHER 503s and all three gates are stated at `retryWatchdogEnv()`; why a
  // failed gate also REMOVES one a parent claudish exported is at
  // `applyRetryWatchdog()`.
  applyRetryWatchdog(env, { paneEligible: paneCapability.kind !== "none" });

  // Provider display name, best-effort and FREE. Only an explicit `provider@model`
  // spec names its provider without routing, and route() would touch credentials /
  // 1Password — an unacceptable cost on the spawn path. A bare model name therefore
  // leaves this UNSET rather than guessing; consumers fall back to the token file's
  // `provider_name`, which the token tracker writes after the first response.
  if (modelId) {
    const parsedSpec = parseModelSpec(modelId);
    const providerDisplayName = parsedSpec.isExplicitProvider
      ? getProviderByName(parsedSpec.provider)?.displayName
      : undefined;
    if (providerDisplayName) {
      env[ENV.CLAUDISH_PROVIDER_NAME] = providerDisplayName;
    }
  }

  if (advisorToolEnv.source !== "off") {
    debugLog(
      `[claude-runner] ${ADVISOR_TOOL_ENV_VAR}=${env[ADVISOR_TOOL_ENV_VAR]} (${advisorToolEnv.source})`
    );
  }

  // The model name only — never a credential, and the flag carries none.
  if (advisorModelArg.source !== "off") {
    debugLog(
      `[claude-runner] child advisor model=${advisorModelArg.model} (${advisorModelArg.source}` +
        `${advisorModelArg.source === "inherited" ? "; user setting kept, no --advisor passed" : " via --advisor"})`
    );
  }

  // Set when a real ANTHROPIC_API_KEY was hidden so native Claude models bill the
  // claude.ai subscription instead of the API. Reported via log() further down —
  // the user MUST be able to discover why their key stopped taking effect.
  let hidAnthropicApiKey = false;

  // Remove Claude Code's nested-session guard variable.
  // When claudish is invoked from within Claude Code, CLAUDECODE is inherited
  // and causes the child Claude Code to refuse to start. Since claudish makes
  // independent API calls through a proxy (not nesting sessions), this is safe.
  delete env.CLAUDECODE;

  // Print mode only: switch off Claude Code's background side-calls.
  //
  // A one-shot run generates a session title it will never display and a resume
  // summary nothing will ever resume. Both are billed on the ROUTED model, so a
  // three-slot `team` run pays for three of them.
  //
  // Measured 2026-09-17, same prompt and model (`qtoken@qwen3.8-max`), counting
  // upstream responses in the session log:
  //
  //   suppressed : 1 upstream request
  //   baseline   : 2 upstream requests
  //
  // WHAT THIS DOES NOT DO — and the reason is worth keeping, because the
  // opposite is the obvious assumption. It does NOT remove the
  // `[claude-code:unrecognized_model]` line from stderr. That warning fires for
  // any model id outside Claude Code's own table, which is every foreign model
  // claudish routes. Suppressing the title call only moves which call reports
  // it: `query_source` changes from `generate_session_title` to `sdk`, and the
  // line count stays at one. Both were measured. Renaming the model would not
  // help either, and cannot be done anyway without breaking routing.
  //
  // INTERACTIVE SESSIONS ARE LEFT ALONE. There the title is shown in the UI and
  // the resume summary is used, so the traffic is not "non-essential" to the
  // person watching. A user who wants it off in print mode too, or on, can set
  // the variable themselves — an explicit value is never overridden.
  if (!config.interactive && env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === undefined) {
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }

  // The model variables a parent claudish set (a nested launch, a tool shell of
  // a claudish session) are removed where this launch does not set them itself:
  // otherwise a launch on Claude's default model would start on the parent's
  // model. Runs once, before the branch, so both branches get it.
  const childModelVars = childModelVarsFor(config);
  const inheritedModelVars = scrubChildModelVars(config, env);
  if (inheritedModelVars.removed.length > 0) {
    debugLog(
      `[claude-runner] Removed inherited model variables claudish set: ${inheritedModelVars.removed.join(", ")}`
    );
  }

  // Handle API key and model based on mode
  if (config.monitor || advisorNativeSession) {
    // Monitor mode, or `--advisor` with no main model: Don't set ANTHROPIC_API_KEY
    // at all. This allows Claude Code to use its native authentication — the
    // placeholder key the proxy branch below installs is what NativeHandler would
    // forward to api.anthropic.com, which 401s. The no-model advisor session takes
    // this branch (rather than the shouldPreserveNativeAuth one) so its env stays
    // byte-identical to what --advisor produced while it implied --monitor.
    // Delete any placeholder keys from environment
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    // Real credentials: a fast-mode org check a parent proxied session skipped
    // is this account's own policy again.
    scrubInheritedFastModeGates(env);
    removeInheritedHostRouting(env);
    if (config.claudeLaunch === "api") {
      // The Claude API launch: Claude Code holds no key. Its only credential is
      // claudish's placeholder token, which suppresses the login and raises no
      // custom-key question; the monitor proxy drops it and signs every request
      // with the key the launch resolved, which never enters any environment.
      // The host marker keeps a settings `env` block from setting the base URL
      // or a credential for this child (measured on Claude Code 2.1.323); the
      // trust flag stays as the launcher gave it, since the requests go to
      // Anthropic. The fast-mode gates stay closed: the key's own org policy
      // applies.
      env.ANTHROPIC_AUTH_TOKEN = CLAUDISH_PLACEHOLDER_AUTH_TOKEN;
      applyHostManagedMarker(env);
    }
    // Don't override ANTHROPIC_MODEL - let Claude Code use its default
    // (unless user explicitly specified a model). A Claude launch keeps the
    // user's spec in `config.model` (`claude@<id>`, `anthropic@<id>`); Claude
    // Code is given the id it can serve (`childModelVarsFor`).
    recordModelVars(env, childModelVars);
    if (config.claudeLaunch) {
      debugLog(claudeLaunchAuthLine(config.claudeLaunch, env, config.claudeLaunchKeySource));
    }
  } else {
    // Set Claude Code standard model environment variables
    // When using profile mode (no explicit --model), DON'T override ANTHROPIC_MODEL
    // Let Claude Code use its default model names (e.g., "claude-sonnet-4-5-20250929")
    // so the proxy can match "opus"/"sonnet"/"haiku" in the model name and apply mappings
    recordModelVars(env, childModelVars);
    if (shouldPreserveNativeAuth(config)) {
      // Native Claude model, or classifier passthrough with resolvable Anthropic
      // creds — Claude Code talks to Anthropic directly for those requests,
      // so its own claude.ai subscription login should serve the request.
      //
      // A real ANTHROPIC_API_KEY in the environment silently OVERRIDES that
      // subscription and switches the session to metered API billing. That key
      // is usually incidental: a .env / 1Password Environment that bundles
      // ANTHROPIC_API_KEY next to the OPENAI/GEMINI/XAI keys claudish actually
      // needs. Reading its mere presence as "bill me per token" is an expensive
      // misread, and the failure is silent — you find out on the invoice. So
      // hide it by default and SAY so; opt back in explicitly when API billing
      // is what you want. A user's own ANTHROPIC_AUTH_TOKEN is left alone, because
      // nothing bundles one by accident, so setting it is a deliberate act.
      //
      // The one exception is claudish's OWN placeholder pair. The proxy-auth
      // branch below puts it in every proxied child, and from there it leaks
      // into every process that session starts (tool shells, tmux panes,
      // nested claudish runs, `team` slots). If it is inherited here, Claude
      // Code sends `Bearer <placeholder>` and Anthropic returns 401 on every
      // request. Scrub it FIRST, and only on an exact match, so a scrubbed
      // placeholder key is not later reported as a hidden real key.
      //
      // See shouldHideIncidentalAnthropicKey for why this is narrower than the
      // shouldPreserveNativeAuth condition guarding this branch.
      const scrubbed = scrubInheritedClaudishPlaceholders(env);
      if (scrubbed.removed.length > 0) {
        debugLog(
          `[claude-runner] Removed inherited claudish placeholder credentials: ${scrubbed.removed.join(", ")}`
        );
      }
      removeInheritedHostRouting(env);
      if (shouldHideIncidentalAnthropicKey(config, env)) {
        delete env.ANTHROPIC_API_KEY;
        hidAnthropicApiKey = true;
      }
      // Same leak, same fix: the fast-mode gates a parent proxied session opened
      // would skip THIS account's org check (see applyProxyFastModeGates).
      const closedGates = scrubInheritedFastModeGates(env);
      if (closedGates.removed.length > 0) {
        debugLog(
          `[claude-runner] Removed inherited claudish fast-mode gates: ${closedGates.removed.join(", ")}`
        );
      }
    } else {
      if (classifierPassthroughEnabled(config)) {
        // Classifier passthrough is enabled but no role maps to a native Claude
        // model AND no Anthropic credentials are resolvable → the rerouted
        // classifier request would 401 at api.anthropic.com. Keep the placeholder
        // so the MAIN loop still works, and warn instead of bricking the session.
        console.error(
          "[claudish] classifier passthrough enabled but no Anthropic credentials detected — " +
            "classifier requests will fail to authenticate against api.anthropic.com. " +
            "Map a role to a native Claude model (e.g. --model-sonnet claude-sonnet-5) or set ANTHROPIC_API_KEY."
        );
      }
      // Pure proxy mode: EVERY model goes through a claudish provider, so the
      // session never makes a real Anthropic call and a real Anthropic key here
      // is dead weight. Forwarding one is actively harmful: Claude Code then
      // reports "API Usage Billing", and pairing it with the placeholder token
      // trips "Both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY set · auth may
      // not work as expected". So overwrite any real key with placeholders —
      // their only job is suppressing the login dialog (#13: a placeholder API
      // key alone still redirected to the payment page, hence the token). A pane
      // child gets the token only; see applyProxyPlaceholderAuth.
      applyProxyPlaceholderAuth(env);
      applyProxyFastModeGates(env);
      // claudish owns this session's provider and credential, which is what Claude
      // Code's host marker says: an `env` block in the user's settings, which
      // otherwise overwrites the environment given here, then sets neither the
      // base URL nor a credential for it (https://code.claude.com/docs/en/env-vars).
      // The trust flag tells Claude Code its base URL is Anthropic's own API, and
      // here it is a provider claudish routes to, so the flag is cleared: the
      // marker drops it from a settings file, but not from the environment this
      // process inherited, as a claudish started from a shell inside a trusted
      // session inherits it. ai-docs/architecture/settings-env.md has the
      // measurements.
      // The marker set beside them lets a later launch on the user's login remove
      // them (scrubInheritedHostRouting).
      applyHostRouting(env);

      // Drive Claude Code's NATIVE auto-compaction to fire before a backend whose
      // real context window is smaller than the model's advertised spec rejects
      // the request. The ChatGPT Codex OAuth backend caps gpt-5.6-sol at ~372K vs
      // its 1.05M API spec, so Claude Code (assuming the large window) never
      // compacts and the session hard-sticks at overflow. CLAUDE_CODE_AUTO_COMPACT_WINDOW
      // is Claude Code's documented lever for exactly this ("the gateway enforces
      // a smaller context than the model's native window"); it clamps the value to
      // [100K, its understood window], so this can only make it compact EARLIER —
      // never overflow. Respect a user-set value; otherwise use the real
      // per-provider window from the cloud catalog (never hardcoded).
      // A lineup launch computed it already, for its launch report.
      const realWindow = config.mainThreadWindow ?? (await computeMainThreadContextWindow(config));
      const contextEnv = resolveContextWindowEnv(realWindow, process.env);
      seedTokenFileWindow(resolveTokenFilePath(port), realWindow);
      Object.assign(env, contextEnv.vars);
      // Layer 4 telemetry needs this denominator and cannot derive it: the vars
      // above go on the CHILD's env, while the proxy runs here in the parent and
      // only knows the model's spec window. No-op unless telemetry is opted in.
      try {
        const { setSessionContextWindow } = await import("./hooks/telemetry/aggregate.js");
        setSessionContextWindow(realWindow);
      } catch {
        // Telemetry must never affect launching Claude Code.
      }
      if (contextEnv.notice && !config.quiet) {
        // Informational, NOT an error. It went to stderr, which hosts and shells
        // colour red — so a routine "your window is 1M tokens" line read as a
        // failure. Route it exactly like the `log` helper below: stdout when
        // interactive, stderr only in print mode where stdout belongs to Claude
        // Code's machine-readable output.
        if (config.interactive) console.log(contextEnv.notice);
        else console.error(contextEnv.notice);
      }
    }
  }

  // Helper function to log claudish's own chatter (respects quiet flag).
  // In single-shot/print mode, stdout belongs to Claude Code's machine-readable
  // output (e.g. --output-format stream-json, parsed line-by-line by consumers
  // like madbench), so claudish must never write to it. Route to stderr instead —
  // humans read stderr equally well. Interactive mode keeps stdout.
  const log = (message: string) => {
    if (!config.quiet) {
      if (config.interactive) {
        console.log(message);
      } else {
        console.error(message);
      }
    }
  };

  const nativeModelNotice = !config.monitor && hasNativeAnthropicMapping(config);
  if (nativeModelNotice) {
    log("[claudish] Native Claude model detected — using Claude Code subscription credentials");
  }
  // Also printed on a classifier-only passthrough launch, which hides the key
  // when Claude Code holds a login (shouldHideIncidentalAnthropicKey).
  if (hidAnthropicApiKey) log(hiddenAnthropicKeyNotice(config, nativeModelNotice));
  if (gatewayNotice) log(`[claudish] ${gatewayNotice}`);

  if (config.interactive) {
    log(`\n[claudish] Model: ${modelDisplayName}\n`);
  } else {
    log(`\n[claudish] Model: ${modelDisplayName}`);
    log(`[claudish] Arguments: ${claudeArgs.join(" ")}\n`);
  }

  // Find Claude binary (supports CLAUDE_PATH, local installation, and global PATH)
  const claudeBinary = await findClaudeBinary();

  // The caller records the `--settings` path Claude Code is about to receive, so
  // a process carrying it can be found even if this launcher dies before the
  // child's pid is recorded. Before the check below, which must stay the last
  // point a signal can stop the spawn.
  await hooks.beforeSpawn?.(tempSettingsPath);

  // The last `await` before Claude Code starts, on either spawn path below, so a signal
  // handler can run only up to here. One that has run means nothing is to be started.
  const stoppedBeforeSpawn = signalShutdownExitCode();
  if (stoppedBeforeSpawn !== null) {
    signalShutdown.removeSettingsFile();
    return stoppedBeforeSpawn;
  }

  if (!claudeBinary) {
    console.error("Error: Claude Code CLI not found");
    console.error("Install it from: https://claude.com/claude-code");
    console.error("\nOr set CLAUDE_PATH to your custom installation:");
    const home = homedir();
    const localPath = isWindows()
      ? join(home, ".claude", "local", "claude.exe")
      : join(home, ".claude", "local", "claude");
    console.error(`  export CLAUDE_PATH=${localPath}`);
    process.exit(1);
  }

  // Spawn Claude Code with direct stdio: 'inherit' — no terminal multiplexer wrapper.
  const needsShell = isWindows() && claudeBinary.endsWith(".cmd");
  const spawnCommand = needsShell ? `"${claudeBinary}"` : claudeBinary;

  // Signal telemetry that the child now owns the TTY — suppresses the consent
  // prompt readline that would otherwise race the child for stdin (#85/88/99).
  setClaudeCodeRunning(true);

  // stdio selection.
  //
  // Normally we inherit claudish's own fds. But claudish decides interactive
  // mode from ARGS (no positional prompt, no --stdin), independent of TTY
  // state — whereas Claude Code decides interactive-vs-print from whether its
  // STDOUT is a TTY ("non-interactive mode ... when stdout is not a TTY, e.g.
  // piped" — claude --help). When claudish runs under a wrapper that pipes
  // stdout/stderr but leaves stdin a TTY (notably `op run`, which pipes
  // stdout/stderr to mask secrets), a blind `inherit` hands the child a piped
  // fd 1 → the child self-selects --print → with no prompt it dies with
  // "Input must be provided either through stdin or as a prompt argument when
  // using --print". claudish's interactive INTENT and the child's interactive
  // REALITY diverge.
  //
  // Fix: when we intend interactive but our own stdout is NOT a TTY while stdin
  // STILL is (the op-run shape), open a fresh writable handle to the SAME
  // terminal as stdin and hand it to the child as stdout+stderr, so the child
  // sees a TTY on fd 1 and launches its real interactive UI. We cannot reuse
  // fd 0 directly (Bun rejects the stdin fd in a stdout/stderr slot:
  // ERR_INVALID_ARG_TYPE), and /dev/tty is detached (ENXIO) under op run — so
  // we open "/dev/fd/0", which resolves to stdin's underlying tty and yields a
  // distinct fd number. claudish writes nothing to its own stdout during an
  // interactive run (logs go to stderr), so abandoning the piped fd 1 for the
  // child loses nothing. Any failure falls back to plain "inherit".
  let ttyFd: number | undefined;
  const childWantsTty = config.interactive && !process.stdout.isTTY && Boolean(process.stdin.isTTY);
  if (childWantsTty) {
    try {
      const fd = openSync("/dev/fd/0", "r+");
      if (isatty(fd)) {
        ttyFd = fd;
      } else {
        closeSync(fd); // not actually a tty — don't use it
      }
    } catch {
      ttyFd = undefined; // couldn't open a writable tty handle — fall back below
    }
  } else if (config.interactive && !process.stdout.isTTY && !process.stdin.isTTY) {
    // Truly headless: interactive intent but no terminal on any stream. The
    // child would fall into --print and emit a cryptic error; surface an
    // actionable one instead.
    console.error(
      "[claudish] An interactive session was requested but no terminal is attached " +
        "(stdin and stdout are both non-TTY). Pass a prompt argument, or use --stdin / -p " +
        "for non-interactive mode."
    );
  }

  // Pipe the child's stderr ONLY in print mode, and only when we are not handing
  // it a tty. stdin and stdout stay inherited either way, so the answer itself
  // never travels through claudish — only the diagnostic channel does.
  const filterChildStderr = !config.interactive && ttyFd === undefined;

  const stdio: Parameters<typeof spawn>[2]["stdio"] =
    ttyFd !== undefined
      ? [0, ttyFd, ttyFd]
      : filterChildStderr
        ? ["inherit", "inherit", "pipe"]
        : "inherit";

  // Wrap the spawn in a magmux pane when — and ONLY when — the session is
  // interactive, stdout is a real TTY, and the binary resolves. That is the
  // whole gate: `-p`, `--stdin`, `serve`, the MCP server and the `team --grid`
  // panes take the untouched path below, and a machine without magmux launches
  // exactly as it did before this feature existed.
  //
  // The pane is what earns claudish the right to WAIT on a network fault
  // instead of killing the turn: it is the only surface claudish owns during
  // an interactive session, and a retryable status is only honest while the
  // reason is legible somewhere.
  //
  // `recoverySurfaceAllowed()` is the user's half of the gate — BOTH switches,
  // each flag > env > project > global > true. It decides whether claudish may
  // own a SURFACE; it never decides whether a retry happens. Off means no pane,
  // therefore no lease, therefore an inline error at exhaustion — which is the
  // 503-vs-400 decision made structurally rather than by a second predicate
  // somewhere else.
  //
  // It must ask `resolveRecoveryEnabled()` too, and asking only the UI switch
  // here was a shipped defect: `--no-recovery` left the session wrapped in
  // magmux — paying the scrollback, the +89 ms and the launcher script — for a
  // pane that `shouldSkipTier1`'s `recovery-disabled` gate guarantees can never
  // open. The reasoning is at `recoverySurfaceAllowed()`.
  //
  // `paneCapability` was resolved before the environment was finalised, and is
  // re-used rather than re-derived: the watchdog above is exported on exactly
  // the launches that reach `planMagmuxWrap` or the ambient branch below.
  //
  // SESSION HOOKS are the wrap's SECOND reason (hook-system §7.5). A loaded hook that
  // declares `responseEnd` or a session event needs the `InteractiveDriver`, which
  // needs a pane, so `--no-recovery` no longer removes the surface such a hook needs.
  // That reason plans the wrap and starts the driver and NOTHING else: the recovery UI
  // and the retry watchdog (exported above by `applyRetryWatchdog`, which asks
  // `recoverySurfaceAllowed()` itself) stay gated on the recovery switches alone. The
  // hook engine is the proxy's, already loaded by `createProxyServer`; null when the
  // proxy runs no hooks (monitor mode).
  const hookEngine = getHookEngine();
  const surfaces = planInteractiveSurfaces({
    capability: paneCapability,
    recoveryAllowed: recoverySurfaceAllowed(),
    sessionHooksNeedDriver: hookEngine !== null && sessionHooksNeedBinding(hookEngine),
  });
  const sessionFlags = sessionFlagsOf(config.claudeArgs);
  let driverLaunch: { sink: InProcessSink; turnDir: string; sessionId: string | null } | null =
    null;
  if (surfaces.driver) {
    // The transcript path must be known from boot, so claudish mints the session id
    // unless the user named one or asked Claude Code to resume. Every injection but a slash
    // command goes to a turn file the model Reads from the `--add-dir` directory, when the
    // Read tool is available (no prompt there: S2b).
    const minted = sessionFlags.sessionId || sessionFlags.resumes ? null : randomUUID();
    const turnDir = mkdtempSync(join(tmpdir(), "claudish-turns-"));
    chmodSync(turnDir, 0o700);
    claudeArgs.unshift(...driverLeadingArgs({ mintedSessionId: minted, turnDir }));
    const sink = new InProcessSink();
    // Installed before Claude Code starts, so its first request already reports here.
    setProcessSink(sink);
    driverLaunch = { sink, turnDir, sessionId: minted ?? sessionFlags.sessionId };
  }

  const wrap =
    surfaces.wrap && paneCapability.kind === "wrap"
      ? planMagmuxWrap({
          claudeBinary,
          claudeArgs,
          childEnv: env,
          cwd: process.cwd(),
          interactive: Boolean(config.interactive),
          stdoutIsTty: Boolean(process.stdout.isTTY),
          magmuxBinary: paneCapability.magmux,
        })
      : null;

  const proc = wrap
    ? spawn(wrap.command, wrap.args, { env: wrap.env, stdio, shell: false })
    : spawn(spawnCommand, claudeArgs, {
        env,
        stdio,
        shell: needsShell,
      });
  signalShutdown.attachClaudeCode(proc);
  if (proc.pid !== undefined) {
    try {
      hooks.onChildSpawned?.(proc.pid);
    } catch (err) {
      log(`[claudish] onChildSpawned hook failed: ${err}`);
    }
  }

  if (wrap) {
    wrap.watch(proc);
  }
  if (wrap && surfaces.recoveryUi === "wrap") {
    // Hand the control socket to the proxy as an EXPLICIT input. It cannot be
    // discovered: claudish is magmux's parent and `MAGMUX_SOCK` is exported
    // downward only, so the `--id` path — fixed before magmux starts — is the
    // only way the parent can ever know where to send `open_pane`.
    installRecoveryUi(wrap.controlSocket);
    wrap.onClaudeExit(() => {
      // Claude Code is gone, so nothing can consume a recovery any more. Take
      // the pane down at once rather than after its linger: `-w` waits for
      // EVERY pane, so a lingering banner would hold the whole session open
      // after the user had already quit.
      void shutdownRecoveryUi();
    });
  } else if (surfaces.recoveryUi === "ambient") {
    // Already inside someone else's magmux — `team --grid --mode interactive`,
    // or a user who launched claudish in a pane by hand. There is nothing to
    // wrap, but there IS a multiplexer to ask for a pane, so the recovery UI
    // installs against the ambient control socket. In a grid this runs in N
    // processes at once; the cross-process `O_EXCL` lock decides which one
    // serves the banner, and the losers still retry and still recover — they
    // simply hold no lease and answer inline at exhaustion, which is exactly
    // what "a retryable status only while the reason is legible" requires.
    //
    // The predicate is `magmuxPaneCapability()`'s, the same one the watchdog
    // and the wrap above read. It used to be restated here as
    // `config.interactive && process.env.MAGMUX_SOCK` — two statements of one
    // rule, which `network-recovery.md` forbids because they drift.
    installRecoveryUi(null);
  }

  // Sessions stop when the Claude account is spent and no switch works: say so over the pane.
  if (surfaces.recoveryUi && !isPaneChild()) {
    const { nativePoolScopeFor } = await import("./launcher/claude-launch.js");
    if (nativePoolScopeFor(config, process.env)?.follow) {
      const { startSwitchAlertWatch } = await import("./launcher/switch-alert-watch.js");
      const stopWatch = startSwitchAlertWatch(async () =>
        (await import("./accounts-cli/backends/pool-claude.js")).currentSwitchAlert()
      );
      if (wrap) wrap.onClaudeExit(stopWatch);
      proc.once("exit", stopWatch);
    }
  }

  // The session-hook host of this launch: the driver on a pane, or the lifecycle-only
  // session when there is no pane (`sessionStart` now, `sessionEnd` at exit).
  let driver: InteractiveDriver | null = null;
  let noSurfaceSession: NoSurfaceSession | null = null;
  const sessionModel = modelDisplayName;
  if (driverLaunch && hookEngine && surfaces.driver) {
    const sockPath =
      surfaces.driver === "wrap" && wrap
        ? wrap.controlSocket
        : paneCapability.kind === "ambient"
          ? paneCapability.sock
          : null;
    if (sockPath) {
      const d = new InteractiveDriver({
        mode: surfaces.driver,
        sockPath,
        // A wrap has exactly one `-e` pane, so Claude Code is pane 0; an ambient
        // pane is found by ancestry.
        ...(surfaces.driver === "wrap" ? { pane: 0 } : {}),
        cwd: process.cwd(),
        sessionId: driverLaunch.sessionId,
        projectsRoot: projectsDir(env),
        turnDir: driverLaunch.turnDir,
        readAvailable: !flagsRemoveRead(config.claudeArgs),
        model: sessionModel,
        sink: driverLaunch.sink,
        engine: hookEngine,
        overlayHeld: recoveryOverlayHeld,
      });
      driver = d;
      void d.start();
      wrap?.onClaudeExit((code) => {
        void d.stop(sessionOutcomeOf(code));
      });
    } else {
      // No socket to drive after all: nothing would ever drain the sink.
      driverLaunch.sink.markUnavailable();
    }
  } else if (surfaces.noSurfaceSession && hookEngine) {
    noSurfaceSession = startNoSurfaceSession(hookEngine, {
      kind: "interactive",
      role: null,
      id: sessionFlags.sessionId ?? "",
      claudeSessionId: sessionFlags.sessionId,
      model: sessionModel,
      cwd: process.cwd(),
      shape: config.interactive ? "interactive" : "one-shot",
    });
  }

  if (filterChildStderr && proc.stderr) {
    relayChildStderr(proc.stderr);
  }

  // From this line until the child exits, Claude Code owns the terminal. Close
  // claudish's write channel to it so a stray console.error — ours, a
  // dependency's, or the Bun runtime's — cannot land inside a frame the child
  // is painting. Interactive only: in --print/--stdin mode there is no TUI to
  // corrupt, and claudish's chatter on stderr is expected to be visible.
  if (config.interactive) {
    restoreTerminal = beginTerminalIsolation((entry) => {
      // "[Suppressed]" prefix is load-bearing: logger's isStructuralLogWorthy
      // matches it, which is what persists this line into the durable session
      // log. logStderr also mirrors it to the diag file for a live `tail`.
      logStderr(`[Suppressed] ${entry.source}: ${entry.text.trimEnd()}`);
    });
  }

  // Close our copy of the tty write fd once the child has inherited it. The
  // child keeps its own dup, so this doesn't disturb the running session.
  if (ttyFd !== undefined) {
    const fdToClose = ttyFd;
    proc.on("spawn", () => {
      try {
        closeSync(fdToClose);
      } catch {
        /* already closed */
      }
    });
  }

  // Wait for claude to exit.
  //
  // Bind `signal`, not `code` alone. A child killed by a signal reports
  // `code === null`, so `code ?? 1` filed every Ctrl-C as exit code 1 — the same
  // value a genuine crash returns — and the caller then told a user who chose to
  // quit that their session "ended with errors".
  //
  // `128 + signum` is the convention `setupSignalHandlers` below already applies
  // to claudish's OWN exit, and `bin/claudish.cjs` to ITS child. This handler was
  // the last place that flattened the two causes into one number.
  const { exitCode, exitSignal } = await new Promise<{
    exitCode: number;
    exitSignal: NodeJS.Signals | null;
  }>((resolve) => {
    proc.on("exit", (code, signal) => {
      setClaudeCodeRunning(false);
      // Under the wrapper the process that just exited is MAGMUX, and magmux's
      // status does not carry the pane's — measured: pane 0 exited 42 while
      // magmux stayed alive waiting for a second pane. The pane's own exit is
      // announced on the control socket, and that announcement is the
      // authority for Claude Code's exit code. Falling back to magmux's is
      // right for the case where magmux itself died first.
      const paneExit = wrap?.paneExitCode() ?? null;
      resolve({
        exitCode: paneExit !== null ? paneExit : signal ? signalExitCode(signal) : (code ?? 1),
        exitSignal: signal,
      });
    });
  });
  wrap?.cleanup();

  // `sessionEnd`, awaited at most 1.5 s before the caller shuts the proxy down (§4.4).
  // The driver's stop is idempotent: in a wrap it began at the pane's exit announcement.
  if (driver) await driver.stop(sessionOutcomeOf(exitCode));
  if (noSurfaceSession) await noSurfaceSession.end(sessionOutcomeOf(exitCode));
  if (driverLaunch) {
    setProcessSink(null);
    try {
      rmSync(driverLaunch.turnDir, { recursive: true, force: true });
    } catch {
      // a leftover 0700 temp dir of turn files is harmless
    }
  }

  // The only durable record of WHY the run ended. The always-on session log
  // carries proxy traffic, so a session that died before its first request left
  // nothing but "[Proxy] Server started" behind, and the caller's error notice
  // pointed at a file that could not name the cause.
  //
  // `debugLog` writes to buffers only (no console without forceConsole), so this
  // is safe while the terminal firewall is still up.
  debugLog(
    exitSignal
      ? `[Claude Code] Exited from ${exitSignal} (exit code ${exitCode})`
      : `[Claude Code] Exited with code ${exitCode}`
  );

  // The child has released the terminal — claudish may speak again. Restore
  // BEFORE any shutdown message, or the caller's "Shutting down proxy…" line
  // would be swallowed by our own firewall.
  releaseTerminalIsolation();

  // Clean up temporary settings file
  signalShutdown.removeSettingsFile();
  await signalShutdown.claudeCodeStopped();

  // A signal outranks Claude Code's own code, which is 0 from a TERM trap that
  // exits cleanly: the run was stopped, and the caller exits with what is returned.
  return signalShutdownExitCode() ?? exitCode;
}

/** `sessionEnd`'s outcome for the interactive launcher: Claude Code's exit. */
function sessionOutcomeOf(exitCode: number | null): {
  state: string;
  reason: string | null;
  exitCode: number | null;
} {
  return exitCode === 0
    ? { state: "COMPLETED", reason: null, exitCode }
    : { state: "FAILED", reason: "child_exited", exitCode };
}

/**
 * How long a signal shutdown waits for Claude Code to exit after SIGTERM before
 * it sends SIGKILL. A supervisor allows claudish `TERMINATE_GRACE_MS` (5 s)
 * between its own SIGTERM and SIGKILL, so this stays well below that: claudish
 * must still have time to kill Claude Code, give `sessionEnd` its full budget
 * (`EVENT_BUDGETS.sessionEnd`) and exit.
 */
export const SIGNAL_CHILD_EXIT_GRACE_MS = 2_000;

/**
 * The SIGKILL step of a signal shutdown, from the end of the child grace: reading
 * Claude Code's descendants, sending the SIGKILLs and waiting for Claude Code to exit.
 */
export const SIGNAL_CHILD_KILL_WAIT_MS = 500;

/**
 * How long each of the SIGKILL step's two process-table reads may take: the snapshot
 * of Claude Code's descendants, and the re-read that checks they are the same processes.
 * Measured at 95 ms median and 111 ms worst over 40 reads of a 1,900-process table.
 * Both come out of `SIGNAL_CHILD_KILL_WAIT_MS`, so they add nothing to the shutdown.
 */
export const SIGNAL_DESCENDANT_READ_MS = 200;

/**
 * The hard deadline of a signal shutdown, from the signal to `process.exit`: the
 * launcher's post-exit cleanup (`sessionEnd`, the wrapper, the turn dir) and the
 * caller's teardown (the proxy, the diag file, the session summary) normally
 * finish inside it. Above the child grace, the kill wait and `sessionEnd`'s budget
 * together, so a Claude Code that has to be killed still leaves `sessionEnd` all
 * of its time. Below the supervisor's `TERMINATE_GRACE_MS`, so its SIGKILL never
 * lands mid-cleanup.
 */
export const SIGNAL_SHUTDOWN_BUDGET_MS = 4_500;

/** `128 + signum` of the signal that started the shutdown; null until one does. */
let signalShutdownCode: number | null = null;

/**
 * The code claudish must exit with because a signal stopped it, or null when none
 * has. The launcher returns Claude Code's code before the caller's teardown runs,
 * and a signal can arrive during that teardown; the caller's last exit reads this.
 */
export function signalShutdownExitCode(): number | null {
  return signalShutdownCode;
}

/** A signal shutdown, shared between the signal handlers and the launcher's exit path. */
interface SignalShutdown {
  /**
   * Hands the handlers the Claude Code process to stop. Call it right after `spawn`,
   * with no `await` between them, so no signal can find a live child unattached.
   */
  attachClaudeCode(child: ChildProcess): void;
  /** Removes the settings file, once however many paths reach it. */
  removeSettingsFile(): void;
  /**
   * Settles when the handlers have finished stopping Claude Code, at once if no signal
   * has arrived. Its descendants are signalled after it dies, so returning sooner would
   * let the caller exit first and leave them running.
   */
  claudeCodeStopped(): Promise<void>;
}

/**
 * Installs the SIGINT / SIGTERM / SIGHUP handlers that stop Claude Code. They are
 * installed before it is spawned: a signal with no child attached records the exit
 * code and arms the deadline, and the launcher then does not spawn.
 *
 * The handlers signal Claude Code, wait (bounded) for it to exit, and SIGKILL it
 * if it did not. They do not exit: Claude Code's `exit` event lets the launcher
 * finish its cleanup and return `128 + signum`, and the caller's teardown then
 * runs and exits with that code. Exiting before Claude Code does leaves it
 * running against a proxy port that is gone and a settings file that is deleted.
 *
 * A deadline armed at the signal ends a shutdown that stalls anywhere on that
 * path: `onCleanup`, the settings file, and `process.exit(128 + signum)`.
 *
 * Only the first signal shuts down; a later one during the shutdown is logged
 * and changes nothing.
 */
export function setupSignalHandlers(
  tempSettingsPath: string,
  quiet: boolean,
  onCleanup?: () => void,
  onDeadline?: () => void
): SignalShutdown {
  // Windows only supports SIGINT and SIGTERM reliably
  // SIGHUP doesn't exist on Windows
  const signals: NodeJS.Signals[] = isWindows()
    ? ["SIGINT", "SIGTERM"]
    : ["SIGINT", "SIGTERM", "SIGHUP"];

  let shuttingDown: NodeJS.Signals | null = null;
  let claudeCode: ChildProcess | null = null;
  let claudeCodeStopped: Promise<void> = Promise.resolve();
  let settingsFileRemoved = false;
  const removeSettingsFile = (): void => {
    if (settingsFileRemoved) return;
    settingsFileRemoved = true;
    try {
      unlinkSync(tempSettingsPath);
    } catch {
      // Ignore cleanup errors
    }
  };

  const stopClaudeCode = async (proc: ChildProcess): Promise<void> => {
    try {
      proc.kill("SIGTERM");
      if (await waitForExit(proc, SIGNAL_CHILD_EXIT_GRACE_MS)) return;
      debugLog(
        `[claudish] Claude Code did not exit within ${SIGNAL_CHILD_EXIT_GRACE_MS} ms of SIGTERM; sending SIGKILL`
      );
      const killStepStartedAt = Date.now();
      // A SIGKILL leaves Claude Code no chance to stop its MCP servers and Bash tool
      // children, and it shares claudish's process group, so they are found by pid.
      const descendants = proc.pid
        ? await snapshotDescendants(proc.pid, SIGNAL_DESCENDANT_READ_MS)
        : [];
      // It exited on its own while the table was read: nothing needs killing.
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      // Claude Code first, so that it cannot start another child in between.
      let killed = 0;
      try {
        proc.kill("SIGKILL");
      } finally {
        killed = await killStillLiveMembers(descendants, SIGNAL_DESCENDANT_READ_MS);
      }
      debugLog(
        `[claudish] Sent SIGKILL to Claude Code and ${killed} of ${descendants.length} descendants`
      );
      await waitForExit(proc, SIGNAL_CHILD_KILL_WAIT_MS - (Date.now() - killStepStartedAt));
    } catch (err) {
      debugLog(`[claudish] Signal shutdown error: ${err}`);
    }
  };

  /**
   * Ends a shutdown that did not finish inside its budget. Unref'd, so it never
   * holds a finished process open; `process.exitCode` carries the code for an
   * event loop that drains before it fires.
   */
  const armDeadline = (code: number): void => {
    const deadline = setTimeout(() => {
      debugLog(`[claudish] Signal shutdown passed ${SIGNAL_SHUTDOWN_BUDGET_MS} ms; exiting`);
      // The deadline-only hook runs first: it is the last chance this process has
      // for work the caller's normal teardown would have done.
      try {
        onDeadline?.();
      } catch {
        // Ignore hook errors
      }
      try {
        onCleanup?.();
      } catch {
        // Ignore cleanup errors
      }
      removeSettingsFile();
      process.exit(code);
    }, SIGNAL_SHUTDOWN_BUDGET_MS);
    deadline.unref?.();
  };

  // stats-buffer's SIGINT and SIGTERM handlers run before any added later and exit
  // the process unless the exit is claimed, which would leave Claude Code running
  // and the settings file behind. Claimed, they only flush, and the handlers below
  // stop both and exit with the same code.
  claimSignalExit();
  for (const signal of signals) {
    process.on(signal, () => {
      if (shuttingDown) {
        debugLog(`[claudish] Received ${signal} while shutting down from ${shuttingDown}; ignored`);
        return;
      }
      shuttingDown = signal;
      // `128 + signum`, the shell convention for "died from signal N" — NOT 0.
      //
      // Exiting 0 here manufactured the 900-second silent success. A supervisor
      // (the MCP session manager's timeout, `team`'s deadline, a CI runner)
      // would SIGTERM the process group, claudish would run its cleanup and
      // exit 0, and every layer above read that 0 as "the run succeeded". The
      // session manager then let the exit UPGRADE a state its timeout handler
      // had already recorded as failed, and wrote `status: "completed"` to
      // meta.json for a session that had been killed. A graceful shutdown is
      // still a shutdown: the process did not finish its work, and its exit
      // code is the only place that can say so.
      const code = signalExitCode(signal);
      signalShutdownCode = code;
      process.exitCode = code;
      armDeadline(code);
      // Lift the firewall first — the child is going away, and the shutdown
      // notice below must reach the user rather than the diag log.
      releaseTerminalIsolation();
      if (!quiet) {
        // stderr: this is claudish's own diagnostic chatter and must not land
        // on stdout, which may carry Claude Code's machine-readable output.
        console.error(`\n[claudish] Received ${signal}, shutting down...`);
      }
      if (claudeCode) claudeCodeStopped = stopClaudeCode(claudeCode);
    });
  }

  return {
    attachClaudeCode: (child) => {
      claudeCode = child;
    },
    removeSettingsFile,
    claudeCodeStopped: () => claudeCodeStopped,
  };
}

/**
 * Find Claude Code binary in priority order:
 * 1. CLAUDE_PATH env var
 * 2. Local installation (~/.claude/local/claude)
 * 3. Global PATH
 *
 * `signal` stops the PATH lookup ({@link shellLookup}): its shell is killed, and the answer is
 * null once the shell is gone.
 */
export async function findClaudeBinary(
  env: Record<string, string | undefined> = process.env,
  signal?: AbortSignal
): Promise<string | null> {
  const isWindows = process.platform === "win32";

  // 1. Check CLAUDE_PATH env var
  if (env.CLAUDE_PATH) {
    if (existsSync(env.CLAUDE_PATH)) {
      return env.CLAUDE_PATH;
    }
  }

  // 2. Check local installation
  const home = homedir();
  const localPath = isWindows
    ? join(home, ".claude", "local", "claude.exe")
    : join(home, ".claude", "local", "claude");

  if (existsSync(localPath)) {
    return localPath;
  }

  // 3. Check common global installation paths
  if (isWindows) {
    // Windows: Check npm global paths for .cmd files
    const windowsPaths = [
      join(home, "AppData", "Roaming", "npm", "claude.cmd"), // npm global (default)
      join(home, ".npm-global", "claude.cmd"), // Custom npm prefix
      join(home, "node_modules", ".bin", "claude.cmd"), // Local node_modules
    ];

    for (const path of windowsPaths) {
      if (existsSync(path)) {
        return path;
      }
    }
  } else {
    // Mac/Linux/Android paths
    const commonPaths = [
      "/usr/local/bin/claude", // Homebrew (Intel), npm global
      "/opt/homebrew/bin/claude", // Homebrew (Apple Silicon)
      join(home, ".npm-global/bin/claude"), // Custom npm global prefix
      join(home, ".local/bin/claude"), // User-local installations
      join(home, "node_modules/.bin/claude"), // Local node_modules
      // Termux (Android) paths
      "/data/data/com.termux/files/usr/bin/claude",
      join(home, "../usr/bin/claude"), // Termux relative path
    ];

    for (const path of commonPaths) {
      if (existsSync(path)) {
        return path;
      }
    }
  }

  // 4. Check global PATH using command -v (portable) / where (Windows)
  // Note: "command -v" is a shell builtin, more portable than "which" (works on Termux without extra packages)
  const lines = await shellLookup(isWindows ? "where claude" : "command -v claude", signal, true);
  if (lines === null) return null;
  if (isWindows) {
    // On Windows, prefer .cmd file over shell script
    const cmdPath = lines.find((line) => line.endsWith(".cmd"));
    if (cmdPath) return cmdPath;
  }
  return lines[0] ?? null;
}

/**
 * Runs `shellCommand` in a shell (`shell: true`, so the user's PATH and the shell's builtins
 * apply) and answers its first stdout line, or null when it exits non-zero, prints nothing, or
 * `signal` aborts. On Unix the shell leads its own process group, and an abort kills the whole
 * group; the answer comes only once the shell has exited, so no lookup outlives its caller.
 * A signal already aborted starts nothing.
 */
export function shellLookup(shellCommand: string, signal?: AbortSignal): Promise<string | null>;
export function shellLookup(
  shellCommand: string,
  signal: AbortSignal | undefined,
  allLines: true
): Promise<string[] | null>;
export function shellLookup(
  shellCommand: string,
  signal?: AbortSignal,
  allLines?: true
): Promise<string | string[] | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const isWindows = process.platform === "win32";
  return new Promise((settle) => {
    let proc: ChildProcess;
    try {
      proc = spawn(shellCommand, [], {
        stdio: ["ignore", "pipe", "ignore"],
        shell: true,
        detached: !isWindows,
      });
    } catch {
      settle(null);
      return;
    }
    let output = "";
    let aborted = false;
    proc.stdout?.on("data", (data) => {
      output += data.toString();
    });
    const onAbort = () => {
      aborted = true;
      try {
        if (!isWindows && proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL");
        else proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = (code: number | null) => {
      signal?.removeEventListener("abort", onAbort);
      const lines = output.trim() ? output.trim().split(/\r?\n/) : [];
      if (aborted || code !== 0 || lines.length === 0) return settle(null);
      settle(allLines ? lines : (lines[0] as string));
    };
    proc.on("error", () => done(null));
    proc.on("close", done);
  });
}

/**
 * Check if Claude Code CLI is installed
 */
export async function checkClaudeInstalled(): Promise<boolean> {
  const binary = await findClaudeBinary();
  return binary !== null;
}
