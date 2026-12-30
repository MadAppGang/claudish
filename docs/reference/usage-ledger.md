# Usage ledger (#1697) — one `usage-ledger/1` line per finished upstream attempt

Status: **implemented (grain A) · deployment to the hub is grain D (coordinator) · readers/aggregates are grain C**. Schema agreed on #116; the mandate is the user's of 06/12 — « une vraie démarche de datascience avec un pipeline et des agrégats bétons ».

## 1. Why

Every usage question (what did this lane pay, on which concrete, with which cache split) used to be answered by re-reading the capture corpus: one scan per question, one reader script per table (`scripts/lane-out-trend.py`, `scripts/native-consumption.py`, `scripts/billed-attrib.py`). The ledger gives those readers a pre-joined NDJSON stream instead: identity is retained at ingestion, routing is announced by the cascade loop, usage is read from the parser's terminal state — one line per finished attempt, appended as the attempt finishes.

Two properties make it reconcilable with the existing readers **by construction**:

- the usage rule is the readers' own coherent-triple rule (§4), applied to the frames the proxy *emits*, not to a re-parse of the SSE text;
- `cwd_tail`, `subagent`, `entrypoint`, `workload`, `session8` mirror `scripts/lib/cwd_lane.py`, `scripts/lib/subagent_flag.py` and the existing attribution fields step for step (§3), so a ledger table and a capture table agree without a mapping table.

## 2. The line

One JSON object per line, one file per UTC day (§7), 35 keys **always present** in a closed order (`LEDGER_KEYS`), `null` when unknown — never a guessed value, never a sentinel.

