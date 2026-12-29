> The macOS Keychain credential backend: the latency measurement that dictated its shape, the two
> `security` behaviours that are traps, and why it resolves above 1Password but below env.
>
> Indexed in [`README.md`](./README.md). Sibling: [`onepassword.md`](./onepassword.md).

# macOS Keychain backend (v7.65.0+)

A local, encrypted-at-rest store for provider API keys, sitting between `config.json` and
1Password in the credential authority's resolution chain. Engine in
`providers/keychain.ts`; the lazy source behind the authority in
`auth/credentials/keychain-source.ts`; CLI in `keychain-command.ts`.

```
1. process.env[ENV_VAR]
2. process.env[alias]
3. config.json apiKeys
4. ► macOS Keychain
5. 1Password (lazy SDK)
```

**Above 1Password** because it is local, costs one subprocess, and once its ACL is established it
never prompts — where a 1Password resolve is a desktop-app handshake that can be denied, and whose
denials trip a 15-second machine-wide suppression (`onepassword.md`). Cheap and quiet goes first.

**Below env and config** because a user who exports a key, or types one into the config, means it.
Inverting that would let a stale vault entry silently outrank a deliberate override.

## Storage layout

```
service = "claudish"
account = the env var name              e.g. GEMINI_API_KEY
label   = "claudish: GEMINI_API_KEY"       (findable in Keychain Access.app)
value   = the secret — UTF-8, no control characters
```

One item per variable, not one JSON blob. The blob would collapse N spawns into one, but
`dump-keychain` already collapses the only operation that needed N, so it buys nothing and costs
per-item visibility, deletability and ACLs.

## The measurement that dictated the architecture

Measured on darwin 25.6.0, 441-item login keychain
(full transcripts: [`../reports/keychain-security-cli-measurements.md`](../reports/keychain-security-cli-measurements.md)):

| Operation | Cost | Prompts? |
|---|---|---|
| `find-generic-password -s claudish -a VAR -w` | **17.4 ms** per variable | no (after the ACL is set) |
| `dump-keychain` (no `-d`) | **28 ms** for the ENTIRE item list | no |

That gap is the whole design. A per-variable read cannot sit on a synchronous path: 25 providers
would cost ~435 ms against a provider-registration pass measured at ~1.5–2 ms
(`local-api-key.ts`). Enumeration can, because it answers for every provider at once.

So **presence** comes from enumeration and **values** come from targeted reads:

- `keychainHasVar()` / `keychainHasAnyOf()` — one `dump-keychain`, memoized. Used by the
  predefined-endpoint registration gate, which cannot await.
- `readKeychainSecret()` — one targeted read, only for a name enumeration already confirmed is
  present. A provider with nothing stored costs no per-variable spawn at all.

`dump-keychain` is prompt-free because without `-d` it reads item ATTRIBUTES and never item DATA;
the per-item access dialog is triggered by reading data. This is also why enumeration cannot
return values, and why the two paths stay separate.

Both memos use a **3-second TTL**, not process lifetime: the user can edit the keychain in
Keychain Access.app and another claudish process can write it while this one runs. The goal is
collapsing a burst inside one operation, not caching across a session — the same reasoning, and
the same TTL, as `antigravity-token.ts`'s shared-token memo.

### Read-at-use keys: presence for readiness, the value only when a request signs

A provider declared `vaultKeyReadAtUse` (`ApiKeyDescriptor.readAtUse` in the authority) applies the
split above to readiness itself. `describeReadiness` answers from env and config, then from
`keychainHasAnyOf` (enumeration: `present`, detail `macOS Keychain (read when used)`), then from the
1Password step; it never reads a Keychain value, so a picker open, `--probe --no-probe` or MCP
`preflight` raises no access dialog for it. The value is read by `getRequestAuth` (a request being
signed) and by the authority's `resolveForUse` (a launch, a probe send), and it is kept in the
credential provider: neither vault step writes it into `process.env` or records it as hydrated.

The reason is the environment, not the cost. Every other API-key provider writes a vault key
through into `process.env` so spawned children inherit it, and for a key that Claude Code itself
reads that is the bug: `ANTHROPIC_API_KEY` in `process.env` reaches every child Claude Code claudish
starts and moves a session on the user's Claude login onto metered billing. A read-at-use
provider's key never leaves the process. `anthropic`, the Claude API, is the provider that
declares it. `native-anthropic`, the native pass-through's fallback for a request that arrives
with no credential header, is that same provider instance registered under a second name
(`buildDefault`, `authority.ts`), so its key is read at use as well, a replacement saved in the
Providers tab signs it too, and `ANTHROPIC_AUTH_TOKEN`, Claude Code's login bearer, is never sent
as `x-api-key` and never makes it ready.

The resolving step is recorded as the key's origin (`describeOrigin`: the source and a masked
value, never the key), so `--probe` provenance names `macOS Keychain` or `1Password` for a key no
environment layer shows, and `macOS Keychain (not read yet)` for one enumeration found and nothing
has read.

