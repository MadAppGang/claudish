import type { AccountView } from "../../auth/accounts/account-view.js";
import { printable } from "../../auth/accounts/types.js";
import type { KeySource } from "../../auth/credentials/types.js";
import { DETAIL_H } from "../constants.js";
import { accountStatusLabel, accountToneFg } from "../provider-accounts.js";
import { type AuthSource, type ProviderDef, providerSetLabel } from "../providers.js";
/** @jsxImportSource @opentui/react */
import { A, C } from "../theme.js";
import type { Mode, TestResultsMap } from "../types.js";

/**
 * Break an error into at most `maxLines` lines that fit `maxWidth`, on word
 * boundaries, with an ellipsis if it still does not fit.
 *
 * One line was not enough for the thing the user actually needs. A surfaced
 * error is `"<Provider> error (HTTP <status>): <claudish hint> — <the
 * provider's own sentence>"` (see `buildSurfacedErrorMessage`), so claudish's
 * attribution and advice eat the first ~120 characters and the provider's
 * sentence — the only part naming the plan and the way out — fell off the end.
 * MiniMax Coding rendered as "… Out of quota - check your plan & bil…" with
 * "Token Plan usage limit reached: Upgrade your Token Plan…" never shown.
 *
 * Bounded on purpose rather than free-wrapping: the detail box is a fixed
 * DETAIL_H, and a wrap that overflows bleeds into the provider rows above,
 * which the renderer cannot invalidate.
 */
