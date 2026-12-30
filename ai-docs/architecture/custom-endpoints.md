> User-defined `customEndpoints` in config: schema, `${VAR}` expansion, and `authScheme: "none"`.
>
> Extracted from `CLAUDE.md` (v7.64.0). Indexed in [`README.md`](./README.md).

# Custom Endpoints (v7.0.0+)

Define named custom endpoints in `~/.claudish/config.json` under the `customEndpoints` key. Each endpoint registers as a provider prefix usable with `@` syntax.

## Config schema

**Simple endpoint** (most common):
```json
{
  "customEndpoints": {
    "my-vllm": {
      "kind": "simple",
      "url": "http://gpu-box:8000",
      "format": "openai",
      "apiKey": "${VLLM_API_KEY}",
      "modelPrefix": "my-org/",
      "models": ["llama3.1-70b", "qwen2.5-72b"]
    }
  }
}
```

**Complex endpoint** (full control):
```json
{
  "customEndpoints": {
    "corp-proxy": {
      "kind": "complex",
      "displayName": "Corporate LLM Proxy",
      "transport": "openai",
      "baseUrl": "https://llm.corp.internal",
      "apiPath": "/api/v2/chat/completions",
      "apiKey": "${CORP_LLM_KEY}",
      "authScheme": "x-api-key",
      "headers": { "X-Team": "platform" },
      "streamFormat": "openai-sse",
      "modelPrefix": "",
      "models": ["gpt-4o", "claude-sonnet"]
    }
  }
}
```

Use as: `claudish --model my-vllm@llama3.1-70b "task"` or `claudish --model corp-proxy@gpt-4o "task"`.

## Key details

- **`${VAR_NAME}` expansion**: The `apiKey` field expands environment variables at startup. Use this instead of hardcoding secrets in config.
- **Zod validation**: Claudish validates all custom endpoints at proxy startup. Invalid entries emit a stderr warning and are skipped — they don't crash the proxy.
- **Runtime registration**: Endpoints call `registerRuntimeProvider()` and `registerRuntimeProfile()` to inject themselves into the provider resolver and transport layers.
- **`models` field** (optional): the ids claudish ADVERTISES for this endpoint — the only consumer is the proxy's own `/v1/models` route (`proxy-server.ts`, `app.get("/v1/models")`). The nested Claude Code's `/model` command does NOT read that route: measured on Claude Code 2.1.325, `/model` lists Claude's own models plus the `modelPicker` setting, and calls a gateway's `GET /v1/models` only when `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` is set, then drops every id that does not contain `claude` or `anthropic`. So a declared foreign id never reaches `/model` through this field. It is not an allowlist: nothing filters a request against it, so `--model my-vllm@anything` reaches the endpoint whether the name is listed or not. It is also NOT the picker's list, which comes from the endpoint itself — see below. (This entry read "limits the endpoint to listed models" until the discovery change; no code ever did that.)
- **`modelPrefix` field** (optional): Prepended to the user-specified model name before sending to the API.
- **`authScheme` is a lowercase enum** — `"bearer"`, `"x-api-key"`, or `"none"` (`config-schema.ts`). A capitalized `"X-Api-Key"` fails Zod validation and the WHOLE entry is skipped with a stderr warning, which reads as "my endpoint disappeared" rather than as a typo. This doc carried the wrong spelling until v7.48.0; the example above is the validated one.

## The picker asks an `openai` endpoint what it serves

A custom endpoint carried no `modelDiscovery` descriptor, so
`PickerDataSource.providerList()` read `hasDiscovery: false` and **nothing ever asked the host
what it serves**. The consequence was the founding defect of [`picker.md`](picker.md), in the one
place the endpoint could have answered for itself: the provider row printed `0 models`, and `⏎`
opened an empty list with no explanation. The row's other phrasing — `lists its own models`,
written in `rows.tsx:315` for "a self-hosted vLLM" — was unreachable, because that branch needs
`hasDiscovery`.

`buildProviderDefinition` now derives one:

| declared | discovery path |
|---|---|
| `simple`, `format: "openai"` (`apiPath` is always `/chat/completions`) | `/models` |
| `complex`, `transport: "openai"`, default `apiPath` | `/v1/models` |
| `complex`, `transport: "openai"`, `apiPath: "/api/v2/chat/completions"` | `/api/v2/models` |
| `format`/`transport` anything else | none — unchanged |

**DERIVED FROM THE DECLARED FORMAT, never configured.** `format: "openai"` is already the user's
statement that the host speaks the OpenAI API, and `GET /models` is part of that API, published
as a sibling of `/chat/completions`. So the path is one RULE applied to the path the entry
already carries — not a pinned URL, which is what the "never hardcode a provider's models"
invariant forbids. All 27 rows of the bundled catalog travel this same function
(`predefined-catalog.ts` declares only `/v1/chat/completions` or `/chat/completions`, the version
segment being in `baseUrl`) and each lands on the path its vendor serves.

