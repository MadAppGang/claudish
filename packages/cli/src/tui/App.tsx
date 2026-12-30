/** @jsxImportSource @opentui/react */
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// Drops op-source's memoized per-glob resolutions + resolved values after a
// 1Password add/edit, so an edited item is re-discovered without a restart.
// The credential authority memoizes each provider's resolved key, so any
// mutation made from this tab must drop that memo — otherwise a key the user
// just deleted keeps being served for the rest of the session, and a key they
// just set is not seen until relaunch.
import { type KeySource, credentials } from "../auth/credentials/authority.js";
// macOS Keychain — the default store for keys typed into this tab on macOS.
// `hydrateKeychainIntoEnv` is what makes a keychain-only key visible to the SYNC
// readiness classifier: it write-throughs into process.env exactly as the
// credential authority does, so no new CredentialSource member is needed.
import {
  hasKeychainSource,
  hydrateKeychainIntoEnv,
  isKeychainHydratedVar,
  recordKeychainHydratedVar,
} from "../auth/credentials/keychain-source.js";
import { invalidateOpResolutionCache } from "../auth/credentials/op-source.js";
import { fillFromVault } from "../auth/credentials/vault-filled-vars.js";
import { realValueFor } from "../env-placeholder.js";
import { log } from "../logger.js";
import {
  disableLocalProvider,
  enableLocalProvider,
  isLocalProviderEnabled,
  loadConfig,
  loadLocalConfig,
  removeApiKey,
  removeEndpoint,
  saveConfig,
  saveLocalConfig,
  setApiKey,
  setEndpoint,
  setKeychainEnabled,
} from "../profile-config.js";
import { ensureEndpointsRegistered } from "../providers/endpoint-registration.js";
import {
  deleteKeychainSecret,
  isKeychainSupported,
  listKeychainVars,
  writeKeychainSecret,
} from "../providers/keychain.js";
import {
  type LocalLiveness,
  localBaseUrl,
  pingLocalProvider,
  pingLocalProviders,
} from "../providers/local-liveness.js";
import {
  prepareMuseLoginForTuiAction,
  refreshMuseCredentialStatus,
} from "../providers/meta-muse/muse-credentials.js";
// 1Password CONFIG persistence (sync, no SDK). Reads/writes the global +
// project config files for the account / imports / environments fields.
import {
  addOnepasswordEnvironment,
  addOnepasswordImport,
  clearOnepasswordAccount,
  listOnepasswordEnvironments,
  listOnepasswordImports,
  readOnepasswordAccount,
  readOnepasswordAccountForScope,
  removeOnepasswordEnvironment,
  removeOnepasswordImport,
  saveOnepasswordAccount,
} from "../providers/onepassword-config.js";
// 1Password SDK engine (async; the WASM is dynamically imported INSIDE these
// functions only when auth + a secret are actually needed). Importing the
// module here is cheap — no SDK is touched at import time.
import {
  type AccountInfo,
  type DiscoveredField,
  clearOpSkip,
  detectSdkAuth,
  discoverItemFields,
  discoverItemFieldsById,
  envNameFromOpRef,
  filterGlobFields,
  isGlobImport,
  isOpHydratedVar,
  listItems,
  listVaults,
  maskSecret,
  parseGlobImport,
  readEnvironment,
  resolveDesktopAccount,
  resolveGlobImport,
  resolveSdkAuth,
  resolveSecrets,
  withSdkRetry,
} from "../providers/onepassword.js";
import type { SdkAuth } from "../providers/onepassword.js";
import {
  describeProbeCatalogFailure,
  discoverProbeModelFromEndpoint,
  ensureProbeModelsCached,
  forceRefreshProbeModels,
  getProbeModel,
} from "../providers/probe-catalog.js";
import { describeProbeState } from "../providers/probe-live.js";
import { INTERACTIVE_PROBE_TIMEOUT_MS, probeProviderRoute } from "../providers/probe-runner.js";
import { getProviderByName, readAtUseKeyEnvVars } from "../providers/provider-definitions.js";
import { invalidateProbeDiscovery } from "../providers/transport/probe-discovery.js";
import { clearBuffer, getBufferStats } from "../stats-buffer.js";
// Real package version (auto-generated at build), not the stale hardcoded
// constant that used to live in constants.ts.
import { VERSION as PKG_VERSION } from "../version.js";
import { Footer } from "./components/Footer.js";
import { OnepasswordContent, type OpExpansion } from "./components/OnepasswordContent.js";
import { OnepasswordDetail } from "./components/OnepasswordDetail.js";
import { OnepasswordModal } from "./components/OnepasswordModal.js";
import { PrivacyContent } from "./components/PrivacyContent.js";
import { PrivacyDetail } from "./components/PrivacyDetail.js";
import { ProfileDetail } from "./components/ProfileDetail.js";
import { ProfilesContent } from "./components/ProfilesContent.js";
import { ProviderDetail } from "./components/ProviderDetail.js";
import { ProvidersContent } from "./components/ProvidersContent.js";
import { RoutingContent } from "./components/RoutingContent.js";
import { RoutingDetail } from "./components/RoutingDetail.js";
import { TabBar } from "./components/TabBar.js";
import {
  type KeychainCopyOutcome,
  configKeySavedStatus,
  configSaveFailure,
  invalidateAfterKeychainCopy,
  outrankedKeyNote,
} from "./config-save.js";
import { DETAIL_H, FOOTER_H, HEADER_H, TABS_H, getChainProviders } from "./constants.js";
import { useProfileWizard } from "./hooks/useProfileWizard.js";
import { useRouteProbe } from "./hooks/useRouteProbe.js";
import {
  buildFieldOptions,
  fuzzyFilterByTitle,
  fuzzyMatch,
  isOpModalMode,
} from "./onepassword-fields.js";
import {
  ensureProbeProxy,
  invalidateProbeProxyHandlers,
  isProbeProxyReady,
} from "./probe-proxy.js";
import {
  accountKeyAction,
  confirmsAccountRemoval,
  moveProviderCursor,
  providerListRows,
  readProviderAccounts,
  refreshProviderUsage,
  selectedAccountOf,
} from "./provider-accounts.js";
import {
  type AuthSource,
  type ProviderDef,
  type ProviderLoginAction,
  getProviderDefs,
  loginCommandText,
  maskKey,
  providerAccountLoginAction,
  providerAuthCapabilities,
  providerAuthSource,
  providerCredentialNote,
  providerHasAccountList,
  providerIsReady,
  providerIsReadyForDisplay,
  providerLoginAction,
  providerSetLabel,
  readAtUseVaultSource,
} from "./providers.js";
import { A, C } from "./theme.js";
import type {
  MergedRule,
  Mode,
  OpEntry,
  OpKind,
  OpScope,
  OpTestResultsMap,
  RoutingScope,
  Tab,
  TestResultsMap,
} from "./types.js";

interface AppProps {
  /**
   * Called from the Providers tab `l` handler. The wrapper in
   * tui/index.tsx records the requested action, then after the renderer
   * is destroyed it spawns the login command as a child process and
   * re-enters startConfigTui when the child exits. App.tsx just signals
   * intent; lifecycle is the wrapper's responsibility.
   */
  requestLogin?: (action: ProviderLoginAction) => void;
}

export function nextStatusAfterProbeReady(current: string | null): string | null {
  return current === "Starting probe proxy…" ? null : current;
}

/**
 * Resolve a batch of 1Password entries into an `{ENV_VAR: secret}` map.
 *
 * Module-level rather than a closure inside App: it needs no React state, and
 * keeping the resolution rules in one named function is what stops the copy
 * handler from drifting away from `testOpEntry`, which resolves the same three
 * entry kinds the same three ways.
 *
 * Every call goes through `withSdkRetry`, which serializes SDK access — two
 * concurrent ops on a shared client corrupt the WASM↔desktop-app bridge (the
 * `-4` IPC failure).
 */
async function resolveOpEntrySecrets(
  entries: OpEntry[],
  auth: SdkAuth
): Promise<Record<string, string>> {
  const secrets: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.kind === "environment") {
      Object.assign(
        secrets,
        await withSdkRetry(() => readEnvironment(entry.value, { auth }), "tui:copy-keychain")
      );
    } else if (entry.kind === "glob" || isGlobImport(entry.value)) {
      // resolveGlobImport returns the {envVar: value} map directly.
      Object.assign(
        secrets,
        await withSdkRetry(() => resolveGlobImport(entry.value, { auth }), "tui:copy-keychain")
      );
    } else {
      const r = await withSdkRetry(
        () => resolveSecrets({ T: entry.value }, { auth }),
        "tui:copy-keychain"
      );
      const name = envNameFromOpRef(entry.value);
      if (name && r.T) secrets[name] = r.T;
    }
  }
  return secrets;
}

/**
 * Write a resolved secret map into the keychain.
 *
 * One unstorable value (control characters) or a denied ACL must NOT abort the
 * batch — a user copying twelve keys should not lose eleven because the third
 * had a problem. Failures are collected by NAME; the underlying `security`
 * stderr is deliberately dropped rather than surfaced, because text derived
 * from a failed secret operation is not something to splice into a status line.
 */
function writeSecretsToKeychain(
  secrets: Record<string, string>,
  alreadyStored: ReadonlySet<string>
): KeychainCopyOutcome {
  const outcome: KeychainCopyOutcome = { created: 0, replaced: 0, skipped: [], written: [] };
  for (const [name, value] of Object.entries(secrets)) {
    if (!value) continue;
    try {
      writeKeychainSecret(name, value);
      outcome.written.push(name);
      if (alreadyStored.has(name)) outcome.replaced++;
      else outcome.created++;
    } catch {
      outcome.skipped.push(name);
    }
  }
  return outcome;
}

/** Human-readable summary of a copy. Names variables, never values. */
function describeCopyOutcome({ created, replaced, skipped }: KeychainCopyOutcome): string {
  if (created + replaced === 0) {
    return `Nothing copied to the Keychain${
      skipped.length > 0 ? ` — ${skipped.length} could not be stored` : ""
    }.`;
  }
  const parts = [`${created} new`];
  if (replaced > 0) parts.push(`${replaced} replaced`);
  if (skipped.length > 0) parts.push(`${skipped.length} skipped (${skipped.join(", ")})`);
  return `Copied to macOS Keychain: ${parts.join(" · ")}.`;
}

