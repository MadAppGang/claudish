> Several subscriptions per claudish provider, switched automatically when one runs out: why the
> account list is read fail-closed, why availability is a configuration fact, why a failed
> subscription never falls through to a metered key, and why the refresh gate never runs unlocked.
>
> Indexed in [`README.md`](./README.md). Scenario matrix with mutations:
> [`accounts-validation.md`](./accounts-validation.md). Review history and evidence:
> [`../reports/multi-subscription-plan-review-2026-09.md`](../reports/multi-subscription-plan-review-2026-09.md).
> Siblings: [`keychain.md`](./keychain.md), [`onepassword.md`](./onepassword.md).

# Multi-subscription accounts

**Status:** Phases 0, 1 and **2a** are built, and Phase 2a **shipped in v14.5.0** (2026-10-25,
merge commit `8567bab8`, PR #351). The Codex pool is **on the request path**:
`makeCodexCredential()` installs `CodexPoolHalf`, HTTP quota rotation runs in `ComposedHandler`, and
the mutating `claudish add|login|remove|switch codex` verbs exist. Phase 2a is verified two ways. Targeted tests
drive the production factory, transport and handler in an isolated child against loopback OAuth,
token and metered listeners. A real two-account run on 2026-10-22 used the owner's legacy login
`default` and a second owned login `second`: after one `cx@` turn `default` read `7d 41%`; with
`switchAt` lowered to 30% the next turn selected `second` (`5h 0% · 7d 0%  active`). Rotation on a
real quota 429 was not exercised: claudish never exhausts an account on purpose. D8 (a real
in-stream `usage_limit_reached` capture) now gates Phase 2b, not a merge. **Phases 3 and 4 are
built**: the Claude pool is on the native request path for a launch that keeps the user's login
(*The Claude pool, as built*), and `claudish switch claude` switches Claude Code's own login
item under Claude Code's locks (*Switching Claude Code's login, as built*). Phase 2b and Phase 5 are
planned. Claude Code facts were measured against **2.1.312** in Phase V (2026-10-29) and re-checked
against **2.1.332** on 2026-12-01
([`claude-code-2.1.332-checks-2026-12-01.md`](../reports/claude-code-2.1.332-checks-2026-12-01.md)).
**Last updated:** 2026-12-01.