function wrapToLines(text: string, maxWidth: number, maxLines: number): string[] {
  const collapsed = text.replace(/\s+/g, " ").trim();
  const limit = Math.max(20, maxWidth);
  if (collapsed.length <= limit) return [collapsed];

  const lines: string[] = [];
  let rest = collapsed;
  while (rest.length > 0 && lines.length < maxLines) {
    if (rest.length <= limit) {
      lines.push(rest);
      break;
    }
    // Break at the last space inside the budget; fall back to a hard cut for a
    // single token longer than the line (a URL, a base64 blob).
    const slice = rest.slice(0, limit);
    const cut = slice.lastIndexOf(" ");
    const at = cut > limit * 0.5 ? cut : limit;
    lines.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  // Anything still left is dropped, so say so on the last line rather than
  // ending mid-sentence as if that were the whole message.
  if (rest.length > 0 && lines.length === maxLines) {
    const last = lines[maxLines - 1] ?? "";
    lines[maxLines - 1] = `${last.slice(0, Math.max(1, limit - 1))}…`;
  }
  return lines;
}

export function credentialNoteLines(note: string, width: number, hasFailure: boolean): string[] {
  return wrapToLines(note, width - 4 - "Auth:  ".length, hasFailure ? 1 : 2);
}

interface ProviderDetailProps {
  selectedProvider: ProviderDef;
  /** Set when an account row under the provider is selected. */
  selectedAccount?: AccountView | null;
  mode: Mode;
  inputValue: string;
  setInputValue: (v: string) => void;
  width: number;
  hasCfgKey: boolean;
  hasEnvKey: boolean;
  hasKey: boolean;
  /** Unified source used by the provider list and readiness classifier. */
  authSource: AuthSource;
  /** True when the env-var key was hydrated from 1Password (not a shell env var). */
  isOpKey: boolean;
  /** True when the env-var key was hydrated from the macOS Keychain. */
  isKcKey: boolean;
  /** True when a keychain item exists for this variable, whether or not it is the value in use. */
  hasKcKey: boolean;
  /**
   * A read-at-use key in no environment variable and no config.json entry: the
   * vault it is read from when a request signs (`readAtUseVaultSource`).
   */
  vaultKeySource?: "macOS Keychain" | "1Password";
  /** The masked value of that key, once the authority has resolved it. Never the key. */
  vaultKeyMask?: string;
  /**
   * The masked value of a key the user saved in this tab, which the provider
   * signs with ahead of every other store (`credentials.replaceKey`). Never the key.
   */
  replacementKeyMask?: string;
  /** The store that replacement key was saved to; named as the source in use. */
  replacementKeySource?: KeySource;
  /**
   * Where a key typed here will be written. Named in the input box title so the
   * store is never a surprise — this used to be plaintext config.json
   * unconditionally, and a silent change of destination for secrets is exactly
   * the kind of thing a user is entitled to see before pressing Enter.
   */
  keySaveTarget: string;
  /**
   * Where this provider's credential actually came from, when the generic
   * env/config row cannot say it (Vertex: a Google Cloud project out of the ADC
   * file or `gcloud config`). Undefined for every env-var provider, which leaves
   * their pane byte-identical.
   */
  credentialNote?: string;
  cfgKeyMask: string;
  envKeyMask: string;
  activeEndpoint: string;
  testResults: TestResultsMap;
  isInputMode: boolean;
}

export function resolveProviderDetailKeyDisplay(input: {
  isLocal: boolean;
  isReady: boolean;
  authSource: AuthSource;
  hasEnvKey: boolean;
  hasCfgKey: boolean;
  envKeyMask: string;
  cfgKeyMask: string;
  vaultKeySource?: "macOS Keychain" | "1Password";
  vaultKeyMask?: string;
  replacementKeyMask?: string;
}): string {
  if (input.isLocal) return input.isReady ? "enabled" : "disabled";
  if (input.authSource === "oauth") return "oauth";
  // A saved replacement signs ahead of the environment, so it is the key in use.
  if (input.replacementKeyMask) return input.replacementKeyMask;
  if (input.hasEnvKey) return input.envKeyMask;
  if (input.hasCfgKey) return input.cfgKeyMask;
  if (input.vaultKeySource) return input.vaultKeyMask ?? vaultLabel(input.vaultKeySource);
  return "────────";
}

/** The `From:` word for a vault. */
function vaultLabel(source: "macOS Keychain" | "1Password"): string {
  return source === "macOS Keychain" ? "keychain" : "1Password";
}

/** One store named on the `From:` row, and whether its key is the one that signs. */
export interface ProviderDetailSource {
  label: string;
  used: boolean;
}

/** The `From:` word for the store a replacement key was saved to. */
function keySourceLabel(source: KeySource): string {
  if (source === "environment") return "env";
  if (source === "config") return "config";
  return vaultLabel(source);
}

/**
 * The stores the `From:` row names, the one that signs first.
 *
 * A key saved in this tab (`replacementSource`, the store it was saved to)
 * signs ahead of every other store, so its store is the one `used` and an
 * environment, config or vault key it outranks is named `shadowed`. A store
 * that holds the replacement itself is named once.
 */
export function resolveProviderDetailSources(input: {
  hasEnvKey: boolean;
  hasCfgKey: boolean;
  isKcKey: boolean;
  isOpKey: boolean;
  hasKcKey: boolean;
  vaultKeySource?: "macOS Keychain" | "1Password";
  replacementSource?: KeySource;
}): ProviderDetailSource[] {
  if (input.replacementSource) {
    const used = keySourceLabel(input.replacementSource);
    const outranked = resolveProviderDetailSources({ ...input, replacementSource: undefined })
      .map((segment) => segment.label)
      .filter((label) => label !== used);
    return [
      { label: used, used: true },
      ...[...new Set(outranked)].map((label) => ({ label, used: false })),
    ];
  }
  const segments: ProviderDetailSource[] = [];
  if (input.hasEnvKey) {
    segments.push({
      label: input.isKcKey ? "keychain" : input.isOpKey ? "1Password" : "env",
      used: true,
    });
  }
  if (input.hasCfgKey) segments.push({ label: "config", used: !input.hasEnvKey });
  if (input.vaultKeySource) segments.push({ label: vaultLabel(input.vaultKeySource), used: true });
  if (input.hasKcKey && !input.isKcKey && input.vaultKeySource !== "macOS Keychain") {
    segments.push({ label: "keychain", used: false });
  }
  return segments;
}

export function validTestNote(input: { isLocal: boolean; credential: "key" | "login" }): string {
  if (input.isLocal) return "  Local provider responded through the shared probe path.";
  return input.credential === "login"
    ? "  Login is valid and endpoint is reachable."
    : "  API key is valid and endpoint is reachable.";
}

/**
 * One account of a provider's account list: the same facts `claudish account
 * list` prints, in the fixed DETAIL_H box (five content lines).
 */
export function AccountDetail({
  providerName,
  account,
  width,
}: {
  providerName: string;
  account: AccountView;
  width: number;
}) {
  const status = accountStatusLabel(account.status);
  const statusFg = accountToneFg(status.tone);
  const label = printable(account.label);
  // One line per usage window (each carries its own reset), then the line that
  // most needs saying. A window's reset already says when an exhausted account
  // serves again, so the reset note shows only when no window is known.
  const windows = account.usage.kind === "windows" ? account.usage.windows : [];
  const note: { text: string; fg: string } | null = account.needsLoginReason
    ? { text: account.needsLoginReason, fg: C.red }
    : account.resetText && windows.length === 0
      ? { text: account.resetText, fg: C.yellow }
      : account.stateUnreadable
        ? { text: "state unreadable — ranked last, never assumed fresh", fg: C.yellow }
        : null;
  return (
    <box
      height={DETAIL_H}
      border
      borderStyle="single"
      borderColor={C.dim}
      title={` ${providerName} · ${label} `}
      backgroundColor={C.bgAlt}
      flexDirection="column"
      paddingX={1}
    >
      <text>
        <span fg={C.blue} attributes={A.bold}>
          {"Account: "}
        </span>
        <span fg={C.strong} attributes={A.bold}>
          {label}
        </span>
        {account.legacy && <span fg={C.dim}>{" (legacy file)"}</span>}
        {account.identity && <span fg={C.fgMuted}>{`  ${account.identity}`}</span>}
        {account.plan && <span fg={C.dim}>{`  ${account.plan}`}</span>}
      </text>
      <text>
        <span fg={C.blue} attributes={A.bold}>
          {"Status:  "}
        </span>
        <span fg={statusFg} attributes={A.bold}>
          {status.text}
        </span>
        {account.preferred && <span fg={C.green}>{" · used first"}</span>}
        <span fg={C.dim}>{`   ${account.lastSeen}`}</span>
      </text>
      {account.usage.kind === "unknown" ? (
        <text>
          <span fg={C.blue} attributes={A.bold}>
            {"Usage:   "}
          </span>
          <span fg={C.dim}>{account.usage.text}</span>
        </text>
      ) : (
        // Five content lines in all: at most two windows here.
        windows
          .slice(0, 2)
          .map((w, i) => (
            <text key={w.text}>
              <span fg={C.blue} attributes={A.bold}>
                {i === 0 ? "Usage:   " : "         "}
              </span>
              <span fg={w.overThreshold ? C.yellow : C.strong}>{w.detail}</span>
            </text>
          ))
      )}
      {note &&
        wrapToLines(note.text, width - 4, 1).map((line) => (
          <text key={line}>
            <span fg={note.fg}>{line}</span>
          </text>
        ))}
      <text>
        <span fg={C.blue} attributes={A.bold}>
          {"Login:   "}
        </span>
        <span fg={C.fgMuted}>{"press l to run "}</span>
        <span fg={C.cyan}>{account.loginCommand}</span>
      </text>
    </box>
  );
}

export function ProviderDetail({
  selectedProvider,
  selectedAccount,
  mode,
  inputValue,
  setInputValue,
  width,
  hasCfgKey,
  hasEnvKey,
  hasKey,
  authSource,
  isOpKey,
  isKcKey,
  hasKcKey,
  vaultKeySource,
  vaultKeyMask,
  replacementKeyMask,
  replacementKeySource,
  keySaveTarget,
  credentialNote,
  cfgKeyMask,
  envKeyMask,
  activeEndpoint,
  testResults,
  isInputMode,
}: ProviderDetailProps) {
  // Show the mask of the key that's ACTUALLY being used at runtime.
  // process.env wins over config in the resolver, so env is shown first when both exist.
  const isOAuth = authSource === "oauth";
  const displayKey = resolveProviderDetailKeyDisplay({
    isLocal: !!selectedProvider.isLocal,
    isReady: hasKey,
    authSource,
    hasEnvKey,
    hasCfgKey,
    envKeyMask,
    cfgKeyMask,
    ...(vaultKeySource ? { vaultKeySource } : {}),
    ...(vaultKeyMask ? { vaultKeyMask } : {}),
    ...(replacementKeyMask ? { replacementKeyMask } : {}),
  });
  // `isKcKey` is tested BEFORE `isOpKey` (inside) because the keychain is
  // resolved first, so when both vaults could supply this variable the keychain
  // is the one that did.
  const fromSources = resolveProviderDetailSources({
    hasEnvKey,
    hasCfgKey,
    isKcKey,
    isOpKey,
    hasKcKey,
    ...(vaultKeySource ? { vaultKeySource } : {}),
    ...(replacementKeySource ? { replacementSource: replacementKeySource } : {}),
  });

  if (isInputMode) {
    return (
      <box
        height={DETAIL_H}
        border
        borderStyle="single"
        borderColor={C.focusBorder}
        title={
          mode === "input_key"
            ? ` Set ${providerSetLabel(selectedProvider) === "project" ? "Project" : "API Key"} — ${selectedProvider.displayName} → ${keySaveTarget} `
            : ` Set Endpoint — ${selectedProvider.displayName} `
        }
        backgroundColor={C.bg}
        flexDirection="column"
        paddingX={1}
      >
        <text>
          <span fg={C.green} attributes={A.bold}>
            Enter{" "}
          </span>
          <span fg={C.fgMuted}>to save · </span>
          <span fg={C.red} attributes={A.bold}>
            Esc{" "}
          </span>
          <span fg={C.fgMuted}>to cancel</span>
        </text>
        <box flexDirection="row">
          <text>
            <span fg={C.green} attributes={A.bold}>
              &gt;{" "}
            </span>
          </text>
          <input
            value={inputValue}
            // onInput fires on every keystroke; onChange only fires on blur
            // or the input's own submit (which doesn't happen here because
            // our useKeyboard handler intercepts Enter first). Without this
            // the parent's inputValue stays at the prefilled value and the
            // user's edits are lost when they press Enter.
            onInput={setInputValue}
            onChange={setInputValue}
            focused={true}
            width={width - 8}
            backgroundColor={C.bgHighlight}
            textColor={C.strong}
          />
        </box>
      </box>
    );
  }

  if (selectedAccount) {
    return (
      <AccountDetail
        providerName={selectedProvider.displayName}
        account={selectedAccount}
        width={width}
      />
    );
  }

  const tr = testResults[selectedProvider.name];

  // The provider's OWN sentence, given lines of its own below.
  //
  // It used to share the "Test:" line, clipped to `width - 16`, which is where
  // the part that names the cause went missing: MiniMax Coding's `429 "Token
  // Plan usage limit reached: Upgrade your Token Plan or purchase Credits for
  // more usage. (2056)"` reached the user as "out of credit · 429 · 2371ms —
  // MiniMax". The status is a bucket; this sentence is the diagnosis, and it is
  // the only place the plan and the way out are named.
  //
  // `providerMessage` rather than `error` because the row directly above
  // already prints the `<state> · <status> · <ms>` prefix that `error` repeats.
  // `error` remains the fallback for states with no upstream message to quote
  // (a local server that is not running, a proxy that never answered), where
  // the rendered line IS the explanation.
  //
  // `Desc:` and `Get Key:` yield their lines to make room (see below). Nothing
  // is lost: both appear elsewhere, and this text appears nowhere else.
  const failureText =
    tr && (tr.status === "failed" || tr.status === "unavailable")
      ? (tr.providerMessage ?? tr.error)
      : undefined;
  const noteLines = credentialNote ? credentialNoteLines(credentialNote, width, !!failureText) : [];

  return (
    <box
      height={DETAIL_H}
      border
      borderStyle="single"
      borderColor={C.dim}
      title={` ${selectedProvider.displayName} `}
      backgroundColor={C.bgAlt}
      flexDirection="column"
      paddingX={1}
    >
      {/*
        Single-row line: Status + Key + source breakdown.
        Source labels enumerate every place this key is found (env, config),
        in runtime precedence order. The runtime-active source is tagged
        `(used)`; a shadowed source is tagged `(shadowed)` so the user
        knows their `s`-saved config key isn't taking effect.

        Packed into ONE <text> row to fit inside DETAIL_H=7 (5 content
        rows: this + URL + Desc + Get Key + Test). All literal whitespace
        goes inside `{...}` to avoid JSX whitespace trimming.
      */}
      <text>
        <span fg={C.blue} attributes={A.bold}>
          {"Status: "}
        </span>
        {hasKey ? (
          <span fg={C.green} attributes={A.bold}>
            {"● Ready"}
          </span>
        ) : (
          <span fg={C.fgMuted}>{"○ Not configured"}</span>
        )}
        <span fg={C.dim}>{"   "}</span>
        <span fg={C.blue} attributes={A.bold}>
          {"Key: "}
        </span>
        <span fg={C.green}>{displayKey}</span>
        {/* Unconfigured keyed provider: name the exact env var(s) claudish
            expects, so "Not configured" is actionable without leaving the TUI.
            Fits here because the "From:" segment only renders when a key IS
            set — the two never share the row. */}
        {!hasKey &&
          !selectedProvider.isLocal &&
          selectedProvider.apiKeyEnvVar &&
          !credentialNote && (
            <>
              <span fg={C.dim}>{"   "}</span>
              <span fg={C.blue} attributes={A.bold}>
                {"Env: "}
              </span>
              <span fg={C.yellow}>
                {[selectedProvider.apiKeyEnvVar, ...(selectedProvider.aliases ?? [])].join(" | ")}
              </span>
            </>
          )}
        {hasKey && selectedProvider.isLocal && (
          <>
            <span fg={C.dim}>{"   "}</span>
            <span fg={C.blue} attributes={A.bold}>
              {"From: "}
            </span>
            <span fg={C.green} attributes={A.bold}>
              {"global config"}
            </span>
          </>
        )}
        {/* OAuth branch FIRST among the non-local sources. Without it an
            OAuth-only provider reaches the env/cfg block below, where both
            flags are false and "From: " renders with nothing after it. */}
        {hasKey && !selectedProvider.isLocal && isOAuth && !credentialNote && (
          <>
            <span fg={C.dim}>{"   "}</span>
            <span fg={C.blue} attributes={A.bold}>
              {"From: "}
            </span>
            <span fg={C.cyan} attributes={A.bold}>
              {"oauth"}
            </span>
            <span fg={C.fgMuted}>{" (used)"}</span>
          </>
        )}
        {hasKey && !selectedProvider.isLocal && isOAuth && !credentialNote && (
          <>
            <span fg={C.dim}>{"   "}</span>
            <span fg={C.blue} attributes={A.bold}>
              {"From: "}
            </span>
            <span fg={C.green} attributes={A.bold}>
              {"OAuth"}
            </span>
          </>
        )}
        {hasKey && !selectedProvider.isLocal && !isOAuth && !credentialNote && (
          <>
            <span fg={C.dim}>{"   "}</span>
            <span fg={C.blue} attributes={A.bold}>
              {"From: "}
            </span>
            {/* Every store holding a key, the signing one first. A keychain
                item that is not the runtime value is named too: otherwise `x`
                reporting "removed from macOS Keychain" would come as a surprise
                on a row that never mentioned one. */}
            {fromSources.flatMap((source, i) => [
              ...(i > 0
                ? [
                    <span key={`${source.label}-sep`} fg={C.fgMuted}>
                      {" + "}
                    </span>,
                  ]
                : []),
              <span
                key={source.label}
                fg={source.used ? C.green : C.fgMuted}
                attributes={A.boldIf(source.used)}
              >
                {source.label}
              </span>,
              <span key={`${source.label}-state`} fg={C.fgMuted}>
                {source.used ? " (used)" : " (shadowed)"}
              </span>,
            ])}
          </>
        )}
      </text>
      {/* Replaces the `Env:` / `From:` segments above for a provider whose
          credential is not an environment variable — it names the source
          precisely (which project, from the ADC file or `gcloud config`) or, when
          nothing resolved, both remedies. */}
      {noteLines.map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional slices of one string
        <text key={i}>
          <span fg={C.blue} attributes={A.bold}>
            {i === 0 ? "Auth:  " : "       "}
          </span>
          <span fg={hasKey ? C.green : C.yellow}>{line}</span>
        </text>
      ))}
      {/* The API endpoint, printed WITHOUT its scheme. It is not a web page:
          measured 2026-10-20, 17 of 28 provider endpoints answer a browser with
          404 or 421, and a terminal turns any `https://` into a link the user
          clicks while hunting for a key. The key page is `Get Key:` below. */}
      {selectedProvider.endpointEnvVar && (
        <text>
          <span fg={C.blue} attributes={A.bold}>
            API:{" "}
          </span>
          <span fg={C.cyan}>
            {(activeEndpoint || selectedProvider.defaultEndpoint || "default").replace(
              /^https?:\/\//,
              ""
            )}
          </span>
        </text>
      )}
      {/* Two Auth: lines use the description's row; the description remains in
          the list's DESCRIPTION column. */}
      {!failureText && noteLines.length < 2 && (
        <text>
          <span fg={C.blue} attributes={A.bold}>
            Desc:{" "}
          </span>
          <span fg={C.strong}>{selectedProvider.description}</span>
        </text>
      )}
      {/* `Desc:` and `Get Key:` both yield their line while a failure is on
          screen, which is what buys the message two lines inside a fixed
          DETAIL_H. Neither is lost: the description is in the row's
          DESCRIPTION column, and the key URL is one keypress away once the
          error has been read. The provider's sentence has nowhere else to go. */}
      {selectedProvider.keyUrl && !failureText && (
        <text>
          <span fg={C.blue} attributes={A.bold}>
            {/* "Get Key" is the wrong instruction for a provider that has no key
                to get — the URL is its console, not a key page. */}
            {credentialNote ? "Console: " : "Get Key: "}
          </span>
          <span fg={C.cyan}>{selectedProvider.keyUrl}</span>
        </text>
      )}
      {tr && (
        <text>
          <span fg={C.blue} attributes={A.bold}>
            {"Test:  "}
          </span>
          {tr.status === "testing" && (
            <span fg={C.yellow} attributes={A.bold}>
              {"◌ testing..."}
            </span>
          )}
          {tr.status === "valid" && (
            <>
              <span fg={C.green} attributes={A.bold}>
                {"● valid"}
              </span>
              {tr.ms !== undefined && <span fg={C.dim}>{`  ${tr.ms}ms`}</span>}
              <span fg={C.fgMuted}>
                {validTestNote({
                  isLocal: !!selectedProvider.isLocal,
                  credential:
                    isOAuth || selectedProvider.catalogName === "vertex" ? "login" : "key",
                })}
              </span>
            </>
          )}
          {/* The message itself is NOT here any more — it gets its own
              full-width line below, where the provider's sentence survives
              instead of being clipped to `width - 16`. */}
          {tr.status === "failed" && (
            <span fg={C.red} attributes={A.bold}>
              {"✗ failed"}
            </span>
          )}
          {tr.status === "unavailable" && (
            /* Not a failure — the server is off or has no chat model to probe.
               Neutral yellow, not red. */
            <span fg={C.yellow} attributes={A.bold}>
              {"○ unavailable"}
            </span>
          )}
        </text>
      )}
      {failureText &&
        wrapToLines(failureText, width - 4, 2).map((line, i) => (
          // Index key: these are positional slices of one string, not a
          // reorderable list, so the index IS the stable identity.
          // biome-ignore lint/suspicious/noArrayIndexKey: positional slices of one string
          <text key={i}>
            <span fg={tr?.status === "unavailable" ? C.yellow : C.red}>{line}</span>
          </text>
        ))}
    </box>
  );
}