export function App({ requestLogin }: AppProps = {}) {
  const renderer = useRenderer();
  const { width, height } = useTerminalDimensions();

  const [config, setConfig] = useState(() => loadConfig());
  const [bufStats, setBufStats] = useState(() => getBufferStats());
  const [providerIndex, setProviderIndex] = useState(0);
  /** The account row under the cursor on the Providers tab; null on a provider row. */
  const [accountIndex, setAccountIndex] = useState<number | null>(null);
  /** An account removal waiting for its y/N answer (the next key on the Providers tab). */
  const [pendingAccountRemoval, setPendingAccountRemoval] = useState<ProviderLoginAction | null>(
    null
  );
  const [activeTab, setActiveTab] = useState<Tab>("providers");
  /** Bumped when a background usage read lands, so the account rows are read again. */
  const [accountsVersion, setAccountsVersion] = useState(0);
  const usageReadRunning = useRef(false);
  // `providerIndex` is shared with the Routing tab, which moves it without
  // knowing about account rows; leave any account row, and drop an unanswered
  // removal question, when the tab changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on tab change only
  useEffect(() => {
    setAccountIndex(null);
    setPendingAccountRemoval(null);
  }, [activeTab]);
  const [mode, setMode] = useState<Mode>("browse");
  const [inputValue, setInputValue] = useState("");
  /**
   * Env vars currently stored in the macOS Keychain.
   *
   * Held in STATE rather than read per render: `listKeychainVars()` spawns
   * `security` (~28ms) behind a 3-second memo, so calling it from a render path
   * would fork a subprocess every few seconds for the life of the TUI. It is
   * refreshed exactly where it can change — at mount, and after this tab writes
   * or deletes a key.
   */
  const [keychainVars, setKeychainVars] = useState<Set<string>>(new Set());
  const keychainSupported = useMemo(() => isKeychainSupported(), []);
  /**
   * The provider an OPEN key/endpoint input belongs to, captured the moment the
   * input opened.
   *
   * Selection is otherwise held as a numeric index into `displayProviders`,
   * and that list RE-SORTS whenever readiness changes — "configured first" is
   * part of the sort key. The keychain hydration effect finishes a few hundred
   * milliseconds after mount and can flip several providers to ready at once,
   * so a user who starts typing immediately can have the rows move underneath
   * them while the input is open. Reading `selectedProvider` at submit time
   * would then write the secret they typed for provider A into provider B's
   * variable — and a later probe would send that credential to B's endpoint.
   *
   * Pinning the identity (not the index) makes the destination immune to any
   * re-sort, which is also what the input box's title already promises.
   */
  const inputTargetRef = useRef<ProviderDef | null>(null);
  const [routingPattern, setRoutingPattern] = useState("");
  const [chainSelected, setChainSelected] = useState<Set<string>>(new Set());
  const [chainOrder, setChainOrder] = useState<string[]>([]);
  const [chainCursor, setChainCursor] = useState(0);
  // Routing scope wizard state. `routingScope` carries the user's `g`/`p`
  // choice from `pick_routing_scope` into `add_routing_chain`'s save logic.
  // `routingScopeReturnsToEdit=true` when entering the chain builder via
  // `e` (edit existing rule), so the picker is skipped and the rule's own
  // scope is used (edit-in-place semantics, matching Profiles wizard).
  const [routingScope, setRoutingScope] = useState<RoutingScope>("global");
  // Cursor for the scope picker menu. 0 = global, 1 = project. Mirrors the
  // chain-selector navigation pattern (↑↓ + Enter) instead of g/p shortcuts.
  const [routingScopeCursor, setRoutingScopeCursor] = useState<0 | 1>(0);
  const [routingScopeReturnsToEdit, setRoutingScopeReturnsToEdit] = useState(false);
  // When `e` is pressed on an existing user/project rule, these track WHICH
  // rule we're editing. If the user picks a DIFFERENT scope in the picker,
  // the save path also deletes the old rule (effectively a move). For new
  // rules (a) and overrides of defaults (e on default), both are null.
  const [editingExistingScope, setEditingExistingScope] = useState<RoutingScope | null>(null);
  const [editingExistingPattern, setEditingExistingPattern] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<TestResultsMap>({});
  // Liveness of local servers (ollama/lmstudio/vllm/mlx), keyed by catalogName.
  // Populated by a periodic background ping so the Providers tab can show
  // "running" vs "down" — config-enabled is NOT the same as actually-running.
  const [localLiveness, setLocalLiveness] = useState<Record<string, LocalLiveness>>({});
  const [animTick, setAnimTick] = useState(0);
  const anyTesting = useMemo(
    () => Object.values(testResults).some((r) => r?.status === "testing"),
    [testResults]
  );

  useEffect(() => {
    if (!anyTesting) return;
    const id = setInterval(() => setAnimTick((tick) => (tick + 1) % 1_000_000), 90);
    return () => clearInterval(id);
  }, [anyTesting]);

  // Background liveness ping for local servers. Only runs while the Providers
  // tab is visible. Pings every local provider's health endpoint (short
  // timeout) on entry and every 10s, so the list reflects what's ACTUALLY
  // running — a started Ollama lights up even if not yet config-enabled, and an
  // enabled-but-stopped LM Studio shows "down" instead of a misleading green.
  useEffect(() => {
    if (activeTab !== "providers") return;
    let cancelled = false;
    const localNames = getProviderDefs()
      .filter((p) => p.isLocal)
      .map((p) => p.catalogName);
    if (localNames.length === 0) return;
    const sweep = async () => {
      const map = await pingLocalProviders(localNames);
      if (!cancelled) setLocalLiveness(map);
    };
    void sweep();
    const id = setInterval(() => void sweep(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [activeTab]);

  // Profile tab state — only the cursor is owned by App. The rest of the
  // profile-edit wizard state lives in useProfileWizard.
  const [profileIndex, setProfileIndex] = useState(0);

  // ── 1Password tab state ─────────────────────────────────────────────────────
  // opIndex      — cursor into the merged entries list.
  // opScopeCursor/KindCursor/AccountCursor — <select> cursors for the pickers.
  // opAccounts   — accounts surfaced when resolveSdkAuth needs a picker.
  // opTestResults — per-entry test results, keyed `${scope}:${kind}:${value}`.
  // opPendingKind/Scope/Value — the in-flight add-wizard's selections, carried
  //   across the kind→input→scope steps until the add action runs.
  // opTick       — bumped after a write so the opEntries memo re-derives even
  //   though the foundation helpers read files directly (config object identity
  //   alone doesn't capture op:// fields, which we read via the scope helpers).
  // opBusy       — true while an async add-validate / test is running; gates the
  //   keyboard branch (Esc still works) so concurrent ops can't interleave.
  const [opIndex, setOpIndex] = useState(0);
  const [opScopeCursor, setOpScopeCursor] = useState<0 | 1>(0);
  const [opKindCursor, setOpKindCursor] = useState(0);
  const [opAccountCursor, setOpAccountCursor] = useState(0);
  const [opAccounts, setOpAccounts] = useState<AccountInfo[]>([]);
  // The account the add-wizard is browsing. Set by acquireOpAuth, written onto
  // the entry by runOpAdd. A ref (not state) on purpose: it must be readable
  // synchronously inside runOpAdd without waiting for a re-render.
  const opActiveAccount = useRef<string | undefined>(undefined);
  const [opTestResults, setOpTestResults] = useState<OpTestResultsMap>({});
  const [opPendingKind, setOpPendingKind] = useState<OpKind>("ref");
  const [opPendingValue, setOpPendingValue] = useState("");
  // Scope chosen in step 1; carried through the wizard until the add action runs.
  const [opPendingScope, setOpPendingScope] = useState<OpScope>("global");
  const [opTick, setOpTick] = useState(0);
  const [opBusy, setOpBusy] = useState(false);
  // ── op:// browse-don't-type pickers (vault → item → field) ───────────────────
  // The lists are loaded async (listVaults / listItems / discoverItemFields) and
  // the cursors track each <select>. opPickedVault/opPickedItem hold the chosen
  // TITLES (used to build the literal op:// path and as breadcrumb context).
  // opEnvPreview holds the previewed Environment variable NAMES (null = no
  // preview yet) for the two-Enter env flow.
  const [opVaults, setOpVaults] = useState<{ id: string; title: string }[]>([]);
  const [opItems, setOpItems] = useState<{ id: string; title: string }[]>([]);
  const [opFields, setOpFields] = useState<DiscoveredField[]>([]);
  const [opVaultCursor, setOpVaultCursor] = useState(0);
  const [opItemCursor, setOpItemCursor] = useState(0);
  const [opFieldCursor, setOpFieldCursor] = useState(0);
  const [opPickedVault, setOpPickedVault] = useState<string | null>(null);
  const [opPickedVaultId, setOpPickedVaultId] = useState<string | null>(null);
  const [opPickedItem, setOpPickedItem] = useState<string | null>(null);
  // Cache of discovered fields per `${vaultId}:${itemId}` so re-entering an item
  // is INSTANT (no SDK round-trip). The SDK item-fetch is the slow part (desktop
  // IPC + decrypt), so caching is the biggest perceived-speed win.
  const opFieldsCache = useRef<Map<string, DiscoveredField[]>>(new Map());
  const [opEnvPreview, setOpEnvPreview] = useState<string[] | null>(null);
  // Inline fuzzy filter for the vault/item/field/account list pickers. The user
  // types to narrow a long list; ↑↓/Enter operate on the FILTERED set. Cleared
  // whenever a picker is (re)entered. One shared string — only one picker is
  // visible at a time.
  const [opFilter, setOpFilter] = useState("");
  // Per-set (glob) expansion cache: glob op:// value → its resolved key NAMES
  // (no values) / loading / error. Populated lazily by an effect so the main
  // list can show each set's keys as nested sub-rows. Keyed by the glob value so
  // it survives re-renders and isn't re-fetched.
  const [opExpansions, setOpExpansions] = useState<Record<string, OpExpansion>>({});
  // Deferred-promise resolver for the in-TUI account picker. resolveSdkAuth's
  // onNeedsPicker flips mode to pick_op_account, stashes accounts, and returns
  // a promise whose resolve is stored here; the pick_op_account key handler
  // calls it with the chosen url (or undefined on Esc).
  const opPickerResolver = useRef<((url: string | undefined) => void) | null>(null);

  const quit = useCallback(() => renderer.destroy(), [renderer]);

  // Sort: configured/ready providers first (env/cfg key, OAuth, public-key, or a
  // RUNNING local server), then unconfigured. Original order preserved within
  // each group. Liveness is included so a running-but-not-enabled local (e.g. a
  // freshly-started Ollama) sorts above the "not configured" divider, matching
  // its "running" status.
  const displayProviders = useMemo(() => {
    // Snapshot ONCE per computation. `getProviderDefs()` builds fresh objects
    // on every call, so the tie-break below must index into the same array it
    // is sorting — calling it again inside the comparator would make every
    // `indexOf` return -1 and collapse the catalog order the sort exists to
    // preserve.
    const providerDefs = getProviderDefs();
    return [...providerDefs].sort((a, b) => {
      const aReady = providerIsReadyForDisplay(a, config, localLiveness);
      const bReady = providerIsReadyForDisplay(b, config, localLiveness);
      if (aReady === bReady) return providerDefs.indexOf(a) - providerDefs.indexOf(b);
      return aReady ? -1 : 1;
    });
  }, [config, localLiveness]);

  const selectedProvider = displayProviders[providerIndex]!;
  // Account lists with 2+ accounts, shown as one nested level under their
  // provider. Read from configuration and state.json only (no token material),
  // and re-read whenever the provider list is rebuilt.
  // biome-ignore lint/correctness/useExhaustiveDependencies: accountsVersion re-reads after a usage read
  const providerAccounts = useMemo(
    () => readProviderAccounts(displayProviders),
    [displayProviders, accountsVersion]
  );

  /**
   * Read every account's usage from the vendor's read-only usage endpoint, off
   * the render path, then re-read the rows. One read at a time; costs no quota.
   */
  const startUsageRead = useCallback((announce: boolean) => {
    if (usageReadRunning.current) return;
    usageReadRunning.current = true;
    if (announce) setStatusMsg("Reading account usage…");
    setTimeout(() => {
      void refreshProviderUsage(getProviderDefs())
        .then((count) => {
          if (announce)
            setStatusMsg(count > 0 ? "Account usage read." : "No account usage to read.");
        })
        .finally(() => {
          usageReadRunning.current = false;
          setAccountsVersion((v) => v + 1);
        });
    }, 0);
  }, []);

  // The Providers tab reads account usage once each time it opens.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on tab change only
  useEffect(() => {
    if (activeTab === "providers") startUsageRead(false);
  }, [activeTab]);
  const providerRows = useMemo(
    () => providerListRows(displayProviders, providerAccounts),
    [displayProviders, providerAccounts]
  );
  const selectedAccount = selectedAccountOf(selectedProvider, accountIndex, providerAccounts);

  /**
   * Run a login or account command as a child process: tell the wrapper
   * (tui/index.tsx) which one, then destroy the renderer. The wrapper spawns it
   * with a clean terminal (OAuth callback server, inquirer prompts), and starts
   * a fresh TUI when it exits, which re-reads the account lists.
   */
  const launchAction = (action: ProviderLoginAction): void => {
    const command = loginCommandText(action);
    if (!requestLogin) {
      // Fallback: the wrapper did not provide the bridge. Name the command.
      setStatusMsg(`Run: ${command}`);
      return;
    }
    setStatusMsg(`Launching: ${command}…`);
    // Defer destroy so React commits the status message first.
    setTimeout(() => {
      requestLogin(action);
      renderer.destroy();
    }, 50);
  };
  const selectedProviderDef = getProviderByName(selectedProvider.catalogName);
  const selectedProviderIsLocal = !!(selectedProvider.isLocal || selectedProviderDef?.isLocal);
  const selectedLocalEnabled =
    selectedProviderIsLocal && isLocalProviderEnabled(selectedProvider.catalogName, config);
  const refreshConfig = useCallback(() => {
    // Re-evaluate the bundled endpoint catalog on EVERY config refresh, not
    // just at mount. `ensureEndpointsRegistered` latches once per process,
    // which is right for startup and wrong here: importing a 1Password key on
    // the 1Password tab hydrates `process.env`, drops handler caches and calls
    // this function precisely so providers light up WITHOUT a relaunch. A
    // latched registration would never re-ask, so a just-imported GROQ_API_KEY
    // would leave its vendor invisible until restart — reintroducing the
    // before/after-hydration window this path exists to close.
    //
    // Cheap by construction (env + one cached config read + an in-binary
    // array), and additive: an endpoint that has since been disabled stays
    // registered for the life of the process.
    ensureEndpointsRegistered({ force: true });
    setConfig(loadConfig());
    setBufStats(getBufferStats());
    // Bump the 1Password derivation tick too: the op:// fields are read from
    // disk by the scope-aware helpers (not carried on the loadConfig object),
    // so the opEntries memo needs an explicit signal to re-run after a save.
    setOpTick((t) => t + 1);
  }, []);

  /**
   * Re-read which variables the keychain holds. Cheap-ish (one ~28ms spawn),
   * so it is called only at mount and after a write/delete from this tab.
   */
  const refreshKeychainVars = useCallback(() => {
    // Gated on the BACKEND, not merely on the platform. `listKeychainVars()`
    // spawns `security`, and gating on `keychainSupported` alone made every
    // macOS user pay that spawn at TUI mount — including everyone who has never
    // opted into the keychain at all. `hasKeychainSource()` is the same sync
    // sniff the credential authority uses, so "never opted in" costs zero
    // keychain I/O here exactly as it does everywhere else.
    if (!hasKeychainSource()) {
      setKeychainVars(new Set());
      return;
    }
    try {
      setKeychainVars(new Set(listKeychainVars()));
    } catch {
      // Enumeration failing (locked keychain) must never break the TUI; an
      // empty set simply renders as "nothing stored here".
      setKeychainVars(new Set());
    }
    // No deps: `hasKeychainSource()` reads the platform and config at CALL time,
    // so this callback is stable and never goes stale.
  }, []);

  /**
   * Hydrate keychain values into process.env once, at mount.
   *
   * WHY IT IS NEEDED: `describeSourceSync` — which decides the readiness dot,
   * the "configured first" sort and the not-configured divider — cannot await,
   * so a keychain-only provider would render as unconfigured despite working
   * perfectly at request time. Hydrating up front is the same mechanism that
   * makes 1Password keys visible to those same sync rules: once the value is in
   * process.env, the existing classifier reports "env", which by then it is.
   *
   * Reads run in PARALLEL inside `hydrateKeychainIntoEnv`, so ten stored keys
   * cost roughly one read's wall clock rather than ten. Gap-fill only — a
   * variable already in the environment is never overwritten, because env
   * outranks the keychain in the resolution order.
   */
  useEffect(() => {
    if (!keychainSupported) return;
    let cancelled = false;
    void (async () => {
      let hydrated = 0;
      try {
        hydrated = await hydrateKeychainIntoEnv();
      } catch {
        // Non-fatal by design: a keychain that cannot be read leaves providers
        // looking unconfigured, which is exactly what they are from here.
      }
      if (cancelled) return;
      refreshKeychainVars();
      // Only re-derive the whole config when something actually landed in
      // process.env — an unnecessary refresh re-runs endpoint registration.
      if (hydrated > 0) refreshConfig();
    })();
    return () => {
      cancelled = true;
    };
  }, [keychainSupported, refreshKeychainVars, refreshConfig]);

  // The Muse Code row reads one cached status (`museCredentialStatus`): two
  // file checks plus the Keychain PRESENCE memo. Fill that memo once at mount
  // (attributes only; no item data is read) and re-derive the rows, so a
  // Keychain-only Muse login does not render as unconfigured.
  useEffect(() => {
    let cancelled = false;
    void refreshMuseCredentialStatus()
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) refreshConfig();
      });
    return () => {
      cancelled = true;
    };
  }, [refreshConfig]);

  // Drop the cached test badge for one provider (keyed by TUI name, as
  // runProbeTest stores it). Call on any credential change — save/remove key or
  // URL, OAuth login — so a stale FAIL / "ready Xms" doesn't outlive the
  // credential that produced it.
  const clearTestResult = useCallback((provName: string) => {
    setTestResults((prev) => {
      if (!(provName in prev)) return prev;
      const next = { ...prev };
      delete next[provName];
      return next;
    });
  }, []);

  // Route probe wizard — owns probeMode/probeModel/probeResults/probeSummary
  // internally. The keyboard handler delegates to verb methods (startInput,
  // submit, etc.). It reads the rules and the default provider through
  // explainRoute, from disk, as a request would.
  const probe = useRouteProbe();
  const { probeMode, probeModel, probeResults, probeSummary } = probe;

  // Profile editor wizard — owns editProfileName/Value, profileScope,
  // suggestions/suggestionIndex, providerPickerIndex, and the
  // (intentionally hook-internal) providerPickerReturnMode. The keyboard
  // handler dispatches verb methods; the hook flips parent `mode` for its
  // visible sub-states.
  const wizard = useProfileWizard({ mode, setMode, refreshConfig, setStatusMsg });
  const { editProfileValue, profileScope, suggestions, suggestionIndex, providerPickerIndex } =
    wizard;

  // A placeholder (claudish's own, an unexpanded `${VAR}`) is not a key.
  const hasCfgKey = !!realValueFor(
    selectedProvider.apiKeyEnvVar,
    config.apiKeys?.[selectedProvider.apiKeyEnvVar]
  );
  const hasEnvKey = !!realValueFor(
    selectedProvider.apiKeyEnvVar,
    process.env[selectedProvider.apiKeyEnvVar]
  );
  /**
   * Does the SELECTED provider have a credential of any kind?
   *
   * Delegated to `providerIsReadyForDisplay` — the SAME oracle the list sorts by
   * — rather than re-derived here. The hand-rolled expression this replaces was
   * `hasCfgKey || hasEnvKey || selectedLocalEnabled || selectedPublicKey`, which
   * omitted OAuth entirely: every OAuth provider (Antigravity, Devin, OpenAI
   * Codex, Grok Build) rendered `Status: not configured` in the detail pane while
   * the row one line above said `ready` and its own test returned valid.
   *
   * That is precisely the duplicate-oracle pattern `auth/credentials/source.ts`
   * was created to end, reintroduced one surface over. Syncing two expressions
   * would fix today's symptom and leave the next divergence waiting; deleting one
   * of them cannot drift. `...ForDisplay` is the variant that also counts a local
   * server that is RUNNING but not configured, which the list already honours.
   */
  /**
   * Every variable name this provider could have stored in the keychain —
   * primary AND aliases.
   *
   * The authority resolves a provider from any of its accepted spellings, and
   * `claudish keychain import` stores aliases too, so checking only the primary
   * name made an alias-stored key invisible here: the row read "not configured"
   * while requests authenticated fine, and `x` could not delete the item that
   * was actually in use.
   */
  const providerKeychainVars = useMemo(
    () =>
      [selectedProvider.apiKeyEnvVar, ...(selectedProvider.aliases ?? [])].filter(
        (n): n is string => !!n && keychainVars.has(n)
      ),
    [selectedProvider, keychainVars]
  );
  const hasKcKey = providerKeychainVars.length > 0;
  const selectedAuthSource: AuthSource = providerAuthSource(selectedProvider, config);
  const hasKey = providerIsReadyForDisplay(selectedProvider, config, localLiveness);
  // True when the env-var value was hydrated from 1Password at startup (not a
  // genuine shell env var) — so the detail pane shows "From: 1Password", not "env".
  const isOpKey = hasEnvKey && isOpHydratedVar(selectedProvider.apiKeyEnvVar);
  // Same idea for the keychain. Checked separately (and rendered ahead of the
  // 1Password tag) because the keychain is resolved FIRST, so when both stores
  // could supply a variable, the keychain is the one that did.
  const isKcKey = hasEnvKey && isKeychainHydratedVar(selectedProvider.apiKeyEnvVar);
  // A read-at-use key in no environment variable and no config.json entry is
  // read from a vault when a request signs: name that vault, and the masked
  // value once the authority has resolved it. Presence only, never the key.
  const vaultKeySource =
    hasKey && !hasEnvKey && !hasCfgKey ? readAtUseVaultSource(selectedProvider) : undefined;
  const vaultKeyMask = vaultKeySource
    ? credentials.describeOrigin(selectedProvider.catalogName)?.masked
    : undefined;
  // A key saved in this tab signs ahead of every other store until the next
  // invalidation, so the Key row shows its mask rather than the shell's key and
  // the From row names the store it was saved to as the one in use.
  const selectedOrigin = credentials.describeOrigin(selectedProvider.catalogName);
  const replacementKeyMask = selectedOrigin?.replaced ? selectedOrigin.masked : undefined;
  const replacementKeySource = selectedOrigin?.replaced ? selectedOrigin.source : undefined;
  const cfgKeyMask = maskKey(config.apiKeys?.[selectedProvider.apiKeyEnvVar]);
  const envKeyMask = maskKey(process.env[selectedProvider.apiKeyEnvVar]);
  const activeEndpointEnvVar = selectedProvider.endpointEnvVar;
  const activeEndpointFromConfig = activeEndpointEnvVar
    ? config.endpoints?.[activeEndpointEnvVar]
    : undefined;
  const activeEndpointFromEnv = selectedProvider.endpointEnvVars
    ?.map((envVar) => process.env[envVar])
    .find((value): value is string => !!value);
  const activeEndpoint =
    activeEndpointFromConfig || activeEndpointFromEnv || selectedProvider.defaultEndpoint || "";

  const telemetryEnabled =
    process.env.CLAUDISH_TELEMETRY !== "0" &&
    process.env.CLAUDISH_TELEMETRY !== "false" &&
    config.telemetry?.enabled === true;

  const statsDisabledByEnv =
    process.env.CLAUDISH_STATS === "0" || process.env.CLAUDISH_STATS === "false";
  const statsEnabled = !statsDisabledByEnv && config.stats?.enabled === true;

  // The USER's routing rules — global config + project-local config — rendered
  // as a flat list with NO shadowing. If a pattern exists at both layers (e.g.
  // a global rule AND a project rule for `gpt-*`), BOTH rows are visible and
  // the user can edit/delete each independently.
  //
  // There is no third "built-in defaults" layer to show. The shipped table of
  // built-in rules was deleted when routing began gathering candidates from the
  // cloud models catalog, so there is nothing these rules could override; a
  // model with no user rule is routed from the catalog, which is per-model data
  // this table cannot enumerate.
  //
  // The runtime routing engine (loadRoutingRules + matchRoutingRule) still
  // applies precedence (project beats global), but the TUI shows the data as it
  // exists on disk, not the runtime resolution.
  //
  // A `*` rule is a row like any other, so it can be seen, edited and deleted.
  // The header above says what it does: it decides every model no other rule
  // matches, so the catalog and the fallback hop are unused.
  //
  // Sort order: global, then project. `loadLocalConfig()` is called inside the
  // memo so a `refreshConfig()` after a project save triggers re-derivation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately tuned to control re-derivation
  const mergedRules: MergedRule[] = useMemo(() => {
    const out: MergedRule[] = [];
    const localCfg = loadLocalConfig();

    for (const [pat, chain] of Object.entries(config.routing ?? {})) {
      out.push({ kind: "global", pattern: pat, chain });
    }
    if (localCfg?.routing) {
      for (const [pat, chain] of Object.entries(localCfg.routing)) {
        out.push({ kind: "project", pattern: pat, chain });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.routing, JSON.stringify(loadLocalConfig()?.routing ?? {})]);

  // Active routing profile, shown in the header as `profile: [name]`.
  const profileName = config.defaultProfile || "default";

  // ── 1Password derived state ─────────────────────────────────────────────────
  // Merged entries list, grouped by kind, project-then-global within each kind
  // so the most-specific scope reads first. The op:// fields are read straight
  // from disk via the scope-aware helpers, so the memo depends on `opTick`
  // (bumped by refreshConfig after every save) rather than the config object.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately tuned to control re-derivation
  const opEntries: OpEntry[] = useMemo(() => {
    const out: OpEntry[] = [];
    const scopes: OpScope[] = ["project", "global"];

    // Refs + globs (onepassword[]).
    for (const scope of scopes) {
      for (const v of listOnepasswordImports(scope)) {
        const kind: OpKind = isGlobImport(v) ? "glob" : "ref";
        out.push({
          kind,
          value: v,
          scope,
          envName: kind === "ref" ? (envNameFromOpRef(v) ?? undefined) : undefined,
        });
      }
    }
    // Environments (onepasswordEnvironments[]).
    for (const scope of scopes) {
      for (const id of listOnepasswordEnvironments(scope)) {
        out.push({ kind: "environment", value: id, scope });
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opTick]);

  // Lazily resolve each SET (glob) entry's key NAMES (no values) so the main
  // list can show them as nested sub-rows. Best-effort + cached per glob value:
  // marks "loading" then resolves to "ready"/"error". Only runs on the
  // onepassword tab, and only for globs not already cached. Never blocks the UI.
  // biome-ignore lint/correctness/useExhaustiveDependencies: opExpansions read for cache-check only, intentionally not a dep
  useEffect(() => {
    if (activeTab !== "onepassword") return;
    const globs = opEntries.filter((e) => e.kind === "glob");
    for (const g of globs) {
      if (opExpansions[g.value]) continue; // already loading/ready/error
      setOpExpansions((prev) => ({ ...prev, [g.value]: { status: "loading" } }));
      void (async () => {
        try {
          const auth = await acquireOpAuth();
          const parsed = parseGlobImport(g.value);
          // withSdkRetry: a transient desktop-IPC failure (errno -4) rebuilds the
          // client + retries once instead of surfacing a one-off error.
          const fields = await withSdkRetry(
            () => discoverItemFields(parsed.vault, parsed.item, { auth }),
            "tui:glob-expand"
          );
          const keys = filterGlobFields(fields, parsed)
            .filter((m) => m.valid)
            .map((m) => ({ name: m.envName, tail: m.field.valueTail }));
          setOpExpansions((prev) => ({ ...prev, [g.value]: { status: "ready", keys } }));
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          setOpExpansions((prev) => ({ ...prev, [g.value]: { status: "error", message } }));
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, opEntries]);

  // Account display by source. env/token first (read-only, can't be edited
  // here), then the two config scopes shown independently.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately tuned to control re-derivation
  const opAccountDisplay = useMemo(() => {
    const envAuth = detectSdkAuth();
    let env: string | undefined;
    if (envAuth) {
      env = envAuth.kind === "token" ? "OP_SERVICE_ACCOUNT_TOKEN" : envAuth.accountName;
    }
    return {
      global: readOnepasswordAccountForScope("global"),
      project: readOnepasswordAccountForScope("project"),
      env,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opTick]);

  // True when op auth is available from env/token OR a configured account.
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately tuned to control re-derivation
  const opAuthConfigured = useMemo(
    () => !!detectSdkAuth() || !!readOnepasswordAccount(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [opTick]
  );

  // The selected op entry (clamped) for the Detail panel's browse view.
  const selectedOpEntry =
    opEntries.length > 0 ? opEntries[Math.min(opIndex, opEntries.length - 1)] : undefined;

  // ── Fuzzy-filtered picker lists ──────────────────────────────────────────────
  // The vault/item/field/account list pickers narrow by `opFilter` as the user
  // types. The keyboard handler AND the modal both read these so ↑↓/Enter and the
  // rendered list agree. Cursors are clamped against the filtered length below.
  const opVaultsFiltered = useMemo(
    () => fuzzyFilterByTitle(opVaults, opFilter),
    [opVaults, opFilter]
  );
  const opItemsFiltered = useMemo(() => fuzzyFilterByTitle(opItems, opFilter), [opItems, opFilter]);
  const opAccountsFiltered = useMemo(
    () =>
      opFilter.trim() === ""
        ? opAccounts
        : opAccounts.filter((a) => fuzzyMatch(opFilter, `${a.url} ${a.email}`)),
    [opAccounts, opFilter]
  );
  // Field options are built (glob + section + concrete) then filtered by name.
  const opFieldOptionsAll = useMemo(
    () => buildFieldOptions(opPickedVault ?? "", opPickedItem ?? "", opFields),
    [opPickedVault, opPickedItem, opFields]
  );
  const opFieldOptionsFiltered = useMemo(
    () =>
      opFilter.trim() === ""
        ? opFieldOptionsAll
        : opFieldOptionsAll.filter((o) => fuzzyMatch(opFilter, o.name)),
    [opFieldOptionsAll, opFilter]
  );
  // Keep the field cursor on a SELECTABLE row: the grouped list has header rows
  // (selectable:false) the cursor must never rest on. Whenever the filtered list
  // changes (load or filter edit), snap the cursor to the nearest selectable row
  // at/after the current index, else the first selectable, else 0.
  useEffect(() => {
    if (mode !== "pick_op_field") return;
    const opts = opFieldOptionsFiltered;
    if (opts.length === 0) return;
    const cur = opts[opFieldCursor];
    if (cur?.selectable) return; // already valid
    let idx = opts.findIndex((o, i) => i >= opFieldCursor && o.selectable);
    if (idx < 0) idx = opts.findIndex((o) => o.selectable);
    setOpFieldCursor(idx < 0 ? 0 : idx);
  }, [opFieldOptionsFiltered, opFieldCursor, mode]);

  /**
   * Resolve SDK auth for a 1Password operation, surfacing the multi-account
   * picker IN the TUI when needed. Returns the resolved auth, or throws (the
   * caller catches and shows err.message). The picker hook flips mode to
   * pick_op_account, stashes the accounts, and awaits a deferred promise that
   * the pick_op_account key handler resolves with the chosen url.
   */
  const acquireOpAuth = useCallback(async () => {
    // Every explicit 1Password action in this TUI funnels through here, so this
    // is where an earlier "s — skip 1Password" retracts itself. The skip is
    // scoped to "this run", which for a one-shot CLI ends in minutes but for the
    // config TUI is the whole session — without this, one skip during "Test All"
    // silently disabled op://-backed keys until the user quit and relaunched.
    // No-op unless claudish itself latched the skip (a user-exported
    // CLAUDISH_DISABLE_OP is left alone).
    clearOpSkip();
    const auth = await resolveSdkAuth({
      interactive: true,
      configAccount: readOnepasswordAccount(),
      onNeedsPicker: (accounts) =>
        new Promise<string | undefined>((resolve) => {
          setOpAccounts(accounts);
          setOpAccountCursor(0);
          opPickerResolver.current = (url) => {
            // Persist the chosen account globally so the next run reuses it
            // without re-prompting (resolveSdkAuth itself doesn't write).
            if (url?.trim()) {
              try {
                saveOnepasswordAccount(url.trim(), "global");
              } catch (err) {
                // The account still serves this run; only the reuse is lost.
                setStatusMsg(configSaveFailure(err));
              }
            }
            opPickerResolver.current = null;
            resolve(url);
          };
          setMode("pick_op_account");
        }),
    });
    // Remember which account this wizard is browsing, so the entry it creates
    // can record it. The wizard ALREADY had to resolve an account to call
    // listVaults — discarding it into a global was the whole reason a config
    // could not express two accounts, and the reason a fresh machine got an
    // account prompt for a question the wizard had just answered internally.
    opActiveAccount.current = auth.kind === "desktop" ? auth.accountName : undefined;
    return auth;
  }, []);

  /**
   * Test a single 1Password entry (read-only). Mirrors the add-validate flow
   * but never persists. Writes status/note/error into opTestResults keyed by
   * `${scope}:${kind}:${value}`.
   */
  const testOpEntry = useCallback(
    async (entry: OpEntry): Promise<void> => {
      const key = `${entry.scope}:${entry.kind}:${entry.value}`;
      setOpBusy(true);
      setOpTestResults((prev) => ({ ...prev, [key]: { status: "testing" } }));
      setStatusMsg("1Password: testing…");
      try {
        const auth = await acquireOpAuth();
        let note = "";
        if (entry.kind === "account") {
          // Auth resolution already proved the account works.
          note = "account ok";
        } else if (entry.kind === "environment") {
          const vars = await withSdkRetry(
            () => readEnvironment(entry.value, { auth }),
            "tui:test-entry"
          );
          note = `${Object.keys(vars).length} vars`;
        } else if (entry.kind === "glob" || isGlobImport(entry.value)) {
          const g = parseGlobImport(entry.value);
          const fields = await withSdkRetry(
            () => discoverItemFields(g.vault, g.item, { auth }),
            "tui:test-entry"
          );
          const matches = filterGlobFields(fields, g).filter((m) => m.valid);
          note = `${matches.length} fields`;
        } else {
          const r = await withSdkRetry(
            () => resolveSecrets({ T: entry.value }, { auth }),
            "tui:test-entry"
          );
          note = maskSecret(r.T);
        }
        setOpTestResults((prev) => ({
          ...prev,
          [key]: { status: "valid", note },
        }));
        setStatusMsg(`1Password test ok → ${note}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setOpTestResults((prev) => ({
          ...prev,
          [key]: { status: "failed", error: msg },
        }));
        setStatusMsg(msg);
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth]
  );

  /**
   * Copy 1Password entries into the macOS Keychain — the TUI counterpart of
   * `claudish keychain import --from 1password`.
   *
   * WHY IT LIVES HERE: this tab is where the user can already SEE what they
   * have stored, so it is where "put these in the Keychain" belongs. Copying
   * moves the credential off a desktop-app handshake that can be denied (and
   * whose denials trip a 15-second machine-wide suppression) onto a local store
   * that resolves in ~17ms and never prompts once its ACL is established.
   *
   * OVERWRITES WITHOUT A CONFIRM DIALOG, deliberately. 1Password still holds
   * every value, so a replaced Keychain item is a REFRESH rather than a loss —
   * and this tab's `x` already removes an entry with no confirmation, so gating
   * a non-destructive refresh would be the inconsistent choice. What the user
   * gets instead is an exact report of new vs replaced vs skipped.
   *
   * Resolution mirrors `testOpEntry`, `withSdkRetry` included — that wrapper
   * serializes every SDK call (the `-4` IPC fix), so a copy cannot interleave
   * with a test or an add and corrupt the WASM bridge.
   */
  const copyOpToKeychain = useCallback(
    async (entries: OpEntry[], label: string): Promise<void> => {
      if (!keychainSupported) {
        setStatusMsg("macOS Keychain is only available on macOS.");
        return;
      }
      const copyable = entries.filter((e) => e.kind !== "account");
      if (copyable.length === 0) {
        setStatusMsg("Nothing to copy — the account entry holds no secret.");
        return;
      }

      setOpBusy(true);
      setStatusMsg(`Resolving ${label} from 1Password…`);
      try {
        const auth = await acquireOpAuth();
        // Resolve EVERYTHING before writing anything. A partial resolve that had
        // already written half the keys would leave the Keychain in a state
        // neither the user nor the status line could describe.
        const secrets = await resolveOpEntrySecrets(copyable, auth);
        const outcome = writeSecretsToKeychain(secrets, new Set(keychainVars));

        if (outcome.created + outcome.replaced > 0) {
          setKeychainEnabled(true);
          refreshKeychainVars();
          // Every provider whose key just changed has a stale authority memo,
          // and the endpoint list may now include vendors that were gated out
          // for lack of a local credential.
          invalidateAfterKeychainCopy(outcome);
          invalidateProbeProxyHandlers();
          refreshConfig();
        }

        setStatusMsg(describeCopyOutcome(outcome));
      } catch (err: unknown) {
        setStatusMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth, keychainSupported, keychainVars, refreshKeychainVars, refreshConfig]
  );

  /**
   * Reset every add-wizard scratch field. Called whenever the wizard returns to
   * browse (commit, cancel, or error) so a later `a` starts clean.
   */
  const resetOpWizard = useCallback(() => {
    setInputValue("");
    setOpPendingValue("");
    setOpPendingKind("ref");
    setOpKindCursor(0);
    setOpScopeCursor(0);
    setOpVaults([]);
    setOpItems([]);
    setOpFields([]);
    setOpVaultCursor(0);
    setOpItemCursor(0);
    setOpFieldCursor(0);
    setOpPickedVault(null);
    setOpPickedVaultId(null);
    setOpPickedItem(null);
    setOpEnvPreview(null);
    setOpFilter("");
  }, []);

  /**
   * The ADD action. Runs after the user commits the final wizard step, with the
   * kind/value/scope known.
   *
   * PERSIST-FIRST: the value is written to config IMMEDIATELY (the refs/globs
   * the user picked from a real, SDK-discovered list are valid by construction —
   * a second SDK round-trip here would be a needless extra failure point that
   * could silently lose the save). A best-effort "test" then runs as a NON-FATAL
   * confirmation: success → a masked/count note; failure → a warning that the
   * entry was saved but the live check couldn't confirm it (the import still
   * persists; startup resolution will surface a genuinely-bad ref). The account
   * write needs no test (auth resolution already proved the account).
   */
  const runOpAdd = useCallback(
    async (kind: OpKind, value: string, scope: OpScope): Promise<void> => {
      setOpBusy(true);
      try {
        // 1) PERSIST FIRST (synchronous, can't fail on a flaky SDK).
        if (kind === "account") {
          saveOnepasswordAccount(value, scope);
        } else if (kind === "environment") {
          addOnepasswordEnvironment(value, scope, undefined, opActiveAccount.current);
        } else {
          addOnepasswordImport(value, scope, undefined, opActiveAccount.current);
        }
        refreshConfig();

        // 2) Reflect the save in the UI right away.
        const isGlob = kind === "glob" || isGlobImport(value);
        const kindWord =
          kind === "account"
            ? "account"
            : kind === "environment"
              ? "environment"
              : isGlob
                ? "glob"
                : "ref";
        setStatusMsg(`1Password ${kindWord} saved (${scope}). Confirming…`);
        setMode("browse");
        resetOpWizard();

        // 3) RESOLVE + HYDRATE process.env so the new keys take effect in THIS
        //    running session immediately — the Providers tab reads process.env,
        //    so without this the keys only appear after a restart. Gap-fill:
        //    never overwrite an env var that's already set (env wins, as at
        //    startup). Also a non-fatal confirmation — a flaky SDK can't undo the
        //    already-persisted entry. (account needs no resolve — auth already ran.)
        if (kind === "account") {
          setStatusMsg(`1Password account saved (${scope}).`);
          return;
        }
        try {
          const auth = await acquireOpAuth();
          let hydrated = 0;
          // A read-at-use key (ANTHROPIC_API_KEY) is left out: the credential
          // authority reads it from 1Password when a request signs, and in
          // process.env it would reach every child Claude Code.
          const readAtUse = readAtUseKeyEnvVars();
          const apply = (vars: Record<string, string>): void => {
            for (const [name, val] of Object.entries(vars)) {
              if (readAtUse.has(name)) continue;
              if (!process.env[name]) {
                fillFromVault(name, val);
                hydrated++;
              }
            }
          };
          if (kind === "environment") {
            const vars = await withSdkRetry(
              () => readEnvironment(value, { auth }),
              "tui:confirm-add"
            );
            apply(vars);
            setStatusMsg(
              `1Password environment saved (${scope}) → ${Object.keys(vars).length} vars, ${hydrated} applied.`
            );
          } else if (isGlob) {
            // resolveGlobImport returns the {envVar: value} map directly — use it
            // to BOTH confirm and hydrate (one resolution, not a separate test).
            const resolved = await withSdkRetry(
              () => resolveGlobImport(value, { auth }),
              "tui:confirm-add"
            );
            apply(resolved);
            const names = Object.keys(resolved).slice(0, 3).join(", ");
            const n = Object.keys(resolved).length;
            setStatusMsg(
              n > 0
                ? `1Password set saved (${scope}) → ${n} key${n === 1 ? "" : "s"} applied (${names})`
                : `1Password set saved (${scope}) — but it matched no importable fields right now.`
            );
          } else {
            const r = await withSdkRetry(
              () => resolveSecrets({ T: value }, { auth }),
              "tui:confirm-add"
            );
            const name = envNameFromOpRef(value);
            if (name) apply({ [name]: r.T });
            setStatusMsg(
              `1Password key saved (${scope}) → ${name ?? "?"} = ${maskSecret(r.T)}${hydrated ? " (applied)" : ""}`
            );
          }
          // Drop ALL cached probe handlers so the next probe rebuilds transports
          // from the newly-hydrated env, then refresh config-derived state so the
          // Providers tab re-evaluates readiness immediately. Also drop op-source's
          // memoized glob resolutions + resolved values — the config (and possibly
          // the 1Password item itself) just changed, so the next credential resolve
          // must re-discover instead of serving a stale full-glob result.
          invalidateOpResolutionCache();
          invalidateProbeProxyHandlers();
          refreshConfig();
        } catch (testErr: unknown) {
          // The entry IS saved; the live resolve just couldn't run. Surface a
          // warning (and log the detail to stderr) without rolling back.
          const msg = testErr instanceof Error ? testErr.message : String(testErr);
          // `log()`, NOT `console.error`: this runs while the config TUI's renderer owns
          // the screen, and anything written there leaves cells OpenTUI cannot
          // invalidate — ghost characters that survive every redraw, with no exception
          // and nothing on stderr to explain them. The user already gets the message in
          // the status strip below; the detail belongs in the debug log.
          // (Found by `picker/no-terminal-writes.test.ts`, which exists for this class.)
          log(`[claudish] 1Password add: saved but live resolve failed: ${msg}`);
          setStatusMsg(`1Password ${kindWord} saved (${scope}) — live resolve failed: ${msg}`);
        }
      } catch (err: unknown) {
        // A genuine PERSIST failure (config write) — the rare real error.
        const msg = err instanceof Error ? err.message : String(err);
        // Same reason as above: the renderer owns the terminal until it is destroyed.
        log(`[claudish] 1Password add failed to persist: ${msg}`);
        setStatusMsg(`1Password add failed: ${msg}`);
        setMode("browse");
        resetOpWizard();
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth, refreshConfig, resetOpWizard]
  );

  /**
   * Load the vault list and open the vault picker. Kicked off when the user
   * commits the "API key from an item" kind. Sets opBusy during the load so the
   * modal shows "Loading…" while the (empty) list fills.
   */
  const loadOpVaults = useCallback(async (): Promise<void> => {
    setOpBusy(true);
    setOpVaults([]);
    setOpVaultCursor(0);
    setOpFilter("");
    setStatusMsg("1Password: loading vaults…");
    setMode("pick_op_vault");
    try {
      const auth = await acquireOpAuth();
      const vaults = await withSdkRetry(() => listVaults({ auth }), "tui:list-vaults");
      setOpVaults(vaults);
      setStatusMsg(`1Password: ${vaults.length} vault${vaults.length === 1 ? "" : "s"}.`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMsg(msg);
      setMode("browse");
    } finally {
      setOpBusy(false);
    }
  }, [acquireOpAuth]);

  /**
   * Load the items of the chosen vault and open the item picker. Called when the
   * user commits a vault in pick_op_vault.
   */
  const loadOpItems = useCallback(
    async (vaultId: string, vaultTitle: string): Promise<void> => {
      setOpBusy(true);
      setOpItems([]);
      setOpItemCursor(0);
      setOpFilter("");
      setOpPickedVault(vaultTitle);
      setOpPickedVaultId(vaultId);
      setStatusMsg("1Password: loading items…");
      setMode("pick_op_item");
      try {
        const auth = await acquireOpAuth();
        const items = await withSdkRetry(() => listItems(vaultId, { auth }), "tui:list-items");
        setOpItems(items);
        setStatusMsg(`1Password: ${items.length} item${items.length === 1 ? "" : "s"}.`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatusMsg(msg);
        setMode("browse");
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth]
  );

  /**
   * Load the fields of the chosen item and open the field picker. Uses the IDs
   * the pickers already have (`discoverItemFieldsById` → ONE SDK call, not three)
   * and a per-item cache so re-entering is instant. Falls back gracefully if a
   * cache hit is available (no spinner at all).
   */
  const loadOpFields = useCallback(
    async (
      vaultId: string,
      vaultTitle: string,
      itemId: string,
      itemTitle: string
    ): Promise<void> => {
      setOpPickedItem(itemTitle);
      setOpFieldCursor(0);
      setOpFilter("");
      setMode("pick_op_field");

      // Cache hit → instant, no SDK call, no spinner.
      const cacheKey = `${vaultId}:${itemId}`;
      const cached = opFieldsCache.current.get(cacheKey);
      if (cached) {
        setOpFields(cached);
        setStatusMsg(
          `1Password: ${cached.length} field${cached.length === 1 ? "" : "s"} (cached).`
        );
        return;
      }

      setOpBusy(true);
      setOpFields([]);
      setStatusMsg(`1Password: loading fields for '${itemTitle}'…`);
      try {
        const auth = await acquireOpAuth();
        const fields = await withSdkRetry(
          () => discoverItemFieldsById(vaultId, itemId, vaultTitle, itemTitle, { auth }),
          "tui:load-fields"
        );
        opFieldsCache.current.set(cacheKey, fields);
        setOpFields(fields);
        setStatusMsg(`1Password: ${fields.length} field${fields.length === 1 ? "" : "s"}.`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatusMsg(msg);
        setMode("browse");
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth]
  );

  /**
   * Preview a 1Password Environment's variable NAMES (no values) — the first
   * Enter of the two-Enter env flow. Reads the Environment by ID and stashes the
   * key names in opEnvPreview; the modal renders them. A second Enter (handled in
   * the keyboard branch) persists via runOpAdd.
   */
  const previewOpEnvironment = useCallback(
    async (id: string): Promise<void> => {
      setOpBusy(true);
      setStatusMsg("1Password: reading environment…");
      try {
        const auth = await acquireOpAuth();
        const vars = await withSdkRetry(
          () => readEnvironment(id, { auth }),
          "tui:preview-environment"
        );
        const names = Object.keys(vars);
        setOpEnvPreview(names);
        setStatusMsg(
          `1Password environment → ${names.length} var${names.length === 1 ? "" : "s"}. Enter to save.`
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setOpEnvPreview(null);
        setStatusMsg(msg);
      } finally {
        setOpBusy(false);
      }
    },
    [acquireOpAuth]
  );

  /**
   * Run a single provider's connectivity test via the shared probe proxy.
   *
   * Flips testResults[prov.name] to "testing", lazily ensures the proxy is
   * running, then sends a 1-token probe through the same stack
   * `claudish --probe` uses. The proxy resolves credentials uniformly across
   * env / config / OAuth — so this is a true "will it work?" answer for any
   * auth method.
   *
   * Returns silently after writing the final TestResult, so callers can fire
   * a batch of these in parallel without awaiting.
   */
  const runProbeTest = useCallback(async (prov: ProviderDef): Promise<void> => {
    const provName = prov.name;

    setTestResults((prev) => ({ ...prev, [provName]: { status: "testing" } }));

    // Local providers: ping the server first (short timeout). If it's not
    // running, fast-fail with a clear "not running" message instead of letting
    // endpoint discovery + probe eat the full 15s timeout (the LM-Studio
    // "operation timed out" footgun).
    if (prov.isLocal) {
      const live = await pingLocalProvider(prov.catalogName);
      if (live === "down") {
        const base = localBaseUrl(prov.catalogName);
        // "not running" is NOT a failure — the server is simply off. Show it
        // neutral (unavailable), not red FAIL.
        setTestResults((prev) => ({
          ...prev,
          [provName]: {
            status: "unavailable",
            error: `not running${base ? ` (${base} unreachable)` : ""}`,
          },
        }));
        return;
      }
    }

    // A failed probe-catalog fetch is NOT fatal. The catalog only supplies the
    // FIRST model to try: the probe below is a live request, so the last cached
    // pick (whatever its age) cannot produce a false pass, and endpoint
    // discovery covers a provider with no pick at all. This once returned a
    // failure here instead, and when /probeModels moved to catalog contract v3
    // (a 426 to this build) every provider went red without being contacted.
    const catalogOutcome = await ensureProbeModelsCached();
    const catalogProblem =
      catalogOutcome.kind === "ok" ? undefined : describeProbeCatalogFailure(catalogOutcome);

    const startMs = Date.now();
    try {
      // Muse Code: the user's own action, so its login is resolved HERE,
      // in-process, before any proxy request — the one TUI path allowed to read
      // the Muse Code CLI's Keychain item (the access dialog, if any, belongs to
      // this keypress). The probe proxy runs in this process and finds the key
      // in memory; the request path itself never prompts.
      if (prov.catalogName === "meta-muse-code") await prepareMuseLoginForTuiAction();
      const proxyUrl = await ensureProbeProxy();
      setStatusMsg(nextStatusAfterProbeReady);
      const catalogModel = getProbeModel(prov.catalogName);
      // Models that already failed this round — passed to discovery so we
      // get the NEXT candidate, not the same one again.
      const tried = new Set<string>();
      const MAX_ATTEMPTS = 3;
      let lastResult: import("../providers/probe-live.js").ProbeResult | null = null;
      let lastDiscoveryReason: string | undefined;
      // Self-heal: the cloud catalog's pick is what the (possibly stale) cache
      // returned. If it 404s, the catalog may have been corrected server-side
      // while our cache is still "fresh" by its generatedAt clock — force ONE
      // TTL-bypassing re-fetch and try the fresh pick before falling to
      // endpoint discovery. Guarded so we refresh at most once per probe.
      let catalogPick: string | null = catalogModel;
      let catalogRefreshed = false;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        let testModel: string | null = null;
        // The cloud catalog's pick wins while it has an untried candidate (the
        // initial pick, or a fresh one after a forced refresh). Otherwise walk
        // the endpoint's own list via discovery.
        if (catalogPick && !tried.has(catalogPick)) {
          testModel = catalogPick;
        } else {
          const discovery = await discoverProbeModelFromEndpoint(proxyUrl, prov.catalogName, tried);
          testModel = discovery.model;
          lastDiscoveryReason = discovery.reason;
        }
        if (!testModel) break;

        tried.add(testModel);
        const result = await probeProviderRoute(
          proxyUrl,
          {
            provider: prov.catalogName,
            modelSpec: testModel,
            // Let the shared probe path and proxy resolve credentials (env,
            // cfg, OAuth). The live request is the source of truth.
            hasCredentials: true,
          },
          INTERACTIVE_PROBE_TIMEOUT_MS
        );
        lastResult = result;

        if (result.state === "live" || result.state === "rate-limited") break;

        // On a model-not-found for the CATALOG pick, force-refresh the catalog
        // once and adopt a fresh, untried pick for the next attempt (self-heal
        // after a server-side fix). If the refresh yields nothing new, the loop
        // falls through to endpoint discovery as before.
        if (result.state === "model-not-found" && testModel === catalogPick && !catalogRefreshed) {
          catalogRefreshed = true;
          const refresh = await forceRefreshProbeModels();
          if (refresh.kind === "ok") {
            const fresh = getProbeModel(prov.catalogName);
            catalogPick = fresh && !tried.has(fresh) ? fresh : null;
          } else {
            catalogPick = null;
          }
          continue;
        }

        // Retry on per-model failures (the next candidate might work).
        // Don't retry on transport-level failures (auth/network/timeout) —
        // those won't get better by changing model.
        const retryable = result.state === "model-not-found" || result.state === "error";
        if (!retryable) break;
      }

      const ms = Date.now() - startMs;
      if (!lastResult) {
        // Discovery never produced even one model. For a LOCAL server this is
        // usually "only embedding / non-chat models pulled" — the server is up
        // and claudish is fine, there's just nothing chat-able to probe, so it's
        // unavailable (neutral), not a FAIL. For a remote provider, an empty
        // model list is a genuine problem → failed.
        setTestResults((prev) => ({
          ...prev,
          [provName]: {
            status: prov.isLocal ? "unavailable" : "failed",
            // Name the catalog problem too when there was one: with no pick
            // AND no discovery, both sources failed, and the discovery reason
            // alone would hide the one the user can act on.
            error: [
              lastDiscoveryReason
                ? `no probe model: ${lastDiscoveryReason}`
                : "no probe model available",
              catalogProblem,
            ]
              .filter((part): part is string => Boolean(part))
              // Both parts can be full sentences ("The operation timed out."),
              // so drop a trailing period rather than print ".;" between them.
              .map((part) => part.replace(/\.$/, ""))
              .join(" · "),
            ms,
          },
        }));
        return;
      }
      const result = lastResult;
      if (result.state === "live") {
        setTestResults((prev) => ({ ...prev, [provName]: { status: "valid", ms } }));
      } else if (result.state === "rate-limited") {
        // 429 proves auth+endpoint+model are all reachable — the only thing
        // wrong is the user's current request rate. Treat as healthy, just
        // annotate so the user knows why latency is high right now.
        setTestResults((prev) => ({
          ...prev,
          [provName]: { status: "valid", ms, note: "throttled" },
        }));
      } else {
        const baseError = describeProbeState(result);
        const error = tried.size > 1 ? `${baseError} (tried ${tried.size} models)` : baseError;
        setTestResults((prev) => ({
          ...prev,
          // `errorMessage` is carried alongside the rendered `error` rather than
          // re-derived from it: the detail panel needs the upstream's own words
          // without the state/status/latency prefix, and splitting a formatted
          // string back apart would break on any provider whose message
          // contains the same separator.
          [provName]: { status: "failed", error, providerMessage: result.errorMessage, ms },
        }));
      }
    } catch (err: unknown) {
      const ms = Date.now() - startMs;
      const msg = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({
        ...prev,
        [provName]: { status: "failed", error: `proxy: ${msg}`, ms },
      }));
    }
  }, []);

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") return quit();

    // Probe input mode — handled independently of main mode (non-blocking).
    // Delegates to useRouteProbe verb methods. Note: probe.submit() kicks off
    // an async test loop that does NOT abort on cancel — see the hook comment.
    if (probeMode === "input") {
      if (key.name === "return" || key.name === "enter") {
        probe.submit();
      } else if (key.name === "escape") {
        probe.cancel();
      } else if (key.name === "backspace" || key.name === "delete") {
        probe.backspace();
      } else if (key.raw && key.raw.length === 1 && !key.ctrl && !key.meta) {
        probe.typeChar(key.raw);
      }
      return;
    }

    // Probe running/done — handle keys before normal routing handlers
    if (probeMode === "running" && activeTab === "routing") {
      if (key.name === "escape") {
        probe.cancel();
      }
      // Block all other keys while running
      return;
    }

    if (probeMode === "done" && activeTab === "routing") {
      if (key.name === "q") {
        return quit();
      }
      if (key.name === "escape" || key.name === "p") {
        // Return to normal routing view
        probe.cancel();
      } else if (key.name === "return" || key.name === "enter") {
        // Start a new probe
        probe.enterFromDone();
      }
      return;
    }

    // Input modes
    if (mode === "input_key" || mode === "input_endpoint") {
      if (key.name === "return" || key.name === "enter") {
        const val = inputValue.trim();
        if (!val) {
          setStatusMsg("Aborted (empty).");
          setMode("browse");
          return;
        }
        // The provider this input was opened FOR, not whatever row happens to
        // be selected now — the list can re-sort under an open input. See
        // inputTargetRef.
        const target = inputTargetRef.current ?? selectedProvider;
        if (mode === "input_key") {
          if (!target.apiKeyEnvVar) {
            setStatusMsg(`${target.displayName} has no apiKeyEnvVar — cannot save key.`);
          } else {
            const envVar = target.apiKeyEnvVar;
            // On macOS the key goes into the KEYCHAIN, not config.json. A key
            // typed here used to land in plaintext in ~/.claudish/config.json;
            // the keychain is encrypted at rest and gated by the login session,
            // and it is the store this tab now advertises. config.json stays the
            // fallback everywhere the keychain does not exist.
            let saved = false;
            // The store that took the key, for the authority's replacement.
            let savedTo: KeySource = "config";
            // Why the Keychain write failed, when the key falls back to config.json.
            let keychainFailure: string | undefined;
            if (keychainSupported) {
              try {
                writeKeychainSecret(envVar, val);
                savedTo = "macOS Keychain";
                // Asked before the write-through below changes process.env.
                const note = outrankedKeyNote(
                  envVar,
                  credentials.sourcesOutranking(target.catalogName, val, savedTo)
                );
                // A successful write is the only thing that turns the backend
                // on — enabling first would leave it on after a failed write,
                // pointing at a store with nothing in it.
                setKeychainEnabled(true);
                // A read-at-use key stays in the Keychain: the authority reads
                // it when a request signs, and readiness sees it by presence.
                if (!target.vaultKeyReadAtUse) {
                  // Make it active for the rest of this session. Overwriting a
                  // shell-exported value here is intended: the user just typed a
                  // replacement, and this only affects THIS process — their shell
                  // is untouched.
                  fillFromVault(envVar, val);
                  // Record the ORIGIN, or `x` will not know this env value came
                  // from the keychain and will leave the deleted secret live in
                  // process.env — still inherited by children, still
                  // authenticating — until the process exits.
                  recordKeychainHydratedVar(envVar);
                }
                refreshKeychainVars();
                setStatusMsg(
                  `Key saved to macOS Keychain for ${target.displayName} (${envVar}).${note}`
                );
                saved = true;
              } catch (err) {
                // Fall through to config.json rather than losing the key the
                // user just typed. The reason is surfaced, not swallowed.
                keychainFailure = err instanceof Error ? err.message : String(err);
              }
            }
            if (!saved) {
              const note = outrankedKeyNote(
                envVar,
                credentials.sourcesOutranking(target.catalogName, val, "config")
              );
              try {
                setApiKey(envVar, val);
              } catch (err) {
                // The input stays open with the typed key; Enter retries.
                setStatusMsg(configSaveFailure(err));
                return;
              }
              // config.json is read by the authority itself; a read-at-use key
              // is not copied into process.env.
              if (!target.vaultKeyReadAtUse) process.env[envVar] = val;
              setStatusMsg(configKeySavedStatus(target.displayName, envVar, note, keychainFailure));
            }
            // Whichever store took it, the authority's memo for this provider is
            // now stale. The replacement drops it and makes the saved key sign
            // in this process at once, ahead of an older shell export or
            // config.json entry, without writing it into process.env.
            credentials.replaceKey(target.catalogName, val, savedTo);
            invalidateProbeProxyHandlers(target.catalogName);
            clearTestResult(target.name);
          }
        } else {
          if (!target.endpointEnvVar) {
            setStatusMsg(`${target.displayName} has no endpointEnvVar — cannot save URL.`);
          } else {
            try {
              setEndpoint(target.endpointEnvVar, val);
            } catch (err) {
              setStatusMsg(configSaveFailure(err));
              return;
            }
            process.env[target.endpointEnvVar] = val;
            setStatusMsg(`URL saved for ${target.displayName} (${target.endpointEnvVar}=${val}).`);
          }
        }
        // Drop stale caches so the next probe picks up the new URL/key.
        // Without this the probe-proxy keeps using a pre-built transport
        // pointing at the old endpoint, and discovery returns the cached
        // model lookup keyed by the old URL.
        invalidateProbeProxyHandlers(target.catalogName);
        invalidateProbeDiscovery(target.catalogName);
        // Clear the stale test badge: a previous FAIL/valid result reflects the
        // OLD credential, not the one just saved. Leaving it would show a red
        // FAIL even after the user pastes a working key (testResults is separate
        // state that refreshConfig doesn't touch).
        clearTestResult(target.name);
        refreshConfig();
        setInputValue("");
        setMode("browse");
      } else if (key.name === "escape") {
        setInputValue("");
        setMode("browse");
      }
      return;
    }

    if (mode === "add_routing_pattern") {
      if (key.name === "return" || key.name === "enter") {
        if (routingPattern.trim()) {
          setChainSelected(new Set());
          setChainCursor(0);
          setChainOrder([]);
          // For NEW rules (a from browse) advance to scope picker. For
          // overrides invoked from `e` on a default, the picker is also
          // needed (the user is creating a fresh user rule). The flag
          // routingScopeReturnsToEdit=true is set ONLY on `e` of an
          // existing user rule (global or project) — those already know
          // their scope and skip the picker entirely.
          if (routingScopeReturnsToEdit) {
            setMode("add_routing_chain");
          } else {
            setRoutingScopeCursor(0);
            setMode("pick_routing_scope");
          }
        }
      } else if (key.name === "escape") {
        setRoutingPattern("");
        setMode("browse");
      } else if (key.name === "backspace" || key.name === "delete") {
        setRoutingPattern((p) => p.slice(0, -1));
      } else if (key.raw && key.raw.length === 1 && !key.ctrl && !key.meta) {
        setRoutingPattern((p) => p + key.raw);
      }
      return;
    }

    // Routing scope picker — menu-style navigation (↑↓ + Enter), matching the
    // chain selector and Providers tab. Letter shortcuts (g/p) still work as
    // silent accelerators for users who learned the prior version, but the
    // primary interaction is the menu and the footer advertises that.
    if (mode === "pick_routing_scope") {
      if (key.name === "up" || key.name === "k") {
        setRoutingScopeCursor((i) => (i === 0 ? 0 : 0));
      } else if (key.name === "down" || key.name === "j") {
        setRoutingScopeCursor((i) => (i === 0 ? 1 : 1));
      } else if (key.name === "return" || key.name === "enter") {
        setRoutingScope(routingScopeCursor === 0 ? "global" : "project");
        setMode("add_routing_chain");
      } else if (key.raw === "g" || key.raw === "G") {
        // Silent accelerator — picks AND commits in one keystroke.
        setRoutingScope("global");
        setMode("add_routing_chain");
      } else if (key.raw === "p" || key.raw === "P") {
        setRoutingScope("project");
        setMode("add_routing_chain");
      } else if (key.name === "escape") {
        setRoutingPattern("");
        setChainSelected(new Set());
        setChainOrder([]);
        setRoutingScopeCursor(0);
        setRoutingScopeReturnsToEdit(false);
        setEditingExistingScope(null);
        setEditingExistingPattern(null);
        setMode("browse");
      }
      return;
    }

    if (mode === "add_routing_chain") {
      if (key.name === "up" || key.name === "k") {
        setChainCursor((i) => Math.max(0, i - 1));
      } else if (key.name === "down" || key.name === "j") {
        setChainCursor((i) => Math.min(getChainProviders().length - 1, i + 1));
      } else if (key.name === "space" || key.raw === " ") {
        // Toggle: add to end or remove
        const prov = getChainProviders()[chainCursor];
        if (prov.isLocal && !providerIsReady(prov, config)) {
          setStatusMsg(`${prov.displayName} is disabled. Enable it in Providers first.`);
          return;
        }
        const provName = prov.name;
        setChainSelected((prev) => {
          const next = new Set(prev);
          if (next.has(provName)) {
            next.delete(provName);
            setChainOrder((o) => o.filter((p) => p !== provName));
          } else {
            next.add(provName);
            setChainOrder((o) => [...o, provName]);
          }
          return next;
        });
      } else if (key.raw && key.raw >= "1" && key.raw <= "9") {
        // Number key: move current provider to that position in chain
        const prov = getChainProviders()[chainCursor];
        if (prov.isLocal && !providerIsReady(prov, config)) {
          setStatusMsg(`${prov.displayName} is disabled. Enable it in Providers first.`);
          return;
        }
        const provName = prov.name;
        const targetPos = Number.parseInt(key.raw, 10) - 1; // 0-indexed
        setChainSelected((prev) => {
          const next = new Set(prev);
          next.add(provName);
          return next;
        });
        setChainOrder((prev) => {
          const without = prev.filter((p) => p !== provName);
          const insertAt = Math.min(targetPos, without.length);
          without.splice(insertAt, 0, provName);
          return without;
        });
      } else if (key.name === "return" || key.name === "enter") {
        const pat = routingPattern.trim();
        if (pat && chainOrder.length) {
          // Move detection: if `e` was used on an existing rule AND the user
          // picked a different scope in the picker, write to the new scope
          // and delete from the old one. Otherwise this is a plain update
          // or a fresh add — just write.
          const isMove =
            editingExistingScope !== null &&
            editingExistingScope !== routingScope &&
            editingExistingPattern === pat;

          try {
            if (routingScope === "project") {
              const local = loadLocalConfig() ?? {
                version: "1.0.0",
                defaultProfile: "",
                profiles: {},
              };
              if (!local.routing) local.routing = {};
              local.routing[pat] = chainOrder;
              saveLocalConfig(local);
            } else {
              const cfg = loadConfig();
              if (!cfg.routing) cfg.routing = {};
              cfg.routing[pat] = chainOrder;
              saveConfig(cfg);
            }
          } catch (err) {
            // Nothing was written: stay in the chain builder with the user's
            // pattern and chain, so Enter retries the same save.
            setStatusMsg(configSaveFailure(err));
            return;
          }
          if (isMove && editingExistingScope === "global") {
            try {
              const cfg = loadConfig();
              if (cfg.routing && cfg.routing[pat] !== undefined) {
                delete cfg.routing[pat];
                saveConfig(cfg);
              }
              setStatusMsg(`Rule moved global → project: ${pat}`);
            } catch (err) {
              setStatusMsg(
                `Project rule saved; the global copy remains. ${configSaveFailure(err)}`
              );
            }
          } else if (isMove && editingExistingScope === "project") {
            try {
              const local = loadLocalConfig();
              if (local?.routing && local.routing[pat] !== undefined) {
                delete local.routing[pat];
                saveLocalConfig(local);
              }
              setStatusMsg(`Rule moved project → global: ${pat}`);
            } catch (err) {
              setStatusMsg(
                `Global rule saved; the project copy remains. ${configSaveFailure(err)}`
              );
            }
          } else if (routingScope === "project") {
            setStatusMsg(`Project rule saved: ${pat} → ${chainOrder.join(", ")}`);
          } else {
            setStatusMsg(`Global rule saved: ${pat} → ${chainOrder.join(", ")}`);
          }
          refreshConfig();
        }
        setRoutingPattern("");
        setChainSelected(new Set());
        setChainOrder([]);
        setChainCursor(0);
        // Reset scope state for the next add cycle.
        setRoutingScope("global");
        setRoutingScopeReturnsToEdit(false);
        setEditingExistingScope(null);
        setEditingExistingPattern(null);
        setMode("browse");
      } else if (key.name === "escape") {
        setChainSelected(new Set());
        setChainOrder([]);
        setChainCursor(0);
        // If we entered the chain builder via `e` on an existing rule, the
        // pattern is fixed — go straight to browse. For fresh adds, fall
        // back to pattern input so the user can fix the pattern.
        if (routingScopeReturnsToEdit) {
          setRoutingPattern("");
          setRoutingScope("global");
          setRoutingScopeReturnsToEdit(false);
          setEditingExistingScope(null);
          setEditingExistingPattern(null);
          setMode("browse");
        } else {
          setMode("add_routing_pattern");
        }
      }
      return;
    }

    // Profile wizard: scope picker. The bordered modal's <select> owns
    // up/down navigation (focused, fires onChange → wizard.setScopeCursor).
    // The global handler owns only Enter (commit the highlighted row) and
    // Esc — divide responsibilities so neither double-acts on a key. This is
    // the same coexistence model as the Providers tab <input>.
    if (mode === "pick_profile_scope") {
      if (key.name === "return" || key.name === "enter") {
        wizard.pickScopeAtCursor();
      } else if (key.name === "escape") {
        wizard.cancelPickScope();
      }
      return;
    }

    // Profile wizard: new profile name input
    if (mode === "new_profile") {
      if (key.name === "return" || key.name === "enter") {
        wizard.newProfileSubmit();
      } else if (key.name === "escape") {
        wizard.newProfileEscape();
      } else if (key.name === "backspace" || key.name === "delete") {
        wizard.newProfileBackspace();
      } else if (key.raw && key.raw.length === 1 && !key.ctrl && !key.meta) {
        wizard.newProfileTypeChar(key.raw);
      }
      return;
    }

    // Profile wizard: provider prefix picker (side-trip from edit fields).
    // The bordered modal's <select> owns up/down navigation (focused, fires
    // onChange → wizard.setProviderPickerIndex). The global handler owns only
    // Enter (commit highlighted prefix) and Esc (back). The manual
    // prefixPickerUp/Down nav is dead now that the native <select> drives the
    // cursor — see useProfileWizard.
    if (mode === "pick_provider_prefix") {
      if (key.name === "return" || key.name === "enter") {
        wizard.prefixPickerSubmit();
      } else if (key.name === "escape") {
        wizard.prefixPickerCancel();
      }
      return;
    }

    // Profile wizard: edit model role fields (opus → sonnet → haiku → subagent)
    if (
      mode === "edit_profile_opus" ||
      mode === "edit_profile_sonnet" ||
      mode === "edit_profile_haiku" ||
      mode === "edit_profile_subagent"
    ) {
      if (key.name === "return" || key.name === "enter") {
        wizard.editFieldSubmit();
      } else if (key.name === "tab") {
        wizard.editFieldTab();
      } else if (key.name === "up" || key.name === "k") {
        wizard.editFieldUp();
      } else if (key.name === "down" || key.name === "j") {
        wizard.editFieldDown();
      } else if (key.name === "escape") {
        wizard.editFieldEscape();
      } else if (key.name === "backspace" || key.name === "delete") {
        wizard.editFieldBackspace();
      } else if (key.raw && key.raw.length === 1 && !key.ctrl && !key.meta) {
        wizard.editFieldTypeChar(key.raw);
      }
      return;
    }

    // ── 1Password account input (the `o` shortcut: set the DesktopAuth URL) ────
    // Separate from the add-wizard. The <input> owns character entry; we own
    // Enter (stash the typed value + advance to scope) and Esc. opPendingKind is
    // "account" here (set by the `o` handler).
    if (mode === "input_op_account") {
      if (key.name === "return" || key.name === "enter") {
        const val = inputValue.trim();
        if (!val) {
          setStatusMsg("Aborted (empty).");
          setMode("browse");
          resetOpWizard();
          return;
        }
        // Stash the typed account and ask for scope; runOpAdd persists.
        setOpPendingValue(val);
        setOpScopeCursor(0);
        setMode("pick_op_scope");
      } else if (key.name === "escape") {
        setMode("browse");
        resetOpWizard();
      }
      return;
    }

    // ── 1Password Environment input (two-Enter NAME preview) ───────────────────
    // SDK can't enumerate Environments, so the ID is typed. First Enter previews
    // the variable NAMES (no values); second Enter persists via runOpAdd. The
    // <input> owns character entry; if the user edits the ID after a preview, the
    // preview is invalidated so the next Enter re-previews.
    if (mode === "input_op_env") {
      if (key.name === "return" || key.name === "enter") {
        const val = inputValue.trim();
        if (!val) {
          setStatusMsg("Aborted (empty).");
          setMode("browse");
          resetOpWizard();
          return;
        }
        if (opEnvPreview === null) {
          // Enter #1 → fetch + show variable names.
          void previewOpEnvironment(val);
        } else {
          // Enter #2 → persist at the scope chosen in step 1.
          setOpPendingValue(val);
          void runOpAdd("environment", val, opPendingScope);
        }
      } else if (key.name === "escape") {
        setMode("browse");
        resetOpWizard();
      } else if (
        opEnvPreview !== null &&
        (key.name === "backspace" ||
          key.name === "delete" ||
          (key.raw && key.raw.length === 1 && !key.ctrl && !key.meta))
      ) {
        // The ID is being edited after a preview — drop the stale preview so the
        // next Enter re-fetches. (The <input> still applies the edit itself.)
        setOpEnvPreview(null);
      }
      return;
    }

    // ── 1Password scope picker (STEP 1 — global / project) ─────────────────────
    // The scope is now the FIRST step. Enter commits the scope and advances to
    // the account step (or auto-skips it) → then the kind picker.
    if (mode === "pick_op_scope") {
      if (key.name === "return" || key.name === "enter") {
        const scope: OpScope = opScopeCursor === 0 ? "global" : "project";
        // The `o` account shortcut reuses pick_op_scope as its FINAL step, so if
        // a value is already pending (kind=account), persist directly.
        if (opPendingKind === "account" && opPendingValue) {
          void runOpAdd("account", opPendingValue, scope);
          return;
        }
        setOpPendingScope(scope);
        // Step 2: show the account picker ONLY when there's genuine ambiguity
        // (not env/token-authed AND multiple accounts). Otherwise auto-skip to
        // the kind picker; auth (and any error) is resolved later in runOpAdd.
        let needsAccountStep = false;
        if (!detectSdkAuth()) {
          const res = resolveDesktopAccount({ interactive: true });
          if ("needsPicker" in res) {
            setOpAccounts(res.needsPicker);
            setOpAccountCursor(0);
            needsAccountStep = true;
          }
        }
        if (needsAccountStep) {
          setMode("pick_op_account");
        } else {
          setOpKindCursor(0);
          setMode("pick_op_kind");
        }
      } else if (key.name === "escape") {
        setMode("browse");
        resetOpWizard();
      }
      return;
    }

    // ── 1Password kind picker (STEP 3 — API key from an item / Environment) ─────
    // The <select> owns ↑↓; we own Enter (commit kind → value step) and Esc.
    // Cursor index → kind: 0 = ref (API key from an item), 1 = environment.
    // "account" is NO LONGER a kind (it's the `o` shortcut + the step-2 picker).
    if (mode === "pick_op_kind") {
      // The kind step is rendered MANUALLY (bold title + multi-line muted
      // description per option), not via <select>, so the keyboard handler owns
      // ↑↓ here (clamped to the 2 options: 0 = API key, 1 = Environment).
      if (key.name === "up" || key.name === "k") {
        setOpKindCursor((i) => Math.max(0, i - 1));
      } else if (key.name === "down" || key.name === "j") {
        setOpKindCursor((i) => Math.min(1, i + 1));
      } else if (key.name === "return" || key.name === "enter") {
        const kind: OpKind = opKindCursor === 1 ? "environment" : "ref";
        setOpPendingKind(kind);
        setInputValue("");
        setOpEnvPreview(null);
        if (kind === "environment") {
          setMode("input_op_env");
        } else {
          // API key from an item → kick off the vault picker (browse, don't type).
          void loadOpVaults();
        }
      } else if (key.name === "escape") {
        // Back to the scope step (step 1).
        setOpScopeCursor(opPendingScope === "global" ? 0 : 1);
        setMode("pick_op_scope");
      }
      return;
    }

    // Helper: is this keystroke a typeable character (for inline filtering)?
    // `*` is excluded: the filter is a fuzzy SUBSEQUENCE match where `*` would be
    // matched literally — a footgun (it only matches glob-named rows and excludes
    // every concrete field), so it's never a useful filter char in any picker.
    const isFilterChar = (): boolean =>
      !!key.raw &&
      key.raw.length === 1 &&
      !key.ctrl &&
      !key.meta &&
      key.raw >= " " &&
      key.raw !== "*";

    // ── 1Password vault picker (API-key step a) ────────────────────────────────
    // ↑↓ navigate the FUZZY-FILTERED list; typing narrows it; Enter commits the
    // highlighted vault → loads items; Esc → kind picker. The list (not <select>)
    // owns nothing now — App drives cursor + filter so they stay in sync.
    if (mode === "pick_op_vault") {
      if (key.name === "up" || (key.name === "k" && !isFilterChar())) {
        setOpVaultCursor((i) => Math.max(0, i - 1));
      } else if (key.name === "down") {
        setOpVaultCursor((i) => Math.min(Math.max(0, opVaultsFiltered.length - 1), i + 1));
      } else if (key.name === "return" || key.name === "enter") {
        const v = opVaultsFiltered[opVaultCursor];
        if (v) void loadOpItems(v.id, v.title);
      } else if (key.name === "escape") {
        setOpFilter("");
        setOpKindCursor(0);
        setMode("pick_op_kind");
      } else if (key.name === "backspace" || key.name === "delete") {
        setOpFilter((f) => f.slice(0, -1));
        setOpVaultCursor(0);
      } else if (isFilterChar()) {
        setOpFilter((f) => f + key.raw);
        setOpVaultCursor(0);
      }
      return;
    }

    // ── 1Password item picker (API-key step b) ─────────────────────────────────
    // Same fuzzy-filter model. Enter commits the item → loads fields. Esc goes
    // back one level to the vault picker.
    if (mode === "pick_op_item") {
      if (key.name === "up") {
        setOpItemCursor((i) => Math.max(0, i - 1));
      } else if (key.name === "down") {
        setOpItemCursor((i) => Math.min(Math.max(0, opItemsFiltered.length - 1), i + 1));
      } else if (key.name === "return" || key.name === "enter") {
        const it = opItemsFiltered[opItemCursor];
        if (it && opPickedVault && opPickedVaultId)
          void loadOpFields(opPickedVaultId, opPickedVault, it.id, it.title);
      } else if (key.name === "escape") {
        setOpFilter("");
        setOpVaultCursor(0);
        setMode("pick_op_vault");
      } else if (key.name === "backspace" || key.name === "delete") {
        setOpFilter((f) => f.slice(0, -1));
        setOpItemCursor(0);
      } else if (isFilterChar()) {
        setOpFilter((f) => f + key.raw);
        setOpItemCursor(0);
      }
      return;
    }

    // ── 1Password field picker (API-key step c) ────────────────────────────────
    // GROUPED list: section HEADER rows (selectable:false) are visual anchors the
    // cursor skips. ↑↓ find the next/prev selectable row; Enter builds the op://
    // path from the highlighted option; Esc → item picker. After a filter change
    // the cursor snaps to the first selectable row (index 0 may be a header).
    if (mode === "pick_op_field") {
      const opts = opFieldOptionsFiltered;
      // Find the next selectable index from `from` moving in `dir`; if none in
      // that direction, stay put (returns `from`).
      const nextSelectable = (from: number, dir: 1 | -1): number => {
        let i = from;
        while (i >= 0 && i < opts.length) {
          if (opts[i]?.selectable) return i;
          i += dir;
        }
        return from;
      };
      const firstSelectable = (): number => {
        const idx = opts.findIndex((o) => o.selectable);
        return idx < 0 ? 0 : idx;
      };
      if (key.name === "up") {
        setOpFieldCursor((i) => nextSelectable(i - 1, -1));
      } else if (key.name === "down") {
        setOpFieldCursor((i) => nextSelectable(i + 1, 1));
      } else if (key.name === "return" || key.name === "enter") {
        const chosen = opts[opFieldCursor];
        if (chosen?.selectable) {
          const isGlob = isGlobImport(chosen.value);
          setOpPendingValue(chosen.value);
          void runOpAdd(isGlob ? "glob" : "ref", chosen.value, opPendingScope);
        }
      } else if (key.name === "escape") {
        setOpFilter("");
        setOpItemCursor(0);
        setMode("pick_op_item");
      } else if (key.name === "backspace" || key.name === "delete") {
        setOpFilter((f) => f.slice(0, -1));
        // Defer cursor snap to the next render's filtered list via firstSelectable
        // computed against the CURRENT opts (the new filter applies next tick, but
        // snapping to the current first-selectable is a safe approximation; the
        // render clamps anyway). Use 0 → first selectable.
        setOpFieldCursor(firstSelectable());
      } else if (isFilterChar()) {
        setOpFilter((f) => f + key.raw);
        setOpFieldCursor(firstSelectable());
      }
      return;
    }

    // ── 1Password account picker ──────────────────────────────────────────────
    // TWO uses share this mode, distinguished by opPickerResolver.current:
    //  (A) Deferred-promise picker — surfaced mid-operation by resolveSdkAuth's
    //      onNeedsPicker. Enter resolves the promise with the chosen url; Esc
    //      resolves undefined (abort). The in-flight op continues.
    //  (B) Wizard STEP 2 — multi-account disambiguation up front. No resolver is
    //      pending: save the chosen account globally and advance to the kind
    //      picker (step 3). Esc goes back to the scope step (step 1).
    // Both support inline fuzzy filtering of the account list.
    if (mode === "pick_op_account") {
      const resolver = opPickerResolver.current;
      if (key.name === "up") {
        setOpAccountCursor((i) => Math.max(0, i - 1));
      } else if (key.name === "down") {
        setOpAccountCursor((i) => Math.min(Math.max(0, opAccountsFiltered.length - 1), i + 1));
      } else if (key.name === "return" || key.name === "enter") {
        const chosen = opAccountsFiltered[opAccountCursor]?.url;
        setOpFilter("");
        if (resolver) {
          // (A) deferred-promise picker.
          setMode("browse");
          resolver(chosen);
        } else {
          // (B) wizard step 2 → save + advance to the kind picker.
          if (chosen?.trim()) {
            try {
              saveOnepasswordAccount(chosen.trim(), "global");
            } catch (err) {
              // Stay on the account picker; Enter retries.
              setStatusMsg(configSaveFailure(err));
              return;
            }
          }
          setOpKindCursor(0);
          setMode("pick_op_kind");
        }
      } else if (key.name === "escape") {
        setOpFilter("");
        if (resolver) {
          setMode("browse");
          resolver(undefined);
        } else {
          // (B) wizard step 2 → back to the scope step.
          setOpScopeCursor(opPendingScope === "global" ? 0 : 1);
          setMode("pick_op_scope");
        }
      } else if (key.name === "backspace" || key.name === "delete") {
        setOpFilter((f) => f.slice(0, -1));
        setOpAccountCursor(0);
      } else if (isFilterChar()) {
        setOpFilter((f) => f + key.raw);
        setOpAccountCursor(0);
      }
      return;
    }

    // Browse mode
    if (key.name === "q") return quit();

    if (key.name === "tab") {
      const tabs: Tab[] = ["providers", "profiles", "routing", "privacy", "onepassword"];
      const idx = tabs.indexOf(activeTab);
      setActiveTab(tabs[(idx + 1) % tabs.length]!);
      setStatusMsg(null);
      return;
    }

    // Number keys switch tabs directly
    if (key.name === "1") {
      setActiveTab("providers");
      setStatusMsg(null);
      return;
    }
    if (key.name === "2") {
      setActiveTab("profiles");
      setStatusMsg(null);
      return;
    }
    if (key.name === "3") {
      setActiveTab("routing");
      setStatusMsg(null);
      return;
    }
    if (key.name === "4") {
      setActiveTab("privacy");
      setStatusMsg(null);
      return;
    }
    if (key.name === "5") {
      setActiveTab("onepassword");
      setStatusMsg(null);
      return;
    }

    if (activeTab === "providers") {
      // A pending account removal takes the next key as its answer: only `y`
      // removes; anything else keeps the account.
      if (pendingAccountRemoval) {
        const action = pendingAccountRemoval;
        setPendingAccountRemoval(null);
        if (confirmsAccountRemoval(key.name)) launchAction(action);
        else setStatusMsg("Kept the account; nothing was removed.");
        return;
      }
      if (key.name === "up" || key.name === "k" || key.name === "down" || key.name === "j") {
        // Provider rows and their account rows are one list to the cursor.
        const delta = key.name === "up" || key.name === "k" ? -1 : 1;
        const next = moveProviderCursor(providerRows, { providerIndex, accountIndex }, delta);
        setProviderIndex(next.providerIndex);
        setAccountIndex(next.accountIndex);
        setStatusMsg(null);
      } else if (key.name === "s") {
        if (selectedProvider.apiKeyEnvVar) {
          // Pin the destination NOW — see inputTargetRef. A re-sort while the
          // input is open must not redirect the secret to another provider.
          inputTargetRef.current = selectedProvider;
          setInputValue("");
          setStatusMsg(null);
          setMode("input_key");
        } else if (selectedProvider.endpointEnvVar) {
          inputTargetRef.current = selectedProvider;
          setInputValue(activeEndpoint);
          setStatusMsg(null);
          setMode("input_endpoint");
        } else {
          setStatusMsg(`${selectedProvider.displayName} has no API-key setup.`);
        }
      } else if (key.name === "e") {
        if (selectedProviderIsLocal) {
          try {
            if (selectedLocalEnabled) {
              disableLocalProvider(selectedProvider.catalogName);
              setStatusMsg(`${selectedProvider.displayName} disabled in global config.`);
            } else {
              enableLocalProvider(selectedProvider.catalogName);
              setStatusMsg(`${selectedProvider.displayName} enabled in global config.`);
            }
          } catch (err) {
            setStatusMsg(configSaveFailure(err));
          }
          refreshConfig();
        } else if (selectedProvider.endpointEnvVar) {
          inputTargetRef.current = selectedProvider;
          setInputValue(activeEndpoint);
          setStatusMsg(null);
          setMode("input_endpoint");
        } else {
          setStatusMsg("This provider has no custom endpoint.");
        }
      } else if (key.name === "u") {
        // Edit URL for any provider that has a configurable endpoint.
        // For local providers `e` is taken by the enable/disable toggle, so
        // `u` is the consistent way to edit the URL across all provider types.
        if (selectedProvider.endpointEnvVar) {
          inputTargetRef.current = selectedProvider;
          setInputValue(activeEndpoint);
          setStatusMsg(null);
          setMode("input_endpoint");
        } else {
          setStatusMsg("This provider has no editable URL.");
        }
      } else if (key.name === "x") {
        let changed = false;
        const removedFrom: string[] = [];
        // A FAILED delete must survive to the end of this handler. The final
        // branch below used to overwrite it with "No stored config to remove."
        // — reporting a denied ACL as "there was nothing there", while the item
        // and its live credential both remained.
        let failureMsg: string | null = null;
        // Any stored entry, a placeholder included: `x` clears what is there.
        if (config.apiKeys?.[selectedProvider.apiKeyEnvVar]) {
          try {
            removeApiKey(selectedProvider.apiKeyEnvVar);
            removedFrom.push("config.json");
            changed = true;
          } catch (err) {
            failureMsg = configSaveFailure(err);
          }
        }
        // Delete from the KEYCHAIN too. `x` reads as "remove this provider's
        // stored credential", and clearing only config.json would leave the
        // keychain copy resolving happily at request time — the provider would
        // stay green after the user asked for it to be gone, which is the worst
        // possible outcome for a delete key.
        //
        // ALIASES included: the authority resolves a provider from its aliases
        // as well as its primary variable, and `claudish keychain import` stores
        // them. Deleting only the primary name would leave an alias item that
        // keeps the provider authenticated — a delete that visibly does nothing.
        if (keychainSupported) {
          for (const name of providerKeychainVars) {
            try {
              if (deleteKeychainSecret(name)) {
                removedFrom.push(`macOS Keychain (${name})`);
                changed = true;
              }
            } catch (err) {
              failureMsg = `Keychain delete failed for ${name}: ${
                err instanceof Error ? err.message : String(err)
              }`;
            }
          }
          if (providerKeychainVars.length > 0) refreshKeychainVars();
        }
        // Drop the write-through mirror as well. The authority pushed the
        // resolved value into process.env, and leaving it there would keep the
        // provider signing requests with a credential the user just deleted —
        // and keep the sync classifier reporting it as configured — until the
        // next process. Only cleared when it CAME from a vault; a genuine shell
        // export is the user's own environment and is not ours to unset.
        if (changed && (isKcKey || isOpKey)) {
          delete process.env[selectedProvider.apiKeyEnvVar];
        }
        if (activeEndpointEnvVar && config.endpoints?.[activeEndpointEnvVar]) {
          try {
            removeEndpoint(activeEndpointEnvVar);
            delete process.env[activeEndpointEnvVar];
            changed = true;
          } catch (err) {
            failureMsg = configSaveFailure(err);
          }
        }
        if (changed) {
          credentials.invalidate(selectedProvider.catalogName);
          invalidateProbeProxyHandlers(selectedProvider.catalogName);
          invalidateProbeDiscovery(selectedProvider.catalogName);
          // The prior test badge reflected the now-removed credential.
          clearTestResult(selectedProvider.name);
          refreshConfig();
        }
        // A failure outranks both the success line and the empty-state line:
        // it is the only outcome that leaves a credential the user believes is
        // gone still working.
        setStatusMsg(
          failureMsg ??
            (changed
              ? removedFrom.length > 0
                ? `Removed ${selectedProvider.displayName} key from ${removedFrom.join(" + ")}.`
                : `Stored config removed for ${selectedProvider.displayName}.`
              : "No stored config to remove.")
        );
      } else if (key.name === "l") {
        // Login for the selected provider. Signal the wrapper
        // (tui/index.tsx) which action to run, then destroy the
        // renderer. The wrapper spawns the login command as a
        // child process so the OAuth callback server and inquirer
        // prompts run in a clean stdio environment. When the child
        // exits, the wrapper re-enters startConfigTui and we're back
        // on a fresh Providers tab.
        //
        // Child-process isolation avoids the ERR_CONNECTION_REFUSED
        // issue that an earlier in-process attempt hit — the child
        // gets a fresh Node runtime with no OpenTUI residue.
        // On an account row, log in that account; on the provider row,
        // `claudish login codex` asks which account on its own terminal.
        const action = selectedAccount
          ? providerAccountLoginAction(selectedProvider, selectedAccount.label)
          : providerLoginAction(selectedProvider);
        const setLabel =
          providerSetLabel(selectedProvider) === "project" ? "a project" : "an API key";
        if (!action) {
          setStatusMsg(
            `${selectedProvider.displayName} doesn't support OAuth login. Press s to set ${setLabel}.`
          );
        } else {
          launchAction(action);
        }
      } else if (key.name === "r" && providerHasAccountList(selectedProvider)) {
        startUsageRead(true);
      } else if (key.name === "a" || key.name === "d" || key.name === "p") {
        // Add an account (provider row or account row), or delete the
        // selected account after a y/N question answered by the next key.
        const outcome = accountKeyAction(key.name, selectedProvider, selectedAccount);
        if (outcome?.kind === "run") launchAction(outcome.action);
        else if (outcome?.kind === "status") setStatusMsg(outcome.text);
        else if (outcome?.kind === "confirm") {
          setPendingAccountRemoval(outcome.action);
          setStatusMsg(outcome.question);
        }
      } else if (key.raw === "T") {
        // Test ALL credentialed providers in parallel. Each call goes through
        // the shared probe proxy (same stack as `claudish --probe`), so
        // credentials are resolved uniformly from env / config / OAuth.
        //
        // Providers without ANY credentials are SKIPPED — they keep their
        // default "not set" / "not configured" badge. Marking them as FAIL
        // would be misleading: "no key, no oauth" isn't a test failure, it's
        // just an unused row.
        //
        // The probe model for each provider is picked from the cached
        // /probeModels catalog inside runProbeTest. Providers with no entry
        // surface as "no probe model in catalog" rather than being skipped
        // silently — that's a more useful signal than an absent row.
        const fired: string[] = [];
        for (const prov of getProviderDefs()) {
          // A local server that is RUNNING right now is worth testing even if
          // the user hasn't config-enabled it yet (e.g. a freshly-started
          // Ollama) — otherwise it's invisible to Test All. Non-local providers
          // and not-running locals keep the credential gate.
          const localRunning = prov.isLocal && localLiveness[prov.catalogName] === "running";
          if (!providerIsReady(prov, config) && !localRunning) continue;
          fired.push(prov.displayName);
          // Fire-and-forget — errors are written into testResults inside
          // runProbeTest, no need to await.
          void runProbeTest(prov);
        }
        if (fired.length === 0) {
          setStatusMsg("No credentialed providers to test.");
        } else {
          const startupHint = !isProbeProxyReady() ? " (starting probe proxy…)" : "";
          setStatusMsg(
            `Testing ${fired.length} provider${fired.length === 1 ? "" : "s"} in parallel…${startupHint}`
          );
        }
      } else if (key.name === "t") {
        // Single-provider test. No-op if there's no credential of any kind —
        // we don't want to flip the badge to FAIL just because nothing is
        // configured. Use the right hint based on provider capabilities.
        const caps = providerAuthCapabilities(selectedProvider, config);
        const setLabel = providerSetLabel(selectedProvider);
        // A running local server is testable even when not config-enabled.
        const localRunning =
          selectedProviderIsLocal && localLiveness[selectedProvider.catalogName] === "running";
        const ready = providerIsReady(selectedProvider, config) || localRunning;
        if (!ready) {
          if (selectedProviderIsLocal) {
            setStatusMsg(
              `${selectedProvider.displayName}: not running / disabled. Start the server, or press e to enable.`
            );
          } else if (caps.apiKey.supported && caps.oauth.supported) {
            setStatusMsg(
              `${selectedProvider.displayName}: no credentials. Press s to set a ${setLabel} or l to login.`
            );
          } else if (caps.oauth.supported) {
            setStatusMsg(`${selectedProvider.displayName}: no credentials. Press l to login.`);
          } else if (caps.apiKey.supported) {
            setStatusMsg(
              `${selectedProvider.displayName}: no ${setLabel} set. Press s to set ${setLabel === "project" ? "a project" : "an API key"}.`
            );
          } else {
            setStatusMsg(`${selectedProvider.displayName} doesn't support auth from the TUI.`);
          }
          return;
        }
        if (!isProbeProxyReady()) {
          setStatusMsg("Starting probe proxy…");
        }
        // Probe model is picked from the cached /probeModels catalog inside
        // runProbeTest. A missing entry surfaces as a failure row, not a
        // status-line message, so the user sees it on the provider row itself.
        void runProbeTest(selectedProvider);
      }
    } else if (activeTab === "profiles") {
      // Build profile list for navigation
      const globalCfg = loadConfig();
      const localCfg = loadLocalConfig();
      const localNames = localCfg ? Object.keys(localCfg.profiles) : [];
      const globalNames = Object.keys(globalCfg.profiles);
      const allNames = [...new Set([...localNames, ...globalNames])];

      if (key.name === "up" || key.name === "k") {
        setProfileIndex((i) => Math.max(0, i - 1));
        setStatusMsg(null);
      } else if (key.name === "down" || key.name === "j") {
        setProfileIndex((i) => Math.min(Math.max(0, allNames.length - 1), i + 1));
        setStatusMsg(null);
      } else if (key.name === "return" || key.name === "enter" || key.name === "a") {
        // Activate selected profile
        const selectedName = allNames[profileIndex];
        if (selectedName) {
          try {
            const cfg = loadConfig();
            cfg.defaultProfile = selectedName;
            saveConfig(cfg);
            refreshConfig();
            setStatusMsg(`Profile "${selectedName}" activated.`);
          } catch (err) {
            setStatusMsg(configSaveFailure(err));
          }
        }
      } else if (key.name === "n") {
        // New profile — first pick scope (delegates to wizard)
        wizard.startNewProfile();
      } else if (key.name === "e") {
        // Edit selected profile's model mappings (delegates to wizard)
        const selectedName = allNames[profileIndex];
        if (selectedName) {
          const isLocal = localCfg ? !!localCfg.profiles[selectedName] : false;
          wizard.startEditExisting(selectedName, isLocal);
        }
      } else if (key.name === "d") {
        // Delete selected profile (can't delete active one)
        const selectedName = allNames[profileIndex];
        const cfg = loadConfig();
        if (!selectedName) {
          setStatusMsg("No profile selected.");
        } else if (selectedName === cfg.defaultProfile) {
          setStatusMsg("Cannot delete the active profile.");
        } else {
          // Check if it's a local profile
          const localCfgCheck = loadLocalConfig();
          if (localCfgCheck?.profiles[selectedName]) {
            delete localCfgCheck.profiles[selectedName];
            saveLocalConfig(localCfgCheck);
            refreshConfig();
            setProfileIndex((i) => Math.max(0, i - 1));
            setStatusMsg(`Project profile "${selectedName}" deleted.`);
          } else if (Object.keys(cfg.profiles).length <= 1) {
            setStatusMsg("Cannot delete the last global profile.");
          } else if (cfg.profiles[selectedName]) {
            delete cfg.profiles[selectedName];
            try {
              saveConfig(cfg);
            } catch (err) {
              setStatusMsg(configSaveFailure(err));
              return;
            }
            refreshConfig();
            setProfileIndex((i) => Math.max(0, i - 1));
            setStatusMsg(`Profile "${selectedName}" deleted.`);
          } else {
            setStatusMsg("Profile not found.");
          }
        }
      }
    } else if (activeTab === "routing") {
      if (key.name === "a") {
        setRoutingPattern("");
        setChainSelected(new Set());
        setChainOrder([]);
        setStatusMsg(null);
        setMode("add_routing_pattern");
      } else if (key.name === "e") {
        // Edit selected rule. ALWAYS opens the scope picker so the user can
        // either confirm the current scope (and proceed to chain edit) or
        // move the rule to the other scope (effectively a single-keystroke
        // promote/demote). The picker is prefilled with the rule's current
        // scope as the suggested choice.
        //
        // For `default` rows, there's no current scope — the picker just
        // asks the user to choose where to write the new override.
        if (mergedRules.length === 0) {
          setStatusMsg("No rules to edit.");
        } else {
          const idx = Math.min(providerIndex, mergedRules.length - 1);
          const rule = mergedRules[idx]!;
          setRoutingPattern(rule.pattern);
          setChainSelected(new Set(rule.chain));
          setChainOrder([...rule.chain]);
          setChainCursor(0);
          setStatusMsg(null);
          // Default scope to the rule's current scope. Every row is now a user
          // rule, so there is no third case to fold into "global".
          const initialScope: RoutingScope = rule.kind === "project" ? "project" : "global";
          setRoutingScope(initialScope);
          setRoutingScopeCursor(initialScope === "global" ? 0 : 1);
          setEditingExistingScope(rule.kind);
          setEditingExistingPattern(rule.pattern);
          setRoutingScopeReturnsToEdit(true);
          setMode("pick_routing_scope");
        }
      } else if (key.name === "d") {
        // No more peel: each row owns its scope. Delete from that scope only.
        if (mergedRules.length === 0) {
          setStatusMsg("No rules to delete.");
        } else {
          const idx = Math.min(providerIndex, mergedRules.length - 1);
          const rule = mergedRules[idx]!;
          if (rule.kind === "project") {
            const local = loadLocalConfig();
            if (local?.routing && local.routing[rule.pattern] !== undefined) {
              delete local.routing[rule.pattern];
              saveLocalConfig(local);
              refreshConfig();
              setStatusMsg(`Project rule deleted: '${rule.pattern}'.`);
            }
          } else {
            // rule.kind === "global"
            const cfg = loadConfig();
            if (cfg.routing && cfg.routing[rule.pattern] !== undefined) {
              delete cfg.routing[rule.pattern];
              try {
                saveConfig(cfg);
              } catch (err) {
                setStatusMsg(configSaveFailure(err));
                return;
              }
              refreshConfig();
              setStatusMsg(`Global rule deleted: '${rule.pattern}'.`);
            }
          }
        }
      } else if (key.name === "up" || key.name === "k") {
        setProviderIndex((i) => Math.max(0, i - 1));
      } else if (key.name === "down" || key.name === "j") {
        setProviderIndex((i) => Math.min(Math.max(0, mergedRules.length - 1), i + 1));
      } else if (key.name === "p") {
        setStatusMsg(null);
        probe.startInput();
      }
    } else if (activeTab === "privacy") {
      if (key.name === "t") {
        const cfg = loadConfig();
        const next = !telemetryEnabled;
        cfg.telemetry = {
          ...(cfg.telemetry ?? {}),
          enabled: next,
          askedAt: cfg.telemetry?.askedAt ?? new Date().toISOString(),
        };
        try {
          saveConfig(cfg);
        } catch (err) {
          setStatusMsg(configSaveFailure(err));
          return;
        }
        refreshConfig();
        setStatusMsg(`Telemetry ${next ? "enabled" : "disabled"}.`);
      } else if (key.name === "u") {
        const cfg = loadConfig();
        const next = !statsEnabled;
        cfg.stats = {
          ...(cfg.stats ?? {}),
          enabled: next,
          enabledAt: next
            ? (cfg.stats?.enabledAt ?? new Date().toISOString())
            : cfg.stats?.enabledAt,
        };
        try {
          saveConfig(cfg);
        } catch (err) {
          setStatusMsg(configSaveFailure(err));
          return;
        }
        refreshConfig();
        setStatusMsg(`Usage stats ${next ? "enabled" : "disabled"}.`);
      } else if (key.name === "c") {
        clearBuffer();
        setBufStats(getBufferStats());
        setStatusMsg("Stats buffer cleared.");
      }
    } else if (activeTab === "onepassword") {
      // While an async add-validate / test runs, gate everything except a quick
      // status note so two ops can't interleave (mirrors the probe gating).
      if (opBusy) {
        setStatusMsg("1Password: busy, please wait…");
        return;
      }
      if (key.name === "up" || key.name === "k") {
        setOpIndex((i) => Math.max(0, i - 1));
        setStatusMsg(null);
      } else if (key.name === "down" || key.name === "j") {
        setOpIndex((i) => Math.min(Math.max(0, opEntries.length - 1), i + 1));
        setStatusMsg(null);
      } else if (key.name === "a") {
        // Start the add wizard at the SCOPE picker (step 1). The rest of the
        // wizard (account → kind → value) is driven from there.
        resetOpWizard();
        setOpScopeCursor(0);
        setStatusMsg(null);
        setMode("pick_op_scope");
      } else if (key.name === "o") {
        // Shortcut: set the DesktopAuth account directly (its own little flow:
        // input_op_account → pick_op_scope → save). opPendingKind="account"
        // makes pick_op_scope persist instead of advancing the add-wizard.
        resetOpWizard();
        setOpPendingKind("account");
        setInputValue(readOnepasswordAccount() ?? "");
        setStatusMsg(null);
        setMode("input_op_account");
      } else if (key.name === "t") {
        if (opEntries.length === 0) {
          setStatusMsg("No 1Password entries to test.");
        } else if (selectedOpEntry) {
          void testOpEntry(selectedOpEntry);
        }
      } else if (key.raw === "C") {
        // Shift-C — copy EVERY entry. Checked BEFORE the lowercase branch
        // because `key.name` is "c" for both cases; testing `key.name` first
        // would make the uppercase binding unreachable.
        if (opEntries.length === 0) {
          setStatusMsg("No 1Password entries to copy.");
        } else {
          void copyOpToKeychain(opEntries, `all ${opEntries.length} entries`);
        }
      } else if (key.name === "c") {
        // Copy just the selected entry into the macOS Keychain.
        if (opEntries.length === 0 || !selectedOpEntry) {
          setStatusMsg("No 1Password entry to copy.");
        } else {
          void copyOpToKeychain(
            [selectedOpEntry],
            selectedOpEntry.envName ?? selectedOpEntry.value
          );
        }
      } else if (key.name === "x") {
        if (opEntries.length === 0 || !selectedOpEntry) {
          setStatusMsg("No 1Password entry to remove.");
        } else if (selectedOpEntry.scope === "env") {
          // The env/token account is read-only here — can't remove from config.
          setStatusMsg("Account comes from OP_ACCOUNT / token — unset the env var to remove.");
        } else {
          const e = selectedOpEntry;
          // The "env" case was handled above; re-derive a concrete OpScope so
          // the config helpers (which take OpConfigScope) type-check. The alias
          // loses the prior narrowing, so map explicitly.
          const scope: OpScope = e.scope === "project" ? "project" : "global";
          try {
            if (e.kind === "account") {
              clearOnepasswordAccount(scope);
            } else if (e.kind === "environment") {
              removeOnepasswordEnvironment(e.value, scope);
            } else {
              removeOnepasswordImport(e.value, scope);
            }
          } catch (err) {
            setStatusMsg(configSaveFailure(err));
            return;
          }
          refreshConfig();
          setOpIndex((i) => Math.max(0, i - 1));
          setStatusMsg("1Password entry removed.");
        }
      }
    }
  });

  if (height < 15 || width < 60) {
    return (
      <box width="100%" height="100%" padding={1} backgroundColor={C.bg}>
        <text>
          <span fg={C.red} attributes={A.bold}>
            Terminal too small ({width}x{height}). Resize to at least 60x15.
          </span>
        </text>
      </box>
    );
  }

  const isInputMode = mode === "input_key" || mode === "input_endpoint";
  const isRoutingInput =
    mode === "add_routing_pattern" || mode === "add_routing_chain" || mode === "pick_routing_scope";

  // ── Layout math ───────────────────────────────────────────────────────────
  // header(1) + tab-bar(3) + content(flex) + detail(fixed) + footer(1)
  const contentH = Math.max(4, height - HEADER_H - TABS_H - DETAIL_H - FOOTER_H - 1);

  // ── Main render ───────────────────────────────────────────────────────────
  return (
    <box width={width} height={height} flexDirection="column" backgroundColor={C.bg}>
      {/* Header */}
      <box height={HEADER_H} flexDirection="column" backgroundColor={C.bgAlt} paddingX={1}>
        {/* Row 1: title / version / attribution / active profile. */}
        <box height={1} flexDirection="row">
          <text>
            <span fg={C.strong} attributes={A.bold}>
              claudish
            </span>
            <span fg={C.dim}> ─ </span>
            <span fg={C.blue} attributes={A.bold}>
              {`v${PKG_VERSION}`}
            </span>
            <span fg={C.dim}> ─ </span>
            <span fg={C.fgMuted}>by MadAppGang</span>
            <span fg={C.dim}> ─ </span>
            <span fg={C.fgMuted}>profile: </span>
            <span fg={C.orange} attributes={A.bold}>
              {`[${profileName}]`}
            </span>
          </text>
        </box>
        {/* Row 2: full-width rule. A flex-grow box with a bottom border
            lets Yoga size the line — no manual width math. */}
        <box flexGrow={1} border={["bottom"]} borderStyle="single" borderColor={C.dim} />
      </box>

      {/* Tab bar */}
      <TabBar activeTab={activeTab} statusMsg={statusMsg} />

      {/* Content + detail */}
      {activeTab === "providers" && (
        <>
          <ProvidersContent
            config={config}
            displayProviders={displayProviders}
            providerIndex={providerIndex}
            providerAccounts={providerAccounts}
            providerRows={providerRows}
            accountIndex={selectedAccount ? accountIndex : null}
            testResults={testResults}
            localLiveness={localLiveness}
            contentH={contentH}
            isInputMode={isInputMode}
            animTick={animTick}
          />
          <ProviderDetail
            selectedProvider={selectedProvider}
            selectedAccount={selectedAccount}
            mode={mode}
            inputValue={inputValue}
            setInputValue={setInputValue}
            width={width}
            hasCfgKey={hasCfgKey}
            hasEnvKey={hasEnvKey}
            hasKey={hasKey}
            authSource={selectedAuthSource}
            isOpKey={isOpKey}
            isKcKey={isKcKey}
            hasKcKey={hasKcKey}
            {...(vaultKeySource ? { vaultKeySource } : {})}
            {...(vaultKeyMask ? { vaultKeyMask } : {})}
            {...(replacementKeyMask ? { replacementKeyMask } : {})}
            {...(replacementKeySource ? { replacementKeySource } : {})}
            keySaveTarget={keychainSupported ? "macOS Keychain" : "config.json"}
            credentialNote={providerCredentialNote(selectedProvider)}
            cfgKeyMask={cfgKeyMask}
            envKeyMask={envKeyMask}
            activeEndpoint={activeEndpoint}
            testResults={testResults}
            isInputMode={isInputMode}
          />
        </>
      )}
      {activeTab === "profiles" && (
        <>
          <ProfilesContent
            config={config}
            activeTab={activeTab}
            mode={mode}
            profileScope={profileScope}
            profileIndex={profileIndex}
            editProfileValue={editProfileValue}
            suggestions={suggestions}
            suggestionIndex={suggestionIndex}
            providerPickerIndex={providerPickerIndex}
            width={width}
            contentH={contentH}
            onScopeChange={wizard.setScopeCursor}
            onPrefixChange={wizard.setProviderPickerIndex}
          />
          <ProfileDetail config={config} profileIndex={profileIndex} />
        </>
      )}
      {activeTab === "routing" && (
        <>
          <RoutingContent
            config={config}
            probeMode={probeMode}
            probeModel={probeModel}
            probeResults={probeResults}
            probeSummary={probeSummary}
            mode={mode}
            routingPattern={routingPattern}
            chainSelected={chainSelected}
            chainOrder={chainOrder}
            chainCursor={chainCursor}
            // NOTE: `providerIndex` is shared with the Providers tab here. See
            // "Known wart" in ai-docs/app-tsx-split/walkthrough.md — switching
            // tabs preserves the cursor across two unrelated lists.
            providerIndex={providerIndex}
            mergedRules={mergedRules}
            width={width}
            contentH={contentH}
            isRoutingInput={isRoutingInput}
            editingExistingScope={editingExistingScope}
            routingScopeCursor={routingScopeCursor}
          />
          <RoutingDetail probeMode={probeMode} mergedRules={mergedRules} />
        </>
      )}
      {activeTab === "privacy" && (
        <>
          <PrivacyContent
            activeTab={activeTab}
            telemetryEnabled={telemetryEnabled}
            statsEnabled={statsEnabled}
            bufStats={bufStats}
            width={width}
            contentH={contentH}
          />
          <PrivacyDetail />
        </>
      )}
      {activeTab === "onepassword" && (
        <>
          <OnepasswordContent
            activeTab={activeTab}
            entries={opEntries}
            opIndex={opIndex}
            account={opAccountDisplay}
            authConfigured={opAuthConfigured}
            testResults={opTestResults}
            expansions={opExpansions}
            contentH={contentH}
          />
          <OnepasswordDetail selectedEntry={selectedOpEntry} testResults={opTestResults} />
        </>
      )}

      {/* Footer */}
      <Footer
        activeTab={activeTab}
        mode={mode}
        probeMode={probeMode}
        // Per-row capabilities so the Providers tab footer hides chips
        // (s set key / l login / e endpoint / x remove) on rows that
        // don't support the corresponding method.
        providerCaps={
          activeTab === "providers" && selectedProvider
            ? {
                apiKey: !!selectedProvider.apiKeyEnvVar,
                oauth: Boolean(providerLoginAction(selectedProvider)),
                setLabel: providerSetLabel(selectedProvider),
                endpoint: !!selectedProvider.endpointEnvVar,
                local: selectedProviderIsLocal,
                localEnabled: selectedLocalEnabled,
                ...(providerHasAccountList(selectedProvider)
                  ? {
                      accounts: {
                        add: true,
                        remove: selectedAccount !== null,
                        use: selectedAccount !== null,
                        refresh: true,
                      },
                    }
                  : {}),
              }
            : undefined
        }
      />

      {/* 1Password add-wizard modal — a centered absolute overlay painted ON
          TOP of the content (zIndex), so the kind/input/scope/account steps are
          a real popup dialog rather than crammed into the bottom detail strip.
          Rendered last so it's the topmost sibling of the root box. */}
      {activeTab === "onepassword" && isOpModalMode(mode) && (
        <OnepasswordModal
          mode={mode}
          inputValue={inputValue}
          setInputValue={setInputValue}
          scopeCursor={opScopeCursor}
          kindCursor={opKindCursor}
          accountCursor={opAccountCursor}
          // Filtered lists — App owns ↑↓ + the inline fuzzy filter, so the modal
          // renders exactly what the keyboard navigates.
          accounts={opAccountsFiltered}
          vaults={opVaultsFiltered}
          items={opItemsFiltered}
          fieldOptions={opFieldOptionsFiltered}
          filter={opFilter}
          vaultCursor={opVaultCursor}
          itemCursor={opItemCursor}
          fieldCursor={opFieldCursor}
          pickedVault={opPickedVault}
          pickedItem={opPickedItem}
          busy={opBusy}
          envPreview={opEnvPreview}
          onScopeChange={(i) => setOpScopeCursor(i === 0 ? 0 : 1)}
          width={width}
          height={height}
        />
      )}
    </box>
  );
}