| Key | Class | Source |
|---|---|---|
| `v` | version | `1` |
| `ts` | time | write time (ISO 8601) |
| `ts_req` | time | ingestion time, retained with the identity (`logRequest`) |
| `instance` | provenance | the process's `/health` `instanceId` (`instance-id.ts`) |
| `req_n` | join | request number keyed to the request object at ingestion — see §6 |
| `attempt` | join | 0-based ordinal of the request's finished attempts; `null` on an orphan line |
| `final` | verdict | exactly one `true` per answered request — see §5 |
| `machine` | identity | `x-claudish-machine` header, sanitized (`[A-Za-z0-9._-]`, 64) |
| `workspace` | identity | `x-claudish-workspace` header, same sanitizer |
| `cwd_tail` | identity | last `Primary working directory:` in the system text; when absent there (#1797), in the conversation's harness-written text (inline `role: "system"` messages + the first 3 blocks of the first 2 messages, bounded) — basename only, lowercased, mirrors `scripts/lib/cwd_lane.py`; POSIX root publishes `(root)`; `<`/`>` refused |
| `session8` | identity | first 8 hex chars of `session_id` in `metadata.user_id` |
| `device8` | identity | first 8 hex chars of `device_id` in the same text |
| `entrypoint` | identity | `cc_entrypoint=` token from the billing header (≤128) |
| `workload` | identity | `cc_workload=` token from the billing header (≤128) |
| `lane` | identity | `x-claudish-lane` header, harness-lane sanitizer; null when absent |
| `inbound_key` | identity | **name** of the inbound key that authenticated (`inboundKeyFor`) — never a value |
| `subagent` | identity | the `cc_is_subagent` predicate, mirrors `scripts/lib/subagent_flag.py`; `null` = no proof (never guessed) |
| `model_req` | routing | the client's requested model id (`body.model`) |
| `role` | routing | the role being served (a cascade walk publishes the walk's role) |
| `provider` | routing | the provider profile's name (`provider.name`; native lane: `Anthropic (native)`); `null` on the gemini and ollama lanes, whose parsers are handed no provider name |
| `model_served` | routing | the concrete that served: the bare model name the `resp-*` capture records (native: post-pin `payload.model`); `null` when the proxy built the answer itself |
| `parser` | routing | `openai` · `anthropic` · `responses` · `gemini` · `ollama` · `native` |
| `step` | routing | cascade rung as configured: `0` = nominal, `1..n` = the cascade's steps |
| `direction` | routing | the step's declared `_DIRECTION` (`degraded` · `improved` · `lateral`); `null` on the nominal and when the step declares none — the notice layer's "unset means degraded" default is NOT copied onto the line (no invented value) |
| `status` | outcome | §5 taxonomy |
| `http` | outcome | upstream HTTP status; on a proxy-built answer, the status the client received |
| `stop_reason` | outcome | the SSE stop reason as the parser saw it |
| `closed` | outcome | whether the upstream stream closed normally (lane-dependent; `null` when not applicable) |
| `in` | usage | input tokens of the winning usage block — §4 |
| `cache_read` | usage | `cache_read_input_tokens` / `cached_tokens` of the winning block |
| `cache_create` | usage | `cache_creation_input_tokens` of the winning block |
| `out` | usage | last `output_tokens` seen |
| `ttft_ms` | timing | header latency + time to first chunk; `null` when header latency is unknown (gemini, ollama, native JSON) |
| `elapsed_ms` | timing | capture creation → end point; `null` on an upstream-refusal line (`appendUpstreamError` does not thread the capture's creation time); on a transport-death line, the connection attempt's own elapsed time |
| `relay` | plane | `hub` · `autonomous` · `local` — §8 |

## 3. Identity, retained at ingestion

`logRequest` builds the identity **once**, at ingestion, and retains it in a bounded table keyed by `req_n` (`retainIdentity`, `MAX_STATES` 8192, oldest evicted). The end point joins it later — there is **no second body scan at response time**, which is what keeps the hot path free of extra parsing. Retention is skipped entirely when the ledger is not configured or kill-switched, so the second read of the system text costs nothing on a seat that does not write lines.

`cwd_tail` publishes the reader's **axis value**, character for character (règles de la réunion du 15/11 : basename only, never a path). A workspace may legitimately end in `)` — nothing beyond the Python readers' own normalization is applied.

`cwd_tail` has a **fallback** (#1797). Real Claude Code traffic does not put the preamble in `system`: measured on 1 240 request captures of po-2026 (18/12), `system` carries the marker on 0 of 1 218 Claude Code bodies, and every one of them carries it in an inline `role: "system"` message of `messages` — index 1 in a fresh session, index 4 after a compaction, and again in each later `# Environment` update (112 bodies changed directory mid-session). When `system` carries no marker, `deriveCwdTailFromMessages` reads, in conversation order and bounded: every text block of every inline `role: "system"` message, and the first 3 text blocks of each of the first 2 messages (the `scripts/traffic-mxws.py` window, for a client that writes the `<env>` block into its first user message). Nothing deeper is searched — a prose echo in a user, assistant or tool message never wins (64 of the 1 218 carry a quoted preamble in their compaction summary; it does not win). The LAST marker of what is read decides, as on the system text; on that corpus the published value equals `cwd_lane.lane_key` on the raw file on 1 218 of 1 218 rows, and the 22 bodies of other clients stay null. Bounded at 1 MiB of text (the corpus reads at most 185 659 chars). Known exposure, shared with every capture reader: a mid-turn steer is a `role: "system"` message carrying the user's own words. `scripts/traffic-mxws.py`'s own capture-side window reaches only 73 of the 1 218 (6.0 %) — a reader fix, not part of #1797.

## 4. The usage rule — the readers' coherent triple, on emitted frames

Each usage block is one **snapshot**: `.usage` on a terminal `message_delta`, `.message.usage` on `message_start`. The **last block whose `in + cache_read + cache_create` is greater than zero wins whole** — a counter absent from the winning block reads 0 (the Python reader's `i or 0`) — and `out` is the last `output_tokens` seen. A zero-only block stands in only when no other block exists. No block at all → the four usage keys are `null` (not 0).

This is `scan_usage`/`select_usage` of `scripts/lane-out-trend.py` (#414/#600/#603/#607) applied to what the proxy EMITS. The accumulator is fed at each parser's emit chokepoint with the frame object in hand; the SSE text is never re-parsed.

**Known limit — native lane.** On the Anthropic wire the terminal `message_delta` omits zero-valued cache counters, so a native line publishes `in` = the full input and `cache_read`/`cache_create` = 0. That is exactly what the canonical reader publishes for the same stream — the cache split is lost **upstream**, not by the ledger. Flagged on #116 for grain C.

**The seed block — declared, not measured (#2103).** The translated parsers seed `message_start` with `messageStartUsage(priorInputTokens)`: `{input_tokens: prior>0 ? prior : 100, output_tokens: 1, cache_read 0, cache_create 0}`. The seed is the **proxy's own guess**, made for the client's sake: it is never the provider's measurement.

The parsers mark their synthetic start (`cap.usageFrame(frame, { seed: true })`), and the accumulator remembers whether the winning block was a measurement. A line whose input never came from the provider publishes `in`, `cache_read` and `cache_create` as **`null`** — the size of that attempt was never measured — and keeps `out` (what was streamed). A line cancelled **after** the provider's usage frame keeps its measured figures. Before #2103 the line published the seed as if it were a measurement (`in 100`, or the previous turn's input, #444), and the cost readers priced it as fresh input: on the hub's ledger of 27–29/12, 1 335 `client_cancel` lines carried a phantom input of 56.8 M tokens on `glm-coding`, 40.9 M on `deepseek` and 18.4 M on `vllm-myia`, over 2.6 days.

The rule the readers apply is one predicate, in one place (`scripts/lib/usage_dims.py` `input_measured`): **the three input counters are all null → the size is unknown**; a line that states a figure is measured (`0` is a figure, `null` is not). `lane-saturation.py`, `live-consumption.py` and `usage_store.py` weigh such a line **0** and **count it apart** — the digest prints "cancelled, size unknown: n". The rows written before the deploy keep their figures: they are not rewritten, and a reader cannot tell a seed from a measurement on them. They age out of the windows.

The `out` counter of an unmeasured line is the seed's `output_tokens: 1` when nothing else was seen: the shape keeps `out` as it is, and only the input is declared unknown.


## 5. `final`, `attempt`, and the held lines

The attempt that ends is not always the attempt the client received (a failing cascade walk surfaces the nominal's own refusal). So a request's ended lines are **held** until the route answers (`answeredRequest`), then written with `final:true` on the attempt whose response the client received and `final:false` on the others.

- a **handed stream** writes its line `final:true` at its own end point (the client holds the stream; there is nothing to wait for);
- an answer the proxy built itself writes one `refused_local` line (`final:true`, `attempt` = the number of attempts already ended — the ledger's own ordinal, not a fabricated attempt);
- a client that left (`x-claudish-client-gone: 1`) writes `client_cancel`.

`attempt` counts end points within the request (0-based). Held lines per request are capped at 64 (`held-lines-overflow` counted as dropped) — far above any real cascade.

### 5.1 The `status` word

Five words, a closed vocabulary. The word is **read off the capture's own `done()` extras** (`deriveEndStatus`) — never a threshold of the writer's, and a rule fires on the first match:

| word | rule |
|---|---|
| `refused_local` | the proxy surfaces the refusal itself: `reason: "policy-refusal"` (the openai lane's in-stream policy refusal, #65), and — on its own line — a proxy-built answer (§5) |
| `client_cancel` | `closed === false` — the client left |
| `upstream_error` | a non-ok upstream response: the `appendUpstreamError` path, with its `http` |
| `broken` | the attempt did not end the way the provider meant it to: `stop_reason` `exception` or `error-graceful`, `reason` `error` or `unexpected` (the openai reader ended with neither `[DONE]` nor a `finish_reason`), path `interrupted` (the Responses connection died mid-stream) or `api-error` (an API error surfaced as a notice inside a 200). A `catch*` path is NOT a clause of its own: every one of them carries `stop_reason: "exception"` (measured — the mutation pass removed the separate clause and no pin moved) |
| `ok` | every other closed end |

One row per **real** close path is pinned as a table in `usage-ledger.test.ts` (21 rows, each naming the parser call site it copies); a rule removed from the derivation turns its own row red.

**Limits of the word.** `ok` covers two ends the capture repairs rather than observes: an anthropic end without `message_stop` (the parser appends a synthetic tail) and an unterminated gemini/ollama end (its `finalize("done")` covers it). And a policy refusal surfaced on the **anthropic-sse** or **Responses** lane carries no refusal word in its extras, so it is published `broken` (`stop_reason: "error-graceful"` on the anthropic lane) — distinguishing it would add a key to a `resp-*` capture header, which #1697 puts out of scope; named as a follow-up.

## 6. The join key

The ledger joins on the request number **keyed to the request object** at ingestion (`keyedRequestNumberFor` → the `reqNumberMap` WeakMap). It deliberately never uses `requestNumberFor`, whose global-counter fallback would hand an unkeyed caller the latest request's number and attribute its attempt to a stranger. An unkeyed caller (a mock context, a non-HTTP entry point) writes an **orphan line**: `req_n`, `attempt`, `final` and every identity field `null`. Never a borrowed number. Pinned twice (`usage-ledger.test.ts`, `usage-ledger-parsers.test.ts`).

## 7. Location, rotation, kill switch, health

| | |
|---|---|
| directory | `CLAUDISH_USAGE_LEDGER_DIR` if set, else `${CLAUDISH_CAPTURE_DIR}/usage-ledger/`, else **no-op** |
| file | `usage-YYYY-MM-DD.ndjson`, UTC day **of the write** |
| rotation | none — daily files; `compress-captures.ps1` packs/purges `req-*`/`resp-*` loose files only (checked 13/12: it enumerates top-level files with `Get-ChildItem -File`, `-match '^(req\|resp)-…'` at :567, and the purge at :918 iterates that same list), so the ledger directory is neither packed nor purged by it |
| kill switch | `CLAUDISH_USAGE_LEDGER=0` — re-read at each write; `""` (the compose default) and unset mean ON |
| `/health` | `usageLedger: { enabled, written, dropped, lastError }` — process-lifetime counters, never reset by rotation; `lastError` is `append: <message>` or `queue-overflow` / `held-lines-overflow` / `serialize: …` |

**Deployment consequence (measured in `docker-compose.yml`).** `CLAUDISH_CAPTURE_DIR` defaults to `/captures` in compose, so on the **HUB** the ledger is ON by default at deploy and writes `/captures/usage-ledger/` (bind-mounted, survives recreates) — from the moment the image carrying #1697 is deployed, with no extra env. A **sidecar** whose capture dir is empty (the compose default) stays silent unless `CLAUDISH_USAGE_LEDGER_DIR` is set; such a seat's AUTONOMOUS episodes therefore write no line. Both env names are in compose's `environment:` list and cross-checked by `compose-env-coverage.test.ts`. Env is fixed at create (#310): a change needs a recreate.

## 8. The `relay` plane

| value | meaning |
|---|---|
| `hub` | no relay configured in this process — the hub, **and a plain local proxy** (`claudish serve` on a workstation), which the process alone cannot distinguish |
| `autonomous` | the seat serves locally because the relay flipped |
| `local` | a **NOMINAL** seat that answered locally — a forward that fell through, or a loop-back (#2052) |

**The plane is stamped at ADMISSION, never read at the write (#2052).** The route reads the relay decision once, before its relay branch, and hands it to the ledger (`noteRelayPlane(reqN, relayLocalAnswerMode(c))`): `"autonomous"` → `autonomous`; `"forward-fell-through"` or `"loop-back"` → `local`; no local answer (the hub, a plain seat, or a NOMINAL forward) → `hub`. The first stamp stands. `enqueueLine` then uses the stamp for both the word and the gate: a request admitted on an AUTONOMOUS seat writes the line it earned even if the seat has recovered to NOMINAL by the time its stream ends, and a locally served fall-through on a NOMINAL seat writes `local` instead of being suppressed. Before #2052, both were read from the mailbox at WRITE time: measured on ai-01 (27/12), 9 of 73 request captures across an AUTONOMOUS episode had no ledger line. Only an **unstamped** line (an orphan attempt with no `req_n`, or a caller that never went through the route) still falls back to the write-time snapshot — the §9 gate below is that fallback.

## 9. What writes NO line

- a **NOMINAL** relay **forward** (the hub captures; `createResponseCapture(..., enabled=false)` is a NOOP and an unstamped enqueue is refused as a second lock). A NOMINAL seat that is DRIVEN to answer locally — the forward fell through — does write, with `relay: "local"` (§8);
- any process where neither directory variable resolves, or where `CLAUDISH_USAGE_LEDGER=0`;
- a lane-budget refusal and a malformed-body `400` — both answer **before** ingestion, so there is no `req_n` to join;
- `/v1/messages/count_tokens` (forwarded natively, no parser);
- transport-internal retries: one end point per handler-level outcome, so N wire calls behind one outcome are one line;
- a non-quota `429` retried with backoff by the transport is several upstream calls for one end point — not pinned at route level (see §11).

## 10. Never-hang properties, and how they are pinned

The writer is a **single serialized async queue**: one drain loop, every append awaited before the next is issued, the leading same-file run batched into one `appendFile` (`MAX_QUEUE` 10000). Nothing is written synchronously on the hot path; every failure is counted (`dropped`/`lastError`) and swallowed. An unwritable directory never stops a stream and never throws into the pipeline.

Tests (all three files green together; 88 tests):

| file | what it pins |
|---|---|
| `packages/cli/src/fork/usage-ledger.test.ts` | pins 1, 4 (line shape), 5 (nominal writes nothing), 6 (kill switch), 7 (unwritable dir, sink rejection, full queue), 9 (200 concurrent `done()` → 200 valid lines, no interleaving), the usage rule, the key order, the join key, the derivations, the location rules; plus the **status table** (21 real close paths), the **two memory bounds** (the 65th held line, the 8193rd identity), and a **drain abandoned by a test reset** (the three epoch reads: loop, counter, `finally`); and the **admission stamp** (#2052: plane kept across a mid-flight flip, both end points; `local` for both local serving modes; first stamp stands; unstamped keeps the gate) |
| `packages/cli/src/handlers/shared/stream-parsers/usage-ledger-parsers.test.ts` | pin 2 on every parser lane (`openai-sse`, `anthropic-sse` cached + zero-seed + no-usage-in-delta, `openai-responses-sse`, `gemini-sse`, `ollama-jsonl`, native passthrough), each line asserted against the **emitted wire**'s own coherent-triple oracle; the orphan/join-key rule |
| `packages/cli/src/proxy-server-usage-ledger-route.test.ts` | pins 3, 4, 7 (stream half), 8 through the real route + cascade loop; the identity join through the real `logRequest`; `/health.usageLedger`; the live kill switch |
| `packages/cli/src/proxy-server-relay-local-auth.test.ts` | #2052 at the real route: routed AUTONOMOUS, the mailbox flips to `nominal` mid-stream ⇒ one line, `relay: "autonomous"` (red on the parent commit: no line); a NOMINAL seat whose forward fell through ⇒ `relay: "local"` (red on the parent: `hub`); a NOMINAL forward the hub answers ⇒ zero line on the seat (no duplicate) |

Mutations, **measured** by a driver (`python -I …`, bun 1.3.13, HEAD `55dc7da8`) that proves every replacement applied — exact anchor and expected count, `APPLIED` with the file hash, restore from a byte copy, sha256 equal before/after, `FILES ok` + `GITSTATUS ok` at the end — and prints, per mutant, the **names** of the pins that died. 40 mutants, every guard this change transports; **40 KILLED** (final pass; the passes that got there — seven driver errors repaired, one survivor reclassified — are the record below the table):

| mutant | the guard removed | pin(s) that went red, by name |
|---|---|---|
| M1 | the single awaited drain → fire-and-forget per batch | "sink calls are serialized" (27 reds: the whole module file reels) |
| M2 | the relay gate (a nominal seat writes) | pin 5, both tests |
| M3 | the accumulator reads `input_tokens` alone | both usage-rule pins ("an absent counter reads 0, a PRESENT one is kept") |
| M5 | the kill switch no longer read per write | pin 6, both tests |
| M6 | no directory resolved: the writer goes on | pin 6, "no directory at all" |
| M7 | the queue bound removed | pin 7, "a full queue is counted" |
| M8 | a failing append swallowed | pin 7, three tests (`dropped`/`lastError`, no unhandled rejection) |
| M9 | an append failure escapes the queue | pin 7, pin 9 and the bounds (27 reds; 261 s — the escape wedges the process) |
| M10–M13 | each of the three epoch reads, and the reset's bump | "a drain abandoned by a test reset…" (one test each) |
| M14 | the held-lines bound | "the 65th end point…" |
| M15 | the identity-table eviction | "the OLDEST request is evicted…" |
| M16 | `final` on the LAST ended attempt | "the answering attempt is NOT always the last one" |
| M17 | lines written at their end point, never held | the `final` family (10 reds) |
| M18 | the `client_cancel` rule | the status table (21 close paths) |
| M19 | the `refused_local` rule | the status table |
| M34 | `stop_reason: "exception"` | the status table |
| M35 | `stop_reason: "error-graceful"` | the status table |
| M36 | `reason: "error"` | the status table |
| M37 | `reason: "unexpected"` | the status table |
| M38 | `path: "interrupted"` | the status table |
| M39 | `path: "api-error"` | the status table |
| M4 | the join borrows `requestNumberFor` | the two join-key pins |
| M20 | `done()` no longer reports the end point | 11 reds (pins 1, 2 and the join) |
| M21 | an upstream refusal writes no line | pin 4 and the `final` family (6) |
| M22 | a transport death writes no line | pin 4, `appendConnectionError` |
| M23 | the route never resolves the held lines | all 7 route pins |
| M24 | ingestion no longer retains the identity | pin 3 + 4 route pins |
| M25 | the cascade loop announces no attempt | pin 8 + 2 route pins |
| M26 | the produced response is never recorded | all 7 route pins |
| M27–M32 | each lane's tap (`openai-sse`, `anthropic-sse`, `gemini-sse`, `ollama-jsonl`, `responses`, native pump) | that lane's pin 2, its own |
| M33 | the parser takes the marker-fallback number | the join-key pin |
| M41 | a second `done()` writes a second end point | "`done()` a second time is not a second end point" |

**One guard deleted on its equivalence proof.** A 41st mutant removed `(path !== null && path.startsWith("catch"))` from `deriveEndStatus` and **no pin moved**: every `catch*` path in the code base (`anthropic-sse.ts:1419` `"catch"`, `:1422` `"catch-already-closed"`) carries `stop_reason: "exception"` in the same literal, so the stop branch matched first. A redundant guard cannot be measured; the clause was **removed from production** (the review protocol's rule: an equivalent is classified as such on the record — and a clause no pin can move is not evidence). With it gone, M34 goes red, so the stop rule itself is measured.

Test hygiene: the relay mailbox (`relay-mode-snapshot.ts`) is process-wide; `relay.test.ts` used to leave `{mode:"nominal"}` behind, which silently suppressed every ledger line in the next file of a shared `bun test` process (measured: `relay.test.ts` + `usage-ledger-parsers.test.ts` ⇒ 6 fails, 0 lines). Fixed at the source (its `afterEach` now clears the mailbox) **and** the ledger test files neutralise it themselves — they do not depend on run order.

## 11. Limits — what is NOT established

- The seed block is not a measurement when the upstream reported no usage (§4); `in 100` / `out 1` can stand on a line.
- `elapsed_ms` is `null` on upstream-refusal lines; a transport-death line carries the connection attempt's elapsed time (§2).
- `provider` is `null` on the gemini and ollama lanes.
- The `status` word's limits (§5.1): two repaired ends publish `ok`, and a refusal surfaced on the anthropic/Responses lanes publishes `broken`.
- `ttft_ms` is `null` on gemini, ollama and the native JSON path (no header latency).
- `direction` publishes what the config declares; it does not re-derive the notice layer's "unset means degraded".
- The native cache split is lost to the wire itself (§4).
- A non-quota `429` is retried by the transport with backoff (several upstream calls, one end point); the ledger sees the outcome, not the retries.
- `model_served` is `null` on answers the proxy built (refusals, synthetic turns).
- The ledger covers `/v1/messages` and `/v1/chat/completions`; not `/v1/messages/count_tokens`.
- No volume or size figure is claimed here for the hub's real traffic before deployment.

## 12. Ownership of the next grains

- **grain D — deployment to the hub**: the coordinator's gesture (image + recreate). From that moment the hub writes `/captures/usage-ledger/`.
- **grain C — readers and aggregates**: read the NDJSON; reconcile with capture tables through the shared predicates; the native cache-split caveat is on #116.
- **the days before the writer**: replayed from the capture corpus by
  `scripts/usage-backfill-captures.py` (#1699) -- section 13.

### grain C — the first reader: `scripts/live-consumption.py` (#1841)

`live-consumption.py` reads this ledger when it covers the window (its earliest line is at or before the window start) and falls back to the captures otherwise — the reason is printed and carried in `stats["fallback"]`; `--no-ledger` forces the captures. Three reading rules (the #1841 arbitration of 27/12):

- **one row per ledger line, i.e. one per attempt**; the count of distinct `(instance, req_n)` is printed beside it;
- the **`upstream_error` / `refused_local` lines are rows**, counted apart in the digest with the sentence that they have no capture counterpart — they never reach a stream parser, so no `resp-*` exists for them;
- **both paths read usage with the same coherent-triple rule** (§4), through `scripts/lib/usage_reader.py`. On a SEEDED stream the capture path's figure therefore goes **down** from what the per-field MAX reader published (measured 28/12 on ai-01's 27/12 corpus, same 55 captures: `in` 4 785 011 → 2 149 981; `out`, `cache_read`, `cache_create` unchanged, the seed block carries no cache) — a reading change, not a traffic one.
- **a row with a null `cwd_tail` is resolved through its OWN capture, found by request number.** The ledger's `req_n` is the second number of `req-<pid>-<n>-<ts>-<src>.json`, and `ts_req` is the instant that name carries (`logRequest` stamps both in the same call). The names are indexed once — one `listdir`, no file opened — and, for the first three rows of the session at most, the capture of that number nearest in time to the row (±120 s) is read; the nearest is tried first. **The capture must name the session asked for** (its `metadata.user_id`): one that names another — the same number under another process — is refused, never attributed. The first capture that names the session decides: its workspace, or `?` when it states none. A row nothing names stays in the `?` bucket, counted. The digest prints the lookup (sessions asked, resolved, captures opened, refused). The time-ordered walk this replaces opened every capture of the window up to the last one it needed — on the hub's 6 h window of 28/12, 21 573 files for 6 sessions, stopped unfinished at 879 s (the #2060 review). Measured on that window's SHAPE (a synthetic corpus: 21 573 captures, 21 222 lines, 92 rows to resolve over 6 sessions, one first seen at 99.9 % of the window): **151.3 s and 21 573 files opened → 0.54 s and 6 files**, the rollups identical, 6 sessions asked, 6 resolved, 0 refused. The hub's own corpus is the coordinator's to measure.

`--compare` joins the two paths of one window on `(instance, req_n)` (the resp capture's `# instance=` header line, #662, and the request number of its name): the `ok` lines must carry the same four counters on both; every row left on one side only is printed with its count, its reason and the tokens it carries. Exit 0 `EQUAL`, 1 `DIFFERENT`, 2 nothing to join (the ledger does not cover the window). Measured on ai-01's 27/12 window (23 h, 28/12 08:21Z): 217 ledger lines (128 requests), 55 captures, 43 `ok` lines paired and 43/43 equal on the four counters, 174 `upstream_error` lines on the ledger side only (0/0/0/0), 12 captures on the capture side only (211 610 / 15 882 / 1 641 594 / 18 095) — requests in flight at a relay mode change (#2052); ledger `ok` + capture-only equals the capture totals on all four counters, exactly.

## 13. Backfill from captures (« rattrapage ») — #1699

`scripts/usage-backfill-captures.py` replays one day — or a clock window of it —
of hub captures into `usage-ledger/1` lines, so days that predate the live writer are
ingested by the same reader as live days (grain B, #1698). One line per
response, in the schema's key order, plus two keys the live line does not
carry: `source` (`"backfill-captures"`) and `pairing`, which states how the
response found its request.

### Inputs

- `--dir <dir>` (repeatable): a flat capture directory.
- `--archive-root <dir>` + `--archive-tag <tag>` (repeatable): a daily archive
  `captures-<day>-<tag>.7z` (or `.7z.001`). Several corpora for the same day
  require one `--archive-tag` each — a pass never silently mixes two corpora.
  Extraction goes to a `usage-backfill-*` directory under `--tmp-dir` (default
  `<repo>/.tmp`) and is removed at the end of the pass; `--keep-extract`
  leaves it for inspection. The free-space guard refuses a pass whose
  uncompressed volume does not fit (day ≈ 21 GiB uncompressed).
- `--day YYYY-MM-DD` (required) bounds names only; `--since`/`--until`
  (`HH:MM[:SS[.mmm]]Z` or a full date, `--until` exclusive) bound responses.
  On the archive route the members are picked by hours of `--day`, so a fully
  dated bound must fall on `--day` itself: one that names another day is
  refused (exit 2, both dates in the message) rather than read as a truncated
  window — the flat route honours it, and `--dir` is the route for a window
  that crosses days.

### Pairing

A response `resp-<pid>-r<N>-<ts>-<label>-<model>.sse` pairs with the most
recent request `req-<pid>-<N>-<ts>-<src>.json` of the same `(pid, N)` whose
timestamp is ≤ the response's. When both sides carry an `instanceId` (hub
builds since #662) they must be equal — a response pairing to another process
life is counted `instance_mismatch`, never lined. Older captures fall back to
the timestamp alone: the line says `pairing: "ts-only"` and the header declares
the range it covers (`ts_only_range`).

Several responses on one request are a cascade walk: `attempt` follows the
timestamp order, `final: true` marks the last accepted attempt.

### Output

- `--out <file>` (default `-`, stdout): NDJSON, **data lines only** — a reader
  ingests the stream without special-casing, and the pass's own bookkeeping
  lives beside it.
- `--header <file>` (default `<out>.header.json`; none when `--out -` unless
  `--header` names a file): schema `usage-ledger-header/1` — window, inputs,
  counts, the accounting identity verdict, status/family histograms,
  `null_counts`, declared limits and blind spots.
- stderr: the human report, including the accounting identity
  `responses = lines + unpaired + instance_mismatch + resp_unreadable +
  request_unreadable`.

Every response of the window ends in exactly one of those five outcomes, and
the header checks that they sum back. Exit codes: `0` clean pass; `1` the
accounting does not sum back; `2` a blind spot (unparsable name, unreadable
request/response, `reqN` disagreement, unparsable `# extra=` line) — lines are
still written, the header names what the pass could not read. An empty window
is exit 2, never a silent empty file. The store ingests the file as it is
(`usage_store.py ingest --backfill-dir <root>` reads every `*.ndjson` under a
root); the header beside it is not a data file.

### What a line carries — and what it never does

The 35 keys of the contract, null when the material does not state the fact —
never inferred from the look of the stream. `status` is read from the capture's
`# extra=` line (`closed`, `stop_reason`, `reason`, `path`), the same fields
the live writer maps from `cap.done(...)` call sites. `in`/`cache_read`/
`cache_create`/`out` follow the coherent usage rule of
`lib/usage_reader.py` (#179/#600): the three input counters travel together;
`out` is the terminal cumulative `output_tokens` — a streamed figure, not a
billed one.

Never in a line: a request body, a key value (`inbound_key` is the key's
*name*), a client address. `cwd_tail` is a basename, `device8`/`session8` are
truncated hashes — the same shapes the live writer emits. A `cwd_tail` of
`(unparsed)` is not a directory: it is the lane instrument's bucket for a
Claude Code marker that is not a path (179 lines of 17 919 on 12/12), never a
name fabricated from a fragment.

### What the header says about the day itself

- **`null_counts`** — per key, how many lines the capture left silent. It is
  the backfilled day's own coverage: `role`, `step`, `direction`, `http` and
  `ttft_ms` are null on every line by construction, and a requester key is
  null as often as the client sent no `X-Claudish-*` header for it. Measured
  on 12/12 00:00Z→11:00Z (17 919 lines): `workspace` null on 98.4 % (the
  header is seldom sent — the working-directory axis is `cwd_tail`, null on
  14.4 %), `machine` on 10.3 %, `in`/`out` on 0.06 %. A null is a measured
  absence, never a zero.
- **`resp_empty`** — captures opened and never written (a process that died
  with the stream in flight): read, counted, and lined with what they state —
  nothing. Three on 12/12, in 2 ms, at a hub restart.
- **`status`** is read from the `# extra=` line against the parser's
  `cap.done(...)` call sites. The openai lane's `finalize("unexpected")` is
  its exit without the `[DONE]` punctuation, not an error: `max_tokens`,
  `tool_use` and `refusal` there are `ok`; an `end_turn` is `broken` with
  started tools (the turn was cut) and `ok` with nothing in flight.

### Relay axis and families

`--relay hub|autonomous|local` (default `hub`) stamps every line of the pass:
AUTONOMOUS sidecar captures are not in the hub corpus, replay them from their
own archive in a pass of their own. A line carries no family: it carries
`provider` and `model_served`, and the report's histogram is computed from
them by `lib/usage_family.py` — **the reference pass's rule** (#116, comment
7671299152), because the definition of done asks a ±2 % concordance with that
pass and a concordance is read on one axis. The store's own normalisation
(`scripts/lib/usage_dims.py`, grain B) lets the wire decide where that rule
says `other:<wire>`; the two were measured apart on 13/12 (944 lines of
17 919, OpenAI +65.6 % on the `other:openai` rows) and which one the store
answers with is an open arbitration — the docstring of `usage_family.py`
carries the figures.

### Examples

```bash
# One day from the local archive copy, up to 11:00Z (the reference window):
python -I scripts/usage-backfill-captures.py --day 2026-12-12 \
  --archive-root D:\Dev\claudish\.tmp\grain-1699\archives --archive-tag p0047 \
  --until 11:00Z --out .tmp/usage-2026-12-12-1100.ndjson --workers 8

# Two corpora of the same day, one pass, nothing mixed by accident:
python -I scripts/usage-backfill-captures.py --day 2026-12-13 \
  --archive-root G:\...\claudish --archive-tag p0047 --archive-tag p0050 \
  --out .tmp/usage-2026-12-13.ndjson
```

A real day costs minutes (7z solid archive: one full decompression, requests
opened only when a response points at them, once per cascade). The pass is
never part of CI — the suite pins it on a synthetic corpus; the daily replay is
an operational run.

## 14. Reading the coverage — the captures without a line (#2052)

#2052's third acceptance criterion is a measurement on a real seat: "request
captures without a ledger line = 0, or each one named with its reason".
`scripts/ledger-coverage.py` reads that direction — a CAPTURE without a LINE.
The backfill of section 13 reads the other way: it CREATES a line from a
capture.

| | |
|---|---|
| the join | `(instance, req_n)`: the capture's envelope `instanceId`, the line's `instance` + `req_n`. The counter alone names nothing (it restarts at every process life, and `pid` is 1 in every container life) |
| the window | from the OLDEST line of the ledger. Before it a missing line is not a symptom, it is a ledger that did not exist yet: those captures are counted apart (`outside_ledger`), never in the verdict |
| the reasons | `lost_closed_response` — the response of that life exists and CLOSED (`extra.closed`): the attempt finished, so a line was owed. **This is the #2052 symptom.** `no_response` — no response of that life: the attempt never reached a stream parser, so no line was owed (section 9). `response_not_closed` — the response exists but did not close: the stream was abandoned. `unknown` — the response's `extra` cannot be read: the reason is NOT guessed |
| in flight | a capture younger than `--grace` (900 s) may still get its line: counted apart, never in the verdict |
| the exit code | 0 = criterion met — at least one capture was judged and none is without a line; 3 = at least one capture without a line; 2 = **NOT MEASURED** (a blind spot, an empty ledger, or no capture to judge in the window); 1 = a bad input. **An empty reading is 2, never 0** |
| an empty reading | Two cases, each named. `ledger_empty` — the ledger holds NO line while request captures are named in the corpus: the tool cannot tell an unwritten ledger from a covered one. WITHOUT `--since` the window starts at the ledger's first line, so it is empty and the verdict is `not measured (the ledger is empty)`. WITH `--since` the window asked for is judged: there every capture in it IS missing its line, so the verdict is `criterion NOT met` (exit 3). `no_capture_to_judge` — the window holds no capture to judge (`in window` − `in flight` = 0): nothing was read, so nothing is met |

Measured on the seat `myia-po-2027` (29/12, before the fix was deployed on
it): **24 captures without a line out of 63** — 17 of them with a CLOSED
response (the attempt finished, the line was lost) and 7 with no response of
their life. The same seat, after the recreate onto `6755325dc` (17:15:12Z),
took **two AUTONOMOUS episodes on 30/12** — `scripts/relay-episodes.py` counts
them from the container log: 01:29:48Z → 01:31:12Z (84,9 s) and 10:21:03Z →
10:22:22Z (78,9 s), both triggered by a heartbeat `invalid-response` (HTTP 502)
on the hub. The post-fix window is therefore no longer empty: read on
2026-12-30T11:56Z over `2026-12-29T17:15:12Z → 2026-12-30T11:56:06Z` it
returns **0 captures without a line** — 27 request captures in the window, 29
ledger lines, 27 of them carrying a `final` line, 0 line without a capture,
the accounting sums back. The 29 lines carry `relay` = 17 `local` + 12
`autonomous`: both planes the fix stamps are exercised. **The 5-minute mode
sampler sees ONE episode where the instrument counts TWO** — it sampled
`relay-nominal` at 10:21:02Z, two seconds before the second episode started,
and `relay-nominal` again at 10:26:02Z, so that episode leaves no sample: count
episodes with `relay-episodes.py`, never by hand. The figures move with the
traffic: read them from the tool, not from here.

What the instrument cannot see: a NOMINAL relay forward writes no local
request capture (the hub holds it); a request refused BEFORE ingestion writes
neither a capture nor a line; and the reverse count (a line without a
capture) only means something where the captures of the same period are still
present — the compaction task purges the loose captures after 30 days and
never purges the ledger, so a line older than the corpus is counted as
`purged`, not as a hole.

```bash
python -I scripts/ledger-coverage.py --capture-dir D:\claudish-captures [--json out.json]
```