An endpoint that does not serve the path is now a `failed` outcome naming the URL and the status,
which is strictly more than the silent empty list it replaces. Discovery is still on demand: it
runs when the user scopes to that provider, never at startup.

Only `openai`. The `anthropic` transport's own `/v1/models` wants an `anthropic-version` header
and answers `created_at` where `openai-models-list` reads `created`; `litellm` and `gemini` are
different shapes again. Each is its own change, with its own live verification.

One gate had to move with it. `authScheme: "none"` reaches
`discoverProviderModelsCatalog` with static headers and no auth header at all
(`api-key-credential.ts:362`), which the blank-credential check read as an unset key — so a
keyless endpoint, the #139 shape below, was told `no-credentials` and its user sent to find a
variable they correctly do not have. The scheme is exempt from that check: it DECLARES that no
credential was ever expected.

## `authScheme: "none"` — endpoints that take NO credential (v7.64.0, #139)

A local router or an inference server on a trusted network wants no auth header at all, and
there was **no way to say so**. `apiKey` was `z.string().min(1)`, so `""` failed validation
(`Too small: expected string to have >=1 characters` — which reads as a claudish bug), and any
placeholder was sent as a real `Authorization: Bearer none`. The reporter's router rejected the
stray header, so the workaround did not work either.

```json
{ "customEndpoints": {
    "localrouter": {
      "kind": "simple", "format": "openai",
      "url": "http://127.0.0.1:8402/v1",
      "authScheme": "none" } } }
```

`apiKey` is now optional and **must be omitted** under `"none"`; both mistakes produce an error
that names the fix rather than describing a string length. Accepted on `simple` too — which
previously had no `authScheme` field at all — so a keyless endpoint does not have to be
rewritten as `complex` just to say "no auth".

**It is EXPLICIT, never inferred from an absent `apiKey`.** A misspelled key field (`apikey`,
`api_key`) would otherwise silently downgrade an endpoint to unauthenticated and send the
user's prompts out with no credential — a failure that looks like success.

**Four gates had to agree, and each is an independent revert risk:**

| gate | what rejected a keyless endpoint |
|---|---|
| `config-schema.ts` | `apiKey: z.string().min(1)` |
| `buildProviderDefinition` | the `simple` branch hardcoded `authScheme: "bearer"` |
| `api-key-credential.ts` | `isAvailable()` had no "needs no credential" answer |
| `proxy-server.ts` | the anti-poison `if (!apiKey) return null` |

The last one is the instructive one: a custom endpoint ALWAYS carries a synthesized
`CUSTOM_<NAME>_KEY`, so the variable's existence cannot be the test for whether it
authenticates. The block is skipped on `authScheme === "none"` instead.

**`"none"` is a SCHEME, not an empty key**, and that distinction is load-bearing. An empty key
means "a credential was expected and is missing" — the routing pre-flight is right to reject
that, since the request would 401. `"none"` means "no credential was ever expected". Encoding
it as an empty key also breaks on the wire: `AnthropicProviderTransport`'s `else` branch emits
`x-api-key` **unconditionally**, so an empty key there puts a literal `x-api-key: ` on the
request, and a gateway that ignores unknown auth may still reject a malformed one.

**Three inline `=== "x-api-key" ? "x-api-key" : "bearer"` ternaries had to go.** Each silently
collapsed every other value into bearer. Two were in `authority.ts` and one in
`registerEndpoint`; that third one is why the feature validated, registered, and then still
demanded a key. `normalizeAuthScheme()` is now the single mapping, so adding a scheme is one
edit rather than a hunt for ternaries.

Verified live against a header-inspecting mock — `authorization: null`, `x-api-key` **absent
from the request entirely** (not empty), and a declared `headers: {"X-Team":"platform"}` still
delivered, since for some gateways a custom header IS the credential.

## The declared wire (v10.5.0)

A custom endpoint has no catalog connection, so until v10.5.0 its request shape came from the
model NAME: a name-picked dialect (`enable_thinking` for anything matching `qwen`, a `thinking`
toggle for `glm-N.M ≥ 4.5`) and `OpenAIAPIFormat`'s `gpt-5`/`o1`/`o3`/`o4` token-field rule. That
is the guessing the catalog wire reader removed everywhere else ([`wire.md`](wire.md)).

An endpoint now declares a `wire` block (`CustomEndpointWireSchema`) in the catalog's own
vocabulary, and `declared-wire.ts` turns it into a connection that goes through the same step 5w
as a catalog connection. With no block the documented defaults apply: the transport's API,
`max_tokens` (`max_output_tokens` on Responses), and no reasoning field. The schema refuses a
`wire.api` the transport cannot speak (Messages on `openai`, Chat on `anthropic`).

Bundled vendors with a catalog route (`together`, `fireworks`) are built from the catalog wire
first; the other bundled rows take the declared defaults.