Where the value is read for `anthropic`: the Claude API launch (`anthropic@<id>` at top level)
calls `resolveForUse("anthropic", {allowOpPrompt})` once before spawn, with a 1Password prompt
allowed only on an interactive launch, and hands the key to the proxy's signer, never to an
environment; `--probe` reads it when it sends the Claude API row (`probeSendRefusal`, which turns
a read that throws into a dropped row); a proxied `anthropic@` hop, and a native pass-through
request with no credential header (`native-anthropic`), read it through `getRequestAuth`. The picker's Claude API row, `--probe --no-probe` and MCP `preflight` read only
presence, and the picker's hint row names the stores searched (`looked in: env, config, Keychain,
1Password`, `keySourcesSearched`).

Every other provider's readiness still reads its Keychain value, which is the access-dialog path
this section warns about.

## `security` behaviours that are traps

### 1. `-w` returns HEX for values containing control characters

`find-generic-password -w` prints the value as raw text for printable data, but as a hex string
when the data contains control characters — with nothing in the output distinguishing the two. A
printable key that happens to be all hex digits is genuinely ambiguous, so this cannot be resolved
at read time.

It is resolved at **write** time instead: `describeUnstorableValue()` rejects any value containing
a C0 control or DEL, which makes every stored value unambiguous by construction. API keys are
single-line printable tokens, so nothing a user actually has is refused.

### 2. The documented "secure" write mode silently stores an EMPTY value

The man page says to pass `-w` last so `security` prompts for the password. Measured, that path
demands the value TWICE, fails the confirmation on a single piped line, prints
`passwords don't match` — and **exits 0 having created an item with an empty password**. A write
that reports success while storing nothing is worse than no write path at all.

Writes therefore go through **`security -i`**, which reads the command from stdin. Measured exit
codes prove failures actually surface there: 0 on success, 45 on a duplicate without `-U`, 1 on an
unknown subcommand.

### 3. `execFileSync(..., {input})` HANGS inside any TUI

Node's synchronous `execFileSync` with an `input` option blocks forever when the
parent process's stdin is in **raw mode** or has an active **`data` listener** — which is
precisely what an OpenTUI app does. Measured inside the config TUI: the call sat for the full
timeout and returned `status: null, signal: "SIGTERM", code: "ETIMEDOUT"` with EMPTY stderr,
freezing the entire interface for ten seconds first. The identical code succeeds from a plain
CLI process, so **this is invisible to unit tests and to CLI testing alike** — only driving the
real TUI surfaces it.

`Bun.spawnSync` with a `Uint8Array` stdin has no such interaction: verified under raw mode with a
data listener attached, exit 0 in ~30 ms, value round-tripped. Both `syncRun` and `asyncRun` use
Bun's native spawn. `bin/claudish.cjs` refuses to run under Node at all, so the `Bun` global is
guaranteed.

A related trap this exposed: `exitCode` is `null` for a signal-killed process, and an early
version collapsed that to `1`, reporting a ten-second timeout as "security exited 1". A fabricated
exit code sends the next investigation in the wrong direction — `normalizeResult` now reports
`-1` and names the signal instead.

### 4. `execFileSync` INHERITS stderr unless `stdio` is named

Node documents `execFileSync`'s `stdio` default as `'pipe'`, then carves out one exception:
stderr goes to the **parent's** stderr unless `stdio` is given explicitly. So
`execFileSync("security", args, { encoding: "utf8" })` — no `stdio` — writes the child's
complaints straight into claudish's terminal.

That matters here because the most common keychain operation is a **miss**, and a miss is not an
error: exit 44 means "the user has not stored this", which every caller already handles by
returning `null`. `security` still announces it:

```
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
```

A surrounding `try`/`catch` does **not** suppress that line. The catch owns the *exception*; the
child already owned the *file descriptor*, and the write happened in another process before
`execFileSync` ever threw.

Shipped in `auth/antigravity-token.ts`'s `defaultReadStore` up to v9.0.7. The config TUI rebuilds
its provider list on every render and each rebuild calls `hasSharedAntigravityToken()`, so the
two memos only collapse a burst — one spawn, and one leaked line, still got through every
`HAS_TOKEN_TTL_MS` (5 s) for as long as the view was open. claudish shares a terminal with the
Claude Code TUI, so the result was a display corrupted every five seconds for any user not signed
in to Antigravity. `providers/keychain.ts` was never affected: `syncRun` and `asyncRun` both pipe
stderr deliberately.

The fix names `stdio`, and **stdout must stay piped** — it carries the secret. The write and
delete siblings in the same file can use `["ignore","ignore","ignore"]` only because they read
nothing but an exit code; copying that shape onto a read silently returns `null` for every user.

Reproducing a miss needs no real keychain and no logout: `antigravity-token.ts` resolves bare
`"security"` through `PATH` while `providers/keychain.ts` uses the absolute `/usr/bin/security`,
so a `PATH` shim that exits 44 intercepts exactly the one call. Measured that way against the real
`hasSharedAntigravityToken()`: **2 leaked lines before the fix, 0 after.**

### 5. `-T` on an EXISTING item prompts for the login keychain password

