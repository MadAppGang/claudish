# What Claude Code does with each status and each broken stream (measured 2026-12-30)

> Evidence for `handlers/shared/client-status.ts` and `stream-parsers/broken-ending.ts`.
> Rationale: `ai-docs/architecture/adapters.md`, "The status Claude Code gets" and "How a broken
> stream ends". Probe: `ai-docs/benches/client-error-handling/client-probe.ts`.

## The question

claudish chooses how a provider's failure reaches Claude Code: an HTTP status, an SSE `error` event,
or a normal ending. Which of them makes Claude Code send the request again, drop features, run a tool
call that was cut, or keep the partial answer?

## Method

Claude Code 2.1.358 ran against a fake local server, with an empty scratch home and a fake token.
Each run sent one prompt. The server answered the main request with one failure (or answered every
main request with it) and recorded each request: time, features, `max_tokens`, last message. Every
case ran in `-p`; the cases that decide a rule also ran in the interactive interface.

A run was stopped after 15 to 40 s. "At least n" below means that Claude Code still sent requests when
the run was stopped. "Not run" means that nobody measured the cell.

## HTTP statuses

Requests for one turn that always fails:

| Answer | `-p` | Interactive |
|---|---|---|
| 400, with or without `x-should-retry: false` in `-p` | 4, features removed | 10, features removed |
| 401 | at least 7, with backoff | at least 6 |
| 401 + `x-should-retry: false` | 1 | 1, "Please run /login" |
| 402 | 1 | 1 |
| 403 | 1 | 2, the second without `dangerous-tool-use-2026-09-03` |
| 404 | 2 | not run |
| 405, 410, 451 | not run | 1 |
| 413 | 1 | not run |
| 422 | 4 | not run |
| 424 | 1, all features kept | 1, all features kept |
| 429 + `x-should-retry: false` | 1 | 1, "Request rejected (429)" |
| 500 or 504 + `x-should-retry: false` | 1 | 1 |
| 408, 429, 500, 503, 504, 529 without that header | at least 5 to 7, with backoff | not run |

A turn that times out after 270 s and is answered 400 is therefore sent 10 times in an interactive
session: 45 minutes. A report of a silent review that took 45 min 7 s fits that number. The link is
an inference, not a measurement.

## Errors inside the stream

| What the client holds before the error event | Error type | `-p` | Interactive |
|---|---|---|---|
| nothing, or only an open block | any | at least 6, with backoff | at least 6 (`invalid_request_error`) |
| finished text | `api_error` | asks again and continues | **stops**: "Server error mid-response" |
| finished text | `invalid_request_error` | 1, message shown | 1, message shown |
| finished text | `permission_error`, `rate_limit_error` | 1 | not run |
| an EMPTY finished text block | `invalid_request_error` | 1, message shown | 1, message shown |
| an EMPTY finished text block | `api_error` | asks again | stops |
| finished thinking | `api_error` | 3, then the message | 3, then the message |
| finished thinking | `invalid_request_error` | 1, message shown | 1, message shown |
| finished thinking | `permission_error` | not run | 1, message shown |
| a finished tool block | `api_error` | runs the tool and continues | runs the tool and continues |

## A tool call that was cut

| The cut block | Followed by | Result |
|---|---|---|
| got its `content_block_stop` | any ending, an SSE error included | **the tool runs** on truncated JSON: `InputValidationError` |
| got its `content_block_stop` | `max_tokens`, on every request | 97 requests in 26 s |
| left open | `max_tokens` or `tool_use` | dropped; a complete call beside it runs once |
| left open, after finished text | SSE `invalid_request_error` | dropped; 1 request, message shown |

The measurement of 2026-09-10 on an earlier Claude Code
([truncated-toolcall-live-verification.md](truncated-toolcall-live-verification.md)) saw an SSE error
stop the tool. On 2.1.358 it does not. Only the missing `content_block_stop` does.

## Endings without an error

| Ending | `-p` | Interactive |
|---|---|---|
| `max_tokens` after text | continues by itself, at most 3 times, then an error | same |
| `end_turn` with no content | 2 requests, then an empty answer | same |
| the body stops after text, no `message_stop` | 4 requests, "Connection lost mid-response" | stops at once |
| the body stops before any finished block | at least 7 | asks again |
| `stop_reason: refusal` | continues once, or shows Anthropic's own policy text | same |

## What follows

1. A final failure is 424, or 429, 500 or 504 with `x-should-retry: false`. Never 400, which costs
   10 requests, and never 401, which Claude Code takes for its own login.
2. Partial text ends with `max_tokens`. An `api_error` after text loses the answer in an interactive
   session.
3. A tool block the provider did not close is never closed by claudish.
4. A final refusal inside a stream needs one finished block in front of it. An empty text block is
   enough.
5. `refusal` is wrong for a provider's refusal: Claude Code shows Anthropic's policy text for it. The
   Gemini parser never sends it. The chat and Responses parsers still map `content_filter` to it.

## Limits

- One Claude Code version, one model name, one short prompt, one run per case.
- The server sent each answer at once. Slow streams were not measured.
- The interactive runs were stopped at 15 to 20 s, so a later retry would not be in the counts.

## Run it again

```
bun ai-docs/benches/client-error-handling/client-probe.ts <scenario> <failCount|inf> <capMs> <outDir> [watchdog]
```

`PROBE_TUI=1` runs the interactive interface; its output folder must be outside any git repository,
or Claude Code asks for workspace trust. Scenarios: `http_<status>[_noretry]`,
`sse_<before>_<api|over|inv|perm|rate>`, `cut_<before>` (ends `max_tokens`), `cutdone_<before>` (ends
`tool_use`), `eof_<before>`, `empty_<end|max>`, `refuse_<before>`.
