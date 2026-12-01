# Claude Code 2.1.332: facts recheck and D2 repeated (2026-12-01)

The Claude account pool and `claudish account use claude` rest on facts read from Claude Code's
binary and on how it treats its lock directories. Phase V measured them on 2.1.312 (2026-10-29,
[`claude-oauth-facts-2026-10-29.md`](./claude-oauth-facts-2026-10-29.md)). This note records the
re-check on 2.1.332, the version the built code is pinned to (`CLAUDE_CODE_LOCK_FACTS` in
`packages/cli/src/auth/claude-code-facts.ts`). Design: [`../architecture/accounts.md`](../architecture/accounts.md).

## Static facts

Read from the installed binaries with `scripts/recheck-claude-facts.ts` and the facts check
(`claude-code-facts-check.ts`). No secret was read.

| Fact | 2.1.332 value |
|---|---|
| Client id | `9d1c250a-e61b-44d9-88ed-5944d1962f5e` |
| Authorize URL | `https://claude.com/cai/oauth/authorize` |
| Token URL | `https://platform.claude.com/v1/oauth/token` |
| Manual redirect | `https://platform.claude.com/oauth/code/callback` |
| Profile URL | `https://api.anthropic.com/api/oauth/profile` (needs `user:profile`) |
| Subscription types | `claude_max` → max, `claude_pro` → pro, `claude_enterprise` → enterprise, `claude_team` → team |
| Login refresh lifetime | 2592000000 ms (30 days) |
| `claudeAiOauth` fields | 12: `accessToken`, `refreshToken`, `expiresAt`, `refreshTokenExpiresAt`, `scopes`, `subscriptionType`, `subscriptionTypeSource` (optional), `subscriptionTypeVerifiedAt` (optional), `rateLimitTier`, `clientId` (optional), `accountUuid` (optional), `organizationUuid` (optional) |
| Account-bound item keys | 11: `organizationUuid`, `trustedDeviceToken`, `trustedDeviceEnrolledAfterRefusalAtMs`, `enterpriseGateway`, `designOauth`, `chatHistoryOauth`, `cloudSessionsOauth`, `cloudSessionsSignInEnded`, `hybridOauth`, `hybridGatewayAuth`, `hybridGatewayIdp` |

### Scope lists

| List | Scopes |
|---|---|
| Login (`CLAUDE_SUBSCRIPTION_SCOPES`) | `org:create_api_key`, `user:profile`, `user:inference`, `user:sessions:claude_code`, `user:mcp_servers`, `user:file_upload`, `user:plugins`, `user:privacy_consents:write` |
| Refresh (`CLAUDE_REFRESH_SCOPES`) | `user:profile`, `user:inference`, `user:sessions:claude_code`, `user:mcp_servers`, `user:file_upload`, `user:plugins` |
| Refresh, when granted (`CLAUDE_REFRESH_SCOPES_IF_GRANTED`) | `user:projects:read`, `user:projects:write`, `user:privacy_consents:write` |

2.1.312's list (`user:inference`, `user:profile`, `user:sessions:claude_code`, `user:mcp_servers`,
`user:file_upload`, `user:office`) is replaced.

### Lock and write windows

`CLAUDE_CODE_LOCK_FACTS`: `liveVersion` 2.1.332, `hashedVersion` 2.1.332. Window hash prefixes:
`80dd7eb9` (refresh lock options), `6128432d` (refresh lock taker), `6cbef269` (write lock),
`10f44f19` (write lock caller), `38a94500` (write lines). Counts: `add-generic-password` 8,
`.storage-write` 2.

Later the same day the window text gained the code of every helper a window calls
(`accounts.md`, "A window's hash includes the code of every helper it calls"), so the digests
were read again from 2.1.332: `28651da9`, `bf3982f3`, `2cbebe4a`, `85142557`, `d974e8d4`, in
the order above. 2.1.331 and 2.1.333 read the same five. The hashes below are the earlier,
helper-blind ones.

Later again the helpers were followed transitively: each helper's own callees are resolved and
hashed in turn, to any depth up to 24, with a cycle guard (`helper #n/#m: …`, `see #k` for a
helper already written); a name an inner callback binds no longer hides a call outside it;
`(0,F)()` is a call; a `var b;` slot assigned at run time is hashed as its declaration; global
constructors such as `TypeError` are not helpers; and a chunk path in a string reads `"<chunk>"`.
Any helper left unresolved at any depth leaves its window uncut. Read again from 2.1.332 with
`bun scripts/recheck-claude-facts.ts --bin ~/.local/share/claude/versions/2.1.332 --print-locks`:

| Window | Before (one level) | Now (transitive) |
|---|---|---|
| refresh lock options | `28651da9` | `48a6684a` |
| refresh lock taker | `bf3982f3` | `baff3f11` |
| write lock | `2cbebe4a` | `d5e91003` |
| write lock caller | `85142557` | `11169ed1` |
| write lines | `d974e8d4` | `f09416a8` |

The windows now reach 82 to 492 helpers and a depth of up to 13 (the refresh lock taker reaches
the logging and git-exec helpers). So they change with code the lock behaviour does not depend
on: 2.1.333 mismatches 2.1.332 in the refresh lock taker (a git-exec helper changed), and 2.1.331
in refresh lock options, refresh lock taker and write lock (a logging class changed). The
switch therefore refuses on 2.1.331 and 2.1.333 until each is measured and recorded; with the
one-level hashes all three passed.

Across the seven installed versions, only the write-lines window changes:

| Versions | Write lines hash | `add-generic-password` count |
|---|---|---|
| 2.1.326 to 2.1.328 | `370da139` | 6 |
| 2.1.329, 2.1.330 | `738150c5` | 7 |
| 2.1.331, 2.1.332 | `38a94500` | 8 |

The four other windows are the same in all seven, and `.storage-write` counts 2 in every version.
A full match with 2.1.332: 2 of 7 (2.1.331, 2.1.332). Groups `login` and `item`: 7 of 7. 2.1.312
was not on disk. The `account-bound keys` group mismatches 2.1.326 to 2.1.330 (2.1.326 has no
`chatHistoryOauth` and no hybrid keys).

So `account use claude`, which needs groups `item` and `locks`, runs on 2.1.331 and 2.1.332 and
refuses on 2.1.326 to 2.1.330.

### `/login` takes only the write lock

A new login (`/login`) saves through the item's `mutate` (mode `"sign_in"`), which takes
`.storage-write.lock` only; no refresh lock was seen around it. So a claudish item write that lands
later than 15 s after its locks were taken can replace a `/login` made meanwhile (one more browser
login).

## D2 repeated on 2.1.332

Method: print mode (`-p`, stream-json), fake tokens, stand-in `security`, loopback token host. One
run per case, load average 90 to 194. Locks made by plain `mkdir`, never renewed, no owner file.
Times are seconds from the start of the driver.

| Case | Observed |
|---|---|
| proof, no item | only the stand-in called, service = the computed one, "Not logged in" |
| control, no lock | refresh POST at 0.9, item N1 at 1.7 |
| refresh + legacy held | prompts at 4, 20, 40: no token POST, no item write, each ends in an error result after waits of about 7.6 to 7.9 ("Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh"). Prompt at 64: both directories replaced, POST at 64.2, item N1, answer ok |
| write held at launch | POST only after the lock was replaced, 15.2 s after `mkdir`; then item N1 |
| write taken after the POST | item not written for 15.3 s; then the lock was replaced and N1 written |
| write made 9 s before launch | replaced 15.5 s after `mkdir`, then normal |
| all three, 75 s old | all replaced, POST, item N1, prompt ok |

No item write happened while any lock was held and younger than its stale time (60 s refresh, 15 s
write).

**Verdict: positive.** Claude Code 2.1.332 waits on each lock and reclaims each left-behind
directory without an owner file. The caps of `account use claude` (locks by 1.0 s, final commit by
7.0 s, no lock directory removed later than 10 s after the first) are below every wait measured.

Differences from 2.1.312:

- Refresh lock: an error result for the prompt, where 2.1.312 sent the expired token.
- Write lock: it waited to the 15 s stale time and then wrote, where 2.1.312 gave up after 7.5 s
  and wrote nothing. The options are unchanged (10 retries, stale 15 s); the caller that retries
  was not traced.
- Before each refresh it takes the write lock and writes an item `Claude Code-write-check` ("not a
  secret").

Consequences:

- A lock with no owner record is replaced once it is stale: 60 s for the two refresh locks, 15 s
  for the write lock. The 2.1.312 statement that such a lock is never taken over no longer holds.
- A writer that only takes the write lock can write from 15 s on, not 60 s. With `/login` taking
  only the write lock, the accepted gap "a late Keychain write" opens at 15 s.

Not measured: interactive mode, the real `security`, repeated runs, a quiet machine.