`add-generic-password -U -T <app>` on an existing item asks macOS to change its access list and
prompts for the login keychain password (seen live 2026-12-01; followed by repeated "wants to use
the login keychain" prompts until reboot). Update without `-T`.

`writeKeychainItem` therefore asks first, from attributes only: `find-generic-password -s <svc>
-a <acct>` with neither `-w` nor `-g`, so no item data is read and no dialog opens. Exit 0: the item
exists, and the write is `add-generic-password … -U` without `-T`. Exit 44: it is absent, and the
write creates it with `-T /usr/bin/security`, as before. Any other exit throws, and nothing is
written. The stdin size cap is measured on the creation line, the longer of the two, before either
`security` call. The other `add-generic-password` writers never pass `-T`: the Antigravity token
(`antigravity-token.ts`) and Claude Code's login item (`claude-code-credentials.ts`).

### Other measured constants

| Condition | exit |
|---|---|
| lookup miss, and delete of an absent item | **44** — the "genuinely absent" signal, distinguished from a real failure |
| `add-generic-password` without `-U` on an existing item | **45** (`-25299`) — always pass `-U` |

`-w` output carries exactly one appended `\n`. The engine strips ONE trailing newline rather than
calling `.trim()`: trim would also eat whitespace genuinely part of a secret, turning a working
key into a 401 nobody can explain.

## Why the `security` CLI and not a native binding

A keychain item's ACL is bound to the code signature of the accessing binary. `/usr/bin/security`
is Apple-signed with a stable path, so a value written through it reads back through it silently.
A native binding inside a `bun`-compiled executable presents a different identity that changes
with every rebuild and every `bun` upgrade — surfacing as a fresh "claudish wants to access your
keychain" dialog each time. The subprocess is the less elegant option and the only quiet one.
A NEW item is written with `-T /usr/bin/security` to pin that ACL explicitly; an existing item is
updated without `-T` (trap 5).

## Secrets never touch argv

`security add-generic-password -w <secret>` places the secret in the process's argv, where any
other user on the machine can read it from `ps` for the duration of the call. Every write here
sends its command over stdin via `security -i`, with the value carried as `-X <hex>` so no
shell-style quoting of the secret is required.

The stdin line still needs quoting for the OTHER arguments — `security -i` tokenizes like a shell,
and an unquoted label (`claudish: GEMINI_API_KEY`) split on its space and made every write fail
with a usage dump. `quoteForStdin()` quotes every argument uniformly rather than only where a
space is expected today.

**Measured — `security -i` echoes stdin text when a line is split, and nowhere else.** `security -i`
reads 4095 bytes per chunk. The first chunk RUNS as a command (a write line that long loses its
trailing keychain argument and so targets the default keychain), the remainder runs as a second
command, and `security` answers it on stderr with `security: unknown command "<remainder>"` and
`<remainder>: returned 1`. The exit code and stderr belong to the LAST command, so the first chunk's
success is invisible. Every other failure probed (duplicate write 45, malformed hex, unknown option,
extra positional) prints fixed text or usage and never an argument. A fragment of the `-X <hex>` or
`-w` value in that echo is a mid-string slice, so exact-value redaction cannot match it. Three rules
follow:

- **The carrier is plaintext `-w` for printable ASCII (0x20 to 0x7E), still on the stdin line, never
  argv**, so a 2 to 3 KB record fits where hex doubled it past the limit. Any other value keeps
  `-X <hex>`. Non-ASCII text is stored correctly but `find-generic-password -w` reads it back as HEX,
  exactly like a control character, so the write verification rejects it today.
- **`MAX_STDIN_LINE` (4000) caps the whole line, newline included, counted in UTF-8 bytes because
  stdin is written as UTF-8, and `writeKeychainItem` throws before spawning** when the line is
  longer. The message names the byte count and the limit and carries no part of the value. A record above about 3.8 KB of printable ASCII is refused.
- **`securityErrorDetail` is the one place `security` stderr becomes message text**, at every
  splice (write, read, enumerate, dump, delete). It keeps only fixed `security` messages, drops
  `unknown command` and every `<token>: returned <int>` whose token is not a known subcommand, caps
  at 300 characters, and says `security exited <code>` when nothing survives. A kill (code -1) always
  names the signal or timeout, because `token-store.ts` classifies an ambiguous write on those words.
  A spawn-wrapper error (`spawnError`: binary missing, EPERM, ETIMEDOUT, EIO) is passed through
  unchanged, trimmed and capped, because only real `security` stderr can echo stdin.

(An earlier reading of a TRUNCATED stderr ended in a dangling `add`, which looked like a command echo
and was in fact `add-generic-password: returned -25299` cut mid-word. Truncating diagnostic output
during a security review invents findings as easily as it hides them.)

**Known gap, pre-existing and out of scope here:** `auth/antigravity-token.ts:162` writes the
shared agy token with `-w` in argv and has this exposure. Fixing it means touching the shared
agy/claudish token path, which deserves its own change.

## Write verification

`writeKeychainSecret` reads the value back and compares. macOS imposes its own limits on item
data; rather than hard-code a ceiling this cannot verify, the round-trip proves the store holds
what the user was told it holds. ~17 ms extra on an operation that happens once per key.

## The account token store: service `claudish-accounts`

The multi-subscription pool keeps one JSON token record per account under service
`claudish-accounts`, account `<provider>:<id>` (`KeychainTokenStore`, `auth/accounts/token-store.ts`;
rationale in [`accounts.md`](./accounts.md)). A separate service means `hydrateKeychainIntoEnv` can
never copy a refresh token into a child's environment. Writes go through `writeKeychainItem` with
`-U` (overwrite), and `-T /usr/bin/security` (pin the ACL) only when the item is new (trap 5), and
verify themselves by reading back.

**Since MTL-372 this service also receives the migrated legacy Codex login.** On a Keychain platform
with the default config, `~/.claudish/codex-oauth.json` is copied into
`claudish-accounts` / `openai-codex:<id>` under the account's existing id, and the file is deleted
after the config names the item. `claudish login codex` writes a `keychain` account here and no
longer writes the file.

**One write per attempt, and an ambiguous write is never retried in that attempt.** The move makes
at most one `add-generic-password` call. When `security` is killed or times out
(`TokenStoreAmbiguousWriteError`), the move does one uncached read-back: it shows this attempt's
`writeId`, so the write committed; or it does not, and the move defers with the file kept. It does
not write again. A second `security` call against a wedged keychain repeats the 10 s kill, and
killed `security` processes are what restarted `securityd` in the incident under *NEVER verify
against the real login keychain*. On the request path a deferred move also starts a 10-minute
cooldown, so a locked or wedged keychain costs one `security` spawn per process per cooldown, not one
per request.

`-U` matters for the move: an item left by a crashed attempt, under a row that still names the file,
is unpublished. The file is authoritative while the row names it, so the next attempt overwrites the
item, or reuses it when it already holds the same fingerprint and generation.

## Claude Code's login item

On macOS, Claude Code keeps its login in a generic password item: service `Claude Code-credentials` with a
`-<sha256(configDir)[0:8]>` suffix whenever `CLAUDE_CONFIG_DIR` is set, account `$USER`, data a JSON
object whose `claudeAiOauth` key holds the tokens (`accounts.md`, *Claude Code's OAuth facts*). On
Linux the same JSON object is the file `<configDir>/.credentials.json`, called the item here too.
`add claude --from-claude-code` reads it and `switch claude` writes it. Nothing else in claudish
touches it, and only `auth/claude-code-credentials.ts` does, through a **grant**. claudish reads
the item's data, never Claude Code's binary: an item is accepted when `claudeAiOauth` has a
non-empty `accessToken` and `refreshToken` and a numeric `expiresAt` (`missingLoginField`), and
refused otherwise with one line naming the missing field.

**The grant.** `grantClaudeCodeItemAccess(env, mode)` is the only way to obtain a
`ClaudeCodeItemGrant`, and every read, write and lock function takes one; a grant is recognised by
identity (a module-private `WeakMap`), so it cannot be forged by building the object. It is called
only from `accounts-cli/backends/pool-claude.ts`. Mode `read` reads; only mode `write` may start a writer. The grant
picks one of three backends from positive evidence only (`claudeCodeItemBackend`):

| Backend | Chosen when | Reached through | Extra refusals |
|---|---|---|---|
| `keychain-file` | `CLAUDISH_KEYCHAIN_FILE` is defined, even empty | `security` with the file as the trailing argument of every call | the path must be absolute, an existing regular file with one name, inside a `CLAUDE_CONFIG_DIR` that is not the real home's `~/.claude`, not under any `Library/Keychains`, not the login keychain by `(dev, ino)`, the service must be the config directory's own (suffixed) one, and `HOME` must be a scratch directory, not the account database's home: when `security` cannot open the named file it searches the user's search list, which is empty only under a scratch `HOME` (measured below). A scratch `HOME` is not taken as proof: before every `security` call and before the writer's line, `security list-keychains -d user` runs under the grant's environment and any keychain it names refuses (the grant itself is synchronous, so the first check is the one before the first call) |
| `credentials-file` | `CLAUDISH_DISABLE_KEYCHAIN=1` on any platform, or neither variable on Linux | `<configDir>/.credentials.json`, no `security` at all | with `CLAUDISH_DISABLE_KEYCHAIN=1`: `CLAUDE_CONFIG_DIR` must be a scratch directory, not the real home's `~/.claude`. Without it: `HOME` must be the account database's home (`getent passwd` field 6) and no test marker set, as for `login-keychain`; `CLAUDE_CONFIG_DIR` may be unset or name any directory |
| `login-keychain` | neither variable, on macOS | `security` against the default search list | `HOME` must be the account database's home (`/usr/bin/id -P` field 9 on macOS), no test marker set (`NODE_ENV=test`, `CLAUDISH_GUARD_RUN_HOME`, `CLAUDISH_TEST_UPSTREAM`, `CLAUDISH_ACCOUNTS_FAULT`), and no Claude login in `<configDir>/.credentials.json` beside it (below) |

`CLAUDISH_KEYCHAIN_FILE` defined off macOS, even empty, has no backend and refuses: it never falls
through to the login file. With neither variable, a platform other than macOS and Linux has no
backend either.

**The login file on Linux.** The `HOME` and test marker conditions run at the grant, before each read
of the file, before the writer is made and again right before the rename (`loginFileAllowed`), so a
`HOME` link that moves after the grant refuses. Measured on Claude Code 2.1.354 on Ubuntu, with an
invented expired login in a scratch config directory: a refresh makes the same three lock folders
(`claudeCodeLockPaths`) and replaces the login file with a new inode. Not measured on Linux: whether
it waits for a lock another program holds, and whether a running session notices that the file was
replaced. The nightly probe runs on macOS only.

**The file's date tells running sessions to read the item.** Measured on Claude Code 2.1.358 with a
scratch config directory, a throwaway keychain, made-up logins A and B and a local mock API, one
session per row, the item swapped from A to B after the first prompt:

| `.credentials.json` | 2 s after the swap | 40 s | 77 s | after a new date |
|---|---|---|---|---|
| absent | A | B | B | not run |
| MCP logins only, date unchanged | A | A | A | B on the next prompt |
| MCP logins only, new date right after the swap | B | B | B | not run |

So once Claude Code has made that file for an MCP login, a running session no longer adopts a
changed item by itself. `announceItemChange` (`claude-code-credentials.ts`) gives the file a new
date after every item write (a switch, the write that undoes one) and when recovery settles an open
switch. It changes the date only, through a descriptor opened without following a link: it never
creates the file, never writes to it, and a failure is one debug line. Without it a switch reports
success while every running session keeps the old account until that account is exhausted, and
nothing errors.

**The file beside the login keychain.** On macOS, Claude Code also keeps its MCP server logins in
`.credentials.json` (`mcpOAuth`), so the file existing proves nothing about where its own login is.
`claudeFileLogin` (`auth/claude-code-file-login.ts`) is the one rule for what the file holds:
`absent` (`ENOENT` only), `none` (a JSON object without its own `claudeAiOauth` key), `login` (that key,
whatever its value) or `unreadable` (everything else: empty or cut short, not strict UTF-8 JSON, not an
object, a symlink, a directory or a FIFO, a read error, or a file whose device, inode, size, mtime
or ctime changed during the read). The grant allows `absent` and `none`. It refuses `login`, because Claude Code
may be using that file and the Keychain copy would be stale, and `unreadable`, because nothing is
proven. No refusal quotes the file. The launch check (`auth/claude-code-login.ts`) calls the same
function: `none` leaves the answer to the Keychain and the key stores, and `login` and `unreadable`
count as a login.

Every backend also refuses a control character in `HOME`, `CLAUDE_CONFIG_DIR`,
`CLAUDISH_KEYCHAIN_FILE`, `$USER` or any binding field, and a binding that is not one certain item
(`claudeCodeItemBinding` null). `recheckTarget` runs again before **every** `security` call: the
arguments must be exactly a read of the binding's own item (its value with `-w`, or its attributes
without), and the backend's conditions are run
again. On the keychain-file backend that is every keychain-file condition above, on the file as it
is at that call (`keychainFileTarget`): a new inode is allowed, and a symlink, a second name
(`nlink` > 1) or the login keychain by `(dev, ino)` is refused. No grant-time `(dev, ino)` of the
file is kept, because `security` replaces the file on every write. `recheckWriteTarget` does the
same before the writer starts and again right before the line is sent.

Measured on 2026-11-30 with the real `security` and a scratch keychain file under a scratch `HOME`:
the `security -i` write exited 0 and replaced the file (inode 729119627 → 729119630), so a check
pinned to the grant's inode refused the read-back that followed. In the same scratch `HOME`,
`security create-keychain` left the user search list empty.

**Reads.** `find-generic-password -a <acct> -w -s <svc> [<file>]`. `security -w` prints a value with
non-ASCII bytes as hex with nothing saying so, so output that does not start with `{` and is all
hex is decoded as strict UTF-8 (a decoding error refuses). A read is never killed, because
`security` may be showing the access dialog; a caller stops waiting instead
(`ITEM_READ_TIMEOUT_MS` 60 s outside the locks, 1 s under them).

**The write: one line, `-U` on an existing item only.** `startItemWriter` starts `security -i` and
gives it nothing until the caller has recorded the writer's pid and start time in the journal. The
line is `add-generic-password -U -a <acct> -s <svc> -w|-X <json> [<file>]`, every argument quoted
for `security -i`, on stdin up to the line limit (below). It carries no `-T`, `-l`, `-D` or `-j`: `-U` over the
item that exists keeps Claude Code's ACL and attributes (D4: the ACL is byte-identical after `-U`).
`-U` updates the item it finds and creates one when it finds none (Apple's `keychain_add.c` tries
the update, then the create), so a write cannot by itself refuse a missing item. The item's
creation date tells the two apart: under the locks the switch reads the item's attributes
(`find-generic-password -a <acct> -s <svc> [<file>]`, no `-w`, so no value and no dialog) and
records the `"cdat"<timedate>` line in the journal (`itemCreated`); the read-back and recovery read
it again. An update keeps it (D4: the `dump-keychain` attribute dump was byte-identical across a
`-U`; the attribute output carries `cdat`, as the Muse capture of 2026-10-16 shows). A different
date, or none, is exit 3 with no owner commit, and recovery answers `other-item-state`, which
`import` settles. `recheckTarget` allows exactly these two reads. A read-back that names another
login is written back: the switch starts a second writer with the item text it read under the
locks, still inside the locks and the 7.0 s hold, and requires the item to read back as that text
(`accounts.md`, *The rollback*). On the credentials-file backend
`send()` refuses when the file is gone.
**Above the line limit: argv, as Claude Code does.** A line longer than `ITEM_LINE_LIMIT`
(`MAX_STDIN_LINE`, 4000 bytes, under `security -i`'s 4095-byte chunk) is written as
`/usr/bin/security add-generic-password -U -a <acct> -s <svc> -X <hex> [<file>]` in argv, the
command Claude Code 2.1.333 runs above its own 4032-byte stdin limit (static: it logs "the
credentials exceed the security -i stdin limit; using argv"). Claude Code's item carries every MCP
server's OAuth login (`mcpOAuth`), so a real item is far over the limit (55,908 bytes as a line,
measured on the owner's Mac), and a stdin-only switch refused every time. One line goes to the
debug log first (never the terminal), naming no value: "Claude Code's login item exceeds the
security -i line limit; writing it as an argument, as Claude Code does". The same grant checks apply (target, service, keychain-file
argument, the empty search list, `recheckWriteTarget` right before the spawn). The journal's writer
is this process, named before anything is started; `security` is started only by `send()`,
detached, with its streams ignored, and never killed, so the value is in the process table only
while `security` runs. The fake (`FakeClaudeCodeItem.startArgvWriter`) accepts exactly that argv
and refuses any other. A write that took fewer bytes than the line leaves
stdin open, because a partial line followed by end of input may still run. The writer is never
killed: `writerRunning` asks whether a journal's writer may still write (pid alive and `ps -o
lstart=` under `LC_ALL=C`, `TZ=UTC` equal to the recorded start; a failing `ps` while the pid
exists counts as running). On the credentials-file backend the writer is claudish itself: a
temporary file renamed over `.credentials.json`, mode 0600.

**Scratch and smoke scripts.** A script that exercises the accounts code installs a
`setKeychainTestDeps` that throws on any spawn **before** it imports or builds anything else, and
sets `CLAUDISH_DISABLE_KEYCHAIN=1`, `CLAUDISH_ACCOUNT_STORE=file`, a scratch `HOME`,
`CLAUDISH_ACCOUNTS_DIR` and `CLAUDE_CONFIG_DIR`, and `CLAUDISH_TEST_UPSTREAM` pointing at a loopback
listener. The reason is in the code's shape: the grant guards only Claude Code's item, and
claudish's own token store (`KeychainTokenStore`) is chosen from the environment. A smoke run
that built that store from a keychain-file environment with no `CLAUDISH_DISABLE_KEYCHAIN` reached
the real `/usr/bin/security` (service `claudish-accounts`, fake tokens, scratch `HOME`), and its
cleanup made one more call. `FakeClaudeCodeItem` now sets `CLAUDISH_DISABLE_KEYCHAIN=1` on the
keychain-file and credentials-file backends for that reason.

## The laziness gate, and why no name index

`config.json` gains ONE field:

```jsonc
"keychain": { "enabled": true }
```

`hasKeychainSource()` is a sync sniff — platform plus that boolean, mirroring `hasOpSources()`. A
user who never opts in pays **zero** keychain I/O. It is set automatically on the first successful
write, and only after one: enabling first would leave the backend on after a failed write,
pointing at a store with nothing in it.

The flag records that the backend is IN USE. It deliberately does **not** mirror the stored
variable names. An index was the first design and enumeration being cheap killed it — a mirrored
list is a second thing that can be wrong, which is the exact "two answers to one question" pattern
`auth/credentials/source.ts` exists to eliminate.

**`keychain` MUST be in `profile-config.ts` `loadConfig`'s allowlist.** A field missing from that
list survives on disk until the first global save and is then silently dropped — the trap
`onepasswordEnvironments` hit, which here would quietly disable the backend.

## Why there is no new `CredentialSource` member

The strings in `CredentialSource` are a **wire contract** consumed by the external
claude-desktop-profiles app through `claudish providers --json` (`source.ts`). Adding a member
would need a coordinated change on that side.

A keychain key therefore follows the path 1Password already uses: the authority **write-throughs**
the resolved value into `process.env`, after which the existing sync rules classify it as `"env"`
— which by then is literally true. Spawned children inherit it and re-resolve nothing.

Origin is tracked separately, for display only, by `isKeychainHydratedVar()` (run-scoped, names
only, never values) — the exact counterpart of `isOpHydratedVar()`. `api-key-provenance.ts`
consults it BEFORE the 1Password branch, because the keychain resolves first, so a variable both
stores could supply was supplied by this one.

## `failed` vs `absent` — the distinction that must never collapse

"I could not ask" and "there is nothing there" are different answers, and every layer here keeps
them apart:

- `enumerateKeychainVars()` → `{names, failed, error?}`
- `lookupKeychainVar()` → `{present, failed}`
- `resolveKeychainKeyForEnvVars()` → `{value?, failed}`

- **absent** — no item for this variable. A stable answer; the authority may cache the miss.
- **failed** — the keychain could not be asked (locked, declined ACL, missing binary). Transient,
  so the authority leaves the result UNCACHED and retries on the next call.

An early version returned a bare `string[]` from enumeration and turned any non-zero
`dump-keychain` into `[]`. Code review found the consequences compound all the way down: a locked
store reads as "nothing stored" → the source reports clean absence → the authority caches the miss
for the process lifetime → predefined endpoints silently vanish → `status` cheerfully reports zero
keys. Worst of all, **`keychain import` built its overwrite plan from that false-empty set**, so
every existing key would be marked `new`, the overwrite warning would never print, and `-U` would
replace them all on a confirmation the user gave for something else. `import` now REFUSES to run
when enumeration fails, and `status` / `list` say "could not read the keychain" and exit non-zero
rather than printing a reassuring `0`.

The op source draws the same line for denied handshakes, for the same reason.

## Config TUI (Providers tab)

- **Startup hydration.** `hydrateKeychainIntoEnv()` runs once at mount, in PARALLEL (ten keys cost
  roughly one read's wall clock, not ten). Needed because `describeSourceSync` — which decides the
  readiness dot, the "configured first" sort and the not-configured divider — cannot await, so a
  keychain-only provider would render as unconfigured despite working at request time.
- **Hydration skips read-at-use keys.** `hydrateKeychainIntoEnv`, the 1Password add path
  (`runOpAdd`) and the Providers-tab key save never write the key variable of a
  `vaultKeyReadAtUse` provider (`readAtUseKeyEnvVars()`, today `ANTHROPIC_API_KEY`) into
  `process.env`: there it would reach every child the TUI starts. The tab sees such a key by
  presence (`readAtUseVaultSource`, `tui/providers.ts`): the vault the authority last resolved it
  from (`describeOrigin`, which is how a 1Password Environment or set the config cannot name
  shows up), else a Keychain item (`keychainHasAnyOf`), else a single op:// reference
  (`configHasOpReferenceFor`). The mount-time `isAvailable` pass asks for it with
  `allowOpPrompt: false`. The detail pane's `From:` names that vault `(used)` and its `Key:` the
  masked value once resolved; a placeholder in the environment or `config.json` counts as no key
  (`realValueFor`).
- **A saved key signs at once.** A key typed in the tab goes to the authority as a replacement
  (`credentials.replaceKey`): the provider signs with it ahead of every other store until its next
  invalidation, without any `process.env` write. A store that still outranks it in a new launch
  (a shell export this process did not hydrate, or a `config.json` entry for a Keychain save,
  `sourcesOutranking`) is named in the status line.
- **Hydration filters on `resolveLocalApiKey`, NOT on `process.env`.** This is subtle and was a
  real bug. `config.json` outranks the keychain but does not live in `process.env`, so skipping
  only variables "absent from env" pushed the keychain value into env — where step 1 of the chain
  finds it FIRST and the config key that should have won is never consulted. The TUI would then
  sign with a different credential than the same machine uses outside the TUI. Filtering through
  the authority's own steps 1-3 keeps the two identical. The post-await re-check uses the same
  predicate, for the same reason.
- **The open input pins its provider by IDENTITY, not row index** (`inputTargetRef`). Selection is
  a numeric index into a list that RE-SORTS on readiness change, and hydration flips several
  providers to ready a few hundred milliseconds after mount. A user typing immediately could have
  the rows move under an open input, and reading `selectedProvider` at submit time would store the
  secret they typed for provider A into provider B's variable — after which a probe sends that
  credential to B's endpoint. Found in review; there is no cheaper fix than pinning the identity.
- **A TUI write records `recordKeychainHydratedVar`.** Without it `x` cannot tell that the env
  value came from the keychain, so a just-stored-then-deleted secret stays live in `process.env`,
  inherited by children and still authenticating, until the process exits. (Overwriting a
  shell-exported value on write is deliberate and not the same bug: the user typed a replacement,
  and only this process is affected.)
- **`x` deletes ALIASES too**, and a delete FAILURE outranks both the success and empty-state
  messages. Deleting only the primary name left an alias item still authenticating the provider —
  a delete that visibly does nothing — and an unconditional final `setStatusMsg` used to overwrite
  a denied-ACL error with "No stored config to remove", reporting a live credential as absent.
- **`s` writes to the keychain by default on macOS**, falling back to `config.json` elsewhere or
  when the write fails (the failure reason is surfaced, and the key the user just typed is not
  lost). The input box title names the destination — a silent change of store for secrets is not
  something to spring on a user.
- **`x` deletes from BOTH stores** and clears the `process.env` write-through mirror, but only
  when the value CAME from a vault — a genuine shell export is the user's own environment and not
  ours to unset. Deleting only `config.json` would leave the keychain copy resolving happily and
  the provider green after the user asked for it to be gone.
- Both paths call `credentials.invalidate(catalogName)`. The authority memoizes each provider's
  resolved key, so without it a deleted key keeps being served and a new one is not seen until
  relaunch.
- `keychainVars` is held in React STATE, refreshed at mount and after mutations — never read per
  render, since `listKeychainVars()` spawns a subprocess behind a 3-second memo and a render-path
  call would fork one every few seconds for the life of the TUI.

## Config TUI (1Password tab) — copying INTO the keychain

`c` copies the selected entry, `C` copies every entry — the in-TUI equivalent of
`claudish keychain import --from 1password`. A ref becomes one item; a set or an Environment
becomes one item per variable. `copyOpToKeychain` resolves through the same calls as
`testOpEntry`, `withSdkRetry` included, so a copy cannot interleave with a test or an add and
corrupt the WASM bridge (the `-4` IPC fix).

**`key.raw === "C"` is tested BEFORE `key.name === "c"`.** `key.name` is `"c"` for both cases, so
checking the lowercase branch first makes the uppercase binding permanently unreachable.

**Resolve everything, then write.** A partial resolve that had already written half the keys would
leave the keychain in a state neither the user nor the status line could describe. One unstorable
value or a denied ACL is collected and reported by NAME, never aborting the batch — and never
carrying `security`'s stderr into a status line, which is not a safe place to put text derived
from a failed secret operation.

**It overwrites with no confirmation, deliberately.** 1Password still holds every value, so a
replaced item is a REFRESH, not a loss — and this tab's `x` already removes an entry with no
prompt, so gating a non-destructive refresh would be the inconsistent choice. The user gets an
exact `N new · M replaced · K skipped` report instead of a dialog.

## CLI

```
claudish keychain status|list|import|set|rm|enable|disable
```

`import` is the migration path: it copies from environment variables and/or the configured
1Password sources. Environment is gathered first and 1Password fills only the gaps, matching
runtime precedence — if a variable is live in the shell, that is the value claudish uses today,
and copying a different one out of a vault would silently change which credential signs requests.

The plan names every variable, marks each `new` / `overwrite` / `unchanged`, and requires explicit
confirmation, because an overwritten keychain value is not recoverable. `unchanged` exists so an
idempotent re-run does not invite the user to approve a destructive-sounding action that destroys
nothing. `--dry-run` prints the plan and stops.

No command prints a secret; `list` and the plan show a `••••1234` identification tail only — the
same affordance the 1Password tab uses. `set` reads from a hidden prompt or piped stdin, and there
is deliberately **no `--value` flag**: it would put the secret in argv and in shell history.

## NEVER verify against the real login keychain — `CLAUDISH_KEYCHAIN_FILE`

**This one was learned the hard way and cost the developer's whole desktop session.**

While developing this module, end-to-end verification ran against the real login keychain. The
`execFileSync` hang above meant several `security` processes were **killed by SIGTERM mid-
transaction**, and macOS responded by restarting `securityd`. A `securityd` restart drops the
authenticated keychain session of EVERY running application, so the entire machine began
demanding re-authorization, app by app, item by item.

Nothing was lost and no ACL was altered — the default keychain, the search list, item data and
non-claudish ACLs were all verified intact afterwards, and a data read on an unrelated item
succeeded without a prompt. The cost was purely disruption, and it was entirely avoidable.

The lesson is not "be careful". It is that a safe target must EXIST:

```bash
security create-keychain -p <pw> /tmp/test.keychain-db   # NOT added to the search list
security unlock-keychain -p <pw> /tmp/test.keychain-db
security set-keychain-settings /tmp/test.keychain-db     # no auto-lock → no prompts
export CLAUDISH_KEYCHAIN_FILE=/tmp/test.keychain-db
```

`keychainFileArgs()` appends that path to every `security` invocation — `security` takes an
optional trailing keychain argument on every subcommand, and it must come LAST. `create-keychain`
does not touch the search list, so the login keychain and every other application are unaffected.
The worked example — assert the redirection is live BEFORE the first write, and assert zero
`claudish` items in the login keychain after — is recorded in
[`../reports/keychain-security-cli-measurements.md`](../reports/keychain-security-cli-measurements.md) §7,
along with the incident that motivated it.

**A keychain path that does not exist is NOT an isolated target — it is the login keychain.**
Measured 2026-10-26: `security -i` running `add-generic-password … "<missing file>"` exits 0 and
stores the item in the DEFAULT keychain. Nothing fails and nothing is printed. So a typo in
`CLAUDISH_KEYCHAIN_FILE`, or a throwaway file that was deleted or never created, sends the write to
the real keychain, and a guard that only checks that the command line ENDS with the throwaway path
passes anyway. The same loss happens when a stdin line is cut at 4095 bytes (see "`security -i` echoes
stdin text" above): the trailing path is the first thing to go. Create and unlock the file BEFORE the
first call, confirm it exists, and never use a missing path to provoke a failure. Inject the failure
through the runner seam (`setKeychainTestDeps`) instead; a locked keychain file is no substitute,
because it raises a password dialog.

Live verification is still worth doing — it is the only thing that caught the raw-mode hang — but
it goes here, never at the default keychain.

### `security` finds keychains through `$HOME`, and a throwaway keychain is not free either

Measured 2026-11-02 (MTL-260, V2e), read-only, with `/usr/bin/security` on this Mac:

| `HOME` | `default-keychain -d user` | `list-keychains -d user` |
|---|---|---|
| real | `…/login.keychain-db`, exit 0 | the login keychain |
| a temp dir | `A default keychain could not be found.`, exit 1 | empty |
| a temp dir with symlinks `Library/Keychains` and `Library/Preferences/com.apple.security.plist` to the real ones | `…/login.keychain-db`, exit 0 | the login keychain |

So a claudish started with a temporary `HOME` (every bench does this to hide the real `~/.claudish`)
sees NO keychain. Five V2e runs failed on that and were misdiagnosed as ACL or partition problems.

The throwaway-keychain recipe above also cost a desktop session on 2026-11-02. The V2e guard observed
the new file in the user search list and restored the list around each run; the search list is one
per-user setting shared by every running program, and during those runs other programs (`gh`, Claude
Code) raised stacked "wants to use the login keychain" dialogs until the Mac had to be rebooted. The
cause chain is inferred, not proven, but the design is retired: V2e now uses the login keychain
through the product's own `writeKeychainItem` on a fake item (`openai-codex:aaaaaaaaaaaa`), allows only
`find-generic-password` and `delete-generic-password`, and stops after the first call that waits 15 s.
Under the real `HOME`, the product's write, two reads and a delete took 11-79 ms with no dialog.

## `CLAUDISH_DISABLE_KEYCHAIN=1` — the escape hatch tests need

`hasKeychainSource()` returns false when this is set, mirroring `CLAUDISH_DISABLE_OP` for
1Password, and `scripts/guard-real-config.ts` (behind `bun run test:safe`) sets BOTH for the whole
suite.

It exists because the backend shipped without one and a test run reached the developer's real
login keychain. `isKeychainEnabled()` reads `~/.claudish/config.json` whenever no `--config`
override is active, so a `keychain.enabled` on the machine was enough to make an unrelated suite
spawn `security dump-keychain` — and a config flag written by one of this feature's own write paths
put it there.

`mock.module` cannot substitute: Bun's registry is process-global and a stub bleeds into sibling
files that test the real module. A flag the PRODUCTION code honours is the only stub that cannot
leak — the same reasoning that produced `CLAUDISH_DISABLE_OP`.

The guard PREVENTS keychain access rather than repairing it, unlike the config file which it
snapshots and restores. A keychain mutation has no equivalent undo.

`keychain-source.test.ts` deletes the flag in `beforeAll` and restores it in `afterAll` (the
`op-source.test.ts` pattern), because it IS the suite that tests this code and is hermetic through
the deps seam plus a temp config. One test pins the hatch itself and asserts **zero** `run`
invocations — that assertion, not the boolean, is what protects the machine.

## Tests

Fully hermetic through the `setKeychainTestDeps()` seam (`platform` / `run` / `runAsync`); no test
touches a real keychain. Fixtures are the real captured `security` transcripts recorded in the
session directory above — exit codes, stderr strings, and a genuine `dump-keychain` block —
not hand-authored approximations.

`mock.module()` is NOT used: Bun's module registry leaks across files in one run and has broken
sibling e2e tests in this repo before.

**The fake `security` for the legacy move** (`auth/accounts/fake-security.test-helper.ts`) is a
`KeychainDeps` implementation installed through `setKeychainTestDeps`. It is file-backed (one JSON
file in the test's temp `HOME`), so two child processes that move at once share one fake keychain.
It accepts exactly three operations and throws on anything else, so a real `security` call cannot
pass unnoticed:

- `-i` with one `add-generic-password` line: it requires `-U`, exactly one of `-w` or `-X`, and
  `-T /usr/bin/security` on a creation and no `-T` on an update of an existing item;
- `find-generic-password -s -a` without `-w`: the existence check a write makes first, exit 0 or 44
  (the `presenceExit` fault fails it);
- `find-generic-password -s -a -w`: the value plus `\n`, or exit 44;
- `delete-generic-password`.

Only service `claudish-accounts` and account `openai-codex:<12 chars>` are accepted, and a payload in
argv fails the test. The call log records commands and flags, never a value. Fault knobs: `writeExit`,
`writeKilled` (`before` or `after` the commit, exit -1 with `killed by SIGTERM`), `readExit` (exit 1,
`User interaction is not allowed`) and `truncateStored` (round-trip mismatch). Each scenario runs in a
child process (`legacy-move-harness.test-helper.ts`) with a temp `HOME`, which sees no keychain at all,
and boots with `CLAUDISH_DISABLE_KEYCHAIN=1`. The child deletes the flag only after the fake is
installed. The parent never imports a product module.

## Known gap, deliberately not fixed here

`ApiKeyCredentialProvider.invalidate()` clears `cachedKey` and the `resolving` reference, but an
already-running resolution can still complete afterwards and write BOTH `process.env` and
`cachedKey` — and its `finally` can clear a NEWER in-flight promise. So a probe awaiting 1Password
can land after the user stores a fresh keychain key and overwrite the newly selected credential.

This is pre-existing in the authority's memoization, not introduced by the keychain backend; what
the backend added is a TUI path that calls `invalidate()` often enough to make it reachable. The
fix is a generation counter inside `resolveKey`, which changes credential resolution for EVERY
provider and every 1Password user, so it belongs to its own change with its own tests rather than
riding along here.