**Errors go through main's classifier.** Every failed sign, refresh, forced re-sign and
response-side accounts query is answered by `ComposedHandler.answerAuthFailure`
(`handlers/shared/auth-failure.ts`). A terminal Codex failure is 400 with
`x-claudish-auth-verdict: terminal`: an explicit `cx@` stops there, and a bare-name routing chain
moves to its next hop, metered included, with one stderr notice naming that hop's billing (owner
decision 2026-10-21, `9ace3fe5`; `routing.md`). A transient one is 503 (or the token host's real
429/5xx) with `x-claudish-auth-verdict: transient`, retried on the same hop and never advanced.
True pool exhaustion takes the verdict-free quota seam, which advances a bare chain with the
spent-allowance notice (`announceSpentAllowance`, naming both hops' billing). The table is in *The error surface, as
built*; anything below that says a chain "advances on 401" or names `mapAccountsError` describes
the pre-v13 design and is superseded.

A Claude Pro/Max or ChatGPT/Codex subscription runs out of its 5-hour or weekly window in the middle
of a working day, and users who pay for several want claudish to change account on its own. Before
this feature claudish held one credential per OAuth provider (`CodexOAuth` is a singleton over one
file). On the native Claude path it held none: `NativeHandler` forwarded Claude Code's own
`authorization` header and dropped every `anthropic-ratelimit-unified-*` header.

The finished feature keeps one **sticky** account per claudish provider, because the prompt cache
belongs to one account. It switches **before** a request when any window reaches its switch-at
(default 1.0, the window's limit, `DEFAULT_SWITCH_AT`, for Codex; 0.99 for Claude,
`CLAUDE_DEFAULT_SWITCH_AT`). On a quota rejection it marks the account exhausted until its reset and retries the
identical request **once** on the next account. When nothing is left, the error names every account
and its reset.

One rule carries the design; most of this document is the failure modes that forced it:

> Whether the metered arm is in play is decided ONCE, ahead of the credential chain, by a predicate
> over CONFIGURATION — never by an exception inside the chain, never by a catch above it, and never
> by an I/O result.

The cost is deliberate. A pooled user can no longer degrade silently to a working metered request,
so a claudish bug or an unreadable store becomes a visible failed request instead of an invisible
charge.

## Requirement ids

Decisions, rows and code comments cite these.

| Id | Requirement |
|---|---|
| F1 | Several accounts per claudish provider; version 1 is `native-anthropic` and `openai-codex` |
| F2 | One active, sticky account per claudish provider |
| F3 | Switch before a request at a switch-at (default 0.99 for every provider, 1 − the whole-percent reading quantum; overall and per window). The one rule: stay on the account in use until a window reaches its switch-at, then the usable account whose period window resets first; nothing usable: stay while the account can serve, never the least full (`policy.ts` `selectAmong`, `ai-docs/architecture/allowance.md`) |
| F4 | On a quota rejection, mark exhausted until reset and retry the identical request once. Anthropic: 429 with `anthropic-ratelimit-unified-status: rejected`. Codex: a 429/403 quota body, or in-stream `usage_limit_reached` before any content |
| F5 | When every account is spent, name each account and its reset, or say it needs a login |
| F6 | Usage comes from ordinary response headers; idle accounts are polled only in long-lived processes |
| F7 | `claudish login\|add\|remove\|switch\|usage\|stats` (*The account verbs*) |
| F8 | `switch claude <account>` also writes Claude Code's own Keychain item |
| F9 | The TUI Providers tab shows each account's usage, state and reset |
| F10 | Single-account users migrate with no action: `~/.claudish/codex-oauth.json` becomes account `default` |
| N1 | Every pooled OAuth artifact carries `arm: "oauth"`; exhaustion never falls through to `OPENAI_CODEX_API_KEY` |
| N2 | Concurrent processes share state on disk, written atomically under a lock |
| N3 | Exactly one process refreshes a given account; rotation must not lock the user out |
| N4 | No secret in config, output, exports or env vars |
| N5 | No test touches the real login Keychain; no `mock.module()` |
| N6 | Nothing changes for a user with one account |
| C1–C4 | Constraints: the terms-of-service gray area; `add claude --from-claude-code` ships beside claudish's own PKCE login (C2); Claude Code's facts are re-checked, never pinned silently; the unverified facts that became gates D1–D8 |

## Built and planned

```
V (spike) ──────────────┬──────────────────────────► 3 ──► 4*
                        │                            ▲
0(a..i) ────────────────┴──► 1 ──► 2 ──────────────► 5
D8 gates Phase 2b · D2 measured positive; D1/D3 moot under the switch rule (conditions: The switch rule)
4* ships under the switch rule; the D1/D2 table applies only if D2 turns negative
```

| Phase | Content | Status |
|---|---|---|
| **V** | Resolve D1–D8 against a scratch `CLAUDE_CONFIG_DIR`, into `ai-docs/reports/claude-oauth-facts-<date>.md` | **Run 2026-10-29 on 2.1.312**: [`claude-oauth-facts-2026-10-29.md`](../reports/claude-oauth-facts-2026-10-29.md) |
| **0** | Nine existing defects, below | **Built**, on the request path |
| **1** | `auth/accounts/*`; `subscriptionAccounts` in the config type, `loadConfig`'s allowlist and the Zod schema; read-only `claudish usage\|status [--json] [--refresh]` | **Built**, off the request path |
| **2a** | `CodexPoolHalf`; the three availability projections; routing retention of a failed Codex candidate; HTTP 429/403 quota rotation at the Codex status swap; the capacity-remaining 429; the narrow quota seam in `error-surface.ts`; outcomes and `CLAUDISH_ACCOUNTS_LOG`; false-mode stream marking; the mutating `account … codex` verbs; legacy enrollment and durable suppression; the shared config lock | **Shipped** in v14.5.0, on the request path; loopback-verified by targeted tests and a real two-account run (2026-10-22) |
| **MTL-372** | The legacy Codex file move into the Keychain (*The legacy file move into the Keychain*): `moveLegacyLogin` and its request-path trigger; `claudish login codex` saves a `keychain` row; the mutating account verbs move first; the two transient branches for readers racing the move; the quota and display readers on the account list | **Built** (commits `a107eea8` … `e78716bb`), not released. `claudish remove codex` is unchanged (the planned one-row removal was dropped) |
| **2b** | D8 capture; extended stream watch and in-stream rotation; T-C7, T-M3, T-L1 against the capture | Planned; gated on D8 |
| **3** | `auth/claude-oauth.ts` (the profile read), `add\|login claude` through Claude Code's own login (`claude-harness-login.ts`; claudish's own PKCE login was removed), the owner rule (`claude-ownership.ts`, `commitOwnership`), the native swap and its one retry (`native-account-swap.ts`), inbound attribution (`bindInboundBearer`), the launch pool scope (`nativePoolScopeFor`), `account import\|add\|login claude` and the row verbs | **Built**, on the request path for a launch that keeps the user's login |
| **4** | `claude-code-credentials.ts` (the item grant, reads, the writer, Claude Code's locks), the journalled `switch claude` and its recovery (`claude-handoff.ts`), the four handoff faults. The dual-store refresh is not built: under the switch rule claudish never refreshes the account in Claude Code's item | **Built**. D2 re-measured positive on 2.1.332 (2026-12-01) |
| **5** | Idle polling, statusline labels, the TUI Accounts block, a `docs/` page, the live run | Planned |

Phase 0, each item independent of the feature:

| | Defect | Fix |
|---|---|---|
| (a) | the Codex token file was written truncate-first; a crash left a zero-byte file and a logged-out user | `atomic-write.ts`: temp, `fsync`, explicit `chmod 0600` (the umask masks `openSync`'s mode), rename, directory `fsync` |
| (b) | no cross-process lock | `file-lock.ts`, `refresh-lock.ts`, `state-lock.ts` |
| (c) | a Codex 401 dead-ended at 400 | re-sign through main's `forceRefreshAuth(ctx)`, which `OpenAICodexTransport` implements as a forced `signRequest` carrying `pin`, `rejected` and `requireOAuth` (the one re-sign path since the v14 rebase), rebuilding endpoint and headers from the returned binding; main's `isSameCredentialSilo` backstop refuses to resend under another account — only on `arm: "oauth"`, since re-signing a bad api key would trade the inline 400 for a retryable 401 (#148) |
| (d) | the artifact lived on the shared transport, so concurrent turns could sign with each other's credentials | `signRequest()` returns it; `handle()` holds it as a local `AuthBinding` (main's shape), passed to `transformPayload`, `getEndpoint` and `getHeaders` |
| (e) | in-stream `usage_limit_reached` froze into the transcript as `[API Error: …]` | a `quota` sniffer verdict, surfaced as 400 with `upstream_status: 429` |
| (f) | `NativeHandler` dropped the plan-window headers | `anthropic-ratelimit-*`, `retry-after` and request ids pass through on both branches; the body is serialized once |
| (g) | `count_tokens` republished a 401 as a 200 | signs like `/v1/messages`, keeps the status |
| (h) | the hardcoded Keychain service missed the `CLAUDE_CONFIG_DIR` hash suffix | `claudeCodeSecureStorageServices("-credentials", env, cwd)` (`claude-code-facts.ts`), which lists every candidate service; a caller that needs one item uses `claudeCodeItemBinding`, null unless exactly one candidate remains |
| (i) | no way to point the real binary at a fake upstream | the loopback-only `CLAUDISH_TEST_UPSTREAM` and the `CLAUDISH_ACCOUNTS_FAULT` vocabulary |

**On the request path:** everything in Phase 0 and Phase 2a. The Codex credential's primary half is
`CodexPoolHalf`, whose `isAvailable()` is the registry's presence fact, not
`CodexOAuth.hasCredentials()`. Every `CodexOAuth` refresh still runs through
`withRefreshGate("openai-codex", "legacy-codex", …)` (fix A1), the same lock file the pool uses for
the synthesized legacy account and for an enrolled `legacy-codex-file` row, whatever that row's
generated id.

**The migration population (F10, N6).** When the registry reports the synthesized legacy account,
no configured rows and no suppression marker, `CodexPoolHalf` delegates signing verbatim to the old
`CodexOAuthHalf` and returns its artifact **without `account`**, so rotation and outcomes never
activate for a single-login user. `requireOAuth` and `forceRefresh` are forwarded unchanged. The
registry is consulted **first**, so what decides the request is the registry's view of
`codex-oauth.json`:

| `~/.claudish/codex-oauth.json`, no Codex rows | Registry | The request |
|---|---|---|
| no file: `stat` fails `ENOENT`/`ENOTDIR` | absent | api-key half, as before |
| readable, but names no refresh token | absent ("present-and-empty") | api-key half |
| `EACCES` on the file or its parent, `EIO`, `EMFILE`; or truncated, empty or invalid JSON | failed; with no last-known-good, throws `AccountListUnavailableError` | **503**, `upstream_status: 503`, verdict `transient`, naming the source. Never the key |
| a readable login | present | delegated to `CodexOAuth`, `arm: "oauth"`, byte-identical to the pre-2a build |

The third row is the **N6 exception** owner question 3 accepted: before 2a the singleton answered a
terminal 400 naming `claudish login codex`; the registry now answers a transient 503, because it
cannot tell an `EMFILE` from damage. `config.json` follows the same rule with one split: an I/O
failure is the transient 503, but malformed JSON or an invalid `subscriptionAccounts` block is
`AccountListInvalidError`, a terminal 400 naming the file and field. That applies to **every**
`cx@` user, legacy-only and API-key-only included, because the registry reads `config.json` before
deciding anything. With a last-known-good list, the request is served from it and the failure is
exposed as a diagnostic. An I/O failure is never cached and a parse failure is cached only against
the file's stamp, so the next readable request after a repair recovers with no restart.

**While `config.json` is failed, the legacy source is not advanced** (`refreshLegacySource`). The
copy that decides whether the file matters is the stale config: before the move it has 0 rows and
no marker, so a fresh read of the file finds it absent (M8 deleted it), and the snapshot combined
the OLD config with the NEW file state: 0 Codex accounts and no throw. `CodexPoolHalf.isAvailable()`
then answered false and the composite signed `OPENAI_CODEX_API_KEY`, metered (MTL-372 review round
3). Now the legacy copy that was current with the config copy is served with it, and the legacy
source reports `failed` ("not re-read while the account list config cannot be read"). With no such
copy, a Codex snapshot throws `AccountListUnavailableError` (503), as a cold failure does; the
Claude scope still ignores the legacy source. The file is re-read as soon as the config reads.

**Since MTL-372 this population is smaller.** On a Keychain platform with the default config, the
first Codex sign of a process starts the legacy file move in the background, and `claudish login
codex` and the mutating account verbs run it first. After the move the user has one `keychain` row
and no file, so the pool signs. The synthesized legacy account, and the delegation above, remain
in three places only: a platform with no Keychain (or `CLAUDISH_DISABLE_KEYCHAIN=1`), an alternate
config, and a process that has not reached its first Codex sign yet (or whose move was deferred).
See *The legacy file move into the Keychain*.

## Where things live

```
~/.claudish/config.json                                   subscriptionAccounts — the account list, no secrets
~/.claudish/codex-oauth.json                              the LEGACY Codex account; moved into the Keychain on macOS (MTL-372)
~/.claudish/accounts/state.json                   (0600)  usage, exhaustedUntil, needsReauth, owner, active
~/.claudish/accounts/state.lock                           guards state.json's read-modify-write
~/.claudish/accounts/locks/<provider>/<id>.lock           the refresh gate, one per account
~/.claudish/accounts/tokens/<provider>/<id>.json  (0600)  the file token store (directory 0700)
Keychain service "claudish-accounts", account "<provider>:<id>"   one JSON blob per account
```

```jsonc
"subscriptionAccounts": {
  "openai-codex": {
    "generation": 3,
    "switchAt": 0.9,
    "switchAtByWindow": { "primary": 0.8 },
    "noticeAcceptedAt": "2026-10-22T09:00:00Z",
    "legacyCodexSuppressed": true,          // set by removing the legacy login, or by its move; see below
    "accounts": [
      { "id": "a1b2c3d4e5f6", "label": "work", "store": "keychain",
        "addedAt": "2026-09-01T10:00:00Z", "identity": { "plan": "pro" } }
    ]
  }
}
```

`subscriptionAccounts` is owned by the file on disk, never by an in-memory config object: see
*Config ownership* below.

`id` is generated and opaque (`^[a-z0-9]{12}$`) because it is interpolated into two paths; both
`registry.ts` and `paths.ts` refuse any other. `label` is the user-facing handle and the only thing a
command line names. The provider is in the **path**, not the filename, because two claudish
providers can mint the same id (V15). The synthesized legacy account's id is `legacy-codex` —
outside the pattern, so no configured account can collide with it — and its label is `default`.

A label matches `^\w[\w@+. -]{0,63}$`: ASCII letters, digits, `_`, `@`, `+`, `.`, `-` and space, the
first character a letter, digit or underscore, 64 characters at most. The pattern, its rule sentence
and the label derivation live in `auth/accounts/account-label.ts` alone; `types.ts` re-exports the
constant and `config-schema.ts` imports it, so the schema, the entry invariants and the ledger row
guard cannot disagree. Widening only one copy would make a saved email label fail schema parse.

**`owner` lives in `state.json` alone.** Two documents holding the named refresher, with no rule for
which wins, is how two processes come to choose different refresh protocols.

## Who pays: the single decision point

```mermaid
flowchart TD
  sign["OpenAICodexTransport.signRequest(ctx)"] --> comp["CompositeCredentialProvider.getRequestAuth()"]
  comp -- "ctx.requireOAuth" --> lease
  comp -- "otherwise" --> avail{"CodexPoolHalf.isAvailable()<br/>registry.hasConfiguredAccounts"}
  avail -- "false: confirmed no account" --> metered["api-key half: OPENAI_CODEX_API_KEY<br/>arm api-key, metered"]
  avail -- "throws: list unreadable / invalid" --> typed["typed 503 transient / 400 terminal<br/>never the key"]
  avail -- "true" --> lease["CodexPoolHalf.getRequestAuth()<br/>pool lease, or legacy delegation"]
  lease -- "arm: oauth" --> check{"pre-record check in signRequest"}
  check -- "accepted" --> sub["recordSignedArm(subscription)<br/>chatgpt.com/backend-api"]
  check -- "non-OAuth where OAuth is reserved" --> escape["MeteredEscapeError, terminal 400<br/>nothing recorded, nothing sent"]
  lease -- "throws: exhausted, needs login, store unreadable" --> typed
```

### One configuration fact, three consumer contracts

```ts
registry.hasConfiguredAccounts("openai-codex")   // the presence fact
  == ≥1 Codex row in config.subscriptionAccounts["openai-codex"].accounts, ENABLED OR NOT
     OR (no rows, not suppressed, and a readable legacy ~/.claudish/codex-oauth.json)
```

No Keychain call, no token file, no `await`: it stats the two account-list documents and re-reads
one only when its stamp changed. One computation feeds three consumers, which answer an unknown
list differently on purpose:

| Consumer | Configured / absent | Cold unreadable or invalid, no last-known-good |
|---|---|---|
| **Sign-time availability:** `CodexPoolHalf.isAvailable()`, `AccountPool.hasAnyCredentials()` | true / false | **throws** `AccountListUnavailableError` (I/O) or `AccountListInvalidError` (malformed `config.json`) |
| **Transport safety:** `OpenAICodexTransport.poolConfigured()` | true / false | **true**, never throws: an unknown list reserves the subscription side |
| **Unsigned billing:** the registered Codex probe in `billing-probe.ts` | SUB / metered | **SUB**, never throws: a conservative label, not evidence that signing can succeed |

The last two are `registry.mayHaveConfiguredAccounts()`, which catches and answers true. The probe
still reads the signed-arm record **first** (what did sign beats what would), and an unexpected
throw from a registered Codex callback is contained as SUB both in `installBillingProbes` and in
the auth-free pricing leaf (`remote-provider-types.ts`). A genuinely unregistered probe keeps the
old metered default. The singleton disjunct is gone (M4): `CodexOAuth.hasCredentials()` is no
longer anyone's billing oracle.

**A disabled row still reserves OAuth** (owner question 2). `enabled` is a selection predicate, not
presence: disabling the last row, or the whole pool, gives `NoUsableAccountError` and never signs the
key. Only `remove` makes the key effective, and it says so. **Suppression with zero rows is
confirmed absence**: after the legacy login is removed, a NEW request may sign the key.

Two escapes shaped presence, both found in plan review:

1. **The transport catch.** `refreshAuth()` was `try { … } catch { this.cachedAuth = null }`, and a
   null artifact meant `api.openai.com`, `Bearer $OPENAI_CODEX_API_KEY` and a `metered` record.
   Phase 0 replaced it with `signRequest()`, which has **no** `try/catch`, and review fix F11
   deleted the Codex `refreshAuth()` bridge and `legacyAuth` outright.
2. **The availability contract.** `CredentialProvider.isAvailable` is documented "never throws — a
   1Password auth failure resolves to false". Revision 1 computed the predicate from stored token
   material, so a locked Keychain, a denied ACL or an `EIO` became `false`, and the composite took
   the api-key half.

So availability answers a **configuration** question. Exhaustion, `needsReauth` and an unreadable
token store are **readiness** facts and never lower it; `false` means only "no OAuth configured".

`CodexPoolHalf.isAvailable()` **may throw** — a deliberate departure from the never-throws contract,
which exists so a 1Password prompt failure cannot take the server down and predates any provider
using availability to pick between a free and a paid credential. Where the answer decides who pays,
"unknown" must resolve to the safe side, and the only way to say it through a `Promise<boolean>` is
to throw. The throw is safe: `makeCodexCredential()` passes no `fallbackSignal`, so the composite
rethrows, and `CredentialAuthority.getRequestAuth` does not catch. `CodexPoolHalf` is the only
provider permitted this.

### The request's OAuth latch and the nets

Configuration can change mid-request: a row removed by `remove`, a `claudish remove codex`,
a config file going unreadable. So the handler keeps one request-scoped `state.requireOAuth`, set
once any accepted artifact has `arm: "oauth"` and never cleared, and every later sign (rotation,
401 forced re-sign, a Responses retry leg's re-sign, which is also pinned to the turn's account)
forwards it. Four independent checks enforce it:

- **Composite dispatch.** For `openai-codex` with `requireOAuth`, the composite calls the primary
  **before** asking availability, so a removed pool cannot select the key half. It rejects an
  artifact that is not `oauth`, or names an account of another claudish provider (F12).
- **The pool half.** With no pin and no configured rows under `requireOAuth`, it throws
  `MeteredEscapeError` ("the account list disappeared during this request"); a pin is always
  validated by acquisition, so a removed pinned account is an account error, not a fallback.
- **The transport, before the arm is recorded.** `signRequest` throws `MeteredEscapeError` when
  `requireOAuth || poolConfigured() || signed.account` holds and the artifact is not a Codex OAuth
  artifact. Nothing is recorded, so a rejected artifact can never poison the billing record.
  `recordSignedArm` is written here and nowhere else, from the accepted `auth.arm`.
- **The handler, before fetch.** `attempt()` repeats the check with `state.requireOAuth ||
  poolConfigured()`, independent of the transport. A post-record backstop that does fire returns
  its terminal 400 verbatim: the metered record makes the probe answer metered, so
  `FallbackHandler` does not continue.

Parameter, network and overload re-issues reuse the already-accepted artifact; they never re-sign.

### Routing keeps a failed Codex candidate

`applyCandidateFilters` drops every `failed` readiness verdict, which for Codex would route a bare
`gpt-*` straight to a metered hop when the account list is merely unreadable. The authority now
attaches `failureReason: "accounts-list"` to a readiness failure caused by
`AccountListUnavailableError` or `AccountListInvalidError` only, and `routing-rules.ts`
(`isCodexAccountsFailure`) keeps that candidate at its original position, with its diagnostic,
neither skipped nor reported as no-credential. Its availability stays unknown, with no discovery
call, so cached not-served evidence cannot remove it either. The handler then answers the typed
503 or 400. Other providers' failed credentials are filtered as before; no text is parsed.

The proxy used to sign every API-key-named transport at construction. For Codex that leased once
at startup and, with a cold failed list, threw outside the classifier as a proxy 500. Codex now asks
non-leasing readiness at construction: confirmed absence keeps the no-credential refusal, a failed
list reaches the handler, and signing happens per request.

## The account list is read fail-closed

When the design was written, both of the repo's existing accessors answered a read **failure** with
**absence**. `loadConfig()` still does: it returns `{...DEFAULT_CONFIG}` on any read or parse error,
leaving `subscriptionAccounts` undefined. `CodexOAuth.loadCredentials()` returned `null`, which
`hasCredentials()` read as "no credentials". Either made the predicate false and billed a flat-rate
user per token. Round 3 found this unanimously, after revision 2 had called the predicate one that
"cannot fail" — true of the predicate, false of its two inputs. The V16b fix made `CodexOAuth`
record the failure instead, but its answer was still not the registry's (no last-known-good list,
no throw). Since 2a the registry is consulted before the facade, so the registry's answer is the
one a request gets (the migration table above).

`registry.ts` therefore calls neither. It parses both documents itself:

| Outcome | Decided by | Answer |
|---|---|---|
| **present** | read, parsed and valid | the account list as written |
| **absent** | `stat` gives `ENOENT` or `ENOTDIR`, and nothing else | a legitimately empty list |
| **failed** | any other `stat` error; any read, parse or validation error | the last known-good list; with none, **throw**: `AccountListUnavailableError` (transient 503) for an I/O failure of either source and for a malformed legacy file; `AccountListInvalidError` (terminal 400) for malformed JSON or an invalid account block in `config.json` |

```
Could not read the <path> account list: <detail>. Refusing to treat an unreadable account list as an empty one.
Invalid account list in <path>: <field>: <problem>. Repair the named config field.
```

The failure carries its source, actual path and type (`io` or `invalid`) as structured fields, never
inferred from message words. A JSON syntax diagnostic says `invalid JSON` instead of echoing source
bytes, which may hold a secret. Malformed `config.json` is terminal because repeating a 503 forever
would hide a file only the user can repair; a malformed legacy file stays transient, the disclosed
N6 exception.

- **`existsSync` is not an absence test.** It answers `false` for a permission-denied parent, which
  read an unreadable directory as "no accounts" (B1). The token stores follow the same rule, and so
  does `CodexOAuth`'s own read of the legacy file since the V16b fix.
- **The stamp is recorded only after the bytes were read.** A transient `EACCES` or `EMFILE` is
  retried on the next answer instead of cached until the file changes. A parse or validation failure
  *is* cached against `{mtimeMs, size, ino}`, being a pure function of the bytes.
- **Validation rejects; it never drops or accepts.** After `SubscriptionAccountsSchema`: the id
  pattern, unique ids, at most one Codex row on the legacy store (one refresh token, two gates) and
  none on Claude, and only `switchAtByWindow` keys the usage layer can produce. A bad entry fails
  the whole read and names the field. Dropping it silently changes who pays; accepting it silently
  never applies.
- **`snapshot(scope)` narrows which failure is fatal.** An unreadable legacy file fails Codex
  answers closed and leaves Claude answers alone. `config.json` carries both, so its failure is
  always fatal.
- **The legacy account is synthesized in memory, only when no Codex account is configured and
  `legacyCodexSuppressed` is not set**, and is never written into `config.json` by a read. That
  covers the whole F10 migration base with zero user action. Once rows exist, or the marker is set,
  the legacy file is ignored entirely: even an unreadable leftover cannot fail an independent pool.
- **`subscriptionAccounts` is in `loadConfig`'s allowlist.** Without it the account list survives
  until the first global save and is then dropped, and every request signs metered.

## No metered fall-through when a subscription fails

**Decision 10**, built for both populations. On the legacy path, fix A4 makes every `CodexOAuth`
refresh failure throw `CodexOAuthRefreshError` (`terminal`, `upstreamStatus: 401`, one line naming
`claudish login codex`), surfaced as an inline 400. On the pool, every failure is a typed accounts
error from the table below, and none of them, nor any catch above them, returns an api-key
artifact.

User-visible consequence: someone whose ChatGPT login has expired **and** who has
`OPENAI_CODEX_API_KEY` set used to be served silently on that metered key; they now get the error.
A user with no OAuth login at all (no rows, and no file or one naming no refresh token) still signs
with the key: the composite's api-key half returns an artifact rather than throwing.

Within `openai-codex` there is no fall-through and no config flag to enable one: the request's own
api-key half never signs after its OAuth arm failed. A **bare** `gpt-*` name is a routing chain of
OTHER hops, and what happens there depends on the answer's verdict:

- **Terminal credential failure** (`NeedsReauthError`, `NoUsableAccountError`,
  `AccountListInvalidError`, a pre-record `MeteredEscapeError`): main's rule since `9ace3fe5`
  (owner, 2026-10-21). The chain moves to its next hop, whatever that hop bills, and
  `announceCredentialRejection` prints one stderr line per provider and status naming the next hop
  and its billing, with the login hint. `FallbackHandler` asks `isSubscriptionProvider("openai-codex")`,
  which the registered probe answers SUB for a configured pool, so these errors count as a
  subscription's rejection. If no hop serves, the chain answers `all_providers_failed` with the
  first rejection's message; a rejection that was the only failure returns its own 400. The rule it
  replaced (v13) continued only to subscription candidates.
- **Transient failure**: returned verbatim and retried on the same hop, even behind an earlier
  failed candidate, with no cost warning.
- **True pool exhaustion** (`AllAccountsExhaustedError`): decision 1, the only answer that may advance
  onto a metered hop, with the spent-allowance notice (`announceSpentAllowance`, naming both hops' billing). An explicit `cx@` stops with the message.

## The refresh gate never runs unlocked

A refresh that proceeds unlocked is two exchanges against a server that rotates refresh tokens: the
second presenter gets `invalid_grant` and the account is logged out. The 1Password handshake lock
wants the opposite — "an OPTIMISATION OF WHEN, not a gate on WHETHER" — and runs its work unlocked on
timeout or any filesystem error. Round 1 found, unanimously, that the first design had extracted
exactly that lock for token refresh.

`file-lock.ts` therefore makes the failure semantics the **caller's** choice,
`withFileLock(path, {onUnavailable: "fail" | "proceed"}, work)`, with **no default**: choosing it
silently is the mistake copying the nearest precedent produces. `refresh-lock.ts` has no proceed
mode at all.

| Property | Refresh gate | `state.lock` |
|---|---|---|
| Path | `accounts/locks/<provider>/<id>.lock` | `accounts/state.lock` |
| Create | `openSync(path, "wx")`, mode 0600 | same |
| Acquire timeout | **20 s**, polled at 50 ms + jitter | **2 s**, polled at 25 ms + jitter |
| Heartbeat | every **10 s**, for the **whole** hold | none; the hold is milliseconds |
| Stale TTL | **60 s**, six missed heartbeats | **10 s** |
| Dead holder | same host and `kill(pid, 0)` fails: stolen at once | same |
| Foreign host | never stolen, never waited out: `foreign-host` | same |
| On failure | `RefreshUnavailableError`, never unlocked | the caller drops the update, silently or loudly |

They fail differently on purpose. Failing a turn because an **exhaustion mark** could not be written
is worse than the mark arriving late; failing a **refresh** because the gate was held is better than
two refreshes.

When the gate cannot be taken, the waiter re-reads the store **uncached**. If the `generation`
advanced and the token is fresh, the holder persisted while it waited, and that is success.
Otherwise it raises `RefreshUnavailableError`: transient, with no quota wording, so it can never
pass for exhaustion. Beyond that:

- **An unwritable lock directory disables refresh** ("refresh disabled"). There is no bypass env
  var; `CLAUDISH_NO_OP_HANDSHAKE_LOCK` belongs to 1Password.
- **Shared HOME across hosts is unsupported.** A remote holder's liveness is unobservable, so any TTL
  is a guess, and claiming exactly-once refresh across hosts would not be true.
- **`state.lock` is always innermost** and never held across a gate acquisition, so there is no
  deadlock to bound.
- **No lock is held across a browser.** `CodexOAuth.login()` takes no gate: it presents an
  authorization code, not the refresh token, and a completed browser login must never be discarded
  because a lock was busy (its config-lock check after the browser waits up to 15 s rather than
  failing). `claudish login codex <label>` runs PKCE with no lock, then holds the account's
  gate only for the final uncached, generation-aware token write and target revalidation.
- **The refresh side re-reads before it persists**, on both paths. `TokenManager` re-reads
  uncached after the exchange: newer material (generation or fingerprint moved) wins and is not
  overwritten; a store that vanished is never recreated (`NeedsReauthError`). Its account check is
  phased: **before the exchange** it refuses a removed, rebound or disabled row and propagates a
  typed list error; **after the exchange** it refuses only a confirmed removal or rebinding and
  ignores a list read failure, because the vendor has already rotated and refusing would discard the
  new grant and strand the journal.

The 1Password lock is untouched (decision 6). It keeps its own ~60 lines of `O_EXCL` code because it
also carries `lastHandshake`, `isAbandoned`, `peerHoldsHandshakeLock` and its bypass variable, none
of which belong to a renewable lease.

## Identity over properties

Several review findings had one shape: a check compared a **property** two different things can
share, where it needed an **identity** only one thing has.

| Where | The property that lied | The identity compared now |
|---|---|---|
| Lock release and fence | `pid`: two hosts sharing a HOME can hold the same pid, and a paused holder can resume after a steal | a 16-byte **nonce** per acquisition; release and `holdsLock()` compare `{host, pid, nonce}` |
| Forced refresh after a 401 (B6) | `expiresAt`: a revoked bearer looks fresh, so the gate holder handed the dead token back | `sha256(rejectedAccessToken)[0:16]`: under the gate the stored token is exchanged **if it is still that one**, whatever its expiry |
| Ambiguous write (B7) | `generation` and fingerprint: a journal write changes neither, so every ambiguous journal write resolved as committed | a random **`writeId`** minted per persist; committed iff it is on disk after an uncached re-read |
| Lock steal (B4) | "the holder I read": two waiters judge the same stale holder, both `rm`, and the second deletes the first's new lock | **rename** to a unique tombstone, then compare nonce, pid, host **and** `at`; a mismatch is restored with `link()`, which refuses to overwrite a third party. Release does the same |
| Heartbeat (B5) | the **path**: `holdsLock()` then `openSync(path, "r+")` could rewrite a successor's file | one positional write through the **descriptor** the acquire opened, padded to 256 bytes, no truncate; a late heartbeat lands on the orphaned inode |
| In-process refresh slot (A1) | "a flight is running": an unconditional `finally` nulled a newer flight | cleared only if it still holds that same promise |
| Absence (B1) | `existsSync() === false` | `stat` returning `ENOENT`/`ENOTDIR` |

B5 also fixed the empty lock file, which nobody could ever take. A failed holder write now unlinks
the file it created (checked by inode), and an unreadable record becomes stealable once the file's
own mtime is older than the stale TTL. A forced request single-flights as
`provider:id#forced:<fp>`, so it never joins a refresh whose result may be the rejected token.

**Residual.** `CodexOAuth`'s forced refresh is not given the rejected bearer; it approximates it by
"the token this process held when the refresh was requested". The worst case is one extra
*sequential* exchange, never a reuse. `SignRequestContext` now carries `rejected?: RequestAuth`, and
`CodexPoolHalf` passes its bearer to the pool as `rejectedAccessToken` (in memory only, never
logged); the delegated legacy facade still ignores it.

**Still open by construction: the T-C4 window.** The fence is a read followed by a write, so a
same-host holder suspended past 60 s *between* them can be replaced and still write. The fault
`steal-lock-after-fence` opens exactly that window, the write proceeds, and a post-write check logs
"(T-C4 window)". T-C4 has not run. If it shows two writers, the persist must consume the nonce
atomically: rename onto a path that embeds it, so the loser's rename targets a name nobody reads.

## Rotation persistence and `invalid_grant`

Every stored record carries `generation` (bumped on every persist) and
`fingerprint = sha256(refreshToken)[0:16]`. The refresh, entirely under the gate:

```
1. single-flight in-process, then acquire the gate (onUnavailable: "fail")
2. re-read UNCACHED — the Keychain's 3 s value memo would return the pre-rotation token
     fresh (> 120 s left) and not the rejected token → return it, no exchange
     an open journal from another actor → recover it first
3. write the journal {state: "refreshing", from: fingerprint, at, pid, host, nonce} DURABLY
4. exchange, bounded at 10 s (half the gate's acquire timeout)
5. fence, then persist {tokens, generation + 1, new fingerprint, journal: null}
6. only now return the new access token
```

- **Persist before return.** A token returned before its persist resolves is one no other process
  has. A final persist that throws raises `PersistOutcomeUnknownError`; the token is neither cached
  nor used.
- **An ambiguous write is resolved by reading, never by writing.** On a timed-out `security` call or
  an `EIO`, re-read uncached and look for the `writeId`. Present: committed. Absent: flip the journal
  to `unknown` and raise `PersistOutcomeUnknownError`. Revision 1 wrote the pre-write record back,
  which turns "committed, acknowledgement lost" into definite loss of the new refresh token.
- **No usable answer from the exchange is "unknown", not "failed".** A timeout, a dropped connection
  or an unreadable 2xx body raises `ExchangeOutcomeUnknownError`, because the vendor may have
  rotated. Bounding the exchange (B9) also fixed a stall: the heartbeat kept an unbounded `fetch`'s
  holder looking alive while every waiter timed out.
- **Journal recovery.** The next holder to find an open journal checks the fingerprint. Moved: the
  write landed; clear the journal. Unmoved: exchange the on-disk token once. `invalid_grant` there
  means the write landed and was lost, and the account needs a login with the reason **"a token
  rotation was interrupted"**.
- **A connection failure is not a rejection.** A refused, reset or timed-out exchange (the 10 s
  bound is tagged as claudish's own timeout) carries its structural cause and the actual token
  endpoint, leaves the journal unknown, and propagates as a connection error that the handler holds
  in the recovery ladder. The pool never leases around it: an outage would otherwise fail over
  every account and end as a false "needs login". An unreadable **2xx** body is the opposite case:
  the token may have been consumed, so it raises `PersistOutcomeUnknownError` with no recoverable
  cause and is recovered from the journal on the next request, never re-exchanged at once.
- **Token-host statuses survive.** A 429/5xx becomes a transient `RefreshUnavailableError` carrying
  that status, through the manager, each account's blocker and the aggregate. A 400/401/403 other
  than `invalid_grant` (`refresh_token_expired`, `refresh_token_reused`) is
  `RefreshTokenRejectedError`, which takes the same gate-holder path as `invalid_grant` and marks
  `needsReauth`, so the pool records the account and tries the next (review fix F1; before it the
  pool re-exchanged a dead token forever). Any other non-2xx stays terminal.
- **A rejected exchange closes its journal.** `invalid_grant` is an answer: nothing was issued.
  The gate holder closes its own journal before it writes `needsReauth`, so the next retry is a
  plain exchange, not a recovery. Left open, a revoked token was reported as "a token rotation
  was interrupted" from its second attempt on. The clear keeps the fingerprint and generation,
  and is skipped if an uncached re-read no longer shows this holder's journal on the presented
  material. Every other failure keeps the journal: no usable answer, a crash, an unresolved
  persist, a lost gate, and any other vendor error (a 5xx may follow a committed rotation). A
  retry of the same material keeps its first reason, because only the first attempt could tell
  the two causes apart.

**Contested decision 1.** In round 1, one reviewer held that "re-read under the lock" sufficed; two
held that the re-read could manufacture a false permanent lockout and proposed polling with backoff
before quarantining. The design accepted the objection and rejected both remedies: the defect was a
sticky quarantine writable by a process that might not hold the lock. Under the gate, claudish
processes cannot race each other, so three causes of `invalid_grant` remain:

1. **Out-of-band rotation** by another claudish process's store write: the detector re-reads the
   store uncached, adopts moved material, and retries **once**. Claude Code's own rotations never
   meet it: under the owner rule claudish refreshes only a `claudish`-held account, and Claude
   Code refreshes only the account in its item. The `secondaryStore` seam is not wired to Claude
   Code's item.
2. **An interrupted predecessor**: the journal recovery above.
3. **A genuinely revoked token**, the only cause that sets `needsReauth`.

`quarantine` was replaced by `needsReauth: {since, attempts, lastReason, failedGeneration,
failedFingerprint}` (decision 5). Only the gate holder writes it, after the fence still names it; a
holder that lost the gate mid-exchange has proven nothing and raises `RefreshUnavailableError` (B10
corrected code that threw `NeedsReauthError`).

It self-heals against the recorded baseline, which names the material whose exchange failed:

- **The material moved: clear at once.** `reauthMaterialMoved` (`policy.ts`) is true when the stored
  fingerprint differs from `failedFingerprint`, because the user logged in again or another process
  wrote new material. It is also true when the stored generation is past `failedGeneration`, which
  only a successful exchange or a login produces. The check runs on every read that decides a token
  (`TokenManager.resolve`, the gate-unavailable re-read, the under-gate re-read), and before
  selection in `AccountPool.acquire` (`TokenManager.healNeedsReauth`). The second site is needed
  because a marked account is not leased until its retry is due. A check that ran only on a lease
  would leave a re-logged-in account blocked for up to 30 min. The clear costs no exchange and waits
  for no interval.
- **The same material: the retry schedule.** The account comes back after 1 min, then 5 min, then
  every 30 min. A revoked token costs a trickle of failed exchanges, and a heal needs a new write to
  the store, so the two cannot loop. A false lockout of a working paid account costs more than the
  trickle. A due retry is an exchange whatever the access token's expiry, because that bearer may
  be the one a 401 rejected; the open journal used to force this by accident.
- **A successful rotation** still clears only a failure recorded below its new generation.

The self-heal clear carries the baseline it judged stale (`failedAgainst`). Under `state.lock` it
removes a mark only if that mark names the same fingerprint and generation, so a failure another
process records against the new material survives, even when the clear rides on a later write. The
schedule counts failures of one material: a failure of new material starts at attempt 1 rather than
inheriting a stale mark's count. The selection-time read is a cached store read, made only for
marked, enabled accounts. It never exchanges, and an unreadable store heals nothing.

## Shared state: `state.json`

Every write is a **field-wise read-modify-write under `state.lock`**, re-reading inside the lock.
The defect is not the rename — a correct locked merge also renames — it is persisting a snapshot
taken before the lock, under which one process's usage write erases another's exhaustion mark.

| Field | Merge rule |
|---|---|
| `usage` | newest `observedAt` wins |
| `exhaustedUntil` | `max(existing, incoming)`; a clear removes only a mark it had seen; on a tie a reported reset beats an estimate. `exhaustedAt` records when the mark was decided (on a tie the later decision; absent on a mark an older claudish wrote) |
| `loginAt` | `max(existing, incoming)`, epoch ms, written by a login in ONE write (`recordLogin`) that also clears the exhaustion mark the login saw before the browser opened. A `usage` snapshot, quota observation or exhaustion mark observed or decided at or before it is ignored when it arrives later, and removed when it reached the file first (`exhaustedAt` at or before `loginAt`), so another process's pre-login evidence never survives a login in either order. A mark with no `exhaustedAt` goes only through the clear of the mark the login saw |
| `loginEndsAt` | `max(existing, incoming)`, epoch ms: when the stored login ends (the vendor's end of its refresh token). Noted by `TokenManager.getAccessToken` from the stored record on every read, refreshed or not, and by `followItemLogin` from Claude Code's item for the account it holds (`noteLoginEnds`; a known date writes nothing). An adoption's `commitOwnership` replaces it, or removes it when the adopted login names no end. A date, never a secret: the views read it here, so showing it never reads the Keychain |
| `needsReauth` | set by the gate holder only; a generation-bounded clear keeps a newer failure; a self-heal clear removes only a mark about the material it saw replaced |
| `owner`, `handoff` | compare-and-set on the previous value |
| `follow`, `lastFollow`, `followSuspended` (Claude provider node) | compare-and-set through `commitFollow`, under the same lock and deadline as `commitOwnership`; a change decided on a claim that moved meanwhile throws `FollowConflictError` |
| `active` | compare-and-set with reload-and-reapply; a reapplied target must still be in the account list, or the current value stands (and is cleared if it too was removed) |

- **The pending overlay (B3).** A mark is recorded in memory, then written, and only a write that
  landed clears it. A mark dropped for lock contention rides on the next successful write of any
  field; the old rule discarded it after any unrelated write.
- **Revalidated every call.** `read()` re-stats the file, so a `serve` process sees another's
  exhaustion within one answer.
- **A file that could not be read is never overwritten (B2).** Unreadable: write nothing and keep the
  mark pending. Corrupt: under the lock only, move it to `state.json.corrupt-<ts>`, then start fresh.
  A lock-free reader that quarantined could move aside a valid document a writer had put in place.
- **Loud and silent drops.** A sub-threshold usage update that cannot be written is dropped silently.
  A selection-relevant one (a crossing, exhaustion, `needsReauth`, `active`, `owner`) is logged and
  shown by `account status` as `state not persisted — <field> for <account>` until a later write
  carries it.
- **A write failure never fails a request** (review fix F2). A throw from taking `state.lock` or from
  the atomic write becomes the outcome `write-failed`: the pending overlay keeps the mark, the drop is
  recorded, and `setActive`, `setNeedsReauth`, `markExhausted` and `clearNeedsReauth` resolve
  `false`. A full disk therefore cannot turn a good lease into an unclassified error.
- **Coalescing.** Sub-threshold usage writes at most once per 5 s per account, flushed on
  `beforeExit` once per pending version. Selection-relevant changes persist **immediately**, which
  bounds overshoot to the requests in flight at a crossing.

## Selection policy

`policy.ts` is pure, with no clock of its own. The order: a **pin** (the 401 re-sign of one account)
wins; then the allowance model's `rank` when a strategy other than `sticky` is set; then the
**switching order**: the first account under threshold whose weekly window refills soonest
(refills within an hour are a tie, broken by the pinned `subscriptionAccounts[provider].priority`,
else the measured order, else config order), whichever account is in use; with none under threshold, stay on the account in use while it can serve, else
none, with a blocker per account. The rule, the measured order and the return to a higher account:
`allowance.md` § The one switching rule.

- **`unknown` is eligible** (decision 11). claudish never spends quota to measure quota, so an idle
  account's usage is genuinely unknown; skipping it would make "not asked" mean "full".
- **A stale reading never decays into `unknown`.** An account seen at 92 % stays at 92 % until its
  window's recorded reset passes. Revision 1 decayed readings older than 15 min and would have
  re-selected a spent account minutes after it rejected a request.
- **`unknown-failed` is eligible but ranked last**, never ahead of a known-good account.
- **An optional `rank` comes from the allowance model** when `subscriptionAccounts[provider].strategy`
  is `ebr` or `lookahead` and no pin applies: it reorders the eligible accounts after every rule
  above, and declines (this order decides) whenever its plan is stale or anything fails. The default
  `sticky` passes no `rank`. Strategies, the tournament gate and its first result: `allowance.md`.
- **The priority order is a position, not a pin of one account.** An account in it that is exhausted,
  needs a login, is disabled or over threshold is skipped; it is chosen again on the first request
  after it is eligible. Ids are stored, so a rename keeps them; `remove` takes the id out; an id
  naming no row is ignored. The retired `preferred` field is migrated once to the head of a pinned
  order; ledger rows from earlier releases may still carry the reason `preferred`.
- **A Claude account's own maximum replaces the shared threshold for its windows.** A row in the
  Claude account list may carry `maxUsageByWindow` (`{ "7d": 0.6, "5h": 0.8 }`): keyed on the window
  slot (`5h`, `7d`, the slots of `CLAUDE_USAGE_WINDOWS`), each a fraction in (0, 1], percent at
  every user surface. `thresholdFor(slot, opts, own)` (`policy.ts`) is `own[slot] ??
  switchAtByWindow[slot] ?? switchAt ?? DEFAULT_SWITCH_AT` (1.0; the Claude pool's callers pass its
  0.99 default as `switchAt` when none is set), in either direction: 0.6 switches
  that account off earlier than a 0.9 `switchAt`, and 1.0 lets it drain to its limit while the others
  keep 0.9. A
  window with no own key uses the shared value exactly as before. The pool fills
  `AccountCandidate.maxUsageByWindow` from the record, `crossesThreshold` (what makes a reading
  selection-relevant) and `account-view.ts`'s `overThreshold` read the same value, so `usage
  claude` warns on the window selection acts on. It is soft, a per-account switch threshold and
  never a stop: with every account past its own maximum, step 4 (least full) still serves, as
  claude-swap's own thresholds do ("switch-away lines, not hard caps"); a hard stop would move a
  bare chain onto a metered hop.
- **Where the maximum is stored, and what keeps it.** On the account ROW, beside `label` and
  `enabled`, never on `identity` (a profile read rewrites the identity's fields) and never as an
  entry-level map (a removed row would leave orphan keys). `SubscriptionAccountSchema` lists it,
  since `z.object` drops an unlisted key on the first write; the registry copies it into
  `AccountRecord`; `config-validation.ts` refuses it on a Codex row and refuses any key other than
  `5h`/`7d` and any value outside (0, 1], each with its path. `loadConfig` keeps
  `subscriptionAccounts` whole, so a global save keeps it too. It is written only by
  `setClaudeAccountMaximum` (`claude-management.ts`): one `mutateAccountsConfig` transaction, no
  refresh gate and no ownership read (the field touches no token, no store and nothing Claude Code
  reads, so an open switch does not refuse it); each value an integer 1..100 or `null` to clear,
  clearing the last window removes the field, and the generation moves only on a change.

`AccountPool.acquire()` adds lease failover (B8). When the chosen account's token cannot be had, the
account is excluded, deprioritised for 60 s, and the next one tried, in one bounded pass. A
**pinned** account's failure propagates: signing a different account would make the 401 retry a
different experiment. Stickiness goes through `state.setActive()`, so a process starting a second
later makes the same choice.

- **Pins are exact.** A pin naming a missing, removed, disabled, excluded or failed account is an
  error, never a quiet fallback to another account, both in the pure policy and in acquisition.
- **A removal or disable during a lease tries the next account** (F7):
  `AccountChangedDuringLeaseError`, a `NoUsableAccountError` subclass, becomes an `unavailable`
  blocker for an unpinned lease; a pinned one still fails.
- **Lease failover is not outage failover.** A connection failure reaching the token host propagates
  unchanged instead of trying the next account.
- **Selection evidence is request-scoped.** `AccountSelectionContext` holds this request's failed
  leases and ranking evidence. A fresh context copies earlier requests' failures for ranking only,
  never as blockers, so a prior lease failure ranks an account last but does not exclude it.
- **The chatgpt account id comes from the leased token record**, never from config identity or the
  singleton.

### How switching works on a request

1. **Before the request**, `acquire` runs the order above. Usage from earlier responses' headers is
   in `state.json`, so an active account at its switch-at (default 1.0 overall for Codex, 0.99 for Claude, or a
   `switchAtByWindow` value per slot) is passed over for the first account under threshold in
   config order. That is the threshold switch; it costs no extra request.
2. **On an HTTP 429 or 403 whose body or headers say the subscription window is spent**, for an
   artifact with `arm: "oauth"` and a Codex `account`, the handler marks that account exhausted,
   excludes it, and signs exactly **one** replacement with the same `requireOAuth` and selection
   context. It re-sends the identical serialized bytes through the same `attempt()` helper, so
   queueing, a fresh request init and the account's own headers all apply. A per-minute 429, a
   non-quota 403, a model or region refusal, and any API-key response do not rotate.
3. **One rotation per request.** The budget is spent before the replacement signs. A lease failure
   during that one acquisition may try around (A quota, B lease failure, C becomes the second
   contacted account), but once a replacement has received inference no third account is selected.
   Independent 401, parameter and network retries may re-contact an account already selected; they
   never authorize another.
4. **If the replacement also hits quota**, it is marked too, and the handler asks the read-only
   `errorIfNoEligible()`. That query reads current rows, settings, state and this request's
   evidence; it never leases, reads a token store, heals, refreshes or changes `active`. Its answer
   decides between the two responses below.

| After the second quota | Answer | Chain |
|---|---|---|
| no account is policy-eligible | the exact error `acquire` would raise, through the same `noEligibleError` builder: usually `AllAccountsExhaustedError`, 400, `upstream_status: 429`, no verdict header, the pinned message | decision 1: a bare chain may advance to metered with the cost warning; `cx@` stops |
| another account is still eligible, `unknown` usage included | 429 `rate_limit_error`, `upstream_status: 429`, `x-claudish-auth-verdict: transient`, `Codex account retry deferred; retry this request.` | returned verbatim; the next request may select that account. No quota wording, no all-accounts claim, no cost warning |

The second row is **R4** (owner question 5), a deliberate departure from the earlier rule that the
second account's vendor quota error goes back unchanged. That wording would advance a bare chain onto
metered billing while subscription capacity remained. Exhaustion dominates a mixed pool only when
selection really has nothing eligible. The pinned message's `(n of total)` counts every configured
row, disabled ones included, so A and B exhausted with C disabled renders `(3 of 3)` with C's
disabled line.

**Reset time**, in order: the body's `resets_at` (absolute wins) or `resets_in_seconds`, via
`resolveUsageLimitResetAt`; else the earliest future reset of a 100 %-used Codex header window; else
an **estimate** of 15 min × 2^(consecutive estimates), capped at 5 h. Past or invalid values are not
resets, and `Retry-After` is not subscription-window evidence. Only the last case is marked
`estimated`. Its counter is persisted per account under `state.lock`, deduplicated per request and
account, survives a restart, and resets on an authoritative reset or on successful usage observed
after the reset. On a tie a reported reset beats an estimate.

**Outcomes** go through `reportAccountOutcome` (`outcomes.ts`) → `AccountPool.report`, one fold per
`{requestId, account}`: a later quota upgrades an earlier ok or usage, newer usage wins, and the
observation is staged in the state overlay synchronously **before** anything is awaited, so even an
unexpected report exception cannot lose an exhaustion mark. Outcome writes take no refresh gate. A
report or log failure is logged and never changes the response or the route. `capturePlanUsage`
stays synchronous at every call site and, for a pooled account, only publishes: an inactive A's
reading is persisted by the fold without replacing active B's displayed usage. A 401 response never
writes `needsReauth`; only the refresh gate holder proves that. Stats describe the final request,
so A-quota then B-success is one success with no red line on the shared terminal.

`CLAUDISH_ACCOUNTS_LOG=<path>` appends one JSONL line per observation, mode 0600, opened without
following a symlink: request id, provider, account id and label, the selection reason
(`initial-selection`, `forced-sign`, `quota-switch`), outcome, reset and whether it is estimated,
and the signed arm. Never request content, tokens, PKCE data or an upstream body. The label is the
one exception that can hold an email: a default label is the login's email (decision 12), so the
email reaches this log, the `[accounts]` log lines, the usage ledger, `usage` and
`usage codex --forecast` output (and their `--json`), stderr hints, and the client-facing error body built
from `ref.label` (`errors.ts:160-167`, `pool.ts:636`). That body does not truncate the label;
`padEnd` widens. The `identity` object is still never logged. Stats and OTLP carry no label, and a
label must not be added to `StatsEvent`. A write failure is ignored.

**Windows are positions, not durations.** On a Codex Pro account the PRIMARY slot measured as the
seven-day window, with the secondary reporting zero (`auth/quota/sources/codex.ts`).
`scrapeCodexHeaders` overwrites the slot id with the formatted duration, so `usage/codex.ts`
recovers it from the header pair, and `switchAtByWindow` keys on the slot:

```
{slot: "primary", displayId: "7d", lengthMinutes: 10080, usedFraction: 0.41}
```

Anthropic's windows are **discovered** from `anthropic-ratelimit-unified-<name>-utilization` header
names, never pinned; each length is parsed from its name, because `"30d" < "5h"` lexically.

## The error surface, as built

`V` is `x-claudish-auth-verdict`; "upstream" is the `upstream_status` `wrapAnthropicError` writes
into the body. Each error carries explicit `terminal` and `transient` flags. The three transient
classes take their status as a constructor argument that **defaults to 503** and accepts only 429
or a 5xx (`RangeError` otherwise), so a credential 401 can never be dressed as transient.

| Error or response | Flags, upstream | Client sees | Routing chain |
|---|---|---|---|
| `AllAccountsExhaustedError` | terminal, 429, real blockers | 400 `invalid_request_error`, upstream 429, pinned message, **no V header** (`respondAccountsQuotaFailure`) | bare name may advance, metered included, with the spent-allowance notice; `cx@` stops |
| `NeedsReauthError` | terminal, 401, blockers | 400, upstream 401, V=terminal | bare name advances to the next hop, metered included, announced on stderr; `cx@` stops |
| `NoUsableAccountError` (incl. `AccountChangedDuringLeaseError`: removed, disabled or re-identified) | terminal, 401, blockers | 400, upstream 401, V=terminal | same |
| `AccountListInvalidError` | terminal, 400, path and field | 400, upstream 400, V=terminal | same; a repair instruction, not repeated 503s |
| `MeteredEscapeError`, pre-record | terminal, no upstream | 400, V=terminal; nothing recorded or sent | same; prior billing evidence unchanged |
| `MeteredEscapeError`, post-record backstop | same | 400 returned verbatim | none: the metered record makes the probe answer metered |
| `RefreshUnavailableError` (incl. `AccountStoreMovedDuringLeaseError`: a store-only rebind, the legacy move) | transient, 503 default or the token host's 429/5xx | 503, or 429 for upstream 429; upstream kept; V=transient | returned verbatim, same-hop retry, no cost warning |
| `AccountListUnavailableError` | transient, 503, source/path/type | 503, upstream 503, V=transient | same; never read as absence, never drops the candidate |
| `PersistOutcomeUnknownError` | transient, 503 | 503, upstream 503, V=transient | same; the next request recovers from the journal |
| capacity remaining after the one rotation (a response, not an error) | — | 429 `rate_limit_error`, upstream 429, V=transient, `Codex account retry deferred; retry this request.` | same-hop retry |

**Order at every catch** (initial sign, rotation sign, forced re-sign, header and attempt failures,
response dispatch, recovery's later-failure catch): connection classification and recovery first;
then the quota seam, which recognizes **only** `AllAccountsExhaustedError`; then
`answerAuthFailure`, which answers typed terminal and transient errors **without consulting the
billing probe** and before any generic "Auth/health check failed" log, fictional HTTP-401 telemetry
or "Check API key" advice; then the existing unknown-error behaviour. No accounts exception reaches
`FallbackHandler`'s status-0 catch. A response-side accounts query that throws something
unclassified becomes `RefreshUnavailableError` (503). An unclassified throw on a pooled stream-head
re-issue answers the existing overload 503 (F5).

The seam exists because `respondAuthFailure` puts a verdict on both terminal and transient answers,
and neither represents advancing quota exhaustion.

**Decision 7, history:** "`NeedsReauthError` carries 401 so the chain advances" predates the
verdict header. v13 made a terminal verdict continue only to subscription candidates; `9ace3fe5`
(owner, 2026-10-21) made it advance to the next hop, metered included, announced (`routing.md`, "A
subscription's rejected credential moves the chain to its next hop"). The design's `mapAccountsError()`,
which mapped every taxonomy error to an advancing 400, was never built; `error-surface.ts` holds
only the narrow quota seam.

**The exhaustion wording is pinned** (decision 1). `hasQuotaExhaustionWording` decides both whether
a bare chain advances and whether the spent-allowance notice is printed. The template leads with
`usage limit`, which also survives the balance-phrase veto:

```
Codex subscription usage limit reached on every account (3 of 3).
  work     — resets 14:32 (in 1h 12m)
  personal — resets 18:05 (in 4h 45m)
  spare    — needs login: run `claudish login codex spare`
```

The non-quota message (`No Codex subscription account can serve this request (0 of 2 usable).`)
must never carry quota wording, or a disabled pool would advance a chain as if its plan were spent.

Deliberately absent: `NoPooledCredentialError` (a named error that cannot be thrown implies a third
outcome; "no pool" is `isAvailable() === false`) and `RetryBudgetSpentError` (L2). Retry budgets
are request-local state on the handler, never exceptions.

## The request flows

**Codex (built, Phase 2a).** The swap point is the top of `ComposedHandler`'s bounded dispatch
loop, immediately around `this.capturePlanUsage(response, auth?.account)` and before the first
`if (!response.ok)`. The terminal-remap block further down was rejected: it runs after
`logStderr`, `reportError` and `recordStats({success: false})`, so a successful retry would print a
red line on the file descriptor shared with Claude Code's TUI and record a false failure.

One request-scoped state object is created before the first sign and owns every budget: the OAuth
latch, the one quota rotation and its exclusions, the selection context, the one successful forced
re-sign (shared by every account on the request), the one parameter rewrite and the current
payload version's cached bytes, the replacement-artifact latch, the derived connection deadline,
the recovery tally and overload progress. Every response, from any retry or recovery, re-enters the
same dispatcher with the same object; no budget is re-created. Every send, primary or re-issue, goes
through one `attempt()` helper, which binds the current artifact's endpoint and headers, mints a
fresh request init, and goes through the transport's queue. Only the primary and pooled attempts are
deadline-clamped (F10), and the primary reuses the headers already fetched for its artifact (F9).

How the flow composes: A quota → B 401 force-refreshes **B**, pinned, once. A 401 → refreshed A quota
→ B may rotate but cannot force-refresh again. A replacement whose fetch drops is recovered with the
same artifact, never re-acquired. A parameter rewrite followed by quota sends the corrected bytes to
B, and a pooled quota response after a rewrite replaces the old complaint so its reset survives.

**The in-stream boundary.** Phase 0 built the sniffer half. The quota test runs **before**
`isRetryableStreamError`: classified as retryable, a spent window burns 3 s + 15 s + 30 s on the same
account and then 503s. The verdict cancels the reader, carries no response, and is unreachable after
a content delta. `extendedQuotaWatch` exists and every call passes `false`: **false mode classifies
and marks, and never rotates**, and is otherwise today's fail-open module.

Phase 2a, built: a pooled stream quota verdict **always** marks the account and its reset, even a
lone account or one reached after an HTTP rotation, then asks the same read-only
`errorIfNoEligible()` as HTTP. No eligible account answers the real pool error; remaining capacity
answers the transient 429. A pooled non-ok HTTP response from an overload re-issue returns to the
common dispatcher with the same budgets instead of collapsing to an overload 503. Non-pooled and
synthesized-legacy streams are unchanged. This is wiring evidence on scripted frames, not D8.

Phase 2b, not built: extended watch, only for pooled OAuth with an account, another eligible
account and an unused rotation budget. It replaces the wall clock with a **12 s idle timeout**,
since a stream still sending metadata is not stalled. The handler drives the swap, the replacement
stream runs in false mode, and after a content or tool boundary the stream replays once and never
rotates. D8 defines that boundary, so D8 gates Phase 2b. The design's claim that Codex's
"Try again after …" matches the retryable regex is wrong (L1); the ordering stands, and the
sentence is provisional until D8.

**Usage reading.** `codexQuotaAdapter` has `scrape` and `fetchExplicit` and no poll. Its
`fetchExplicit` checks `registry.isSynthesizedLegacyOnly()` **before** reading the singleton
credential, so an explicit pool (even of one row), a suppressed legacy login or an unreadable list
never probes with the legacy token. Nothing replaces it today: idle Codex accounts read `unknown`
(decision 11). D7 measured positive on 2026-10-29, so that choice reopens. The window-slot constants live in the dependency leaf
`auth/quota/codex-window-slots.ts`, which breaks the registry ↔ quota-source import cycle.

**Claude (Phases 3–4).** The native pool stays **outside** `CredentialAuthority`: the native path
calls `getAccountPool("native-anthropic")` only from `handlers/shared/native-account-swap.ts`, so
`native-anthropic`'s credential filter and `nativeRouteFor()` never change. There is no pool-only
launch: the pool applies only on a launch that keeps the user's login, and the first Claude account
is always the login Claude Code holds (`add claude --from-claude-code`). The whole design is in *The Claude
pool, as built* and *Switching Claude Code's login, as built*.

## The Claude pool, as built

### The owner rule

Each Claude account has one **holder**, read from `state.json` by the pure
`claudeOwnership(snapshot, ref)` (`auth/accounts/claude-ownership.ts`):

| `state.json` says | Holder | claudish may sign and refresh from its store |
|---|---|---|
| unreadable or corrupt | `unknown: state-unreadable` | no |
| the open handoff journal names the account | `unknown: handoff-open` | no |
| no `owner`, or `owner: "claude-code"` with no `heldItem` | `unknown: owner-absent` | no |
| `owner: "claude-code"` with `heldItem` | `claude-code`, with its item binding | no: Claude Code refreshes it |
| `owner: "claudish"` | `claudish` | yes |

`mayUseStore(holder)` is true only for `claudish`. **`unknown` is treated as held**: claudish
never refreshes an account it cannot prove it owns, because two refreshers of one refresh token
log each other out on the first rotation.

The rule has two layers:

1. **The request path** (pool selection, the lease step, the before-exchange check and
   `healReauthMarks`) reads the snapshot with `force: false`, the per-process cached read.
2. **The verbs** (`switch`, adoption (`add claude --from-claude-code`), recovery, `login`, `add`, `remove`, `rename`,
   `enable`, `disable`) read with `force: true`, re-reading the file. Every decision a verb acts on
   is re-checked under its account gates.

`OwnershipSnapshot.failure` is `"unreadable"` or `"corrupt"`; `account status` prints the fix by it:
`chmod 600 '<path>'` or `mv '<path>' '<path>.corrupt'`.

**Ownership changes only through `StateStore.commitOwnership(mutate, {deadline})`.** It takes
`state.lock` with a 1 s wait, re-reads the document, applies `mutate`, compares and sets, checks
the lock fence and the deadline, and writes atomically. It throws `OwnershipNotPersistedError` when
nothing was written (lock, deadline, fence or I/O) and `OwnershipConflictError` when the mutation
refuses the current document. A corrupt `state.json` whose raw text contains `native-anthropic` is
never replaced: it may be the only record of who holds a Claude account.

### Claude Code's item binding

`ItemBinding` (`claude-code-facts.ts`) names the one item Claude Code uses on this launch:
`{backend, service, keychainAccount, configDir, keychainFile?}`, with `backend` one of
`login-keychain`, `keychain-file`, `credentials-file` (`claudeCodeItemBackend`; keychain.md,
*Claude Code's login item*). On Linux the backend is `credentials-file`, the login file
`<configDir>/.credentials.json`, so a Linux launch has a binding as a macOS one does.
`claudeCodeItemBinding(env, cwd)` is null, and nothing is pooled or
switched, when any of these hold: no backend; more than one candidate service; `CLAUDE_CONFIG_DIR`
set but empty; `CLAUDE_SECURESTORAGE_CONFIG_DIR` set to anything but the config directory; a path
with no realpath; `$USER` unset or outside `^[a-zA-Z0-9._-]+$` (Claude Code rewrites other
characters).

### Which launches pool

`nativePoolScopeFor(config, env)` (`launcher/claude-launch.ts`) gives a launch a scope only when:
`childAuthControl(...).controlled` is true; `CLAUDE_CODE_OAUTH_TOKEN` is not in the environment;
and `settingsClaudeLoginToken` is neither `set` nor `unknown`. The scope is
`{item: claudeCodeItemBinding(env)}`. `serve`, the MCP in-process proxies and the probe proxies
never get one, so their native requests are forwarded exactly as before.

### Attribution: which requests are pooled

A request is pooled only when its bearer is **attributed**: the Claude login bearer it carries is
known to belong to the one account Claude Code holds in the scope's item. `pool().attributeInbound`
answers from `servableRow`: the row whose holder is `claude-code` for this item and whose
`inboundBindings.accountOf(fingerprint)` equals its id. `inboundBindings` is seeded from each
held row's `boundAccess` (`inbound-bindings.ts`), so a restarted process attributes the bearer it
saw before with no network call.

Anything else is `none`: forwarded unchanged, not reported, retried or counted. Beside such a
request `bindInboundBearer` runs once per fingerprint: one `fetchClaudeProfile` with that bearer
(skipped after a 401, while a handoff is open, and with the `reauthRetryDelayMs` backoff after a
failure), then `pool.bindInbound` decides. The held account records `boundAccess`; another
registered account that is `claudish`-owned or owner-absent loses its `owner` (the bearer proves
Claude Code holds it now); an unregistered account, or one held elsewhere, is remembered in process
memory only.

### The unreadable-list rule for Claude

`pool.nativePool()` returns null, and the request is forwarded on the user's own login, unpooled
and never with a key, when the registry snapshot throws, `config.state === "failed"`, there are
no rows, the provider is disabled, or the ownership snapshot is unreadable. This is the opposite of
Codex, which fails closed: a Claude request already carries a working credential, Claude Code's
own, and forwarding it unchanged is exactly the behaviour with no pool.

### The swap and the second send

`NativeHandler.send` (`native-handler.ts`) builds the request with `buildForwardRequest` first,
then `selectNativeAccount` signs it: `applyLease` sets `forward.headers.authorization`, and a
store bearer is registered on the request's signing lease (`addSigningSecrets`) before the fetch.
A lease whose source is `inbound` keeps Claude Code's own bearer. Right before it signs, a store
lease is checked once more (`pool.nativeLeaseHeld`: a forced ownership read says `claudish`, and
the row is still configured and enabled): the selection awaited after it checked the owner
(`setActive` takes the state lock), and a switch of another Claude Code's login to that account
can commit in that time. A lease no longer held is dropped, and the request goes out unpooled on
Claude Code's own login.

On a quota rejection (`isUnifiedQuotaRejection`: 429 with `anthropic-ratelimit-unified-status:
rejected`) the handler reports the outcome and calls `retryNativeAccount` with `exclude: [A]`,
re-sending the **same body bytes** once. The retry takes part on the first send's conditions:
`attributeInbound` (a readable account list, and the bearer still attributed) before and after
the choice, and `nativeLeaseHeld` for a store lease. When any of them fails there is no second
send: the first rejection, already reported, goes to Claude Code unchanged. Otherwise the first
body is discarded. A per-minute 429 passes through. If the
second response is also rejected, `nativeCapacityError` decides: the all-accounts error, or the
transient 429 "Claude account retry deferred; retry this request." with
`x-claudish-auth-verdict: transient`.

| Upstream answer to a pooled request | Claude Code receives |
|---|---|
| 401 to a store-signed request | 403 `permission_error`: "Anthropic rejected the stored login of Claude account X. Run `claudish login claude X`." |
| 401 to the inbound bearer | the 401 unchanged: Claude Code's own login, its to refresh |
| an accounts error with an upstream 401 | 403 (`accountsAnswer`) |
| an accounts error with no upstream status | 503 `api_error` |

Every pooled response is redacted after serialization: `redactPooledSseEvent` on every line of
each held event, and `redactPooledHeaders`. A pooled non-streaming body that is not JSON is
refused ("Anthropic's response is not JSON") rather than passed through unredacted.

### The harness field

`StoredTokenRecord.harness` holds the item's `claudeAiOauth` object minus `accessToken`,
`refreshToken` and `expiresAt`: scopes, subscription type, rate-limit tier and the rest. `account
use` writes it back with the tokens, so Claude Code sees the fields it wrote. A refresh keeps it
current: `harness.scopes` follows the response's `scope`; a refresh lifetime that is absent stays
absent, otherwise it becomes the minimum of the stored value and the exchange's; a 400
`invalid_scope` is retried once with the stored scopes.

### Which login a row is

A Claude login is an account in an organization: one person in a personal Max organization and in
a Team organization has one `accountUuid` and two `organizationUuid`s, and those are two
subscriptions, so two rows. A row's `identity` keeps both; the organization comes from the profile
read (`organization.uuid`, the `profile fields` fact) and falls back to the item's
`claudeAiOauth.organizationUuid`. One module answers "is this the same login"
(`claude-identity.ts`): `sameClaudeAccount` (same account, and the same organization whenever both
name one) and `findClaudeRow` (the row of that account and organization; a row naming no
organization only while it is that account's one row). Every site uses them: the duplicate check of
`add` and `login` (`register`, `saveHeld`), `accountOfItem` (which returns the account and the
organization), the switch's `refuseOtherAccount` and its pending-row checks, recovery's row check,
`account remove|rename|enable|disable`, the pool's store-move and manager key, and inbound
attribution (`bindInbound`). Before, the account uuid alone named a row, so adding the Team login
of an account registered for its personal organization updated that row and overwrote the other
organization's stored login. A row registered before rows kept the organization gets it from the
next profile read of `add`, `login` or `--from-claude-code` (`fillClaudeIdentity`), which changes
nothing it already names.

**When the profile read fails.** An expired access token gets a 401, and claudish never refreshes
the login in Claude Code's item. The item's own `accountUuid` and `organizationUuid` then name the
login (`itemLoginKey`), only when both are uuids; a profile read that works always wins. Two places
use them: the adoption (`ClaudeAccountImport.readLogin`) and the save of the current login before a
sign-in (`ClaudeHarnessLogin.saveHeld`, through `accountOfItem`'s `itemIds`). The switch, the check
after a change and the usage read do not: the switch overwrites the item and marks the login it
saved as verified, so there a failed read still refuses. A new row takes its email and organization
name from Claude Code's config file, only when that file names the same account and the same
organization; a registered row keeps its display fields. A login named this way settles no request
for a new login, because nothing proved that it works.

An adoption by ids binds the row to that access token (`boundAccess`), as any adoption does. A later
switch therefore recognises the item's login by its fingerprint, with no profile read.
`storedLoginVerified` means that the stored copy equals what the item held, not that Anthropic
accepted it.

The item can also hold an older copy of a login claudish stores in a later version. When the ids
alone named the login, and a row Claude Code does not already hold (claudish holds it, or it has no
recorded owner) has a stored `expiresAt` later than the item's, the adoption refuses
(`refuseOlderCopy`, checked again under the row's gate). The owner and the stored login stay as they
were; only a missing organization id of the row may have been filled in. Before a sign-in,
`saveHeld` keeps the later stored login of a row with no owner and goes on.

**A refresh during the sign-in.** Measured on Claude Code 2.1.354: `claude auth login` refreshes an
expired login about 0.5 s after it starts, before the user signs in. It takes `.oauth_refresh.lock`
and rewrites the item with a new access token and a new refresh token, so the copy `saveHeld` stored
just before no longer works. When the login saved from the item had expired or expires within 10
minutes, claudish reads the item again about once a second, for at most 10 s, while the sign-in runs
(`ClaudeHarnessLogin.keepRefreshed`). An item without both tokens is read again within that
limit; so is a failed read, but the third one ends the watch, because each may be an access dialog
the user refused. At the first change of the tokens, the item's ids must name the account
and organization of both the row and the item read before the sign-in; a row stored without its
organization takes it from that item, and an item whose ids already disagreed with the row is not
watched. The login is then saved in place of the first copy, and its access fingerprint is the one
bound when the row becomes claudish's. Another login, another app's login, a row another holder has
taken or a failed save ends the watch with one debug line, and the first copy stays. The watch ends
with the sign-in, after a save in flight. It never writes the item and never refreshes a token. A
login that has not expired is not read again, because each read can show an access dialog on macOS.
A refresh the watch does not see leaves the saved copy unusable, and that account needs a new
sign-in; a watch that ends on its limit or on failed reads writes one debug line.

A current login that cannot be named, that lacks a field a saved login needs, or that another app's
OAuth client made (`clientId`), does not stop `add` or `login`: the sign-in replaces it anyway. The
user sees ``Current login not saved. To keep it, cancel and open claude once.`` before signing in,
on stderr or as a fixed row of the login dialog. A failed store write, a busy lock, an open switch,
an unreadable state, or a current account that is active in another Claude Code config folder still
refuses.

The organization's name is kept beside it as `identity.orgName`, for display only: the profile's
`organization.name` (the `profile organization name` fact; Claude Code shows it as
`organizationName`, `claude auth status` as `orgName`), read only when it prints as itself (no
control character, not blank, at most 100 characters, not the token). It is set on a new row and
filled in by the same `fillClaudeIdentity` on a row that lacks it. It never names a login, and the
organization's uuid is never shown in its place. `identity` is kept whole by `loadConfig`
(`subscriptionAccounts` as a whole) and by the registry, so the field needs no allowlist entry.

### The verbs

| Verb | What it does |
|---|---|
| `add claude [label] --from-claude-code` | Asks the owned-accounts notice until it is accepted (`acceptClaudeNotice`, shared with `login` and `switch`; without a terminal an unaccepted notice refuses: ``Use only accounts you own and pay for. Run this in a terminal once to accept.``); checks Claude Code's facts (groups `item`, `locks`); runs recovery first when a handoff is open; reads the item, registers its account, then under the account gates and Claude Code's locks re-reads the item (its fingerprints must be unchanged) and commits `owner: "claude-code"` with `heldItem` and `boundAccess`. An account it displaces from the item (one Claude Code held in that item before) becomes `owner: "claudish"` in the same commit, its stored login untouched and its `storedLoginVerified` record dropped, as the adopted row's is (below, *Switching Claude Code's login*, step 5a): Claude Code no longer holds that login, so claudish's copy is the only one, and a copy Anthropic refuses is marked for a new login on its first refresh. `login claude` reaches the same commit when its first step adopts an unregistered login. Prints one line: ``Added <email>.``, or ``<email> is already added.`` for a registered account. A displaced account is not mentioned |
| `add claude [name]` = `login claude [name]` | Claude Code's own login, read by claudish, never written (`ClaudeHarnessLogin`, `claude-harness-login.ts`). No terminal on stdin and stdout: exit 2 with the usage line, before any grant, read or child. Asks the owned-accounts notice once; checks the facts (`item`, `locks`); refuses while a handoff is open or `state.json` is unreadable, and when no Claude Code binary is found (`findClaudeBinary`: `CLAUDE_PATH`, the local install, PATH). (a) Reads the item and names its account H (`accountOfItem`: the `boundAccess` match, else the profile read, else the ids the item itself names; below, *When the profile read fails*). A registered H that Claude Code holds for this item, or that has no owner, gets the item's login in its store at generation + 1 under its gate (re-checking the owner there); one claudish holds keeps its own login and its owner. An unregistered H is adopted first (the `--from-claude-code` path, label derived). The item's top-level key names are kept in memory. (b) Runs `claude auth login --claudeai` with this terminal (no `--email`; it takes no token; claudish never runs `claude auth logout`, which deletes the whole item, MCP logins included). Nothing is printed before Claude Code's own output, except the note that H was not saved. A non-zero exit: exit 1, ``Login didn't finish. Nothing changed.``, H still held. (c) Re-reads the item: no tokens is the same exit 1 and line. A dropped `mcpOAuth` is said on stderr as ``Your MCP logins are gone after this login. Log in to them again in Claude Code.`` (any other dropped top-level key by name), never by value and never put back; the command still exits 0. N is named by the profile read (`accountUuid`), else by the item's ids. One `adopt` commit under the account gates (N, H, every row held for the item) and Claude Code's locks, after the item's fingerprints are re-checked: N `owner: "claude-code"` with `heldItem` and `boundAccess`; H, when it is another account, `owner: "claudish"` with the access fingerprint it was saved with. A new N becomes a row under `[name]`, or the name asked on the terminal with the profile's email offered; a registered N's stored login is replaced by the item's only AFTER that commit, still under its gate, so claudish never refreshes a login Claude Code holds. `login claude <row>` names no label: a new N is asked its name. Prints one line, naming N by its email (its name when it has none): ``Added <email>.`` for a new N, ``Logged in again as <email>.`` for a registered one; nothing about H, and nothing when H is saved first |
| `account remove\|rename\|enable\|disable claude` | Under the account's gate; `remove` and `disable` are refused while a handoff names the account, and while `state.json` cannot be read or understood (who holds it is then unknown). The held account may be removed only as the last Claude account; Claude Code's own login is never changed |

## Switching Claude Code's login, as built

`claudish switch claude <label|--id>` (`auth/accounts/claude-handoff.ts`) makes Claude Code's
item hold account T, puts T's `oauthAccount` block into Claude Code's config file, and makes
claudish's store hold the account H that was there. Claude Code then refreshes T, and claudish
owns H. It never runs while Claude Code is refreshing: it takes Claude
Code's own three lock directories for the write, and every step past them has a cap well under
Claude Code's stale times (60 s refresh, 15 s write, measured on 2.1.332).

The caps (all from the moment all three Claude Code locks are held, unless noted):

| Constant | Value | Meaning |
|---|---|---|
| `FIRST_LOCK_WAIT_MS` | 10 000 | wait for `.oauth_refresh.lock` (`CLAUDE_CODE_FIRST_LOCK_WAIT_MS`) |
| `LATER_LOCK_WAIT_MS` | 5 000 | wait for each of the other two (`CLAUDE_CODE_LATER_LOCK_WAIT_MS`), before the clock starts |
| `LOCKS_BY_MS` | 1 000 | all three taken |
| `VERIFIED_BY_MS` | 2 000 | the item re-read and re-checked |
| `JOURNAL_BY_MS` | 3 000 | the journal committed and `send()` begun |
| `WRITTEN_BY_MS` | 4 500 | the writer exited |
| `READ_BACK_BY_MS` | 5 500 | the item read back |
| `HOLD_DEADLINE_MS` | 7 000 | the final commit |
| `ABORT_DEADLINE_MS` | 4 000 | an abandon's wait for exit and its clear |
| `LOCKED_READ_MS` | 1 000 | one item read under the locks |
| `CONFIG_LOCK_WAIT_MS` | 500 | wait for Claude Code's config lock (`<config file>.lock`) |
| `CONFIG_BY_MS` | 6 000 | the config file written |

The waits, before the clock: every Claude Code session that sees a new login in the item takes the
two later locks to save it, one after another, so with many sessions open they stay busy for
seconds; 500 ms each refused a switch made with `⏎` twice ("Claude Code is saving its login right now") under
ordinary use. Five seconds each bounds the waits at 20 s in all, and the refresh lock, taken first,
is held at most 2 × 5 s plus the 7 s hold, well under its 60 s stale time; the write lock, taken
last, is held at most the 7 s hold, under its 15 s.

`withClaudeCodeLocks` replaces a lock directory as Claude Code does: one whose modification time
is older than its stale time (`CLAUDE_CODE_LOCK_STALE_MS`: 60 s, 60 s, 15 s) is removed, after the
device, inode and mtime are looked at again, and taken with `mkdir`; when another process makes it
first, the wait goes on. A directory younger than its stale time is never removed. On release each
directory claudish made is removed only while it is still that directory (device, inode, birth
time), at any age: a switch slower than 10 s once left its own folders behind (the old release
window), and every later switch in that process waited on them. One Claude Code replaced at the
same path is left in place. `leaveLocks()` still leaves them all.

The steps:

1. Validate `--id`; take a write grant. Ask and record the notice when absent. Claude Code's
   binary is never read (below, "Claude Code as a black box").
2. An open journal goes through recovery first; anything but `completed`, `cleared` or `none`
   (another process settled it after it was read here) is exit 3.
3. Select T; take a forced ownership snapshot (unreadable is exit 1); find the held row H (none or
   several refuse); T equal to H is the already-active repair (below); an open handoff refuses; `refuseTarget` refuses
   a T that is not `claudish`-held, is disabled, needs a login, has no stored login, or whose
   stored `harness` lacks the fields Claude Code writes at a login.
4. `proveHeld`: the item's account is H. The account is named from the same parsed read
   (`accountOfItem`), never from a second one; step 8 does the same with its own read, whose bytes
   step 10 then proves unchanged and step 8 saves as H's login.
5. Confirm: "This changes the login of every Claude Code on this Mac that uses <configDir>: H -> T.
   Continue?"
5a. **T's stored login, verified.** A switch writes T's stored record into the item with no
   refresh only when `state.json` records that record as T's current login:
   `storedLoginVerified: {generation}` on T's node, equal to the generation of T's stored record.
   It is set only where that is proven: when a switch that itself wrote the item completes, for
   H, at the generation step 8 saved from the item (carried in the journal as `fromGeneration`, a
   positive integer; step 10 proved the item still held that login under Claude Code's locks, and
   the read-back proved the write); and by a successful refresh in this step, for T. Recovery's
   `completed` does not set it: an item that now holds T's login proves nothing about H's saved
   copy (Claude Code may have refreshed H after the switch stopped), so H is refreshed once at its
   next switch. Nothing else sets it: `adoptItem` drops it from every
   row it touches (the adopted row and every displaced row, the journal rows of `other-item-state`
   included), `finishHandoff` drops T's, and the `release` row of `login claude` gets none (its
   copy was saved before an interactive browser login, during which Claude Code may refresh it).
   The pool's own refreshes do not set it. Absent (every row an older claudish displaced or
   released) or at another generation, the switch refreshes T's stored login once, here,
   **after** the step-5 answer: a declined switch never refreshes T. The question then adds
   "claudish first checks T's saved login with Anthropic; this renews it, and other saved copies
   of it stop working."

   The refresh (`verifyStoredLogin`) re-reads ownership with a forced read (H still Claude Code's
   for this item, T `claudish`'s, no journal), then runs through T's own `TokenManager` under T's
   refresh gate, the lock every ownership writer of T also takes. Its `before-exchange` check
   refuses unless T is still `claudish`-held. Then, after the refresh journal is persisted and
   immediately before EACH request the exchange sends (the `invalid_scope` retry and the retry
   after an out-of-band rotation included; the `TokenManager` option `beforeSend`, which every
   `TokenExchange` calls before each send): the live rows and owners are re-read (`revalidate`:
   T still configured as it was and enabled, H still Claude Code's, T `claudish`'s, no journal),
   automatic follow's decision is asked first (`recheck`; a follow that no longer allows the
   switch, a disabled T included, ends `skipped`, not `refused`), then the live rows and owners
   are re-read, then the item is read once more (`requireItemUnchanged`), refusing with
   "Claude Code's login changed. Nothing changed. Run this again." unless the item still holds the
   very login step 4 proved to be H's (same refresh fingerprint): T restored into the item by
   another tool, a new `/login`, or a refresh of H by Claude Code all stop there. The follow
   decision is asked once more after that item read, the last thing before the request goes out:
   the read can wait on the Keychain, and `switch claude --follow off` during it must stop the
   send. The order of the checks is the recheck, `revalidate`, the item read, the recheck again.
   A check that refuses sends nothing more. This holder's refresh journal is then cleared
   (settled as unsent: the vendor answered every request already sent, without a rotation),
   unless the refresh was itself a journal recovery: the record then still carries the earlier
   attempt's journal, which this refusal does not settle, and it is put back in state `unknown`
   for the next refresh to recover (clearing it would let the next lease hand out an access token
   the vendor may already have rotated away). The exchange's 10 s network deadline starts at the
   first send, after `beforeSend` returned, so a slow item read never spends it; a deadline that
   runs out before a request goes out (the `invalid_scope` retry included) is
   `ExchangeNotSentError`, settled like a refusal, never an `unknown` outcome. Without a
   `beforeSend` (the Codex pool), the request is dispatched before `refresh` returns its promise,
   as before. After the refreshed
   record is persisted, still under T's gate, one `commitOwnership` sets `storedLoginVerified` to
   the generation just written, refusing unless T is still `claudish`'s. From the moment T's
   store holds the renewed login, every refusal or skip of the switch says so: "Nothing changed."
   becomes "T's saved login in claudish was renewed.", and a message without it gets that
   sentence appended (a failed commit of the record, a profile read that fails while building T's
   block, a follow decision that turns to `skipped`, any later step). It says what claudish wrote
   and claims nothing about Claude Code's login that the message itself did not observe: "Claude
   Code isn't logged in anymore. T's saved login in claudish was renewed." A forced refresh that returns another process's rotation instead of its own refuses
   with "T's login changed. Nothing changed. Run this again." Outcomes:

   | Vendor answer | The switch says | State after |
   |---|---|---|
   | refreshed | goes on; the item gets the refreshed login | T's store refreshed and verified |
   | `invalid_grant` or another 400/401/403 | "T needs a new login. Nothing changed. Log in again: claudish login claude T" | `needsReauth` on T |
   | no answer (timeout, connection) | "claudish couldn't check T's saved login: … Nothing changed." | T's record keeps its refresh journal in state `unknown`, for the next refresh to recover; nothing else |

   Step 7 refuses a T whose record is no longer the verified one, and step 11's journal commit
   re-checks it on the document read under `state.lock` (T `claudish`-held, `storedLoginVerified`
   equal to the generation step 7 read), so a record that lost its verification after this step
   is never written. Automatic follow runs this same switch, with no question, so it never writes
   an unverified login either.

   After upgrading from a claudish without this record, every `claudish`-held row has none, so
   each is refreshed once at its next switch; from then on a row a switch saved switches back with
   no refresh. The cost of the refresh: it rotates T's refresh token, which step 6 otherwise
   avoids, so a copy another switcher keeps of T's login (claude-swap's) stops working. That is
   the price of not writing a login that may already be dead, which would log the user out at
   Claude Code's next refresh.
6. T's stored login is used as it is (once step 5a verified it): no further refresh, whatever its
   expiry. A refresh rotates T's refresh token, and every other saved copy of that login (another account switcher's, such as
   claude-swap's) stops working. Claude Code refreshes it once the item holds it. A T marked as
   needing a login is refused at step 3. T's `oauthAccount` block (`targetBlock`) is the one
   claudish kept for T; with none kept, one profile read of T's stored access token builds it
   (`profileFetchedAt` = now) and it is kept. With none kept and T's access token expired (or
   absent): "claudish can't switch to T yet. Run: claudish login claude T", exit 1. For a T
   step 5a refreshes, a block that is not kept is built after the refresh, from the refreshed
   access token, so this refusal does not need a refresh before the user's answer. A profile
   read that fails, or names another account, refuses with "Nothing changed."
7. Under the account gates of H and T: revalidate; read T's record uncached.
8. Read the item; tokens gone refuses; a refresh fingerprint different from step 4's goes to
   `refuseOtherAccount`; a Keychain overflow refuses; build the next item (written through argv above the line limit,
   as Claude Code does; `keychain.md`);
   H's `oauthAccount` block is kept from the config file when that block names H (account, and
   organization when both are known); a block naming anyone else is never kept as H's.
   `saveHeld` stores H's current material in H's store at generation + 1 and reads it back. H
   stays `owner: "claude-code"` until step 14: Claude Code still holds that login and is its only
   refresher until the item holds T's. Fault point
   `handoff-exit-after-save`.
9. Take Claude Code's locks (`withClaudeCodeLocks`); past 1.0 s is too late.
10. Read the item's creation date (`cdat`, Keychain backends only) and re-read the item; its raw
    text must be byte-equal to step 8's and the item must exist, else "Claude Code's login
    changed; retry." Revalidate and check the gates, by 2.0 s.
11. `startItemWriter` (the writer exists and is named, nothing sent), then commit the journal
    `{from: H, to: T, writer, itemCreated, configFile}` with deadline 3.0 s. Fault point `handoff-exit-before-send`.
12. `send()` the line, then wait for the writer's exit; one deadline, 4.5 s, covers both (a
    writer that has not taken the line by then is waited for no longer, never killed). Fault point
    `handoff-exit-after-item-write`.
13. Read back until 5.5 s; `acceptItem` answers `after` (T's tokens with the other keys kept),
    `before` (the writer left the item as it was: the journal is cleared, exit 1, "The write left
    Claude Code's login as it was … Run this again.") or `other` (the rollback, below). On `after`
    the item's creation date must still be the journal's `itemCreated`: `-U` creates an item
    when it finds none, so a different date means the item was gone and the write made a new one,
    which is exit 3 with no owner commit (`keychain.md`). Fault point `handoff-exit-before-finish`.
13a. Write T's block as the config file's top-level `oauthAccount` (`writeClaudeCodeOauthAccount`,
    below), waiting for `<config file>.lock` at most `min(500 ms, 6.0 s − elapsed)`, up to three
    times while the file changed under the writer (`ClaudeCodeConfigChangedError`: Claude Code
    writes that file often). It is taken while claudish still holds Claude Code's three
    credential locks, so the order is credential then config, as in Claude Code's refresh and in
    claude-swap. The file must then read back as naming T; otherwise the switch rolls back.
14. `finishHandoff` with deadline 7.0 s: T becomes `owner: "claude-code"` with `heldItem`, H becomes
    `claudish`-held, the journal closes. It runs only once both read-backs named T.
15. "Switched to T." A file that did not parse adds "Claude Code's settings file couldn't be
    read; it was saved as <path>."

**The rollback.** When the item reads back as another login (step 13, `other`) or the config file
does not name T after step 13a, the switch writes back what it found, still under Claude Code's
three credential locks and within the 7.0 s hold: a new writer writes the item text step 8 read
(the journal is first moved to that writer, so recovery waits for the right process), the item
must read back `before`, the journal is cleared, and H's kept block goes back into the config file
unless it already names H. Then one line, exit 1: "<why>; the login from before was written back.
Claude Code's login didn't change. Run this again." Ownership is not touched: H stays Claude
Code's. Writing the saved item back is safe only because the credential locks are held the whole
time: no Claude Code refresh can have rotated the tokens being restored. A rollback that cannot
finish by 7.0 s (a writer that does not exit, an item that does not read back `before`) leaves the
journal open, exit 3, and recovery settles it as any open journal. T's stored login is
claudish's throughout, so a T that step 5a refreshed keeps its new tokens.

The already-active repair: when T is the held row, a config file that names T prints "T is
already active." and writes nothing; otherwise T's block is built from the item's own access
token (one profile read) and written, under the success rule.

### Failures and recovery

| Where | What happens | Exit |
|---|---|---|
| before step 11 | nothing written; locks released | 1 |
| step 11 commit fails | `abandonUnrecorded`: stdin closed with nothing sent | 1; 3 if the writer has not exited by 4.0 s |
| step 12 past 3.0 s, or a gate lost | `abandonRecorded`: abandon, wait for exit until 4.0 s, `clearHandoff` | 1; 3 if the writer has not exited or the clear fails |
| `send()` refuses the target (`ClaudeCodeItemTargetRefusedError`) | `abandonRecorded` | as above |
| any other `send()` error, or the line not taken or the writer not exited by 4.5 s | `leaveOpen`: lock directories left in place, writer detached, journal open | 3 |
| read-back `before` | journal cleared; "The write left Claude Code's login as it was" | 1 |
| read-back `other`, or the config file not naming T after step 13a | the rollback: the saved item written back, H's block restored, journal cleared | 1; 3 if the rollback does not finish by 7.0 s |
| read-back `after` in an item with another creation date | journal open; recovery answers `other-item-state` | 3 |
| `finishHandoff` throws | journal open | 3 |
| any armed handoff fault | the process exits at once | 70 |

`leaveOpen` leaves Claude Code's lock directories on purpose: a writer that may still write must
not race a refresh. Claude Code replaces them after its stale times.

Recovery (`recoverClaudeHandoff`, run by `switch claude --resume`, by the next `switch`
and by adoption):

1. `readJournal`: unreadable state or a malformed journal is exit 3.
2. A journal for another item binding is `different-item`.
3. Under the gates of from and to: the journal is read again, and recovery goes on only when its
   id is the one read in step 1. A later switch may have replaced the journal before the gates were
   taken, and its writer and lock directories are not the first journal's, so a replaced journal
   starts recovery over for the journal open now (at most 3 times; a journal replaced on every
   attempt is a switch still running, `writer-running`). Then a writer still running
   (`writerRunning`: pid alive and the same `ps lstart`) is `writer-running`.
4. Remove the lock directories a claudish that has ended left behind (`removeLeftLockDirs`): every
   hold records, in its own file in `claude-code-locks/` beside `state.json` (named by a hash of
   the config directory, the pid and a hash of the start time), its pid, start time and each
   directory's `(dev, ino, birthtime)`, written once its first `mkdir` succeeds. A hold for another
   config directory, or a later hold that took nothing, therefore never overwrites or clears that
   record, and a hold clears only its own file. A directory made by a crash between its `mkdir`
   and the record write has no record; Claude Code replaces it as stale (60 s, 15 s). A directory is removed only when
   the recording process is gone and the directory still has that identity, so one Claude Code
   made since at the same path is never touched. `switch` and adoption run the same
   step before their own hold; import first reads the state again under its gates and refuses when
   a switch opened since its own check, or when the writer of the journal it kept still runs. Then take Claude Code's locks; one held is `locks-held`.
5. Read the item with a 1 s cap (a failed read counts as none). T's tokens: `finishHandoff`,
   `completed`. H's tokens: `clearHandoff`, `cleared`. Anything else, or an item whose creation
   date is not the journal's `itemCreated`: `other-item-state`, journal kept. Commits use deadline 7.0 s; a failed commit is exit 3.
6. On `completed`, T's kept block is written into the journal's `configFile` (`finishConfig`),
   as step 13a does; a write that fails is logged, and the next `switch claude T` repairs it.

`--resume` prints "No switch of Claude Code's login is open.", "…is finished: the account it wrote
is held." or "…is undone: nothing was written."; any other outcome is exit 3 with its reason.
Adoption keeps the journal on `other-item-state` and its own commit closes it, because the
login now in the item is what import adopts. That commit (`adoptItem`) is a compare-and-set on
the journal: the one open then must be exactly the kept one, by id, or none when import kept none.
A kept journal another process settled meanwhile is refused, never closed again.

### Claude Code's config file: `oauthAccount`

Claude Code takes the account it shows from two places: the login item (tokens, and
`storedLoginOrganizationUuid` in `claude auth status`) and `oauthAccount` in its config file
(email, `orgId`, `orgName`, and the organization UUID it sends as `x-organization-uuid` on cloud
sessions). A switch that changes only the item leaves Claude Code showing H with T's tokens. So
the switch replaces `oauthAccount` too, and only that key, as claude-swap does. It clears none
of the caches Claude Code's `/login` clears, and leaves `primaryApiKey` alone.

- **Which file** (`claudeCodeGlobalConfigPath`, `claude-code-facts.ts`): a non-empty legacy
  `<configDir>/.config.json` wins; else `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`;
  `CLAUDE_CODE_CUSTOM_OAUTH_URL` adds the `-custom-oauth` suffix. Facts group `account`.
- **The writer** (`writeClaudeCodeOauthAccount`, `auth/claude-code-config-file.ts`) is one of the
  two pieces of code that write that file (the other is the second writer, below). It takes `<file>.lock` as a directory, the way proper-lockfile does
  (removed when older than 10 s, proper-lockfile's default stale time, which Claude Code's config
  writer does not override), replaces the byte span of the top-level `oauthAccount` value (or
  appends the key), and writes through a symlink's target with an atomic rename at mode 0600.
  Every other byte stays as it was. The file is read ONCE under the lock, as bytes: the parse,
  the copy aside and the compare before the rename all use that one read, so a valid config that
  appears after the read is never mistaken for the base. A file that does not parse is copied
  (those bytes) to `<file>.unreadable-<ms>` (0600) and replaced by `{oauthAccount}` only while it
  still holds those bytes; a missing file is created the same way, only while it is still
  missing. A file that exists but cannot be read (`EACCES`, say) is refused
  (`ClaudeCodeConfigReadError`): a document holding only `oauthAccount` is never written over it.
- **The lock folder.** A lock older than the stale time is removed only while it is still the
  folder judged stale: device, inode and mtime are looked at again right before the `rmdir`, so a
  live lock another writer made in between is left alone (what remains is the instant between
  that look and the `rmdir`). A removal that fails (a folder that is not empty) is waited on, one
  sleep a round, never spun on. Release removes the lock only while it is still the folder this
  writer made (the same identity check workspace trust uses), so a lock another writer took after
  ours was judged stale is never released by us.
- **Claude Code's unlocked fallback, and the compare before the rename.** Claude Code's config
  save (2.1.337) takes the same lock, but when the locked save throws it logs
  `Failed to save config with lock: ${F}`, re-reads the file and writes it WITHOUT the lock
  (`saveGlobalConfig fallback`, with its own guards: "re-read config is missing auth that cache
  has; refusing to write" and "fallback under contention: proceeding on the base as-is"). Holding
  `<file>.lock` therefore does not exclude every writer. Both claudish writers re-read the file
  after the temporary file is written and immediately before the rename (`requireUnchanged`,
  through `atomicWriteFileSync`'s `beforePublish`) and abort (`ClaudeCodeConfigChangedError`,
  nothing written) when it differs by a single byte from what was read under the lock. The lock
  is held only for read, splice, write and rename. What remains is the window between that
  compare and the rename, microseconds: a fallback write landing inside it is lost, as it would
  be against Claude Code's own locked writer. The lock wait checks its deadline (and the abort
  signal, and the caller's `deadlineAt` by the clock) on every round, and a `<file>.lock` that is
  not a directory is refused at once (`ClaudeCodeConfigLockInvalidError`), never removed. Every write loops `writeSync` until every
  byte is written (`writeAllSync`).
- **A third writer: workspace trust** (`ensureWorkDirTrust`, `mcp-session/work-dir-trust.ts`)
  takes the same `<file>.lock`, sets `projects[<dir>].hasTrustDialogAccepted`, and rewrites the
  whole JSON with two-space indentation. It is not an account writer and touches no account key,
  but it reformats the file, so a claudish account write after it sees different bytes.
- **The second writer: `approvedAccountMoves`** (`addClaudeCodeApprovedAccountMoves`, the same
  file). Claude Code 2.1.337 asks "This session belongs to another account" when a session started
  under one login continues under another, and keeps its "don't ask again" as
  `approvedAccountMoves["login:<accountUuid>:<organizationUuid or empty>>login:<…>"] = true`.
  While automatic switching is on (follow not `off`, two or more Claude accounts), every switch,
  by hand or the follow's, first runs `syncApprovedAccountMoves`
  (`auth/claude-code-account-moves-sync.ts`): every ordered pair of distinct identified accounts
  whose key is not already `true` is added. A switch by hand first adopts the item's login
  (`followItemLogin`), so the pairs include an account added by that adoption. The follow runs the
  sync only once it holds the claim and will switch (`beforeSwitch` in `runClaudeFollow`): a follow
  that skips before the claim or its decision never runs the sync. A
  follow that the switch itself skips later (the exhaustion expired while the sync ran, say) may
  already have added approvals; they cover only moves between the pool's accounts while follow is
  on, and have no other effect. The sync ends
  before the switch starts (`approveBeforeSwitch`, at most 5 s): the config lock it takes would
  stall the switch's capped steps if it ran beside them. At the deadline the switch goes on and the
  sync's signal is aborted. The sync is also handed the deadline as a time and reads the clock
  after the first account-list read, at the lock, and after the last read before the rename (a
  read that crossed the deadline publishes nothing); a sync that resumes later writes nothing once
  the switch has started. The pairs are decided under the config lock, from the
  account list and the follow setting read there and the approvals the file holds, and decided
  again right before the rename: follow turned off, an account removed or changed while the lock
  was awaited withdraws the write (`ClaudeCodeApprovalsWithdrawnError`, nothing written). That
  second decision runs first; the byte compare of the config file is the last read before the
  rename, so a save Claude Code makes while the account list is read is never renamed over. An
  unreadable list (or a failed registry read) skips the sync with a debug line. A disabled row
  makes no pair; a key the file already holds, `false` included, is decided and never proposed
  again. Claude Code's binary is never read: whether the installed Claude Code reads the key
  this way is not checked before the write. A Claude Code that does not read it ignores the keys,
  and shows its own question as before; nothing else follows from it. The nightly probe
  (`scripts/claude-facts-latest.ts`) does not check the approvals either. The writer takes only
  `<file>.lock` (it holds no credential lock; waited for 250 ms), re-reads the file under it, adds
  the missing keys after the object's last entry (in an empty object, right after `{`, its inner
  whitespace kept; or adds the object last, an empty top-level `{ }` keeping its whitespace too), and re-parses the result: unless it equals the old document plus exactly those keys, nothing is written. A key
  already present, `false` included, is never changed, and none is removed. A missing file is
  refused, not created; one that does not parse is copied to `<file>.unreadable-<ms>` and left as
  it was. Any refusal is one debug line and the switch goes on; Claude Code then shows its own
  question, as before. There is no review screen. The auto-switch screen also runs the sync each
  time it opens (`syncAccountMoves` on the backend, the same function, with no switch waiting:
  never awaited by the screen), so an account added since gets its pairs before the next switch;
  the screen's in-process follow and its `use` go through the same `approveBeforeSwitch` as the
  follow child and `switch claude <id>`.
- **Kept blocks** (`claude-config-account.ts`): one file per account,
  `<accountsDir>/claude-config-account/<id>.json`, mode 0600. Saved at `add`/`login claude` and at
  adoption (from the config file when its block names the account, else from the profile read),
  and for H when a switch moves away from it.
- **The after-change check** (`confirmClaudeCodeAccount`, 2 s after `switch`, `add` and `login`)
  requires the item and `oauthAccount` both to name the account recorded as active; either one
  changed back is the same refusal ("Another program changed Claude Code's login back. Run this
  again.", naming claude-swap when its Keychain item exists).
- **Status**: `usage claude` and the selector mark a row `active` only when the item holds it
  and `oauthAccount` names it. When only one does, both rows involved say `checking Claude Code's
  login` (plain, no line under them): the next read of the item adopts what Claude Code holds, and
  a disagreement is never a reason to log in. Picking such a row switches to it, which also
  repairs it. Only a row whose own stored login the vendor rejected (`needsReauth`, the view's
  `needs-login`) says `log in again` (amber), and only that row is logged in when picked
  (`switchOrLogin`); a rejected stored login outranks a disagreement. A working session was once
  sent through Claude Code's login because a disagreement was shown as a login request. `active`
  is green. `login claude` and `add claude` open no account list: the account the browser login
  signs in to decides whether a row gets the new login or a row is added.
- **claude-swap**: no notice is printed when it is installed. Since the switch no longer
  refreshes T, claudish does not rotate the refresh tokens claude-swap keeps copies of; only the
  after-change check names it, when its Keychain item exists.

### Known gaps

- **A second switching tool undoes claudish's changes.** Another program that rewrites Claude
  Code's login or `oauthAccount` (claude-swap was seen doing it right after a claudish login) puts
  a different account back. claudish detects it once after each change it makes (`login`, `add`,
  `switch`), and `usage claude` shows `checking Claude Code's login` while the two disagree. When the other
  program changed the login item, claudish follows it: `usage claude` (not the overview), the account
  selector, `switch claude`, the switch view's refresh and the follow child the proxy starts first
  compare the item's access-token fingerprint with the held
  row's `boundAccess`, and only on a difference run the `--from-claude-code` adoption under a read
  grant (one profile read, bounded by the usage deadline). An account no row is becomes a new row
  Claude Code holds (`Added <email> from Claude Code.` before the table); a registered one becomes
  the held row and the row held before becomes `claudish`, with nothing printed. An unreadable
  state, an open handoff or a failed read changes nothing. So do no Claude rows, except before the
  selector's or the auto-switch screen's first frame (`adoptLogin`, run only with a terminal):
  there the item's login becomes the first row, after the owned-accounts notice is asked in that
  terminal when it is not accepted yet. A declined notice adds nothing. Without that, a user whose
  only Claude login is Claude Code's own opened the screen on `0 accounts`. Neither the item nor the
  config file is written and no token is refreshed. A change to `oauthAccount` alone is still only
  shown as `checking Claude Code's login`. The selector and the auto-switch screen adopt before
  their first frame: the dispatcher runs `adoptLogin` before it reads the rows they open on, and
  each live refresh runs one adoption that the early frame and the full refresh both wait for.
- **Claude Code is a black box.** claudish never reads its binary: the lock folders, their order
  and stale ages, the item's service, account and keys, and the config file's keys are data facts
  in `claude-code-facts.ts`, each with the version it was measured on. A Claude Code release that
  changes how it locks, or what it keeps in the item, is not caught before a user switches; the
  nightly probe runs the newest one against a scratch HOME and reports, and the switch's own
  read-backs refuse and roll back a write that did not land as T. The cost of a release that
  stops honouring the locks is a switch racing a refresh: at worst one side's refresh token is
  revoked, which costs a browser login and a session restart.
- **Kept `oauthAccount` blocks age.** A kept block is what Claude Code showed when it was saved;
  a plan or organization name changed since is shown until Claude Code reads the profile again
  (it does when `profileFetchedAt` is over 24 h old, or a re-read field is missing). Removing an
  account leaves its kept block file in place.
- **A late Keychain write.** A writer that is still running when Claude Code replaces the write
  lock (15 s, measured on 2.1.332) can land after a `/login` made meanwhile, and replace it. Since
  `/login` takes only `.storage-write.lock` (static, 2.1.332), the window opens at 15 s, not 60 s.
  The step caps end at 7.0 s; only a writer stalled past them reaches it. The cost is one more
  browser login.
- **A Claude Code `/login` to an account claudish owns.** `add claude` and `login claude` record
  whatever account Claude Code's own login leaves in the item as held by Claude Code, so that
  path cannot produce two holders. A `/login` made in Claude Code itself is not seen: Claude Code
  and claudish then hold two logins of one account, and whether one grant's refresh revokes the
  other's is not known from the code. No lock can cover it, since `/login` can run at any time.
- **H's saved login during `add claude`, accepted.** H's login is saved before `claude auth
  login` runs and cannot be saved under Claude Code's locks, since that login takes them itself.
  A Claude Code session that refreshes H between the save and the login rotates the refresh token
  claudish saved; H then fails its first refresh with `invalid_grant` (`needsReauth`), and costs
  one more `login claude H`. Sessions still using H's tokens after the login (about 30 s, the item
  cache) do the same.
- **MCP logins share the item.** Claude Code keeps every MCP server's OAuth login (`mcpOAuth`,
  keyed `<server>|<hash>`, no Claude account id) in the same item as `claudeAiOauth`, so they are
  shared by every Claude account in that config directory and must stay so: `switch claude`
  rewrites only `claudeAiOauth` (and drops the account-bound keys), and `add`/`login claude`
  never write the item. Whether `claude auth login` keeps `mcpOAuth` is not measured; `add`
  reports a dropped key by name and does not restore it.
- **The argv write's value in `ps`, accepted.** An item over the `security -i` line limit (every
  item with MCP logins) is written with its value, hex, in `security`'s argv, as Claude Code
  writes it. For the few milliseconds `security` runs, the item's tokens are visible to the
  user's own processes through `ps`: the same exposure Claude Code creates at each of its own
  writes. The journal names this claudish process as the writer, so a claudish that dies in
  those milliseconds leaves a `security` recovery does not wait for.
- **One request on T's stored token after a switch to T commits, accepted.** `selectNativeAccount`
  checks the owner (`nativeLeaseHeld`, `native-account-swap.ts`), signs synchronously and sends;
  nothing waits on I/O in between, but another process's switch to T can commit in that interval.
  The request then goes out once with T's stored access token, which is still valid and is the
  same token the switch writes into Claude Code's item. No refresh can happen on it: the pool's
  refresh checks the owner again under the account gate (`pool.ts`), which the switch holds. Holding
  the gate through `fetch` instead would put a file lock on every pooled request and stall requests
  for up to 7 to 20 s during a switch, which costs more than the one request.
- **A writer killed mid-write.** Another program killing `security` as its line is submitted can
  leave the item in a state recovery reads as `other-item-state`; adoption then takes
  whatever the item holds.
- **A process of the same macOS user spending the pool.** The proxy answers only a request that
  carries its caller token (`proxy-caller-guard.ts`), and never one a browser sent. A process of the
  same macOS user can read the token from Claude Code's environment (`ANTHROPIC_BASE_URL`), and its
  requests are then signed with a pooled account. Two more places can hold the token while the
  session runs: Claude Code's own `--debug-file` log, which prints each request's path, and the raw
  screen `capture_session` returns, when the session shows its base URL. In redacted screen text a
  token wrapped across two lines can pass the shape rule of `redactSecrets`. A web page, another
  user's process, and a process that only finds the port are refused.
- **A token split across SSE events.** Redaction works per event; a credential an upstream split
  over two events would not match.
- **H's saved login after `other-item-state`.** Step 8 saved H's live login to H's store before
  the journal opened. When recovery answers `other-item-state` and adoption takes the
  login now in the item, `adoptItem` sets both journal rows, H included, to `owner: "claudish"`
  and drops their `storedLoginVerified`: Claude Code may have refreshed either login after the
  journal opened. A switch to H then refreshes H's saved login once (step 5a); a login still
  valid switches with no browser login, and one Anthropic refuses asks for
  `claudish login claude <H>`.
- **Step 5a's refresh window, accepted.** The verifying refresh runs under T's refresh gate,
  not under Claude Code's credential locks: one exchange may take up to `EXCHANGE_TIMEOUT_MS`
  (10 s), which does not fit the lock caps above (all three locks taken by 1.0 s, the final
  commit by 7.0 s, the write lock replaced as stale by Claude Code at 15 s). The item is read
  immediately before the exchange instead, and the refresh refuses unless it still holds H's
  login, before every request sent. What is left is the time from that read to the vendor's
  answer, at most one exchange: a tool that restores T's login into the item in that interval
  leaves Claude Code with T's refresh token from before the rotation, and its next refresh fails
  (one browser login). The switch itself still refuses afterwards: step 10 finds the item changed.
- **An older claudish running alongside, accepted.** `storedLoginVerified` is read and dropped
  only by this version. An older claudish process still running beside it (an MCP server or a
  proxy started before the upgrade) adopts and displaces rows without knowing the field, so a row
  it displaces can keep a record that matches its stored generation although Claude Code has
  rotated that login since. Restarting every older process ends new stale records; it does not
  repair the ones already written. A stale record stops counting only when one of these happens
  to its row:
  - an adoption by this version touches the row (`adoptItem` drops the record from the adopted
    row and every displaced row);
  - a switch by this version completes with the row as T (`finishHandoff` drops T's record) or as
    H (H's record is set afresh from the login step 8 read from the item);
  - any refresh of the row's stored login, by any version, advances its store generation, so the
    record no longer matches;
  - `login claude` releases or replaces the row's login.

  A row none of these touches keeps the stale record, and the next switch to it by this version
  trusts it and writes the revoked login with no refresh; Claude Code then logs out at its next
  refresh, and `claudish login claude <label>` repairs the row. Rows an older claudish displaced
  before any newer one ran have no record and are refreshed as usual.
- **An item deleted after the locked read (H-E), accepted.** The write is `add-generic-password
  -U`, which creates the item when it is gone. Detection stays: a creation date that is not the
  journal's `itemCreated` makes the switch exit 3, and any exit 3 suspends automatic follow (below).
  Claude Code's `/logout` takes `.storage-write.lock` around its delete (static, 2.1.332:
  `performLogout` runs `ALt(n)`, and `n` reads the item and then calls `delete`). A `/logout` during
  a switch therefore waits behind claudish's lock and deletes T's login afterwards. When its 10
  retries (about 7.5 s) run out, it deletes without the lock (`.catch` → `wzr(n)`). The item can
  vanish under claudish's read only if claudish holds the lock past 7.5 s, beyond its 7.0 s step
  caps, or if a program that ignores the lock (Keychain Access, a `security delete-generic-password`)
  deletes it. The cost is a login the user removed coming back as T's, reported by exit 3.

## Automatic follow of Claude Code's login, as built

When the account Claude Code holds (H) is spent and claudish serves Claude Code's requests on
another Claude account it holds (T), claudish switches Claude Code's login to T, so new sessions
and `/status` match the account that pays. Follow is **on by default with two or more Claude
accounts**. `subscriptionAccounts["native-anthropic"].follow` is `"on"` or `"off"`, and
`claudish switch claude --follow on|off` writes it. The field is accepted only on the Claude
provider (`config-validation.ts`).

### The trigger (proxy side)

`NativeHandler.send` calls `followClaudeCodeLogin` (`native-account-swap.ts`) after a pooled
request's final response. `followTriggerDecision` (`claude-follow-trigger.ts`, pure) starts a
follow only when all of these hold:

- the launch may follow: its pool scope's `follow`, decided at launch by `followPermittedFor`
  (`launcher/claude-launch.ts`), is true only for an interactive launch. Print mode (`-p`) and a
  single-shot prompt sign from the pool as any launch does, and never start a follow: the switch
  writes Claude Code's login item with no one at the terminal. `followClaudeCodeLogin` checks it
  before anything else, and a retry keeps the first send's permission;
- the request was signed with claudish's **stored** token for T;
- the answer is neither a 429 (unified quota rejection or a per-minute limit) nor a 401;
- the account held in the request's item is not T, and is **spent** (`heldSpent`, below);
- follow is on, the account list has at least two accounts, and there is no `followSuspended`;
- no claim younger than 60 s exists, and the last follow is older than 60 s;
- this launch is **the one switcher** (below): another live owner switches instead, and this
  trigger only logs that it did not start.

**When H is spent.** `heldSpent(h, now)` (`claude-follow-trigger.ts`, pure, re-exported by
`claude-follow.ts`; the proxy trigger, the child's decision and the reason a switch is recorded
with all use it) answers `"limit"`, `"maximum"`, `"threshold"` or null:

- `exhaustedUntil` in the future: `limit`;
- a live window (`liveWindows`: one past its reset says nothing) at 100% with no own maximum for
  that slot and no pool value below 100 %: `limit`;
- a live window at or past the pool's switch-at, and with nothing set at **99 %**
  (`CLAUDE_DEFAULT_SWITCH_AT`): `threshold`. Jack's rule: count 99 % as exhausted, give up the last
  percent rather than let the limit stall a session. On his pool 1 % of a week is 46–56M tokens,
  30–37 minutes at 90M tok/h; a value the user set, 100 included, wins. A 100% reading is exhaustion evidence without waiting for a 429; on the proxy
  path it changes nothing in practice, since past the shared threshold the pool already serves T;
- a live window at or past the account's **own maximum** for that slot (`maxUsageByWindow`):
  `maximum`.

The order is: exhaustion, the account's own maximum, the limit (100 % with no pool value below it),
then the pool's switch-at, 99 % when nothing is set. So with no value set H is spent, and the follow
moves Claude Code's login, at 99 % of either window, before the vendor refuses a request. The proxy passes
H's reading and own maximum from `pool.nativeFollowFacts(held)` (`heldUsage`,
`heldMaxUsageByWindow`). The child's flag keeps its name, `--if-exhausted <H>` (proxy and child
are one build); it now means "if H is spent". The 60 s spacing and claim pace a maximum-driven
follow too: after H to T, T reaching its own maximum moves on no sooner than 60 s later, and never
back to H, which is over its own maximum and so fails `targetReason` as "over its switch
threshold". With every account past its maximum there is no target and nothing follows.

The child is `claudish switch claude --id <T> --if-exhausted <H> --item <key>`. It is detached and
unref'd, with stdout and stderr appended to `~/.claudish/logs/follow-<date>.log` (0600), never to
the terminal Claude Code owns. The child is the same build as the proxy (`resolveSelfSpawn`,
`spawn-claudish.ts`): the current runtime (`process.execPath`) with the current entry script
(`process.argv[1]`, run with `--no-env-file`), or the executable alone for a compiled binary
(no entry, the entry is the executable, or it lies in Bun's `/$bunfs/`). `CLAUDISH_BIN`, when
set, still wins. It is never the `claudish` first on PATH: measured, that was an installed
14.30.0 with no `switch`, and no follow happened. A child that cannot start counts as refused
and appends one line naming the command and the error to the follow log. Nothing waits for it,
so the triggering request is answered as it would have been without a follow. `FollowTrigger` keeps one child per item, and sets the next
attempt by how the child ended:

| Child ends | Next attempt in this process |
|---|---|
| exit 0 (switched or skipped) | 60 s later |
| exit 1 (refused) | 10 min, doubling to 2 h |
| exit 3, any other code, a signal, or no exit within 120 s | never; `followSuspended` is written |

`NativeHandler` takes the trigger as a constructor option, so tests never start a process.

### The follow (child side)

The child (`follow` in `pool-claude.ts`, `switch claude --id <T> --if-exhausted <H> --item <key>`)
first follows Claude Code's login, as `usage claude` does (`followItemLogin`): when the item's
access token is not the held row's `boundAccess`, the item's login is adopted (one profile read,
the import's own gates and Claude Code's locks; no refresh, no binary read), so the account the
item now holds becomes `claude-code` and the row held before becomes `claudish`, before anything
is decided. A manual `/login` in Claude Code, or a refreshed old login Claude Code writes back
after a switch, is so adopted with no switch view, selector or `usage` run. An item that cannot be
read or parsed changes nothing and is one debug line; the follow then decides on the state as it
is and never refuses for that alone. The decision then starts from the adopted row: a
child started for another `--if-exhausted` row is refused as "is not the account Claude Code
holds", as before.

`runClaudeFollow` (`claude-follow.ts`) reads every fact again with forced reads, decides
(`followDecision`, pure), takes the claim (`follow` in `state.json`, a `commitFollow`
compare-and-set that refuses a suspension, a follow within 60 s, or another live claim younger
than 60 s), and runs `ClaudeHandoff` with no confirmation. The handoff calls the follow's recheck
after choosing H and T, again under both account gates, and once more under Claude Code's locks,
after the locked read and immediately before the writer starts. T must pass `targetReason`
(claudish holds it, enabled, no login needed, not exhausted, not over its threshold, its own
maximum included); H that is neither exhausted nor at its maximum is skipped with that reason. So
follow switched off, or H no longer spent, during T's refresh or while the switch waits for Claude Code's locks skips the
switch, with Claude Code's login unchanged; `switch claude --follow off` says so. A follow whose
writer has started finishes. The claim is released and `lastFollow`
(with the item key, and `why` and `window`: why H was spent when the follow was decided, from
`heldSpentCause`) is written in one compare-and-set. `usage claude` words a switch by it:
`Switched to <T>. <H> reached its 60% week maximum.` for `why: "maximum"` (the percent from H's
row), else `… hit its weekly limit.` The child prints one JSON line
`{outcome, from, to, reason?, why?, window?}` and exits 0 for `switched` or `skipped`, 1 for `refused`, and 3
for `unknown`. The live switch view (below, under the selector) runs the same `runClaudeFollow`
in its own process, with no child, when the held account is spent while it is open.
`runClaudeFollow` skips (`"<session> switches accounts"`) while a live switcher lease is held by
a process that is neither its own nor its parent's (the follow child an owning launch started).

**Refused switches.** A refused automatic switch is recorded in `state.json` as
`followRefusals` (on the Claude provider node, written only by `commitFollow`), with its kind and
reason; a switch by hand is not recorded: its refusal is that command's own answer. The kind is
a closed set: `facts-mismatch` (retired: nothing here records it, an older claudish still running
may append it; it parses, never blocks and is never shown, the follow state reads without it and
the next write of `state.json`, whichever writes it, drops it), `relogin-required` (T has no usable stored login: `needsReauth`, an
incomplete record, step 5a's 400/401/403, or no kept block and an expired token), `locked`
(Claude Code held its lock for the whole wait), `other` (anything else, step 5a's "couldn't check"
and "login changed" included). A follow that ends `skipped` is not a refusal. The reason is the
refusal's own text, passed through `redactSecrets`, with C0 and C1 control characters removed
(again when printed). `from` and `to` are account ids only: a switch by hand records `to` as the
id its selector resolves to (none or several: `""`) and `from` as the row Claude Code holds for
this item, never claudish's `active`, a label or an email. An automatic child whose write grant
is refused records kind `other`, its `--if-exhausted` source recorded only when it is a row id
(else `""`). The debug line carries the stored text. A switch rolled back because the config file
did not take T is recorded like any other refusal (kind `other`): nothing changed, so the next
switch is a whole switch. Only the already-active repair, whose item already holds T, still
answers `ClaudeConfigBehindItemError` ("Claude Code still shows …") and is not recorded.

A refusal's time is taken at the decision, before any wait (the automatic child when the switch
ends, before its claim is settled; a switch by hand before it reads anything), and the list is
ordered by that time under `state.lock`, whatever order refusals reach the lock in. At most 5 are
kept, newest last; the same refusal as the newest only moves its time forward (a delayed
duplicate never moves it back), an older duplicate is dropped, and nothing new is logged.

A verified completion and a refusal are one ordered transition under `state.lock`
(`commitFollow`). A completion (`completeSwitch`: a switch that went through, automatic or by
hand; `--resume` that finished one; the already-active repair that wrote `oauthAccount`) stores
`switchCompletedAt` and clears only the refusals decided before it; a refusal decided at or
before `switchCompletedAt` that reaches the lock later is dropped, and one decided after it
stays. Settling the follow's claim clears nothing. `--resume` that finished a switch completes it
only once both records name T: a config write that fails there keeps the list. A rollback
(`--resume` that undid a switch) and the already-active no-op keep it too. A save of an account's
login (`login claude`, `add claude`, at the time the item's login was read) is recorded as
`loginSavedAt[<id>]` even when no refusal names it: its `relogin-required` refusals decided
before it are cleared, a later-arriving one decided before it is dropped, and one decided after
it (about the new login) stays. While the list is
non-empty the newest is the allowance report's `switchBlocked` (`{at, from, to, kind, reason}`;
the key is in every report, `null` when nothing is refused or on a Codex pool), and `usage
claude` prints "Claude switching is blocked: <reason>". MCP `allowance_status` reports the Claude
pool with `provider: "claude"` (default `codex`), so `switchBlocked` is visible there.

Any exit 3 of a switch, by hand or automatic, sets `followSuspended`. Automatic follow then stays
off until `claudish switch claude --resume` settles the switch and clears it. A later successful
manual switch does not clear it, and nothing starts `--resume` on its own. `usage claude` shows
the last follow, and a suspension with the `--resume` line; `--json` carries them under `follow`.

### One switcher

One process at a time switches Claude Code's login for every session on the machine. Every other
session (another launch, the auto-switch screen, an MCP `allowance_status` render, the Claude
Code mod) shows who it is and asks it; none of them runs a follow or a manual switch of its own
while it lives. Before, every interactive launch's trigger and the auto-switch screen could each
run `runClaudeFollow`, and the `follow` claim only kept two switches from overlapping.

**The lease** (`switcher.ts`): `state.json` `providers["native-anthropic"].switcher`
`{pid, lstart, kind: "launch" | "autoswitch", session, since, renewedAt}`, written only through
`StateStore.commitSwitcher` under `state.lock`, the same compare-and-set the follow claim uses. A
process takes it when no live lease exists, and renews it every `SWITCHER_RENEW_MS` (20 s) while
it owns, with a timer that exists only then. A lease is live while `renewedAt` is at most
`SWITCHER_TTL_MS` (60 s, three renewals) old AND its pid runs with the start time `ps -o lstart=`
gave when it was taken, the identity check of the follow claim. A dead owner, or its pid reused,
frees it at once; a hung owner after 60 s. `stop()` deletes it; a process that exits without it
leaves a lease the identity check frees. A stopped `Switcher` never owns again and serves nothing:
`stop()` also deletes the lease of a claim still being written, and a claim not written yet writes
nothing. The screen builds a new `Switcher` after each stop, with the same pid, so `stop()` leaves
a lease a newer one of this process wrote (`leaseWriters`). `session` is a name a person recognises:
`HERDR_TAB_NAME`/`HERDR_PANE_NAME`, else tmux's `#S:#W` for `TMUX_PANE`, else `claudish <pid>`.

**Who may own.** Only a process that may switch: an interactive launch (`followPermittedFor`) or
the auto-switch screen. A launch offers itself at its first pooled request with `follow` and at
each follow trigger, at most once per 20 s while it does not own (`launchOwnsSwitching`,
`switcher-launch.ts`), so the first eligible process to run takes it, and the next one takes over
at its next check after the owner has gone. Proved with three processes claiming one file at
once: exactly one owns (`switcher-processes.test.ts`).

**Requests.** A session that is not the owner and wants a manual switch (`⏎ use`) or
automatic switching on or off calls `requestSwitch`: under the lock it checks the owner is live
and appends `{id, kind: "use" | "follow-on" | "follow-off", accountId?, from: {pid, session}, at}`
to `switchRequests` (at most 16, oldest first out). With no live owner, or when it is the owner,
the answer is `run-here` and the caller acts itself, as before (and an eligible caller then takes
the lease). The selector's `⏎` and `switch claude <account>` ask the same way (`askSwitcher` in
`backends/pool-claude.ts`, reached from `switchNow`): with another live owner they write a `use`
request, read its outcome every second for up to `SWITCH_REQUEST_TTL_MS`, and print
`<owner> switched to <name>.`, or fail with `<owner> did not switch to <name>: <reason>` (exit 3
when the outcome is `unknown`) or `<owner> did not answer the switch to <name>.`. They used to refuse
with "switch there, or close it first", which could name a session with no screen of its own (a
headless panel slot), so a switch by hand failed while any claudish session ran. The owner looks every `SWITCH_REQUEST_POLL_MS` (2 s: a stat of `state.json`, the lock
only when a request waits), takes them all in one compare-and-set, runs each, and appends
`{id, outcome: done | refused | skipped | unknown | expired, reason?, at}` to `requestOutcomes`
(at most 16) for `requestOutcomeOf(id)`. A request not taken in `SWITCH_REQUEST_TTL_MS` (2 min)
gets `expired`. A launch owner holds no item grant, so it runs `use` as it runs a follow: a
`claudish switch claude --id <T> --yes` child (`spawnSwitchChild`), exit 0 done, 1 refused,
anything else unknown; `follow-on`/`follow-off` write the `follow` setting. Thresholds are config
writes as before; the owner reads them at each decision.

**During a guided login.** `l` and `g` on the auto-switch screen start browser logins, and a switch
in the middle of one would move Claude Code's login under it. So the screen's process shares the
switching around them (`sharingSwitching` in `accounts-cli/dispatch.ts`):
- While a login runs it holds the lease and renews it, but serves no request
  (`claim({ requests: false })`, `Switcher.pauseRequests`). A request already running ends first,
  then the login starts. Requests stay queued.
- While a step or the closing screen waits for a key it gives the lease back, so another session can
  take it and serve the queue. It claims the lease again before the next login.
- When the auto-switch screen opens again, also after a failed login, it claims the lease and serves
  requests, unless automatic switching is off as read then (`followState`; `f` here or another
  session may have turned it off): then it leaves the lease free. A read that fails claims it.
- A claim another session won is no error: the login runs all the same.
A queued request still expires after 2 minutes, so one asked during a longer login, with no other
session to take the lease, answers `expired`. `login claude --ending` is no switcher and holds no
lease.

**What a view may do.** Read the lease (`readSwitcher`): the report's `switcher`
`{session, kind, since, self} | null` (Claude pool only; null with no live owner), and so the
panel view, the MCP render and the mod, show `auto-switch on · run by <session>`. Ask the owner
through `requestSwitch` and show the outcome. Never write Claude Code's login itself while another
process owns the switching.

**A refused switch stays visible.** A refused automatic switch is recorded where every follow ends
(`runClaudeFollow`: `settleClaim`, or `recordFollowRefusal` before a claim), through
`commitFollow`, as `followRefusals`: `{at, from, to, kind, reason}` entries, oldest first, at most
`FOLLOW_REFUSALS_MAX` (5). The kind is a closed set, decided by the error: `relogin-required`
and `locked` (`ClaudeHandoffError.refusal`), `other`; `facts-mismatch` is retired (parsed only:
it never reaches `switchBlocked`, and `viewOfReport` maps one in a report to no block). The same refusal again (kind, target and text)
only moves the newest entry's time, and gets no second log line; a new reason or target gets one.
The next switch that goes through, automatic or by hand (`clearFollowRefusals` at the end of
`ClaudeHandoff.run`), clears them; never a timer. The report carries the newest as `switchBlocked`
(absent when there is none, so an unblocked report is unchanged), the view as `switchBlocked` by account number, and `forecastLines` draws
amber lines at the top of the panel (`switchBlockedLines`): `auto-switch is blocked: <why>`, then
what to do (for `relogin-required`: the target's login command). The auto-switch screen and the mod draw the
same lines. This was built after Claude Code 2.1.336 made every switch fail the binary check
claudish had then, and the refusal showed only as a dim result line until a session hit its
weekly limit. Retries are unchanged: the trigger and the
live view wait `FOLLOW_REFUSED_BACKOFF_MS` (10 min), doubling to 2 h.

All the earlier safety stays: the owner rule, grants, the follow claim and window, the 60 s
spacing and the suspension.

### When switching does not work

`switchAlertOf` (`auth/accounts/switch-alert.ts`) is the one decision and the one wording. It answers
an alert only with automatic switching on, and the account in use spent or not readable: a switch
stopped halfway (always), a refusal newer than the longest retry wait, or no account left to go to
with the one in use at a limit of Anthropic's. An account past a switch-at value the user set, with no other
free, still serves: no alert. A refusal alone is not one either, since its record stays until a switch
goes through.

- The selector and the auto-switch screen draw it with the app's `ErrorBanner`, bordered, over the
  dialog, from each refresh's facts (`picker/alert-banner.tsx`). It is state, not an event: no key and
  no timer removes it. Its rows come off the terminal's, so the dialog under it keeps its hints. A
  failed action's line is the same component without a border, until the next key.
- Every interactive session with a pool scope polls the same facts each 15 s
  (`launcher/switch-alert-watch.ts`), whichever process was refused, and draws magmux's `overlay`. The
  whole text shows for 30 s and again every 5 minutes; between, its first line stays. The pane's red
  tint is not enough between them: measured, a lone pane looks the same with and without it. An outage's banner
  (`network-recovery.md`) has the overlay first. A session with no magmux to draw on shows nothing.

### The follow window

After a switch from H to T, running Claude Code sessions keep sending H's bearer until their item
cache expires (up to 30 s, D5). The window runs from the claim until 60 s after the switch
committed (`followWindowFrom`, keyed by the item). Inside it, a request whose bearer is bound to H:

- is never re-signed by `selectNativeAccount` or `retryNativeAccount`, so T's stored token, now
  Claude Code's, is never sent by claudish;
- on H's unified quota rejection, gets `capacityLeftAnswer`: a 429 with
  `x-claudish-auth-verdict: transient`, which Claude Code retries on the login it holds by then.

A success, any other error, and any bearer not bound to H go through as they came.

### Gaps

- **N1: the window is time-boxed.** A session idle for more than 60 s after the commit sends
  H's bearer once more. H is exhausted, so it gets H's own rejection. Its next request reads the
  item and adopts T.
- **N2: one process's back-off.** The refusal back-off and the stop after an unknown outcome
  live in the proxy process; another proxy reads only `followSuspended` and the 60 s spacing.
- **N3: the child's log is not rotated.** One file per day, appended.
- **G7: a follow can lose the prompt cache** of every running session, like any switch.
- **H-E**, above: an item deleted after the locked read. Follow stays suspended after it until
  `--resume`.

**Contested decision 2.** Round 1 split between "move, never copy" (two refreshers destroy each
other under rotation) and "move is a CRITICAL defect" (deleting claudish's copy kills a handed-off
account an hour later). Both conflated who **holds** the material with who may **refresh** it:

> The token material is shared between the two stores. Exactly one *refresher* is named. claudish
> never loses the ability to refresh; it loses the *permission* to refresh unilaterally.

SUPERSEDED for the account in Claude Code's item by the switch rule below (2026-10-29). Under that
rule Claude Code is that account's only refresher, and claudish never refreshes it. The
named-refresher design and the table below apply only if a later Claude Code build stops
honouring the locks (the D1/D2 table's fallback branch).

| D1: rotation? | D2: lock interoperable? | `import claude` | `switch` | Login rule |
|---|---|---|---|---|
| no | irrelevant | plain copy; `owner` advisory | ships | the first Claude account is the imported login |
| yes | yes | shared material, one named refresher, set before the account is selectable | ships | the same |
| yes | no | does not ship | does not ship; prints the manual re-login instruction | inverted: the pool is disjoint from Claude Code's login, and a startup line says so |

**The switch rule** (Jack, 2026-10-29). On every `switch` switch claudish reads Claude Code's
current tokens, refresh token included, back into the account being switched away from. Then it
writes the next account. It holds `.oauth_refresh.lock` with the legacy `<realpath>.lock`, and
`.storage-write.lock`, across the whole read-save-write. When it writes the next account it still
merges `otherKeys` (`{...otherKeys, claudeAiOauth: next}`), because the Keychain write is a
whole-item upsert that drops unlisted keys (D4). Claude Code is the only refresher of the account
in its item; claudish never refreshes it. D1 and D3 decide nothing under two conditions: D2 is
positive for both locks (measured, below), and Claude Code refreshes that account exclusively. Then
no refresh can run inside the switch.

The budget is measured on 2.1.312 ([report](../reports/claude-oauth-facts-2026-10-29.md) D2a,
D2b). Claude Code waits ≈ 7.9 s on the refresh lock and then sends with the token it holds. It
waits 7.5 s on `.storage-write.lock` and then skips its write. The switch must therefore finish
well inside 7.5 s. A running session adopts the changed item at its next request once its 30 s
item cache has expired; a 401 or the near-expiry check re-reads at once (D5). An idle session
adopts nothing until it sends a request. Until a session adopts the item, its requests still sign
with the old account.

The D1/D2 table above is now the fallback branch. It applies only if a later Claude Code build
stops honouring these locks; then D1 and D3 need a real login again.

The dual-store refresh is SUPERSEDED for the account in Claude Code's item by the switch rule
(2026-10-29). It applies only on the fallback branch. There it takes the claudish gate, then
`.oauth_refresh.lock`; reads both stores uncached (higher generation wins; on a tie, Claude Code's
item, which can rotate without telling us); journals `dual-refreshing`; and writes claudish, then
`{...otherKeys, claudeAiOauth: new}`. Every routine rotation on that branch must merge first (D4).

The handoff holds **no lock across a human**: any prompt comes before the switch takes its locks.
Revision 1 held three locks across a network call and a prompt, and its read-back would have
verified a stale token and passed. Under the switch rule the read of Claude Code's item happens
inside the locks, so the tokens saved are the current ones.

A mid-conversation switch loses the prompt cache, and Files API and container ids belong to one
account. That breakage is accepted; stickiness and a startup line naming the signing account are
the mitigations.

## Where tokens live

| Store | Where | When |
|---|---|---|
| `keychain` | service `claudish-accounts`, account `<provider>:<id>`, one JSON blob | macOS default |
| `file` | `accounts/tokens/<provider>/<id>.json`, 0600 in 0700, symlinks refused | Linux/WSL, tests |
| `legacy-codex-file` | `~/.claudish/codex-oauth.json`, original shape plus `claudish_generation`, `claudish_journal`, `claudish_write_id` | migration INPUT on a Keychain platform with the default config: the move copies it into `keychain` and deletes it (MTL-372). The legacy login's store where there is no Keychain, and under an alternate config |

- **Reads throw on failure and return `null` only for a confirmed absence** (Keychain exit 44, or
  `ENOENT`). That rule separates "the keychain is locked" from "no subscription". Refresh-path
  reads also pass `uncached`, bypassing the 3 s value memo.
- **A separate service, one blob per account.** A token set is one unit (the `claudish` service
  stores one item per env var because env vars resolve independently), and a separate service means
  `hydrateKeychainIntoEnv` can never copy a refresh token into a child's environment.
- **A Keychain write that timed out is ambiguous, not failed** (`killed by`, `timed out`,
  `ETIMEDOUT`, `EIO`): the engine writes and reads back, so a killed call may have committed.
- **`CLAUDISH_DISABLE_KEYCHAIN=1` is checked inside `KeychainTokenStore`**, at call time; a store
  calling the engine directly would otherwise walk past the one other place it is read.
  `CLAUDISH_KEYCHAIN_FILE` never selects the file store — it is the throwaway-keychain target for
  live tests. `CLAUDISH_ACCOUNT_STORE=file` is honoured only with `CLAUDISH_TEST_UPSTREAM` or on a
  platform with no Keychain, so an env var alone cannot move a macOS user's tokens into plaintext.
- **The legacy file keeps its shape.** Both writers read-merge-write and keep keys they do not own,
  and `CodexOAuth.saveCredentials` bumps `claudish_generation`. Before fix A5 it wrote four keys and
  erased the pool's fields, hiding a rotation from any waiter.
- **The move copies; it never rotates.** The Keychain record keeps the file's `generation`,
  `fingerprint`, `journal`, `accountId` and `expiresAt`; only `writeId` (which proves the write)
  and `updatedAt` are new. `reauthMaterialMoved` reads a generation past `failedGeneration` as proof
  of a new login, so a bumped generation would clear a valid `needsReauth` mark and spend one
  exchange on a dead token. An open journal (`unknown`, from a crashed holder) is recovered on the
  new store under the new gate; dropping it would lose the "a token rotation was interrupted"
  reason.
- **Store choice for a new account** (`defaultAccountStore`): `CLAUDISH_DISABLE_KEYCHAIN=1` or no
  Keychain → `file`; otherwise the Keychain store, subject to the test-only
  `CLAUDISH_ACCOUNT_STORE=file` rule above. The row records the chosen store's actual `kind`.

## The account verbs

Every provider whose login claudish keeps answers the same six verbs (`accounts-cli/`):

```
claudish login  [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code] | --ending
claudish add    [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code]
claudish remove [<provider>] [<account>] [--id <id>] [--yes] [--disable | --delete-file]
claudish switch [<provider>] [<account>] [--id <id>] [--yes] | --resume | --follow on|off
claudish autoswitch [claude]
claudish usage  [<provider>] [<account>] [--json] [--refresh] [--forecast [--horizon <h|d>]]
claudish stats  [<provider>] [<account>] [--json] [--since <h|d>]
```

`claudish account`, `claudish logout` and `claudish quota` are gone with no alias;
`accounts-cli/removed-names.test.ts` fails on any source file or document that names them. The
anonymous usage-stats consent moved from `claudish stats on|off|status|reset` to `claudish telemetry
stats on|off|status|reset`, because `stats` is now the account verb (`claudish telemetry on|off`
stays the error-report consent).

**The capability table** (`accounts-cli/capabilities.ts`) is the one list of providers and verbs.
A pooled provider keeps several accounts in claudish's account token store; a single-login
provider keeps its one login in its own credential file and is shown as one account, `default`.

| Key (names) | Accounts | Verbs | `switch` changes | `usage` reads |
|---|---|---|---|---|
| `claude` (`native-anthropic`) | pool | all six | Claude Code's login (the switch below) | `state.json`, then the `/api/oauth/usage` read for rows with no fresh reading |
| `codex` (`openai-codex`) | pool | all six | `priority` | `state.json`, then the `/wham/usage` adapter |
| `antigravity` | single | login, remove, usage, stats | — | its quota adapter |
| `grok` (`grok-subscription`) | single | login, remove, usage, stats | — | its quota adapter |
| `kimi` (`kimi-coding`) | single | login, remove, stats | — | — |
| `muse` (`meta-muse-code`) | single | login, remove, stats | — | — |

`usage` of a single-login provider that is not logged in is an answer, not an error: under
`--json` it prints `{"provider":"grok-subscription","loggedIn":false,"login":"claudish login grok"}`
(the adapter's provider id, as every `usage --json` reading carries it) and exits 0. Without
`--json` it keeps the refusal line, exit 1, naming the command with the table key: ``not logged in
for Grok Build; run `claudish login grok`.``

A verb outside a row's set is refused before any read with exactly one line on stderr, exit 2:
``claudish <verb> <provider>: not supported``, the verb and the provider as typed, built only by
`notSupportedLine`. `grammar.test.ts` asserts that line for every excluded pair and every name. A
claudish provider outside the table is a different refusal, also exit 2: ``claudish <verb> <name>:
unknown provider; accounts are kept for claude, codex, antigravity, grok, kimi, muse.``

**Verb or prompt.** A word is a verb only when the next positional word (the values of the
account flags skipped) is absent or a provider name (`isAccountVerbInvocation`): `claudish add
tests for x` and `claudish stats on` are prompts. A provider name is a table name or any claudish
provider or shortcut, so `claudish usage glm` reaches the unknown-provider refusal.
`SUBCOMMAND_WORDS` holds the six verbs.

**`add` and `login` are one verb.** A name a row carries is signed in again; a name no row carries
is added. `claude` with no row Claude Code holds adopts Claude Code's login (what `import` did);
`--from-claude-code` forces that. `--enable` and `--rename <new>` change a row with no browser;
`remove --disable` keeps the row but skips it. The dispatcher (`accounts-cli/dispatch.ts`) resolves
the name to a generated id against the rows before the management runs, so each management command
receives an id.

**Logins that end soon.** From `LOGIN_ENDS_SOON_MS` (3 days) before `loginEndsAt`, `accountView`
sets `loginEnds` on an enabled account, and its row says ``Login ends Thu 20:00. Log in again:
claudish login claude --ending`` (`Login ended` once past), the active account's too; a row that
says `log in again` says only that. The auto-switch screen says it in the account's own row, beside
`active` and `next`: `ends in 2d`, then `23h`, then `59m`, then `login ended` (`accountState` in
`allowance-panel/forecast.ts`, from `loginEndsAt`, which `withLogins` in `select.ts` sets).

**The guided login.** An account needs a login when it is enabled and its login ends soon, has ended
or was rejected (`needsLogin`, `accounts-cli/login-renewal.ts`). `login claude --ending` and `g` on
the auto-switch screen log in to every such account (`runLogins`): rejected logins first, then the
first to end, the active one last, because every login makes its account active, and running
sessions follow it. `l` on the auto-switch screen logs in to the selected account alone (`only`).
- **One account at a time, asked for first.** Before each browser login a screen says what the last
  one did and names the account (`2 of 4`, `Log in as <email>`): `⏎` logs in, `s` skips it, `esc`
  stops. `l` opens the browser at once and asks only when that login reached another account. An
  email that two known accounts share is shown with its organization. `l` on an account that is
  gone, disabled or needs no login any more opens no browser: `That account needs no login.`
- **Which account logged in** is what the login reports (`onAccount` on `signIn`), called by
  `pool-claude.ts` once the login is saved and checked. It is never read off the rows: a right login
  may still end soon. The asked account: `Outstanding! 3 left.` Another one of the run: that one is
  done, and the same account is asked again. Any other: `Wrong account: <email>.`, kept in the
  account list (`Added to your accounts.` when new), and the same account is asked again.
- **A login that never reached Claude Code's item** leaves the refresh token that was there before.
  `ClaudeHarnessLogin` compares the two and refuses it as not finished, so the account already in
  the item is never reported as the one that logged in. A changed token of the same account can
  still be the old login, refreshed by Claude Code (**A refresh during the sign-in**), seen or not,
  but only when its access token had ended or ended within `EXPIRES_SOON_MS` (10 minutes) as the
  sign-in began. With more time left Claude Code does not refresh it, so a changed token is a new
  login, however close the two end dates are: two browser logins 20 s apart end 20 s apart. Where a
  refresh was possible the end date decides, because a refresh keeps `refreshTokenExpiresAt` and a
  browser login moves it: a new login is one whose date moved more than a minute later
  (`SAME_TERM_MS`), or was missing before. With no date after the sign-in, a token the watch saw
  during it is a refresh, any other a new login. The
  account is the one the item's ids or the profile read names, so this is decided inside the
  adoption (`check` in `AdoptOptions`), before anything is saved.
- **The login saved is the one compared.** Its fingerprints go to the adoption (`login` in
  `AdoptOptions`), which compares them with its own read of the item and again under the locks. An
  item that changed in between is not adopted. `Login didn't finish. Nothing changed.` is said only
  when nothing was saved: a new account is added to the list before the locked read, and stays, so a
  change seen there says `Claude Code's login changed while adding. Run this again.`
- **A login Anthropic answered 401 to** is saved and bound as any other (**When the profile read
  fails**), but reported as `rejected` (`AdoptResult`, `SignedInAccount`), and a run does not count
  it as done: `Login not accepted.`, and the same account is asked again. With nobody to ask, the
  run ends with that line, exit 1. A profile read that failed for another reason counts as done.
  `login claude` and `add` outside a run ignore it.
- **Warnings** of a login in the dialog (MCP logins gone, settings removed) are returned as lines
  before the login's own line, or kept on its error (`stdout`): a line on stderr would be painted
  over by the next screen. They are printed when the run or the auto-switch screen closes; the step
  and closing screens do not show them.
- **A cancel or a failure** is said on the next screen, and the account is asked again. An unknown
  outcome (exit 3) ends the run at once, with no switch. A run stopped or cancelled returns the
  lines its logins left; only one with none is a plain cancel. When it ends without a login after an
  attempt whose login program ran and then failed, that failure's text is one of the lines, never
  `Cancelled. Nothing changed.`: such an attempt may have added an account.
- **At the end** it switches back to the account that was active at the start, when a login or a
  started login program moved Claude Code off it, and then shows the closing screen
  (`Outstanding! All 4 done.`, or `3 of 4 done.` with `Skipped: …`). A refused switch back is
  thrown after that screen, with the lines printed so far and, when the last login failed, its error
  before the refusal. The rows are read again first: when they
  show that account active there is no switch, and when they cannot be read, the account the last
  login reported counts as the active one.
- **It needs a terminal**, as every Claude login does. `runLogins` without `steps` asks nothing, and
  the first wrong account, cancel or failure ends the run and keeps the logins already done.

**No account named.** With a terminal on stdin and stdout the selector opens. Without one, the
command is refused before any browser, lock or store, exit 2, with the accounts it could take:
``claudish switch claude needs an account: work, side. Example: claudish switch claude side.``
(`add`/`login`: ``… needs a name for a new account, or one of: work, side.``). An unreadable account
list prints ``the claude account list could not be read: <reason>`` and exits 1.

**Exit codes**: 0 done or cancelled (a question answered no on the plain command prints
``Cancelled; nothing was changed.``; leaving a selector or the provider list with esc or Ctrl+C
prints nothing, and an action cancelled inside the selector says so only in the selector, so
at exit only the lines of the actions that ran are printed); 1 refused or failed,
nothing written; 2 usage error, unknown provider, unsupported verb, no terminal for the selector;
3 outcome unknown (a handoff journal may be open; the line names `claudish switch claude
--resume`). The management's `ClaudeHandoffError`/`ClaudeImportError` with exit code 3 become
exit 3 (`translated` in `backends/pool-common.ts`); a `LoginCancelledError` or a closed prompt is a
cancel.

**`usage` with no provider is local.** It reads the pooled providers' rows from the account list
and `state.json` only: a single-login provider's usage, Codex's `/wham/usage` read and Claude's
`/api/oauth/usage` read are vendor calls made only when that provider is named. That keeps
`--refresh` free of vendor calls.

**Claude usage without a model request** (`accounts-cli/backends/claude-usage-read.ts`). The
unified rate-limit headers report a window only on a request claudish forwarded, so an idle
account showed `usage unknown`. `usage claude` and the selector read the plan windows of every row
whose stored reading is missing, older than 5 minutes or past a reset (`needsUsageRead`), with
`fetchClaudeUsage` (the `Usage read` fact below), all rows at once under a 3 s deadline; a row
unanswered by then is unavailable and the command does not wait for it. The token follows the owner
rule: a row claudish holds reads with its own stored login (`pool.ownAccessToken`, which reads
ownership before the store and changes no selection state; a refresh is allowed there); a row Claude
Code holds, or whose holder is unknown, never touches claudish's store or a refresh: Claude Code's
item is read once under a read grant, and its access token reads only the row its login is
(`accountOfItem`, `findClaudeRow`), and only when that row is held in that same item. Every other
row, a 401, a body with no plan window and a failed token are unavailable (the table says
`usage not available` across the row's usage columns; `--verbose` adds the reason in plain words
from `USAGE_REASON`, `--json` a `usageUnavailable` field), with one request and no retry. A
row that lacks its plan name or organization name (one registered before claudish kept them) also
gets one profile read (`fetchClaudeProfile`, `CLAUDE_OAUTH_PROFILE_URL`) with the token that reads
its usage, beside that read and under the same deadline, no retry; its fields are saved onto the row
only when the profile is that row's login (`fillClaudeIdentity`), and a failure changes nothing. A
reading is recorded through `pool.report` (`kind: "usage"`), so the next `usage claude` and the
selection policy see the same numbers. The selector's rows are read only once the selector is to
open (`AccountBackend.selectorRows`), never without a terminal.

**The accounts table** (`accounts-cli/views/account-table.ts`) is what `usage <provider>` prints
for a pooled provider and what the selector shows: one dim header row, then one row per account,
columns aligned across rows:

```
claude
ACCOUNT              ORGANIZATION  PLAN          SESSION  RESETS IN  WEEK  RESETS IN  NAME    STATUS
jack@passflow.cloud  Passflow      Claude Max    12%      2h 10m     61%   4d 3h      second
i@madappgang.com     Jack Rudenko  Claude Ultra  -        -          31%   4d 20h             active
```

ACCOUNT is the email (a Codex account without one: its ChatGPT id; else the name). Percent is
used. The window names are Claude Code's own (its `/usage` screen says "Current session" and
"Current week"): `5h` is `session`, `7d` is `week`; any other window keeps its id. RESETS IN is time
left in the two largest units (`4d 3h`, `2h 10m`, `25m`, `now`; `formatResetsIn`). `-` means no
data. A column empty in every row is left out. NAME is the account's name, empty when it is the
email. STATUS is `active` (for Claude, the account Claude Code uses now: the row held for the item;
for Codex, the selection) or `disabled`. A row whose usage read failed says `usage not available`
across its usage columns. A dim line goes under a row only when the user must act: ``Log in again:
claudish login claude <name>``, ``Finish the switch: claudish switch claude --resume``, ``Add it from
Claude Code: claudish add claude --from-claude-code`` or ``Fix the account file: <command>``. The
strategy is printed only when it is not `sticky`.

`--verbose` adds, under each row, the window details with the local reset time (``week 61% used,
resets in 4d 3h (Fri 09:00)``), the reason a read failed, a reached limit, the reason a login is
needed and when the account was last used, then ``Moves to the next account when one is 99% used.`` (Claude; Codex 100%)
(with the per-window thresholds the config names). Codex's live quota read runs only under
`--verbose`. `--json` is unchanged. A single-login provider's `usage` is one plain table per plan
(`views/quota-view.ts`): `WINDOW`, `USED`, `RESETS IN`.

**The selector** (`picker/AccountPicker.tsx`, booted by `picker/account-picker-run.tsx`) opens
only through the gate above, reached from `accounts-cli/select.ts` by dynamic import (pinned in
`picker/import-direction.test.ts`). It follows `picker.md`: inline, one list and one cursor, plain
aligned columns, stderr quiet while drawn. It draws the same table (`accountPickerFor`): the header
once, dim, above the rows, each row pre-aligned (`segments`), so a narrow terminal cuts a row from
its end and the email is the last to go. A row the verb cannot take (for `switch`: the active one,
`already active`, one claudish cannot switch to now, or a disabled one) is dimmed with its reason
and skipped by the cursor; what the user must do about the focused row shows under the list. The
status reads `1 account`, `2 accounts`. `login` and `add` offer `New account…`; a name an existing
row carries moves the cursor to that row. Without a terminal the command is refused with ``Name the
account: claudish <verb> <provider> <account>`` and the account names.

**The threshold keys.** The selector has no threshold key of its own: `f` opens the auto-switch
screen (below), where `s` sets the selected account's usage threshold (`maxUsageByWindow`,
`setClaudeAccountMaximum`) and `t` the default threshold (the pool's `switchAtByWindow`,
`setClaudeSwitchAt`, which never touches the pool's one `switchAt`). The code keeps the name
switch-at; every text a user reads says threshold. Both go through the
dispatcher's action loop: the screen closes, the dispatcher writes and invalidates the registry,
and the screen reopens with the result line as its notice: ``<email> usage threshold: 60% (5
hours) · 100% (7 days).`` (own values, the default's where it has none), ``<email> uses the
default threshold.``, or ``Default threshold: 80% (5 hours) · 100% (7 days).``. Keys in use in the
list: `↑` `↓`, `⏎`, `esc`, Ctrl+C, `a`, `d`, `f`, `c`.

**The live switch view.** In `switch claude` (the `switch` verb on a backend with `live`, the
Claude backend only), the selector refreshes while open and switches Claude Code's login on its
own when the account Claude Code holds is spent. The dispatcher builds the backend's
`LiveAccounts` once per selector session (`inSelector`), and only after the selector gate passed:
without a terminal nothing is read, ticked or switched. `login`/`add`/`remove` selectors, Codex,
the single logins, `usage` and every `--json` path are unchanged.

- **What a refresh reads** (`liveAccounts` in `backends/pool-claude.ts`): exactly what the
  selector reads when it opens, with the same grants and rules. `followItemLogin` (one read of
  Claude Code's item under a read grant, adopting a login another program put there, and
  recording an item-login ledger row with cause `read`: the account the item holds, or none when
  it is no claudish account), then the
  usage read above (`readClaudeUsages`, owner rule, one request per row, no retry, the 3 s
  deadline) for the rows whose reading is older than `LIVE_USAGE_FRESH_MS = 50_000`, recorded
  through `pool.report`. The view ticks every `LIVE_REFRESH_MS = 60_000`: at most one usage
  request per account per minute while open, none while closed. 60 s because a follow cannot act
  faster (`FOLLOW_SPACING_MS`), the windows move slowly against a minute and the countdowns are
  minute resolution, and the endpoint's limits are not measured: one request a minute per
  account is what a person refreshing `/usage` sends. One refresh runs at a time; a refresh
  never rejects, and an unreadable account list answers `failed` (the selector keeps its rows
  and says `Usage not refreshed: <reason>`). A row whose read failed keeps its stored reading,
  else says `usage not available` across its usage columns, never a `0%` bar.
- **The rows** are the plain accounts table (picker.md, rule 3): the window cells as
  `34% (2h 10m)`, no bars.
- **The marks.** `active` is the row Claude Code holds, as everywhere. `next` is a STATUS on the
  row this view would switch to, shown only while automatic switching is on, while one row is
  held, and only on a row with no other status: `nextFollowTarget` (`claude-follow.ts`, pure),
  over `followCandidatesOf(rows)`: the first row in config order other than the held one that
  passes `targetReason`, its own switch-at and the pool's explicit switch-at (`sharedThresholdsOf`)
  included. It names where this view would switch; the proxy's follow goes to the
  account selection served (its T is the request's account), which is usually the same row and
  is not promised to be.
- **The switch.** After the reads, `liveFollowStep` (pure) answers `switch` only with follow on,
  two or more accounts, no `followSuspended`, no `lastFollow` younger than 60 s, exactly one row
  held for this item, that row spent (`heldSpentCause`) and a `next` target. Then the backend
  runs `runClaudeFollow` **in this process** with a write grant from `pool-claude.ts` (the only
  grant site) and `item: itemBindingKey(grant.binding)`: the same function the proxy's follow
  child runs, so the claim in `state.json`, the forced re-read and `followDecision`, the
  rechecks under both account gates and Claude Code's locks, `followSuspended` and the 60 s
  spacing all hold, and `lastFollow` is recorded (or the follow suspended on an unknown
  outcome). The proxy uses a detached child because it runs inside Claude Code's terminal and
  must never wait on a request's path; `switch claude` is the interactive command whose job is
  writing Claude Code's login, so the view runs the switch itself and gets the outcome as a
  value. The check after a change (`confirmClaudeCodeAccount`) is not run, as the follow child
  does not run it. A refused switch waits as `FollowTrigger` does (`FOLLOW_REFUSED_BACKOFF_MS`,
  doubling to `FOLLOW_REFUSED_BACKOFF_CAP_MS`) before the view tries again; a switch resets it.
- **What the view says.** A switch made: ``Switched to <T>. <H> reached its usage threshold 60%
  for the 7 days.`` (its own value), ``Switched to <T>. <H> reached the default threshold 80%.``
  (the pool's), or ``Switched to <T>. <H> hit its weekly limit.`` (`automaticSwitchLine`, `follow-view.ts`, the
  words `usage claude` uses); refused: ``Automatic switch to <T> refused: <reason>``, shown once
  until its reason changes; unknown: ``The switch stopped halfway. Finish it: claudish switch
  claude --resume``, and the status turns ` · auto-switch stopped`. A skip says nothing (the debug log
  has it). The line stays on the notice line until the next key, and the same lines are printed
  on stdout once the selector is gone (`LiveAccounts.drain`, in `inSelector`).
- **An action that failed.** An action chosen on either screen that throws (not a cancel) comes back
  as `notice` with `noticeFailed`, and on the auto-switch screen a `pending` action or request whose
  outcome is not `done` is shown the same way: the whole reason in the error colour, wrapped over as
  many rows as it needs, above an automatic switch's line and a failed refresh, with no timer,
  until the next key (`picker/failed-notice.tsx`).
- **Status and keys.** The dialog's status adds ` · auto-switch on`, ` · auto-switch off` or
  ` · auto-switch stopped` (nothing with one account). `f` (offered as `f auto-switch`)
  opens the auto-switch screen.
- **The auto-switch screen** (`picker/AutoSwitchScreen.tsx`; picker.md has its drawing). Entered
  with `f` in the selector or `claudish autoswitch [claude]`. With no provider named it asks
  `autoswitch: which provider?` in the provider selector, which lists the table rows holding the
  `autoswitch` verb (claude only: the Codex pool moves on by itself at a quota answer and has no
  screen), and esc there leaves the command. It takes no account; `autoswitch codex` gets the one
  ``not supported`` line; without a terminal it exits 2 with ``autoswitch needs a terminal`` and
  reads nothing. The dispatcher runs it as `switch <provider>` opened on the screen (`command.auto`, never read from argv); `switch` has no
  `--auto` flag. Entering turns automatic switching on when
  it is off (`setFollow("on")`, its line printed). The dispatcher loops `inScreen`: `f` turns it
  off or on and the screen reopens with the setting's line (the title reads `auto-switch off`, the
  hint flips to `f start`, and the notice line says no account is switched
  automatically); only `esc` returns to the selector, unchanged, a `t` or `s` answer is written and the screen
  reopens, `⏎` switches Claude Code's login to the selected account with the selector's own
  `switchOrLogin` (its grant, result lines and refusals; a `log in again` row is logged in)
  and the screen reopens on it (on the account in use the screen offers no `⏎`; the dispatcher
  still says ``<name> is already active.`` if one arrives), `a` (offered when
  `loginDecidesAccount`) runs the selector's add (`signIn` in the `add <provider>` dialog) and
  the screen reopens on the row it added, `l` (offered while the selected account needs a login) logs in to that account and `g` (offered
  while more than one does) to all of them, each in the login dialog (**The guided login**), and the
  screen reopens, and
  Ctrl+C leaves the command. The screen is a switcher of kind `autoswitch` (§ One switcher):
  `inScreen` claims the lease when the screen opens and stops it in a `finally` (esc,
  Ctrl+C, an error). `f` off, once written, stops it too, so another session may take the
  switching; `f` on claims it again (`screenSwitcher.stop` drops its stopped `Switcher`, which
  never claims again, so the next claim builds a new one). A refused change keeps what was held; its executor (`screenSwitcher` in `backends/pool-claude.ts`) runs a `use`
  through the screen's own write grant (`switchNow`, the handoff) and automatic switching on or
  off through `setFollow`. Before `⏎` and `f` the screen calls `requestSwitch`: `run-here` acts as
  before; `queued` keeps the screen open with `Asked <owner> to switch to <name>.` (`… to turn
  auto-switch off/on.`), and the screen reads `requestOutcomeOf` every second for up to 2
  minutes while its keys stay usable: `<owner> switched to <name>.`, `<owner> did not switch:
  <reason>`, `<owner> did not answer.`. The view's `switcher` shows in the title
  (`· run by <session>`, `· run by this session`) and, in the lines drawn for the mod, as a dim
  `auto-switch run by <session>` under the headline. Automatic switching stays on after a `⏎`: the follow moves only
  once the held account is spent (`heldSpentCause`: its own usage threshold, else the default),
  so the chosen account is kept until it reaches its threshold in either window, and the pool's
  selection keeps Codex's active account the same way (`sticky`). `manual-switch-sticky.test.ts`
  pins both against the real rule. A row the selector marks `log in again` is marked in the
  panel's view (`relogin`, set in `select.ts` from the rows the selector reads), and the account
  list and the relay strip say `log in again` for it. Its refresh is the
  selector's with `refresh({ panel: true })`: the same reads and the same in-process follow, plus
  the Claude pool's allowance report (`getAllowanceService().report("native-anthropic", 144 h)`)
  turned into the panel's view by `autoSwitchViewOf` with the follow's next account (only while
  one row is held) and the switch-at values. A report that fails answers `panel: failed` and the
  screen keeps its last panel with ``Forecast not drawn: <reason>``. The selector alone never
  reads the report.
- **A choice waits for the refresh in flight.** The refresh in flight ends before any chosen
  action runs and before esc returns (`LiveAccounts.settle`, awaited by the picker and again by
  `inSelector`), so a manual switch never overlaps an automatic one; the notice says `Finishing
  the automatic switch…` while a switch runs (capped by `HOLD_DEADLINE_MS`). A chosen row is
  taken from the latest frame's rows, else read again (`backend.rows()`).
- **Terminal.** `runAccountPicker` holds `setStderrQuiet(true)` for the renderer's life; nothing in
  a refresh writes to a stream (the switch, the handoff and the usage read log to the debug log).

**What a row shows.** A Claude plan is shown only by the plan name saved for the account
(`claudePlanName`, `claude-plan.ts`; the `plan display name`, `plan display name source` and `plan
display name pattern` facts, read from Claude Code 2.1.333's `Mx`): the profile's
`organization.plan_display_name`, kept as `identity.planName` when it matches Claude Code's own
pattern (`CLAUDE_PLAN_DISPLAY_NAME`), is shown as `Claude <planName>` (`Claude Ultra`). With no
plan name saved the PLAN cell is empty, and the column is left out when every row's is: Claude
Code's own fallback table (`mti`: `max` → `Claude Max`, and so on) is not copied, because the
subscription type of a Claude Ultra account is `max` and the table named it `Claude Max`. The next
profile read saves the plan name (see the usage read's repair above). claudish never builds a name: the rate-limit tier (`default_claude_max_20x`) is a code and is
never shown. `identity.plan` (the profile's `organization.organization_type`, else the item's
`claudeAiOauth.subscriptionType`), `identity.planName`, `identity.rateLimitTier` (the profile's,
else the item's) and `identity.orgName` are display fields: every profile read of `add`, `login`
and `--from-claude-code` sets them to the read's values (`fillClaudeIdentity`), so a renamed
organization or a changed plan shows after the next read. So does every other profile read that
names a row's login (`saveProfileIdentity`): the switch's account check, the check after a change,
the login's read of the account it replaces, the usage read's item login (`accountOfItem`'s
`onProfile`) and the usage read's repair above. The email is refreshed the same way. A read on the
fingerprint fast path reads no profile and changes nothing; the organization's uuid is only ever
added, never changed.

**The words.** Every message names an account by its email (its name when it has none), and the
name appears only inside commands. The account Claude Code uses now is `active`. No message uses
claudish's internal words (holder, owner, item, grant, store, handoff, journal). The fixed lines:
``Switched to <email>.`` (one line: the verb says it is the active account now, and how the item
was written goes to the debug log only); ``Added <email>.``, ``Logged in again as <email>.``,
``<email> is already added.``;
``<email> is already active.``; an automatic switch: ``Switched to <email>. <other> hit its weekly
limit.`` (or `session`, from the recorded window, else the row's window at 100%), or ``Switched to
<email>. <other> reached its 60% week maximum.`` when the switch was for its own maximum;
``Removed <email>.``, and for the active
account ``Removed <email>. Claude Code stays logged in to it.``; an unknown account in Claude Code:
``Claude Code is logged in to an account claudish doesn't know. Add it first: claudish add claude
--from-claude-code``; Claude Code's lock busy: ``Claude Code is saving its login right now. Try
again in a few seconds.``; a switch's exit 3: ``The switch stopped halfway. Finish it: claudish
switch claude --resume`` (its cause goes to the debug log; `--resume` keeps its own cause, which
says what to wait for); a cancel: ``Cancelled. Nothing changed.``

**`stats` reads only the usage ledger** (`views/stats-view.ts` over `readLedger`), never
`state.json`: per account the requests, outcomes (`ok`, `quota`, other; a day already rolled up
into hourly rows counts its requests as `summarized`, since a rollup carries no outcome), tokens,
models, first and last request and quota rejections, and per provider the no-eligible intervals.
Labels come from the account list when it reads, else from the rows (only a Codex row carries
one; a Claude row names the account id alone, and a single login is shown as `default`). Every
provider of the capability table writes rows: Codex and the single logins from `ComposedHandler`,
the Claude pool from `NativeHandler` (`NativeLedger`); `allowance.md`, "The usage ledger", has
the table. A provider with no row in the period prints ``<provider>: no usage records yet.``

**The check after a change** (`auth/accounts/claude-change-check.ts`, `confirmClaudeCodeAccount`).
After `login claude`, `add claude` (Claude Code's own login) and a manual `switch claude`, claudish
waits 2 s and reads Claude Code's login again under the same grant. It names the account the way
every reader does (`accountOfItem`: the bound access fingerprint, else a profile read) and compares
it with the row recorded as active for that login. A match changes nothing. A mismatch means
another program put a different account back: the command prints no success, the
`--from-claude-code` adoption records what the login really holds (so claudish never refreshes the
login Claude Code uses, and the row it had made active returns to claudish), and it exits 1 with
``Another program changed Claude Code's login back. Run this again.`` When a Keychain item with
service `claude-swap` exists (an attribute lookup, `find-generic-password -s claude-swap` without
`-w`; its value is never read) the line is ``Another program changed Claude Code's login back. Quit
it (claude-swap?) and run this again.`` A second read that fails proves nothing and is only logged.
The automatic switch does not run this check.

**Who makes the item grant.** `accounts-cli/backends/pool-claude.ts` is the only caller of
`grantClaudeCodeItemAccess`: a read grant for adoption, `add` and `login`, a write grant for
`switch` and `--resume`, and none for the row verbs, so a refused grant never blocks
`--enable`, `--rename`, `--disable` or `remove`.

## Managing Codex accounts

```
claudish add codex [<new-label>]
claudish login codex [<label-or-email>] [--id <generated-id>]
claudish login codex <label-or-email> --enable [--id <generated-id>]
claudish login codex <label-or-email> --rename <new-label> [--id <generated-id>]
claudish remove codex <label-or-email> --disable [--id <generated-id>]
claudish remove codex <label-or-email> [--id <generated-id>] [--yes] [--delete-file]
claudish switch codex <label-or-email> [--id <generated-id>]
claudish usage [codex] [--json] [--refresh] [--forecast [--horizon <h|d>]]
```

The parser (`accounts-cli/grammar.ts`, *The account verbs*) is strict and runs before any prompt,
browser, lock or store: duplicate, valueless, unknown or misplaced flags and extra positionals are
usage errors, exit 2. `--id` must match the generated-id pattern, so the synthesized legacy account
is reachable only by its label `default`. `--id` may replace the account name or confirm it. The
dispatcher resolves the name to a generated id before the management runs, so each management
command below receives the id.

| Verb | What it does |
|---|---|
| `add` | Shows the owned-accounts notice until accepted (`noticeAcceptedAt` is written only inside the publishing config write), prints the store and a plaintext warning for `file`, runs PKCE with no lock, requires a stable `chatgptAccountId`, then under the new id's gate rechecks id and identity and derives the label (`deriveAccountLabel`; exhaustion fails before any token is written), persists the token and proves it by an uncached read-back of its `writeId`, and publishes the row in **one** config write. Nothing names the account before the browser unless `--label` is given. The final config write derives the label again from the live account list, so a concurrent add that took the bare email makes this one `<email>-<plan>`. A failed publication deletes the new token item only when a locked re-read confirms the row absent. Prints `Added Codex account <label> (<identity>); store: <store>.` When the label is longer than 32 characters or holds `@` or `+`, it adds one line: older claudish builds cannot read this label |
| `rename` | One gated config write that changes `label` and nothing else: id, order, enabled, store, usage and exhaustion stay. The same label writes nothing and leaves the generation alone; a label differing only in case writes. A label taken by another account (case-insensitive) is refused. Renaming the synthesized legacy login records it as a `legacy-codex-file` row with the new label (decision 13) and, like `add`, refuses when it records no `chatgptAccountId`. Prints `Renamed Codex account <old> to <new>.` |
| `login codex <label>` | There is no `account login` verb: one account is logged in again with `claudish login codex <label>` (`loginCodex(label)` → `loginLabelled`), on every platform and at any row count, with no account question. A label (or email) no row carries is refused before the browser: ``No Codex account is named <label>. The accounts are: <labels>.``, or with no account at all ``There is no Codex account named <label> yet; run `claudish login codex` without a label.`` A named row then takes the per-account login, `run({verb: "login"})`, described here. Synthesized default with no pool: the unchanged legacy login. Otherwise PKCE, the same stable identity or a refusal pointing at `add`, then a gated generation+1 token write. Label, id, order, enabled and store are untouched. After the write (both paths; the legacy one in `CodexOAuth.login()`, for the synthesized legacy account) one `state.json` write (`recordLogin`) clears the account's `exhaustedUntil` mark seen before the browser opened and its `usage` snapshot, and records `loginAt` = the moment the login began: evidence about the replaced credential never selects against the new one, and a mark recorded while the browser was open survives. A mark decided after the login began survives even when it carries the seen reset (a fixed window reset makes that common): the login clear skips a mark whose `exhaustedAt` is after the login's start. A failed `state.json` write never fails the login; the output line says the usage and exhaustion mark were not reset, and that logging in again retries (the pending change lives only in the login's own process, so `account status` cannot show it). The no-Keychain legacy login names its subject: "The Codex login's usage and exhaustion mark were reset." A Ctrl+C at the owned-accounts notice is a cancel. `needsReauth` is not cleared here: the new material self-heals it on the next lease. The allowance model drops ledger readings at or before `loginAt` (`allowance.md`, "The login overlay"). On a Keychain platform with the default config the legacy file move runs first, so the synthesized default is already a `keychain` row by the time the account is selected |
| `use` | One gated config write of `priority` with the account's generated id moved to its head (the rest in the order selection used); no token read. A label or email no row carries is refused listing the labels; a disabled account is refused, naming `login codex <label> --enable`; the synthesized legacy account (the only account) needs none. Idempotent like `enable`. `usage` marks the account `used first`, and `claudish config` fills its bullet |
| `enable` / `disable` | One gated config write, no token read, delete or refresh. An idempotent call writes nothing and leaves the generation alone. Disable says configured rows still reserve OAuth |
| `remove` | Confirmation before any lock unless `--yes`. One config write removes the row (and, for a legacy-backed one, sets the suppression marker), then registry invalidation, then `active` cleared only if it named this account, then deletion of this account's token item only. A cleanup failure is reported, never re-published. Prints the removed identity and the next credential for new requests, warning when that is `OPENAI_CODEX_API_KEY` |

Identity is the stable `chatgptAccountId` from the login's claims; email and plan are display only.
`add` refuses a duplicate identity or label, a missing identity, and a synthesized legacy login
with no recorded `account_id` (run `claudish login codex` once first; enrolling it without an
identity would make the duplicate check vacuous). Every verb except `add` selects its account as
decision 13 says and prints the resolved label and id on its first output line; `--yes` does not
suppress that line.

**The move runs before every mutating verb except `remove`** (`moveBeforeMutation`, MTL-372):
`add`, `login`, `enable`, `disable` and `rename` await `moveLegacyLogin()` before they inspect or
select. A `deferred` outcome aborts before any browser or lock with the deferral message (*Diagnosing
the pool*). `remove` does not move, because a legacy target keeps its `--delete-file` contract.
`list`, `status` and `forecast` do not move, because reads never enroll. Where the move does not
apply (no Keychain, an alternate config) it returns `not-applicable` and the verb runs as before.

**`claudish login codex` and `claudish remove codex`, by platform and row count.**

| | No Keychain, or `CLAUDISH_DISABLE_KEYCHAIN=1` | Keychain platform (`codexLoginUsesKeychain()`) |
|---|---|---|
| `login codex` | the legacy login: refused before the browser while Codex rows exist or the marker is set; otherwise PKCE, a write to `codex-oauth.json`, then the synthesized legacy account's state reset as for `login` | `CodexAccountManagement.loginCodex()`: the move first (a deferral refuses before the browser), then by the active config's CONFIGURED rows (a synthesized login does not count). **0 rows:** `add` with label `default`, no owned-accounts notice, no legacy enrolment; it needs a stable `chatgptAccountId` like any `add`, and writes a `keychain` row. **1 row:** that row's `login` (same identity, generation + 1). A different identity is refused, naming `claudish add codex` and `claudish remove codex <label>` (plus `--delete-file` for a `legacy-codex-file` row) followed by `claudish login codex`. **2 or more:** refused before the browser, on a terminal or not: ``Codex has N accounts; log one in with `claudish login codex <label>`.`` The account picker of `claudish login codex` chooses the row (or `New account…`) before this method is reached and passes the label, so this method asks nothing and has no menu of its own. `claudish add codex` with a declined owned-accounts notice prints ``Cancelled; no account was added.`` It does not write `codex-oauth.json` (one exception below) |

`claudish remove codex` is the same on both platforms and unchanged by MTL-372. With Codex rows
configured it refuses before unlinking: a `legacy-codex-file` row is named with ``claudish remove
codex <label> --delete-file``, any other row with ``claudish remove codex <label>``.
With no rows (marker or not) it unlinks the file. After a move the user has one `keychain` row, so
`logout codex` refuses and names `remove`.

The 0-row label is `default` because that is what `usage` already showed for the
synthesized login. The notice is skipped because one account never switches. `enrollLegacy:
false` keeps an alternate config from claiming the default config's shared file (MTL-371). On a
Keychain platform MTL-371 is moot for two independent reasons: `login codex` writes a Keychain item
keyed by a new generated id and a row in the ACTIVE config, and the move runs only for the default
config. On a platform with no Keychain the legacy login writes `codex-oauth.json`, which the DEFAULT
config owns, so under an alternate config it also reads the default config, before the browser and
again at the save under both configs' locks (active first): a `legacy-codex-file` row or
`legacyCodexSuppressed` there refuses, naming `claudish login codex` run without `--config`.
A default config that cannot be read refuses too. With no enrolment in either config the file is
written as before.

The exception: a 1-row `login codex` whose row is `legacy-codex-file`
re-logs that row into its own store, the file, as a labelled `login codex <label>` does. That row exists on a
Keychain platform only under an alternate config, where the move does not run.

### Legacy enrollment and durable removal suppression

Reads never enroll. The first `add`, `enable` or `disable` on a pool whose only account is the
synthesized `default` discloses it and writes it as an ordinary **generated-id** row on the
`legacy-codex-file` store, in the same config write as the change. The file stays where it is and its
refresh token is never copied; its refresh gate stays `legacy-codex`, shared with `CodexOAuth`, so
the facade and the pool can never exchange concurrently. On a Keychain platform with the default
config this enrolment no longer happens through a verb: the move runs first and leaves a `keychain`
row, so the verbs find no synthesized login and do not print "its credential file stays where it
is". The enrolment above remains where the move does not apply, and as the move's own step M2.

Removing a legacy-backed account (the synthesized `default` or an enrolled `legacy-codex-file` row)
requires `--delete-file`, and `--delete-file` on any other row is refused. The config write that
removes the row also sets `subscriptionAccounts["openai-codex"].legacyCodexSuppressed: true`;
removing the synthesized default creates an empty provider entry just to carry it. The marker lands
**before** any token-file deletion, so a reader sees either the old row or the marker, never an
empty unsuppressed document that would re-synthesize the login. A failed deletion or a crash after
publication leaves the marker durable across restarts. Unrelated saves keep it; nothing clears it,
and 2a has no re-enrollment verb. The marker is not an account: zero rows plus the marker lets a
**new** request sign `OPENAI_CODEX_API_KEY`, but never one whose OAuth latch is already set.

The legacy file move is the second writer of the marker. Its publication sets `store: "keychain"`
on the row and `legacyCodexSuppressed: true` in one config write, and it is the only valid way to
set both: `config-validation.ts` refuses a `legacy-codex-file` row beside the marker. A file left
behind under the marker (a failed `remove --delete-file`, or a move that stopped after publication)
is deleted by the move's leftover branch (*The legacy file move into the Keychain*).

Where there is no Keychain, with Codex rows configured or the marker set, `claudish login codex`
without a label refuses before opening a browser, naming `claudish add codex` and
`claudish login codex <label>`; with a label it is the per-account login. `claudish remove codex` refuses as *Managing Codex accounts* describes (F8).
`credentials.logout("openai-codex")` reaches the same refusal, since `CodexPoolHalf` delegates
`login`/`logout` to the legacy half.

### The legacy file move into the Keychain (MTL-372)

`CodexAccountManagement.moveLegacyLogin()` (`auth/accounts/management.ts`) copies the legacy login
from `codex-oauth.json` into the `keychain` store (service `claudish-accounts`, account
`openai-codex:<id>`), rebinds the account row, sets the marker and deletes the file. The applicability
checks and the request-path trigger live in `auth/accounts/legacy-move.ts`, which stays
import-light: the request path reaches it on every Codex sign and loads `management.ts` (with
`@inquirer/prompts` and PKCE) only when a move is due.

**It applies only where both hold:**

- **a Keychain platform:** `CLAUDISH_DISABLE_KEYCHAIN` is not `1`, `isKeychainSupported()`, and the
  destination store's `kind` is `keychain`. The flag check is not redundant: `KeychainTokenStore.kind`
  is `keychain` even when the store is disabled.
- **the default config:** the active config's realpath equals `<claudishHome>/config.json`. The
  legacy file is per `HOME` and a config is per path, so a move run against an alternate `--config`
  or `CLAUDISH_CONFIG` would hand the shared file to a config that does not own it (MTL-371 in the
  other direction).

Elsewhere (Linux, Windows, WSL, `bun run test:safe`) the 0600 file and every legacy path stay as
built. The move needs a destination better than its source, and the file store is the same 0600
plaintext.

| Before | After |
|---|---|
| synthesized legacy account only (no rows, no marker) | enrolled first (M2) as a `legacy-codex-file` row: a new generated id, label `default`, identity from the file, `addedAt` = the file's mtime, no `noticeAcceptedAt`. Then moved as the next row |
| a `legacy-codex-file` row (e.g. `4463fa7e5c82`, `default`) | the same row with `store: "keychain"`: same id, label, order, `enabled`, identity and `addedAt`. Marker set, file deleted |
| marker set, no legacy row, file still present | the leftover branch deletes the file under the legacy gate (`leftover-deleted`) |
| all rows `keychain`, no file | unchanged: `not-applicable`, no `security` call |

**Why the same id.** `state.json` (usage, `exhaustedUntil`, `needsReauth`, `active`), the usage
ledger and the pool's `managerFor` cache all key on the account id. A new id would orphan the
account's usage and exhaustion marks and reset stickiness. The refresh gate path changes from
`locks/openai-codex/legacy-codex.lock` to `locks/openai-codex/<id>.lock`, because
`accountRefreshLockPath` derives it from the store.

**Why a synthesized login is enrolled first.** M2 writes a fixed generated id before any Keychain
write. A crash after the write then resumes against that id. Writing the item under a fresh id and
publishing a `keychain` row in one step would leave an orphaned item under a random id that no later
run can identify.

**The sequence.** Lock order is the legacy refresh gate, then the config lock; `state.lock` is never
taken.

```
M0  no lock: platform, default config, then under the config lock the target:
      the one legacy-codex-file row | the synthesized login | the leftover | none
M1  gate: locks/openai-codex/legacy-codex.lock (20 s wait, then deferred/gate-busy)
M2  synthesized only: enrol it as a legacy-codex-file row (one config write)
M3  read codex-oauth.json uncached          absent → already-moved | not-applicable
M4  config lock: the row is still this id, legacy store, same chatgptAccountId
    read the Keychain item uncached         throws → deferred/keychain-unreadable
M5  item holds every durable field of the file → reuse it (crash resume)
    otherwise write the copy (-U -T /usr/bin/security), then an uncached read-back
      that must show this writeId, generation and fingerprint
M6  one config write: row.store = "keychain"; legacyCodexSuppressed = true
M7  invalidate (request path: the registry only; commands: the authority memo too)
M8  compare-and-delete: re-read the file; delete only if every durable field is
      unchanged; otherwise keep it and log once
```

**Durable fields** are everything but `writeId` and `updatedAt`: both tokens, `expiresAt`,
`accountId`, `generation`, `fingerprint` and `journal` (absent and `null` equal), compared by
`sameDurableRecord` (`token-store.ts`), the one helper M5 and M8 share. Fingerprint plus generation
is not enough: a journal write and a re-issued access token change neither. With only those two, a
crash-resumed attempt published the earlier attempt's item and deleted a file that had gained a
refresh journal in between, so the journal was lost (MTL-372 review).

At every instant either the config names the file and the file holds the material, or the config
names the Keychain item and the item holds it, verified before publication. A failed or unverified
Keychain write leaves `codex-oauth.json` and `config.json` byte-identical (V19). A synthesized
login keeps its M2 enrolment, which is a valid state.

**Outcomes** (`LegacyMoveOutcome`): `moved` (with `fileDeleted`), `already-moved` (a peer moved it
while this process waited on the gate), `leftover-deleted`, `not-applicable` (`no-keychain`,
`alternate-config`, `no-legacy-account`), and `deferred` with one reason:

| Reason | Cause |
|---|---|
| `gate-busy` | the legacy gate was held past 20 s, from another host, or unwritable |
| `file-unreadable` | `codex-oauth.json` exists and cannot be used: torn, empty, `EACCES`, `EMFILE`, no token pair. No `security` call is made |
| `keychain-unreadable` | the destination item cannot be read: locked, ACL refused, `security` killed. No write is attempted |
| `keychain-write-failed` | a known write failure: non-zero exit, a record over `MAX_STDIN_LINE`, a round-trip mismatch |
| `keychain-unverified` | an ambiguous write whose read-back does not show it, or a read-back without this `writeId` |
| `config-unavailable` | `config.json` busy past 250 ms, invalid or unreadable |
| `target-changed` | the row changed id, store or identity between two reads |

`detail` passes through `redactSecrets`; no token or file content reaches it.

**An ambiguous Keychain write is resolved by reading, never by a second write.** A killed or
timed-out `security` (`TokenStoreAmbiguousWriteError`) is followed by one uncached read-back. It
shows this `writeId`: the move continues. Otherwise: `deferred/keychain-unverified`. A second
`security` call against a wedged keychain repeats the 10 s kill, the securityd incident class in
`keychain.md`. So each attempt makes at most one write.

**A failure after publication never fails the move.** An M8 delete that fails, or a file that
changed since the copy, is logged and returns `moved` with `fileDeleted: false`. The marker already
makes the file dead to every reader. A failed leftover delete (gate busy, unreadable config, `rm`
error) is logged and answers `not-applicable/no-legacy-account`, not `deferred`: a dead file must not
make `add` or `login codex` refuse. M8 compares every durable field, so any doubt keeps
the file.

**The leftover branch does NOT compare** (checked in review round 4). `deleteLeftover` re-checks
the marker, the absence of any `legacy-codex-file` row and the file's presence under the config
lock, then deletes the file whatever it holds; it reads neither the file nor the Keychain copy. A
file that differs from the Keychain copy is the ORDINARY case: the Keychain row rotates on its
first refresh after the move and leaves the file's token dead, so "differs" cannot mean "newer". A
genuinely newer token in the file can come only from a writer that ignores the marker: an older
claudish build's gate-less login or refresh, or (before R4-2) this build exchanging the file from a
stale list. No reader of this build adopts the file under the marker, so deleting it changes no
signing; the Keychain row would need a login either way. Left as is.

**No file bytes in `detail`.** Bun's `JSON.parse` error quotes the bytes it failed on, which in a
torn `codex-oauth.json` are token material. The token stores report a parse failure as `invalid
JSON` only, and `detail` passes through `redactSecrets` where `legacy-move.ts` and `management.ts`
build it and where `legacyMoveDeferredMessage` prints it.

**The triggers.**

- **The first Codex sign of a process, in the background.** `CodexPoolHalf.getRequestAuth()` calls
  `startLegacyCodexMove()` and does not await it. `legacyMoveApplies()` is synchronous: the env flag,
  the platform, one registry snapshot (stat-cached), one `lstat` only for the leftover case, the
  config path and the store kind. An unreadable account list answers "not due". One move runs per
  process at a time. A `deferred` or `not-applicable` outcome starts a 10-minute cooldown
  (`LEGACY_MOVE_RETRY_MS`, a judgement value) for request-path triggers. `not-applicable` counts
  because the cheap check said a move was due; without a cooldown a leftover that cannot be removed
  would cost a gate acquisition on every request. A failed dynamic import of `management.ts` is
  recorded as `deferred/config-unavailable` and starts the cooldown too. Outcomes go to the debug
  log only: a background stderr line would interleave with Claude Code's TUI.
- **`claudish login codex [label]` and `account add|enable|disable|rename codex`**, awaited. They
  ignore the cooldown, and a `deferred` outcome refuses before any browser or lock.
- **Not at startup and not on reads.** A process that never signs Codex never spawns `security`.

Awaiting on the request path would put up to 20 s of gate wait and a `security` spawn on a user's
first request. Both the pre-move and the post-move state sign correctly, and every race with a
concurrent reader is a transient 503, so the request does not wait. The move signs and records
nothing, so billing is unaffected (V22). A process that exits mid-move is a crash at an await
boundary, and the next attempt resumes it.

**Readers racing the move.** The gate path changes at publication, so a reader that took its snapshot
before M6 can read the store after M8 and find the file gone. Two branches turn that into a transient
answer, retried on the same hop:

- **A pool lease** (`TokenManager`): a `null` store read runs `validateAccount(ref, "store-empty")`
  before throwing `NeedsReauthError`, at all three empty-store branches: `resolve`, the uncached
  re-read in `refreshUnderGate`, and the re-read after the exchange in `exchangeAndPersist` (whose
  `before-persist` check ran before that read, so it cannot see a rebind landing in between). The
  registry re-stats `config.json` and sees the row rebound to `keychain`. A rebind that changed
  ONLY the store (same id, same `chatgptAccountId`, still enabled) throws
  `AccountStoreMovedDuringLeaseError`, a `RefreshUnavailableError` (transient, 503). It is not recorded as a lease failure: an unpinned
  `acquire` re-evaluates and leases the same id from its Keychain store in the same call, with no
  exclusion and no `LEASE_FAILURE_DEPRIORITIZE_MS`. A PINNED lease (the 401 re-sign, a Responses leg
  pinned to its account) answers it transient, and its same-hop retry leases the same id, so the pin
  holds. The post-lease `stillConfigured` check makes the same distinction. A removed, disabled or
  re-identified row still throws `AccountChangedDuringLeaseError` (a `NoUsableAccountError`), which
  is terminal for a pin. A terminal 401 for a store-only move would walk a bare chain to a metered
  hop. A store that is `null` with the row unchanged still means "needs a login".

  **"No exception" is not "fresh".** `AccountRegistry.snapshot()` throws only when a source read
  failed AND there is no last-known-good copy. A warm registry serves the copy and reports the
  failure only in `snapshot.config.state === "failed"` (and `snapshot.legacy.state`);
  `invalidate()` clears stamps, not the copy. A copy taken before the move still shows the
  `legacy-codex-file` row, so the binding looks unchanged. In the `store-empty` phase the pool's
  validator therefore invalidates the registry (the registry re-reads only on a stat-stamp change,
  so `chmod 000` or an `EMFILE` on an unchanged file would keep reporting `present`) and checks
  the sources first (`codexSourceFailed` for `openai-codex`, which covers the legacy source too):
  failed → `AccountListUnreadableDuringLeaseError`, a `RefreshUnavailableError` (transient, 503).
  It tried no credential, so it is unavailable for THIS request only: no
  `LEASE_FAILURE_DEPRIORITIZE_MS`, and, like a store-only move, the lease's re-auth stamp is
  restored, pinned or not. An unpinned lease tries the next account. `before-persist` keeps
  deciding from the copy and still returns on a cold unreadable list, and so does `before-exchange`
  for every row except one: a store that holds material keeps serving through a short config
  outage.

  **The exception: an exchange of a `legacy-codex-file` row** (review round 4, R4-2). Another
  process can publish the move (M6: the row says `keychain`) and stop before M8 deletes the file.
  If this process's registry then serves a pre-move copy because `config.json` cannot be read, the
  copy still names `legacy-codex-file`, and the file's refresh token is the one the Keychain row
  also holds. Exchanging it rotates the token under a row the list no longer names, and the
  Keychain copy dies. So `before-exchange` for that store invalidates the registry, re-reads, and
  on a failed source throws the same `AccountListUnreadableDuringLeaseError`: no journal, no
  exchange, stores untouched. It runs first under the gate, before the uncached re-read and any
  journal write. `pool-legacy-exchange-stale-list.test.ts` pins it, with two controls: a readable
  list still exchanges the legacy row, and a `file` row still exchanges from the copy.

  **A store-only move is not a re-auth attempt** (`AccountPool.leaseStep`). `acquire` stamps each
  lease as the row's re-auth attempt (`lastReauthAttempt` and the request context) before it
  leases. A pass that ends in a store-only move restores both to their previous values: left
  stamped, a due `needsReauth` retry reads "attempted just now" on the next pass and blocks the
  rebound row, so a single-account pool answers a terminal `NeedsReauthError`, and the pool's map
  keeps suppressing the retry on later requests. That includes a pinned move's transient throw: a
  pin itself is honoured even when it needs re-auth, but the next unpinned request copies the
  pool's map.

  **The pool's stamp is withdrawn, never put back** (review round 4, R4-1). The pool's map is
  shared by overlapping acquires, so `ReauthAttemptStamps` keeps a committed value per account
  plus one mark per lease in flight, and reads the latest of them (a concurrent request still sees
  an attempt in progress). A lease that tried no credential withdraws ONLY its own mark; every other
  lease commits when it settles, unless `healReauthMarks` cleared the account meanwhile (then it
  commits nothing, as before). The earlier save-and-put-back raced: acquire B saved acquire A's
  in-flight stamp as its "previous" value, A withdrew, then B put A's stamp back as if committed,
  and the next request read a due retry as "attempted just now" and answered `NeedsReauthError`
  with nothing attempted. `pool-reauth-overlap.test.ts` pins it. The request's own map belongs to
  one acquire, whose passes run one at a time, so it keeps save-and-restore.

  A store-only move does not spend the loop's `records + 1` attempts, which are for
  removals; it has its own budget of the same size. `healReauthMarks` heals a second time against
  the rebound record when the old store read empty because the row just moved.
- **The legacy facade** (`CodexOAuth.refreshHoldingGate`): a process that delegated before the move
  keeps signing with its in-memory token, which the Keychain item also holds. Only its refresh reads
  the file. With the file absent under the gate it invalidates the registry and takes ONE snapshot.
  Any configured Codex row: `CodexOAuthLocalError("The Codex login moved to the macOS Keychain;
  retry the request.")`, a transient 503 with no upstream status; the retry reaches
  `CodexPoolHalf`, which leases the row. An unreadable account list is transient too: unknown
  presence is not a logout. That includes a snapshot served from the last-known-good copy
  (`codexSourceFailed(snapshot)`): a pre-move copy shows no configured row, and with the file gone no
  synthesized one either, so trusting it answered the terminal error for a moved login. None: the
  terminal `CodexOAuthRefreshError`, as before. When the refresh found the file gone and the list
  READ, the in-memory token is dropped too (`dropCredentials`), so a still-valid bearer stops
  signing after a logout or a move; an unreadable list keeps it. The check is
  "any configured Codex account" and not `isSynthesizedLegacyOnly()`: with the file absent the
  registry cannot synthesize, so that check is false after a genuine logout as well and would turn
  every logout into the transient error. `getAccessToken` with no credentials after a failed read,
  and a file removed during the exchange, answer through the same check.
- **The facade with the file still present.** The move can publish and stop before M8 (the delete
  failed, or the process stopped at `beforeDelete`), leaving the file. Under the gate, before it
  adopts a token from the file or exchanges, the facade invalidates the registry, takes ONE
  snapshot (`legacyFileOwnership`) and goes on only while the account list is the synthesized
  legacy login alone. Otherwise (configured rows, `legacyCodexSuppressed`, or an unreadable list)
  it throws the transient `CodexOAuthLocalError` without adopting or exchanging: rotating the
  file's refresh token would revoke the copy in the Keychain, and the leftover cleanup would later
  delete the rotated file. "Unreadable" includes a snapshot whose config or legacy source FAILED
  while the registry served its last-known-good copy: a pre-move copy still says "synthesized
  only", and trusting it exchanged the moved login's refresh token (MTL-372 review round 2). When
  the list positively no longer names the file ("elsewhere"), the in-memory token is dropped as
  well; "unknown" and a configured `legacy-codex-file` row keep it. The gate-unavailable path
  (`refreshWithoutGate`) adopts the holder's token only under the same "facade" answer, and drops
  the in-memory token by the same rules ("elsewhere", or the file gone with the list readable)
  before it throws the gate's transient error. The check runs again before the save. There it
  refuses only when the list positively no longer names the file (marker set, or no row reads
  it). A configured `legacy-codex-file` row, or an unreadable list, keeps the save, because the
  file is the rotated token's only home.
- **A request latched to OAuth after the facade dropped its token.** `CodexOAuthHalf` refuses a
  `requireOAuth` request with no login, so it never continues on the metered arm. After the move
  the facade drops its token, and a stale snapshot can still route the retry into the legacy
  half; a terminal `MeteredEscapeError` there ended a live subscription request. The refusal is
  now classified by `CodexOAuth.missingLoginError()` (the `credentialFileGoneError` rule): a login
  that moved to configured rows, or an account list that cannot be read, throws the transient
  `CodexOAuthLocalError`; only a genuine logout (a readable list with no Codex account) stays
  the terminal `MeteredEscapeError`. Neither signs.

A Responses turn that spans the move does not raise `BindingChanged`: the legacy artifact and the
pool lease carry the same `chatgpt-account-id`, copied verbatim, so `isSameCredentialSilo` sees one
silo.

**Readers that no longer look at the file.** `codexQuotaAdapter.isAvailable()` reads
`mayHaveConfiguredAccounts("openai-codex")` (an unreadable list answers true). `hasOAuthCredentials(
"openai-codex")`, display only (the `claudish login` status line, `describeSourceSync`, the TUI
provider list), reads `hasConfiguredAccounts`, and an unreadable list shows "not logged in" as an
unreadable file did. Neither makes a Keychain call. The billing probe was already on the registry.

**Accepted risks.** A claudish older than v14.5 on the same Mac loses the token when the file goes
(accepted by Jack). A v14.5 or later build without the facade branch above, mid-refresh on the facade when the file
vanishes, answers one terminal error; its next request uses the row. An alternate config that
synthesized its login from the shared file loses it after the default config's move. A locked login
keychain now fails Codex requests that the file used to serve, with a transient 503, as it already did
for every `keychain` row. A record over `MAX_STDIN_LINE` defers forever; Codex records fit, and the
escape is `CLAUDISH_DISABLE_KEYCHAIN=1`.

**Never run under the real `HOME` by a test or a session.** It would move the owner's real file. The
move happens when the owner first uses a released build. Afterwards `claudish usage --json`
shows `4463fa7e5c82` with `store: "keychain"` and label `default`, `~/.claudish/codex-oauth.json` is
gone, and a `cx@` request signs SUB.

### Config ownership

Account management and every global save share one lock beside the active config file
(`<config>.lock`, following `--config`/`CLAUDISH_CONFIG`, resolved through a symlink so a
dotfiles-managed `config.json` stays a link). It reuses `file-lock.ts`'s O_EXCL/nonce/fence protocol
through a **synchronous** entry point that waits at most 250 ms and then throws, because
`saveConfig()` is synchronous and its TUI callers do not await it. It never touches the 1Password
handshake lock.

- **`saveConfig()` never writes `subscriptionAccounts` from memory.** Under the lock it re-reads the
  block from disk, validates it and copies it unchanged; absent on disk, a stale in-memory block is
  dropped. A TUI session that loaded the config before an `add` or `remove` therefore cannot
  erase the new row, resurrect a removed one or lose the marker.
- **Transactions read raw bytes under the lock**, preserve unknown fields and refuse an unreadable or
  invalid file; only a confirmed `ENOENT` permits creating one. `loadConfig()`, which answers a
  failure with defaults, is never a transaction reader. A file that is not JSON raises
  `ConfigInvalidError` ("Cannot save <path>: it is not valid JSON…"); a bad account block raises
  `AccountListInvalidError`.
- **The other raw writers go through it too:** the global 1Password config writer and `claudish
  hooks telemetry --enable/--disable` (F4). Every TUI save site catches a failed save and shows
  "Not saved — …" with the dialog and the user's values intact (F3).
- **Lock order** is account gate → config lock → `state.lock`, never the reverse; no lock crosses a
  browser, a prompt or a network call.
- **The legacy file move follows the same order:** the legacy gate (`legacy-codex.lock`), then the
  config lock for each read and for its two writes (the M2 enrolment and the M6 publication), and
  never `state.lock`. Its `security` calls run under the gate and outside the config lock. A config
  lock busy past 250 ms at M6 is `deferred/config-unavailable`; the Keychain item stays unpublished
  and the next attempt reuses or overwrites it.

## Billing invariants

- Every pooled OAuth artifact carries `arm: "oauth"` and a Codex `account`, stamped by the
  credential half itself. A missing `arm` means metered. `recordSignedArm("openai-codex", …)` is
  written by `signRequest()` alone, from the accepted `auth.arm`, after the pre-record check.
- Availability reads **configuration presence only**; I/O failure, exhaustion, `needsReauth` and
  `enabled: false` never lower it. Sign-time availability throws on an unknown list; the safety and
  billing projections answer subscription.
- `openai-codex` stays in `CREDENTIAL_DECIDED_PROVIDERS` and never enters `SUBSCRIPTION_PROVIDERS`.
- The billing probe stays **synchronous** — no `await`, no subprocess — because the picker, price
  resolution and `TokenTracker.getPricing` (per stream delta) call it. It reads the signed-arm
  record, then `registry.mayHaveConfiguredAccounts("openai-codex")`, the same presence fact as
  sign-time availability, so the two cannot drift (M4, T-M4). The process-wide signed-arm record
  can still be overwritten by a concurrent request on the opposite arm; that pre-existing limit is
  not fixed, and the request's own safety does not depend on it.
- **`native-anthropic`'s billing label is unchanged in version 1** (decision 8). The pool presents a
  flat-rate token on a provider in neither set, but `recordSignedArm` is not called on the native
  path and `NativeHandler` has no `TokenTracker`, so nothing accrues. Adding it to
  `CREDENTIAL_DECIDED_PROVIDERS` would make the sync probe answer a Keychain question.

## Decisions 1–13

Numbered as the code cites them. Decisions 9–11 were taken when the approval dialog timed out; each
is the conservative reading. Decisions 12 and 13 were taken by Jack on 2026-10-27 (MTL-278).

1. **Pool exhaustion keeps today's error shape; the wording is pinned to preserve it.** An explicit
   `cx@` stops with the message; a bare `gpt-*` chain advances with the cost warning. *Built:* the
   template and the verdict-free quota seam (`respondAccountsQuotaFailure`), which applies only when
   selection has no eligible account. A spent rotation with capacity remaining is NOT exhaustion and
   answers the transient 429 (R4). E7 pins the bare-chain advance against a real metered socket.
2. **`add claude --from-claude-code` ships in Phase 3 on the D1/D2 branches that permit it**, and there the
   first Claude account must be the existing login. *Planned.* Phase V result (2026-10-29): D2
   measured positive for both locks, so `import` ships under the switch rule. The D1/D2 table is
   now a fallback branch, used only if a later Claude Code build stops honouring the locks.
3. **The native `.plan` statusline label is deferred** to Phase 5. *Planned.*
4. **Per-model Anthropic buckets are display-only**; a rejection on any bucket exhausts the account.
   *Planned*; the usage parser already records which window rejected.
5. **`needsReauth` replaces quarantine**: self-healing against a recorded baseline, retried on a
   1 / 5 / 30 min schedule. *Built*, including the fingerprint and generation comparison (the
   heal before selection, 2026-09-24). A labelled `login codex` does **not** clear the mark explicitly: its
   new material moves the baseline, and the guarded self-heal clears it on the next lease, so a
   newer failure recorded against the new material survives (C6).
6. **The 1Password handshake lock is not touched**; `refresh-lock.ts` is a sibling with opposite
   failure semantics, at the cost of ~60 duplicated lines. *Built.* The Phase 0 prompt asked for the
   op lock to be re-based on the new helper; the implementer declined, citing this decision.
7. **`NeedsReauthError` advances a bare routing chain, metered included, and says so.** It is 400
   with `upstream_status: 401` and `x-claudish-auth-verdict: terminal`. v13's credential-stop rule
   held it to subscription candidates; owner decision `9ace3fe5` (2026-10-21) moves the chain to
   its next hop whatever it bills, with one stderr notice per provider and status
   (`announceCredentialRejection`). `NoUsableAccountError` and `AccountListInvalidError` follow the
   same rule. An explicit `cx@` stops with the error.
8. **`native-anthropic`'s subscription label is unchanged in version 1.** *Stated.*
9. **`switch` (F8), `add claude --from-claude-code` and the Claude pool's relationship to the login are
   conditional on Phase V.** On the D1-rotation / D2-non-interoperable branch, `use` and `import` are
   dropped, Phase 4 is cut, and the pool is built from claudish's own PKCE logins; claudish-only
   switching ships on every branch. Cutting F8 **amends a user-confirmed requirement**, so this is
   pending the user's ratification. Round 3 added **C6**: the same branch drops C2's `import`, which
   needs the same ratification. The compliant fallback if the user declines: ship `import` and hold
   the imported account non-selectable until a refresher protocol exists. Phase V result
   (2026-10-29): D2 measured positive for both locks, and the switch rule makes Claude Code the
   only refresher of the account in its item. The D1-rotation / D2-non-interoperable branch
   therefore does not apply, and the D1/D2 table is a fallback branch. *Resolved and built*: F8,
   `import` and the Claude pool ship under the switch rule (*The Claude pool, as built*); D2 was
   re-measured positive on 2.1.332 (2026-12-01).
10. **An exhausted Codex pool fails visibly.** No metered fall-through within `openai-codex` (its
    own api-key half never signs after the OAuth arm failed), and no flag to enable one. *Built* for
    the legacy path (A4) and the pool (2a). Moving a bare chain to ANOTHER hop is the routing
    chain's decision, not a fall-through: exhaustion advances with the cost warning (decision 1),
    a terminal credential failure advances announced (decision 7, `9ace3fe5`); a transient failure
    and a spent rotation with capacity remaining (R4) hold the hop.
11. **claudish never spends quota to measure quota.** An idle Codex account reads `unknown`, which
    is eligible; `unknown` never means a stale reading decayed. *Built* in the policy;
    `account status --refresh` contacts no vendor. The policy was built on the D7-negative branch.
    D7 measured positive on 2026-10-29: `GET /backend-api/wham/usage` returns the rate-limit windows
    with no inference. The idle `unknown` reading is therefore no longer forced, and the choice
    reopens.
12. **The default Codex account label is the login's email, chosen after the browser.** The email
    is not known before the login, so nothing asks for a label first and nothing prompts for one.
    The clash ladder takes the first free of `<email>`, `<email>-<plan>`, then numbers
    (`<email>-<plan>-2`, or `<email>-2` when the plan is missing). The email is lowercased; the
    plan is cleaned to lowercase letters and digits, 16 at most. `--label` is an override and is
    checked before the browser. A login that returns no email falls back to the first 8 characters
    of `chatgptAccountId`, filtered to the allowed set, with the same ladder. The email in logs
    and the ledger is an accepted exception to the audit rule (Jack, 2026-10-26 and 2026-10-27;
    see the `CLAUDISH_ACCOUNTS_LOG` paragraph under *Selection policy*). *Built.*
13. **Accounts are selected by label or email; `rename` changes only the label.** An exact label
    match wins. Only when no label matches does the selector fall back to the logins' emails
    (case-insensitive), and only on exactly one match: the fallback never picks among several, so
    removing or renaming one account cannot silently retarget `remove` at another that shares the
    email. Two or more matches fail and list each `<label> (id <id>)`; `--id` names one. Every
    mutation prints the resolved label and id. The legacy login `default` may be renamed. Nothing
    on disk keys on a label (`state.json` is by `provider:id`, `active` holds an id, lock and token
    paths use the id), so a rename moves no state. A running proxy picks the new label up from its
    stamp-based reads, not verified. *Built.*

## Claude Code's OAuth facts

Read from the installed 2.1.312 binary and measured against it on 2026-10-29 with fake tokens in a
throwaway keychain ([report](../reports/claude-oauth-facts-2026-10-29.md)); the real Keychain
secret was never read. Re-checked statically against 2.1.332, with D2 measured again, on
2026-12-01 ([report](../reports/claude-code-2.1.332-checks-2026-12-01.md)); rows below give the
2.1.332 value where it changed. Anthropic documents none of this, and any release can change it
(C3). The values claudish uses are in `claude-code-facts.ts` with the version they were measured
on. They are data facts, read by claudish from no binary: Claude Code is a black box at run time
(below).

| Fact | Value | In claudish's code |
|---|---|---|
| Keychain service | `Claude Code${OAUTH_FILE_SUFFIX}-credentials[-<sha256(configDir)[0:8]>]`; `OAUTH_FILE_SUFFIX` is `""` in prod (`-local-oauth`, `-custom-oauth` otherwise). The hash suffix appears whenever `CLAUDE_CONFIG_DIR` is non-empty, even when it names the default dir; `CLAUDE_SECURESTORAGE_CONFIG_DIR`, when set, overrides. Static: the hash input is the configured dir string, NFC-normalized (live only for one ordinary path; see below). The login keychain holds 252 suffixed items in this order and none in the old one | `claudeCodeSecureStorageServices("-credentials")` (`auth/claude-code-facts.ts`) builds these names; both the launch check (`claudeCodeStartupCredential`) and the picker's login probe (`defaultKeychainAnthropicProbe`) ask exactly them |
| Account attribute | `$USER`; `claude-code-user` when `$USER` is unreadable or fails `/^[a-zA-Z0-9._-]+$/`. Every start also reads the legacy API-key service `Claude Code-<hash>` | Phase 4 |
| Item format | JSON with the key `claudeAiOauth`, beside keys such as `designOauth` | the key only; an item is accepted when `claudeAiOauth` has a non-empty `accessToken` and `refreshToken` and a numeric `expiresAt` (`missingLoginField`), else refused naming the missing field |
| Access | `security -i`, hex `-X`, argv fallback for large payloads — so the ACL trusts `/usr/bin/security`, which claudish also uses | Phase 4 |
| Refresh lock | `<configDir>/.oauth_refresh.lock` (proper-lockfile, stale 60 s, update 5 s), taken first, then a legacy `<realpath(configDir)>.lock`; re-reads the store under the lock and adopts a stored token that differs. Owner file `.oauth_refresh.lock.owner`. On 2.1.312 a holder with no owner record was never taken over and Claude Code sent with the token it held after ≈ 7.9 s. **On 2.1.332 a directory nobody renews is replaced after 60 s with or without an owner record**; until then each prompt ends in an error result ("Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh") after ≈ 7.6 to 7.9 s | `claudeCodeLockPaths`, `CLAUDE_CODE_LOCK_STALE_MS`, `withClaudeCodeLocks` (`claude-code-credentials.ts`): taken in this order, never taken over |
| Write lock | `<configDir>/.storage-write.lock` (stale 15 s, 10 retries) around every item read-modify-write. On 2.1.312 Claude Code skipped its write after 7.5 s; **on 2.1.332 it waits until the directory is 15 s old, replaces it, and writes**. 2.1.332 also takes it before each refresh and writes an item `Claude Code-write-check`, and `/login` saves under this lock only | the third lock of `withClaudeCodeLocks` |
| Refresh trigger | on demand only, when `now + 300000 >= expiresAt` (5 min before expiry); no timer | Phase 4 |
| Item cache | item reads are cached 30 s. A running session adopts a changed item at its next request once its 30 s item cache has expired; a 401 or the near-expiry check re-reads at once. An idle session adopts nothing until it sends a request While `.credentials.json` exists (MCP logins), that happens only after the file gets a new date (measured on 2.1.358, `keychain.md` § Claude Code's login item); `announceItemChange` gives it one after every item write. | Phase 4 |
| Refresh result | stores `refreshTokenExpiresAt`; keeps the old refresh token when the response carries none | Phase 4 |
| Login lifetime | 30 days from the browser login, fixed: `refreshTokenExpiresAt`. A refresh returns a new access token (`expires_in` 28800) and a new refresh token, and does NOT move the end: one real refresh on 2026-12-29 answered 200 with `refresh_token_expires_in` 180767, which is the stored end within 1 s. Measured on one account; whether the server refuses a refresh after that date was not tested. Both tokens are opaque strings, not JWTs | `refreshedHarness` keeps the earlier end; `loginEndsAt` in `state.json`; renewed only by a browser login (`login claude --ending`) |
| Authorize | subscription `https://claude.com/cai/oauth/authorize`; console `https://platform.claude.com/oauth/authorize` | not used: claudish runs no login of its own (`add`/`login claude` run `claude auth login --claudeai`) |
| Token | `https://platform.claude.com/v1/oauth/token` | Phase 3 |
| Usage read (static, 2.1.331 to 2.1.333; no answer observed) | `GET https://api.anthropic.com/api/oauth/usage?skip_spend=1` (Claude Code's `windows` read; `fetchUtilization` sends it on its first-party client, default host `BASE_API_URL`, default auth), headers `Authorization: Bearer <access token>`, `anthropic-beta: oauth-2025-04-20` (the default auth of a claude.ai login), `Content-Type: application/json`, timeout 5000 ms. Answer: an object keyed by window (`five_hour`, `seven_day`, `seven_day_oauth_apps`, `seven_day_opus`, `seven_day_sonnet`, `extra_usage`, …); a window is `{utilization, resets_at}`, both nullable, `utilization` the percentage used 0 to 100 (its schema says "Percentage of the window used, 0-100."), `resets_at` ISO 8601 | `CLAUDE_OAUTH_USAGE_URL`, `CLAUDE_OAUTH_BETA`, `CLAUDE_USAGE_WINDOWS`, `fetchClaudeUsage` |
| Client id | `9d1c250a-e61b-44d9-88ed-5944d1962f5e` (prod); the second id `22422756-…` is the local-dev OAuth config (`OAUTH_FILE_SUFFIX: "-local-oauth"`, localhost URLs) | Phase 3 |
| Scopes (2.1.332) | login: `org:create_api_key`, `user:profile`, `user:inference`, `user:sessions:claude_code`, `user:mcp_servers`, `user:file_upload`, `user:plugins`, `user:privacy_consents:write`. Refresh: `user:profile`, `user:inference`, `user:sessions:claude_code`, `user:mcp_servers`, `user:file_upload`, `user:plugins`, plus `user:projects:read`, `user:projects:write`, `user:privacy_consents:write` when granted | the login's list is not used; `CLAUDE_REFRESH_SCOPES`, `CLAUDE_REFRESH_SCOPES_IF_GRANTED` |
| `claudeAiOauth` fields | 12: `accessToken`, `refreshToken`, `expiresAt`, `refreshTokenExpiresAt`, `scopes`, `subscriptionType`, `subscriptionTypeSource`, `subscriptionTypeVerifiedAt`, `rateLimitTier`, `clientId`, `accountUuid`, `organizationUuid` (the last five optional) | `CLAUDE_CODE_OAUTH_FIELDS` |
| Account-bound item keys | 13 (static; every version's keys together), the keys Claude Code removes with `claudeAiOauth`; `switch` leaves them out of the item it writes: `organizationUuid`, `trustedDeviceToken`, `trustedDeviceEnrolledAfterRefusalAtMs`, `trustedDeviceByAccount` (2.1.336), `enterpriseGateway`, `designOauth`, `chatHistoryOauth`, `cloudSessionsOauth`, `cloudSessionsSignInEnded`, `hybridOauth`, `removedHybridSignIn` (2.1.336), `hybridGatewayAuth`, `hybridGatewayIdp`. A key a later version adds is not known until it is measured: a switch then carries it over to T's item | `CLAUDE_ACCOUNT_BOUND_KEYS` |

**Claude Code as a black box.** claudish never reads Claude Code's code at run time: no
JavaScript extracted from the binary, no string search of it, no allow-list of hashes. Claude
Code 2.1.339 ships as an ahead-of-time build (`BUNAOT01`) with no JavaScript in the binary, and
the binary check claudish had until then refused every switch on it. What claudish relies on is
data: the item's service, account and keys, the config file's keys, and the lock folders with
their order and stale ages (`claudeCodeLockPaths`, `CLAUDE_CODE_LOCK_STALE_MS`). claudish writes
the item on Claude Code's behalf, so it takes those same locks; their names and ages are proven
by watching the real binary create them, never by reading its code. Reads check only the data
(`missingLoginField`): an item without what claudish needs is refused with one line naming the
field. A switch proves itself by its read-backs (item and config file) and rolls back otherwise.

The nightly black-box probe (`scripts/claude-facts-latest.ts`, step `LATEST_FACTS_STEP` of every
nightly part on m1, advisory) fetches npm's `latest` Claude Code and, in a scratch HOME with a
throwaway keychain file inside a scratch `CLAUDE_CONFIG_DIR`, runs claudish's switch between two
made-up accounts through a `keychain-file` grant; asks the real binary `auth status --json`
which account it shows (through a `security` wrapper first on `PATH` that forwards its calls to
the throwaway file and logs which service it read); then starts it on an expired login whose
refresh can only fail locally, and watches which of the three lock folders it creates. A failed
switch, a Claude Code that shows another account or reads another item, or a refresh lock it
never creates alerts (exit 1, a RED marker); the older refresh lock is reported only, and the
write lock, taken only around an item write after a refresh that succeeds, cannot be seen with
made-up tokens and is reported as not observed. It never gates a user and never pins, downgrades
or disables updates of Claude Code. With no live login it cannot prove a real refresh of a
switched item; that remains measured by hand on a new release.

Reported by outside sources, unverified here: Anthropic's `GET /api/oauth/usage` needs
`user:profile` (a setup-token with only `user:inference` gets 403).

Measured 2026-10-29 (D7): Codex's `GET https://chatgpt.com/backend-api/wham/usage`, sent with
`Authorization` and `ChatGPT-Account-Id` from `~/.codex/auth.json`, answers 200 with
`rate_limit.primary_window` and `rate_limit.secondary_window`, and makes no model call. This
overturns claudish's probe of 2026-08-05, which found no usage endpoint.

**The Phase V gates, resolved 2026-10-29** on 2.1.312
([report](../reports/claude-oauth-facts-2026-10-29.md)):

| Gate | Question | Branch | Answer |
|---|---|---|---|
| D1 | Does Anthropic rotate the refresh token on exchange? | the D1/D2 table | moot under the switch rule, given D2 positive for both locks and Claude Code as the only refresher of the account in its item |
| D2 | Can claudish take `.oauth_refresh.lock` compatibly? | the D1/D2 table | **positive** for both locks: Claude Code waits ≈ 7.9 s on `.oauth_refresh.lock` with its legacy lock and posts nothing, and 7.5 s on `.storage-write.lock` and writes nothing |
| D3 | Is the old refresh token revoked immediately? | immediate: ship the "a token rotation was interrupted" message and a `docs/` line that it costs one browser login; deferred: journal recovery repairs it silently | moot under the switch rule, given D2 positive for both locks and Claude Code as the only refresher of the account in its item |
| D4 | The item's account attribute; whether `security -i -U` keeps the ACL | blocks Phase 4 | ACL byte-identical after `-U` for current items; items created by older builds not examined; `acct` = `$USER` |
| D5 | Does a running `claude` reload a changed item? | if not, the handoff refuses or defers **before** any write | yes, request-driven: a running session adopts the changed item at its next request once its 30 s item cache has expired; a 401 or the near-expiry check re-reads at once. While `.credentials.json` exists (MCP logins), that happens only after the file gets a new date (measured on 2.1.358, `keychain.md` § Claude Code's login item); `announceItemChange` gives it one after every item write. An idle session adopts nothing until it sends a request. The handoff needs no refusal, only the lock |
| D6 | The PKCE redirect shape and exchange body | moot: claudish's own Claude login was removed; `add`/`login claude` run Claude Code's | static, from the binary; server acceptance remains to be verified by the first real Phase 3 login |
| D7 | Does a free, non-inference Codex usage endpoint exist? | negative branch decided: idle Codex usage reads `unknown` | **positive**: `GET /backend-api/wham/usage` 200 with the `rate_limit` windows, no inference |
| D8 | A real in-stream `usage_limit_reached` frame, metadata prefix included | gates Phase 2b (2a shipped in v14.5.0 without it); every quota fixture is PROVISIONAL until then | unchanged (MTL-261) |

The hash input has two kinds of evidence. Live: the wrapper's computed service name matched Claude
Code's first read for this scratch path. That path held no symlink, so a raw and a resolved path
were not separated live. Static (the report's appendix, `HW()`, `dN()` and `Le` in 2.1.312): the
input is `B8t()` (or `~/.claude`) NFC-normalized, with no `realpath` call in `Le`. The body of
`B8t()` is not extracted, so whether it returns `CLAUDE_CONFIG_DIR` raw, resolved or
slash-stripped is unverified, statically and live. Still unmeasured live: whether a trailing slash
survives. `claudeCodeSecureStorageServices()` probes resolved, raw and slash-stripped
names (never the unsuffixed one under a custom directory), which is cheap because the probe reads attributes only and never prompts. The
`security -i` stdin limit is 4095 bytes per chunk (measured 2026-10-26, MTL-268); 2.1.312 sends
`-i` lines up to 4032 bytes and switches to argv above that (`re=4032`, static; quoted in the
report's appendix).

## Terms of service

Anthropic's Consumer Terms §2: *"You may not share your Account login information, Anthropic API
key, or Account credentials with anyone else. You also may not make your Account available to
anyone else."* §3 bans access "through automated or non-human means" except by API key or with
explicit permission. Neither addresses one person rotating several subscriptions they own and pay
for: a **gray area, not a permission**. The research also recorded a February 2026 Anthropic update
saying subscription OAuth tokens may not be used with the Agent SDK; it was not re-fetched for this
document. OpenAI's terms page returned HTTP 403 to the fetch, so its wording is unverified.

The feature must never help anyone use an account they do not own. Hence a one-time notice the user
accepts (`noticeAcceptedAt`), the identity shown at add time, duplicate identities refused, no token
export and no `--token` flag, and a documented risk note. The most exposed part is claudish's own
PKCE login under Claude Code's client id; `add claude --from-claude-code`, adopting a login the user already
made, is the lower-exposure path, and it is the required first Claude account.

Prior art switches a config directory per account (a relaunch, losing MCP servers and plugins) or
rewrites Claude Code's Keychain item (the whole machine switches). Neither lets one process choose
per request, which is why claudish owns the tokens.

## Diagnosing the pool

| What you see | Cause | Action |
|---|---|---|
| `Could not read the <path> account list: …` (503, transient) | `config.json` or `codex-oauth.json` cannot be read, or the legacy file cannot be parsed; no last-known-good in this process | fix the permission or contents; the next request re-reads it |
| `Invalid account list in <path>: <field>: …` (400, terminal) | `config.json` is not valid JSON or its account block fails validation | repair the named field |
| `Codex account retry deferred; retry this request.` (429) | two accounts hit quota on this request and another is still eligible | retry; the next request selects that account |
| `Codex subscription usage limit reached on every account (n of total).` | no account is eligible | wait for the listed reset, or add an account |
| `Refusing to sign a pooled subscription request with a metered credential (…)` | an internal net caught a non-OAuth artifact where OAuth is reserved | a claudish bug: no request was sent; report it |
| `Cannot save <path>: it is not valid JSON…` / TUI "Not saved — …" | the config file is not JSON, or its lock is busy past 250 ms | repair the file, or retry the save |
| `Account refresh unavailable: another process holds the refresh gate (…)` | a live holder kept the gate past 20 s, or it is held from another host (`foreign-host`) | wait; shared HOME across hosts is unsupported |
| `Account refresh unavailable: refresh disabled (…)` | the lock directory or file cannot be created | fix permissions under `~/.claudish/accounts/locks/` |
| `state not persisted — <field> for <account>` | `state.lock` busy, or `state.json` unreadable or corrupt | clears when a later write lands; `state.json.corrupt-<ts>` keeps the evidence |
| a Codex request says "run `claudish login codex`" although `OPENAI_CODEX_API_KEY` is set | the OAuth refresh failed, and there is no metered fall-through | log in again, or remove the OAuth login to use the key |
| `needs login: run \`claudish login codex <label>\`` | the token host rejected that account's refresh token (`invalid_grant`, `refresh_token_expired`, …) | run the named command |
| `Could not read the OpenAI Codex credential file (<path>): …` | the legacy facade signed and `codex-oauth.json` names a refresh token beside an unusable access token or expiry | fix its contents, or run `claudish login codex` |
| `The Codex login moved to the macOS Keychain; retry the request.` (503, transient) | a process that delegated to the legacy file refreshed after another process moved the file into the Keychain | retry; the next request leases the `keychain` row |
| `The OpenAI Codex credential file is gone and the Codex account list could not be read. Retry the request.` (503, transient) | the same refresh found the file gone and `config.json` unreadable | retry; fix `config.json` if it persists |
| `Could not move the existing Codex login into the macOS Keychain (<reason>: <detail>). The login was not moved; <path> was kept. <hint>` | `claudish login codex` or a mutating `account … codex` verb ran the move and it was deferred; nothing was sent to a browser | the hint: "Retry in a moment." (`gate-busy`, `target-changed`); "Retry in a moment; if this persists, repair config.json." (`config-unavailable`); "Unlock the login keychain and retry." (`keychain-*`); "Repair or remove the file, then retry." (`file-unreadable`) |
| `Codex has N accounts; log one in with \`claudish login codex <label>\`.` | `claudish login codex` on a Keychain platform with two or more configured rows | name the account |
| `[accounts] legacy Codex move (request path): <outcome>` (debug log only) | the background move's result in this process; `deferred` and `not-applicable` start a 10-minute cooldown | read the preceding `legacy Codex move deferred (<reason>)` line; `claudish account enable codex <label>` (idempotent, no browser) retries at once and prints the cause; reads such as `usage` never move |

## Tests and seams

No test uses `mock.module()`: Bun's registry is process-global and has broken sibling e2e files here.

- `setAccountPoolForTests`, `setAccountRegistryForTests`, `setStateStoreForTests`, and injectable
  options on every class (clock, paths, file reader, write-id minting, `holdForever`).
  `FileLockDeps` (`now`, `hostname`, `isProcessAlive`, `sleep`) per call.
- `CLAUDISH_ACCOUNTS_DIR` relocates the accounts directory only, for tests that drive the built
  binary; the config file still follows `--config`/`CLAUDISH_CONFIG`.
- `CLAUDISH_TEST_UPSTREAM` rewrites outbound hosts to **loopback only**; one non-loopback entry
  rejects the whole value, so a typo sends traffic to the vendor, never to a stranger.
- `CLAUDISH_ACCOUNTS_FAULT` arms one of 17 faults, **only with a valid `CLAUDISH_TEST_UPSTREAM`**, so
  an env var alone cannot corrupt a real token store: the 13 pool faults (`ACCOUNTS_FAULTS`) and the
  four `switch claude` exits (`HANDOFF_FAULTS`, read by `handoffFaultArmed`; an armed one exits
  70). Every accepted name has a live injection site; an unknown name is logged and ignored. The
  list is in [`accounts-validation.md`](./accounts-validation.md).
- Keychain tests install `setKeychainTestDeps` or run under `CLAUDISH_DISABLE_KEYCHAIN=1`; tests of
  Claude Code's item use `FakeClaudeCodeItem` ([`testing.md`](./testing.md)). Never a real keychain
  ([`keychain.md`](./keychain.md)).

## Not built, and why

- **In-stream rotation (2b).** A stream quota verdict marks and answers; it never swaps accounts.
  The content boundary after which a swap would duplicate output is defined by D8, a real
  `usage_limit_reached` capture with its metadata prefix, which only real vendor traffic provides.
  Every quota frame in the tests is scripted and PROVISIONAL. D8 gates Phase 2b; 2a shipped in
  v14.5.0 without it. claudish will not exhaust an account on purpose to obtain it.
- **Rotation on a real quota 429.** Every automated 2a check uses simulated tokens, an injected
  PKCE browser and loopback listeners; the owner's real logins and Keychain are never read to
  simulate one. The real two-account run of 2026-10-22 proved threshold selection (`default` at
  `7d 41%`, `switchAt` 30%, next turn on `second`), not a live quota rejection.
- **Idle polling in a session.** No session reads usage on a timer: an account a session has not
  used still reads `unknown` there until a response or a reading below arrives.

### Usage readings from `/wham/usage`

D7 positive made usage readable for free. `accounts/usage/codex-wham.ts` sends `GET
<base>/wham/usage` (`<base>/api/codex/usage` under a base other than the ChatGPT backend), signed
for ONE account through `OpenAICodexTransport.signRequest({pin, requireOAuth: true})`, the signing
a pooled request uses; a pin the pool could not honour (another account signed) is never read. The
signed values are held on a signing lease for the read. It runs:

- once after every successful `claudish login codex` (labelled or not, Keychain or legacy file) and
  after `add` through that path, printing `Usage now: …`, `Codex reports this account still
  spent (…); resets …`, or `Could not read usage yet; it appears after the next request.` A failed
  read never fails the login;
- for every account when `claudish config` opens the Providers tab and on its `r` key, after the
  first frame (the token read is a synchronous `security` call per account);
- for every account in `claudish usage codex`, one box per account labelled with the account, which
  replaces the spending one-token probe (`fetchExplicit`, removed).

Parsed fields: `plan_type` (a plain word, else the label is `Codex`), and per
`rate_limit.primary_window` / `rate_limit.secondary_window`: `used_percent` (number, required),
`limit_window_seconds` (minutes = seconds / 60; 0 = unused slot), `reset_at` (epoch seconds), else
`reset_after_seconds` from now. Anything missing or mistyped gives no window; no window gives no
reading. The windows take the header scrape's stable slot ids (`primary`, `secondary`), so
`switchAtByWindow` and every reader downstream are unchanged. `credits` is ignored.

Recording: usage belongs to the ChatGPT account, not the token, so a login does not reset it. A
reading below 100 % is recorded as a response's usage (`pool.report({kind: "usage"})`) and clears an
`exhaustedUntil` still in the future (the vendor reset the window early). A window at 100 % reports
`codexQuotaOutcome(null, usage)`: `exhaustedUntil` = that window's reset, decided after `loginAt`, so
a genuinely spent account reads `exhausted` right after its login. No usage-ledger row is written: the
ledger counts request attempts, and a reading is not one.
- **The dual-store refresh.** Under the switch rule claudish never refreshes the account in Claude
  Code's item, so nothing writes both stores. It is needed only if a later Claude Code stops
  honouring its locks.
- **A pool-only Claude launch.** The pool applies only on a launch that keeps the user's login.
- **The TUI Accounts block, statusline labels, a `docs/` page** (Phase 5).
- **Re-enrolling a suppressed legacy file.** No verb exists; a suppressed user adds accounts with
  `add`.

## Known gaps, carried

- **T-C4**, the fence read/write window; **T-C5**, whether `journal.committed` must precede each
  destination write (fallback branch only; MTL-263 replaces it with switch-rule cases); **T-C7**, a one-account in-stream quota must still write
  `exhaustedUntil` (2a marks it on scripted frames; closing T-C7 needs D8).
- **The four Claude gaps** in *Switching Claude Code's login, as built*, *Known gaps*: a late
  Keychain write (from 15 s), a writer killed mid-write, a process of the same macOS user reading the
  proxy's caller token from Claude Code's environment and spending the pool, a token split across
  SSE events.
- **M3**: extended mode has no absolute ceiling and no latency test for a healthy pooled stream; a
  logged 60 s ceiling is the fallback if real streams show long runs without a delta (T-M3, 2b).
- **L1**: the provisional regex sentence, until D8.
- **E20 executable parity is recorded, except for the native-no-pool case.** On 2026-11-01 two built binaries
  were compared: the parent of the Phase 2a commit (`579114b1`, v14.4.1) with the test seam backported,
  and 14.10.1. Legacy success, legacy upstream error and API-key-only are identical; the refresh
  rejection diverges as designed (A2/A4). Native-no-pool parity is not compared and rests on component
  tests. See [`../reports/account-pool-built-binary-validation-20261101.md`](../reports/account-pool-built-binary-validation-20261101.md).
- **The process-wide signed-arm record** can be overwritten by a concurrent request on the opposite
  arm; older than this feature and not fixed.
- **A legacy login whose `account_id` came from `user_id`** cannot be duplicate-checked against a new
  `add`; disclosed in step 11.
- **The `needsReauth` self-heal runs on a lease, not on display.** `account status` is read-only and
  shows a re-logged-in account as needing a login until the next `acquire()`. The heal reads the
  primary store only. claudish never refreshes the account in Claude Code's item, so no rotation
  found there needs to heal a mark.
- **`forceRefreshAuth` transports** (Vertex, Antigravity, Grok subscription) keep raw-status and
  bare-401 returns after a failed re-sign: the #148 shape, older than this branch, left unchanged.

Closed by 2a: M4 (the probe reads the registry), L2 (`RetryBudgetSpentError` stays absent), the
pool's missing pre-persist re-read for a concurrent login, and the Codex transport's `refreshAuth()`
and `legacyAuth` (deleted, F11).