## A user endpoint has no catalog route

A `customEndpoints` entry has no catalog route, whatever its name. Its route in the catalog never
supplies a URL, wire id, price, candidates or ownership. The request goes to the URL in the entry, with the
entry's key, and the model name is sent as the user typed it.

The name alone cannot decide this. A user entry named `together` or `fireworks` replaces the
bundled endpoint of that name, and `moonshotai` is a catalog name that no provider owns. All three
are in the binding tables of `catalog-route-bindings.ts`. Read by name, the entry took the public
host's URL and wire id from the catalog, and the request was signed with the key of the user's own
endpoint. The models list went to the public host the same way.

`isUserEndpoint` in that file reads the registered definition. `catalogRouteForProvider`,
`catalogRouteMatchesProvider` and `routingProvidersForRoute` apply it, so every reader that asks
about a provider gets the rule. It is read on each call.

A name keeps its first registration for the life of the process. See the next section.

Some reads keep the plain tables, because their argument is not a provider from the config:

- `catalogRouteMatchesSlug`: the catalog client reads by catalog slug. The picker lists Kimi's
  models under `moonshotai`, and a user endpoint of that name must not empty that list. The picker
  asks for no catalog rows for a user endpoint.
- `catalogReadProvidersForRoute` and `providerForCatalogRoute`: the probe map they build is written
  to disk and shared by every process. `getProbeModel` applies the rule when the map is read.
- `nativeProviderForVendor` and the Claude price readers: they take builtin providers only.

The account key of the bundled endpoint does not sign for the user's host either. The user entry's
key variable is `CUSTOM_<NAME>_KEY`, with no alias. An entry that names `${TOGETHER_API_KEY}` in its
own `apiKey` uses that key, because the user asked for it.

`user-endpoint-route.test.ts` checks this for every bound name a user entry can take, derived from
the tables, with a local server as the user's host and every other host refused.

## An endpoint that changes while claudish runs is refused

Handlers, routing chains, advisor panels and models lists hold what they built from an endpoint. If
a running process replaced the endpoint, one of them could pair the old host with the new key. So a
name has one registration per process (`endpoint-change.ts`), and a later registration never replaces
it.

| Edit in the config | What the running process does |
|---|---|
| A new name | Registers it. It works at once. |
| Another display name, description or models list | Applies it. |
| The same URL and key written another way: host case, default port, trailing slash, spaces around the key | Keeps serving. |
| A new value in the same variable or vault item | Keeps signing. The value is read as before. |
| Another base URL, path, API format, auth scheme, key source, or a header's name, spelling or value | Refuses the name. |
| The entry removed, invalid, or renamed by case only | Refuses the name. |
| A new entry over a bundled endpoint, whatever its case | Refuses the name. |
| A file that cannot be parsed | Changes nothing. A file that does not exist counts as an empty config. |

`modelPrefix`, `streamFormat` and the other `wire` fields are not compared, so a handler that exists
keeps the old value until a restart.

The base URL and the path are compared as two facts, because the LiteLLM transport ignores `apiPath`.
The key source is the literal key, the variable name or the `op://` reference. These facts are kept as
a salted hash, so no key is stored for the comparison.

The refusal is a 400: `Endpoint together changed in the config. Restart claudish to use it.` In the MCP
server it says `Restart Claude Code`, because Claude Code starts that server. `createProxyServer` knows
it from `hostMode: "mcp"`.

- **When an edit is seen.** The config is compared when a proxy starts and when the settings screen
  refreshes. Nothing watches the file. Until then the old registration is used as a whole, with its own
  host and its own key.
- **Where it is refused.** `ComposedHandler` asks at the start of a request, before it signs and
  again right before each send. The credential provider refuses before and after a key read. Handler
  building, models list discovery, `/v1/probe-discover` and `count_tokens` ask too.
- **A routing chain stops.** The answer carries `x-claudish-endpoint-changed`, and `hop-decision.ts`
  reads that marker before any wording. The next hop could bill another account, so the prompt does not
  move on. A changed endpoint that certainly never had a key is the exception: it was
  no hop before the change, so it is none after it. `describeReadiness` decides this without reading a
  vault, and any doubt counts as a key.
- **A child process.** A key read from a vault is written into `process.env`, and children inherit it.
  In a child that variable comes ahead of the entry's own key. So `isStrippedFromChildEnv` withholds a
  variable claudish filled itself when its endpoint no longer matches the config file at the spawn. A
  variable the user exported is passed on.
- **When it ends.** Put the entry back as it was, or restart. While a name is refused, each request
  reads the config file again. A file that cannot be read does not end the refusal.
- **A key on disk does not sign for a registered endpoint.** `op-source.ts` resolves the `op://`
  reference the endpoint was registered with, not the one now in the file.
- **A new name can be held back.** `my.api` and `my-api` read the same key variable. If one of them
  changed, the other is not registered until a restart.
