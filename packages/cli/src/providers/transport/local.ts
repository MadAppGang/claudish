/**
 * LocalProvider — transport for local OpenAI-compatible providers.
 *
 * Supports Ollama, LM Studio, vLLM, MLX, and custom local endpoints.
 *
 * Transport concerns:
 * - Health checks (Ollama /api/tags → /v1/models fallback)
 * - Context window auto-detection (Ollama /api/show, LM Studio /v1/models)
 * - Custom undici agent with 10-minute timeouts for slow local inference
 * - LocalModelQueue for GPU concurrency control
 * - Provider-specific error messages
 */

import { Agent } from "undici";
import { credentials } from "../../auth/credentials/authority.js";
import { credentialValuesFromRequest } from "../../handlers/shared/call-context.js";
import { classifyConnectionError, markOwnTimeout } from "../../handlers/shared/connection-error.js";
import { LocalModelQueue } from "../../handlers/shared/local-queue.js";
import { log } from "../../logger.js";
import {
  type LMStudioInstance,
  ensureLMStudioInstance,
  splitLMStudioDevice,
} from "../../providers/lmstudio-devices.js";
import { CUSTOM_URL_PROVIDER } from "../../providers/model-parser.js";
import { getProviderByName } from "../../providers/provider-definitions.js";
import type { LocalProvider as LocalProviderConfig } from "../../providers/provider-registry.js";
import { type SigningLease, acquireSigningLease } from "../../redact.js";
import { contextWindowLimit } from "../context-window-limit.js";
import {
  discoverViaLMStudio,
  discoverViaOllama,
  discoverViaOpenAIModels,
} from "./probe-discovery.js";
import type { ProviderTransport, StreamFormat } from "./types.js";

/** Placement errors kept for payloads not yet sent; older ones are dropped. */
const MAX_UNPLACED_ERRORS = 64;

// Custom undici agent with long timeouts for local LLM inference
// Default undici headersTimeout is 30s which is too short for prompt processing
const localProviderAgent = new Agent({
  headersTimeout: 600000, // 10 minutes for headers (prompt processing time)
  bodyTimeout: 600000, // 10 minutes for body (generation time)
  keepAliveTimeout: 30000, // 30 seconds keepalive
  keepAliveMaxTimeout: 600000,
});

const DISPLAY_NAMES: Record<string, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  vllm: "vLLM",
  mlx: "MLX",
  custom: "Custom",
  [CUSTOM_URL_PROVIDER]: "Custom URL",
};

/** Names of endpoints whose backend is not known from the name, so it is probed. */
const UNNAMED_BACKENDS: ReadonlySet<string> = new Set(["custom", CUSTOM_URL_PROVIDER]);

/**
 * Whether an `/api/tags` response has Ollama's `{models: [...]}` shape. A
 * non-2xx status or a body that is not JSON (a 200 HTML catch-all) is not
 * Ollama. Consumes the body.
 */
async function hasOllamaTagsShape(response: Response): Promise<boolean> {
  if (!response.ok) return false;
  try {
    const data = (await response.json()) as { models?: unknown } | null;
    return Array.isArray(data?.models);
  } catch {
    return false;
  }
}

/** How many redirects inside one server a request follows. */
const MAX_REDIRECTS = 5;

/**
 * `fetch` for a model named by its web address: a redirect is followed inside the
 * address's own origin only. One to another origin gets no request, because the user
 * chose the first server and the body is the conversation; the answer names it.
 */
export async function fetchWithinOrigin(url: string, init: RequestInit): Promise<Response> {
  const { origin } = new URL(url);
  let current = url;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const response = await fetch(current, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status > 399 || !location) return response;
    if (!URL.canParse(location, current)) return response;
    const next = new URL(location, current);
    await response.body?.cancel();
    if (next.origin !== origin) {
      return Response.json(
        {
          error: {
            message: `${origin} redirects to ${next.origin}, another server, so nothing was sent there. If you trust it, name it in --model.`,
          },
        },
        { status: 400 }
      );
    }
    current = next.href;
  }
  return Response.json(
    { error: { message: `${origin} redirected more than ${MAX_REDIRECTS} times.` } },
    { status: 400 }
  );
}

/** How long a placement is trusted before LM Studio is asked again (one `lms ps` costs about 250 ms). */
const PLACEMENT_RECHECK_MS = 10_000;

export class LocalTransport implements ProviderTransport {
  readonly name: string;
  readonly displayName: string;
  readonly streamFormat: StreamFormat = "openai-sse";

  private config: LocalProviderConfig;
  private modelName: string;
  /** The LM Link machine named by the model id's suffix. */
  private lmStudioDevice?: string;
  private lmStudioInstance?: Promise<LMStudioInstance>;
  /** When the current placement answered; undefined while it is still loading. */
  private lmStudioPlacedAt: number | undefined;
  /** Why the payload step could not place the model; `refreshAuth` fails the request with it. */
  private lmStudioPlacementError?: unknown;
  /** Errors of payloads whose placement failed, by the marker each payload names. */
  private readonly unplacedErrors = new Map<string, unknown>();
  private unplacedCount = 0;
  /** The signing leases of the `refreshAuth` calls now running; each probe adds its key. */
  private readonly probeLeases = new Set<SigningLease>();
  private concurrency?: number;
  /**
   * SUCCESS-ONLY latch: true once a probe has actually reached the server.
   * A FAILED probe must never set it — see the comment at the end of
   * `checkHealth()` for what setting it there made `refreshAuth()` return.
   */
  private healthChecked = false;
  private isHealthy = false;
  /**
   * The last error a health probe THREW, kept so `refreshAuth()` can hand it on
   * as a `cause`. `checkHealth()` catches its probe failures and only logs them;
   * without this field the syscall error — the sole evidence that this was a
   * failure to REACH the server rather than a server saying no — is destroyed
   * inside the catch, and `classifyConnectionError` returns `null` for every
   * ollama/lmstudio/vllm outage.
   */
  private lastProbeError: unknown;
  /** The URL of the probe that failed, for the same reason. */
  private lastProbeUrl: string | undefined;
  private _contextWindow = 32768;
  /** Cached result of the Ollama-backend probe; undefined until first probed. */
  private _isOllamaBackend?: boolean;

  /** The request client in place of `fetch`, for a raw URL only. */
  readonly fetch?: ProviderTransport["fetch"];

  constructor(config: LocalProviderConfig, modelName: string, options?: { concurrency?: number }) {
    this.config = config;
    if (config.name === CUSTOM_URL_PROVIDER) this.fetch = fetchWithinOrigin;
    if (config.name === "lmstudio") {
      const { model, device } = splitLMStudioDevice(modelName);
      this.modelName = model;
      this.lmStudioDevice = device;
    } else {
      this.modelName = modelName;
    }
    this.name = config.name;
    this.displayName = DISPLAY_NAMES[config.name] || "Local";
    this.concurrency = options?.concurrency;
    this._contextWindow = getProviderByName(config.name)?.unknownContextWindow ?? 32768;

    const limit = contextWindowLimit();
    if (limit !== undefined) {
      this._contextWindow = limit;
      log(`[${this.displayName}] Context window limit: ${limit}`);
    }

    if (this.concurrency !== undefined) {
      log(
        `[${this.displayName}] Concurrency: ${this.concurrency === 0 ? "unlimited" : this.concurrency}`
      );
    }
  }

  getEndpoint(): string {
    return `${this.config.baseUrl}${this.config.apiPath}`;
  }

  private probe(url: string, init: RequestInit): Promise<Response> {
    return this.fetch ? this.fetch(url, init) : fetch(url, init);
  }

  /** A server URL for a message or a log: a raw URL by its origin, since its path can carry a credential. */
  private shown(url: string): string {
    return this.config.name === CUSTOM_URL_PROVIDER ? new URL(url).origin : url;
  }

  /** The server's models list, beside its chat path. */
  private modelsUrl(): string {
    return `${this.config.baseUrl}${this.config.apiPath.replace(/\/chat\/completions$/, "/models")}`;
  }

  async getHeaders(): Promise<Record<string, string>> {
    // Local providers default to no auth. When the deployment requires it
    // (LM Studio "Reachable on local network", vLLM --api-key, remote Ollama
    // behind a reverse proxy), the user sets <PROVIDER>_API_KEY. For the four
    // known local providers the bearer token resolves through the credential
    // authority (env → config → op://) — the single source of truth. For a model
    // named by its web address the authority answers no headers, always. A "custom"
    // local endpoint (not registered in the authority) keeps its config.apiKey.
    if (this.config.name && this.config.name !== "custom") {
      const auth = await credentials.getRequestAuth(this.config.name, { model: "" });
      if (auth.headers.Authorization || auth.headers["x-api-key"]) {
        return { ...auth.headers };
      }
    }
    const headers: Record<string, string> = {};
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  async discoverProbeModel(exclude?: ReadonlySet<string>) {
    // Each local server gets the richest discovery surface it exposes:
    //   - Ollama: /api/ps (loaded) + /api/tags (all with size).
    //   - LM Studio: /api/v0/models with per-model loaded state, so we can
    //     pick a loaded model and avoid the "model loading error" 400 that
    //     happens when LM Studio fails to JIT-load a downloaded-but-cold
    //     model. Falls back to /v1/models if /api/v0 isn't available.
    //   - vLLM / MLX: plain /v1/models — no loaded-state distinction.
    const cacheKey = {
      key: `${this.config.name}:${this.config.baseUrl}`,
      displayName: this.displayName,
      exclude,
      hasApiKey: Boolean(this.config.apiKey),
    };
    if (await this.isOllamaBackend()) {
      return discoverViaOllama(this.config.baseUrl, {
        ...cacheKey,
        key: `ollama:${this.config.baseUrl}`,
      });
    }
    if (this.config.name === "lmstudio") {
      return discoverViaLMStudio(this.config.baseUrl, await this.getHeaders(), cacheKey);
    }
    return discoverViaOpenAIModels(this.modelsUrl(), await this.getHeaders(), cacheKey);
  }

  getRequestInit(): Record<string, any> {
    return {
      // @ts-ignore - undici dispatcher for long-timeout local inference
      dispatcher: localProviderAgent,
      signal: AbortSignal.timeout(600000), // 10 minutes
    };
  }

  async getExtraPayloadFields(): Promise<Record<string, any>> {
    if (this.lmStudioDevice) {
      // The payload is built before `refreshAuth`, so the instance is resolved
      // here. A failure must not throw from payload building: `refreshAuth`
      // reports it after the health check has classified an outage. An error kept
      // from an earlier request belongs to that request: a failed health check
      // ends it before `confirmPlacement` reads the error.
      this.lmStudioPlacementError = undefined;
      try {
        return { model: (await this.placeOnDevice()).instanceId };
      } catch (error) {
        this.lmStudioPlacementError = error;
        this.lmStudioInstance = undefined;
        return { model: this.markUnplaced(error) };
      }
    }
    // Ollama defaults to 2048 context and silently truncates, so set it
    // explicitly for any endpoint that is actually an Ollama server, not only
    // the one literally named "ollama".
    if (await this.isOllamaBackend()) {
      const numCtx = Math.max(this._contextWindow, 32768);
      log(`[${this.displayName}] Setting num_ctx: ${numCtx} (detected: ${this._contextWindow})`);
      return { options: { num_ctx: numCtx } };
    }
    return {};
  }

  async enqueueRequest(
    fetchFn: () => Promise<Response>,
    opts?: { signal?: AbortSignal }
  ): Promise<Response> {
    if (!LocalModelQueue.isEnabled()) return fetchFn();
    return LocalModelQueue.getInstance().enqueue(
      fetchFn,
      this.name,
      this.concurrency,
      opts?.signal
    );
  }

  /**
   * Health check + context window fetch on first request.
   * Throws on failure so ComposedHandler can return an error response.
   */
  async refreshAuth(): Promise<void> {
    await this.underProbeLease(() => this.refreshAuthUnderLease());
  }

  /**
   * Asks the server for the model's context window, for a launch that sizes the session
   * before its first request. `getContextWindow()` then answers the server's value, or
   * the one this transport counts with when the server states none or is off.
   */
  async detectContextWindow(): Promise<void> {
    await this.underProbeLease(() => this.fetchContextWindow());
  }

  /**
   * The probes sign with the key, and what they log is written before the
   * request's own lease registers it. Each probe adds the key it signs with to
   * this lease (see `probeHeaders`), so every line it logs is masked.
   */
  private async underProbeLease(work: () => Promise<void>): Promise<void> {
    const lease = acquireSigningLease();
    this.probeLeases.add(lease);
    try {
      await work();
    } finally {
      this.probeLeases.delete(lease);
      lease.release();
    }
  }

  private async refreshAuthUnderLease(): Promise<void> {
    if (this.healthChecked) {
      await this.confirmPlacement();
      return;
    }

    const healthy = await this.checkHealth();
    if (!healthy) {
      if (this.lmStudioPlacementError !== undefined) {
        // The connection recovery signs again without building the payload again, and
        // this payload still names `model~machine`. It cannot be sent; say why.
        this.lmStudioPlacementError = new Error(
          `LM Studio was not reachable when this request was built, so ${this.modelName} was not placed on ${this.lmStudioDevice}. Send the message again.`
        );
      }
      // `{ cause }` is the whole point. `classifyConnectionError` walks `.code`
      // and then the `.cause` chain to depth 8; the sentence below carries
      // neither a code nor any phrase the message fallback matches, so a bare
      // `new Error(msg)` classified as `null` and a stopped Ollama reached
      // ComposedHandler's refreshAuth catch as an unclassified failure — 401,
      // which `isRetryableError` treats as retryable, walking the user down the
      // fallback chain and onto metered billing while their own machine was
      // simply not running the server.
      throw Object.assign(
        new Error(this.getConnectionErrorMessage(), {
          cause: this.lastProbeError,
        }),
        { claudishEndpoint: this.shown(this.lastProbeUrl ?? this.config.baseUrl) }
      );
    }

    await this.fetchContextWindow();
    await this.confirmPlacement();
  }

  /**
   * The instance on the machine the model id names. The answer is checked again
   * once it is `PLACEMENT_RECHECK_MS` old, because LM Studio may unload it and
   * serve the same name from another machine.
   */
  private placeOnDevice(): Promise<LMStudioInstance> {
    // The age counts from the answer, never from the start: a cold load can take minutes,
    // and a placement still loading is never dropped.
    const placedAt = this.lmStudioPlacedAt;
    if (
      this.lmStudioInstance &&
      placedAt !== undefined &&
      Date.now() - placedAt > PLACEMENT_RECHECK_MS
    ) {
      this.lmStudioInstance = undefined;
    }
    if (this.lmStudioInstance) return this.lmStudioInstance;
    this.lmStudioPlacedAt = undefined;
    // The load signs like a chat request: the key may live in the config or 1Password.
    const pending: Promise<LMStudioInstance> = this.getHeaders()
      .then((headers) =>
        ensureLMStudioInstance({
          baseUrl: this.config.baseUrl,
          model: this.modelName,
          device: this.lmStudioDevice as string,
          contextLength:
            contextWindowLimit() ?? getProviderByName(this.config.name)?.unknownContextWindow,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          log,
        })
      )
      .then((instance) => {
        if (this.lmStudioInstance === pending) this.lmStudioPlacedAt = Date.now();
        return instance;
      });
    this.lmStudioInstance = pending;
    return pending;
  }

  /** Fails the request when the model could not be placed; the next request tries again. */
  private async confirmPlacement(): Promise<void> {
    if (!this.lmStudioDevice) return;
    if (this.lmStudioPlacementError !== undefined) {
      // Kept until the next payload is built: this one still names `model~machine`,
      // and no retry of the signing step can send it. A connection failure is
      // reported without its cause, so the connection hold does not wait to retry it.
      const error = this.lmStudioPlacementError;
      if (classifyConnectionError(error) === null) throw error;
      throw new Error(
        `LM Studio could not be reached while ${this.modelName} was placed on ${this.lmStudioDevice}. Send the message again.`
      );
    }
    let instance: LMStudioInstance;
    try {
      instance = await this.placeOnDevice();
    } catch (error) {
      this.lmStudioInstance = undefined;
      throw error;
    }
    if (instance.contextLength) {
      this._contextWindow = Math.min(
        instance.contextLength,
        contextWindowLimit() ?? instance.contextLength
      );
    }
  }

  /**
   * The model a payload names when its placement failed: a value no LM Studio
   * identifier takes (it holds a space), under which this request's own error is
   * kept. The payload is the one record that belongs to its own request; one
   * transport serves concurrent requests, so a transport field cannot say which
   * request's placement failed.
   */
  private markUnplaced(error: unknown): string {
    const marker = `${this.modelName}~${this.lmStudioDevice} (not placed #${++this.unplacedCount})`;
    this.unplacedErrors.set(marker, error);
    while (this.unplacedErrors.size > MAX_UNPLACED_ERRORS) {
      const oldest = this.unplacedErrors.keys().next().value;
      if (oldest === undefined) break;
      this.unplacedErrors.delete(oldest);
    }
    return marker;
  }

  /** Refuses a payload whose placement failed, with that request's own error. */
  transformPayload(payload: any): any {
    const model = payload?.model;
    if (typeof model !== "string" || !model.endsWith(")") || !model.includes(" (not placed #")) {
      return payload;
    }
    const error = this.unplacedErrors.get(model);
    this.unplacedErrors.delete(model);
    if (error !== undefined && classifyConnectionError(error) === null) throw error;
    throw new Error(
      `LM Studio could not be reached while ${this.modelName} was placed on ${this.lmStudioDevice}. Send the message again.`
    );
  }

  getContextWindow(): number {
    return this._contextWindow;
  }

  /** Expose config for adapter access */
  getConfig(): LocalProviderConfig {
    return this.config;
  }

  // ─── Health checks ──────────────────────────────────────────────────

  /**
   * Whether this endpoint is actually an Ollama server, so the Ollama-only
   * treatment (num_ctx injection, /api/show context detection, /api/tags model
   * discovery) reaches a custom endpoint pointed at Ollama under a different
   * name, not just the provider literally named "ollama".
   *
   * The literal "ollama" provider is authoritative and answers without a probe;
   * any other recognized local provider (LM Studio, vLLM, MLX) names its own
   * backend and is never Ollama. Only an endpoint named by its address is probed
   * once against Ollama's /api/tags, whose {models:[...]} shape a generic
   * OpenAI-compatible server does not return. The result is cached, and a
   * network failure is treated as "not Ollama" rather than thrown.
   *
   * `checkHealth()` sends the same GET first and records its answer here, so
   * after a passing health check this method issues no request of its own.
   */
  private async isOllamaBackend(): Promise<boolean> {
    if (this.config.name === "ollama") return true;
    if (!UNNAMED_BACKENDS.has(this.config.name) && this.config.name in DISPLAY_NAMES) return false;
    if (this._isOllamaBackend !== undefined) return this._isOllamaBackend;

    try {
      const response = await this.probe(`${this.config.baseUrl}/api/tags`, {
        method: "GET",
        headers: await this.probeHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      this._isOllamaBackend = await hasOllamaTagsShape(response);
    } catch {
      this._isOllamaBackend = false;
    }
    log(
      `[${this.displayName}] Ollama backend probe (${this.shown(this.config.baseUrl)}): ${this._isOllamaBackend}`
    );
    return this._isOllamaBackend;
  }

  /**
   * The key for the server's own probes. A server that requires it answers an
   * unsigned probe 401, which reads as "not running". A key that cannot be read
   * leaves the probe unsigned, so the health check still reports the outage.
   */
  private async probeHeaders(): Promise<Record<string, string>> {
    const headers = await this.getHeaders().catch(() => ({}));
    // Registered before the probe sends them: a lookup can fail once and succeed
    // later, so each probe's own key is what must be masked.
    const values = credentialValuesFromRequest(headers);
    for (const lease of this.probeLeases) lease.add(values);
    return headers;
  }

  private async checkHealth(): Promise<boolean> {
    if (this.healthChecked) return this.isHealthy;

    // Each probe attempt starts from a clean slate: a stale error from an
    // earlier attempt must never be handed on as this failure's cause.
    this.lastProbeError = undefined;
    this.lastProbeUrl = undefined;

    // Try Ollama-specific health check first
    const healthUrl = `${this.config.baseUrl}/api/tags`;
    try {
      log(`[${this.displayName}] Trying health check: ${this.shown(healthUrl)}`);
      const response = await this.probe(healthUrl, {
        method: "GET",
        headers: await this.probeHeaders(),
        signal: AbortSignal.timeout(5000),
      });

      // An HTTP answer settles the Ollama question too; a network failure
      // does not, so it leaves the cache for the probe to fill later.
      this._isOllamaBackend ??= await hasOllamaTagsShape(response);
      if (response.ok) {
        this.isHealthy = true;
        this.healthChecked = true;
        log(`[${this.displayName}] Health check passed (/api/tags)`);
        return true;
      }
      log(`[${this.displayName}] /api/tags returned ${response.status}, trying /v1/models`);
    } catch (e: any) {
      // KEEP the error, do not merely log it. See `lastProbeError`'s docs: this
      // catch is where the connect evidence used to die.
      //
      // `markOwnTimeout` because the probe's 5 s ceiling is OURS: we asked "is
      // anything there" and got no answer inside a window we chose, which is a
      // reachability fact. Untagged, a `TimeoutError` is now deliberately
      // unclassified — see `connection-error.ts`'s `NAME_KIND` header for the
      // billing reason a transport's own inference ceiling must not be one.
      this.lastProbeError = markOwnTimeout(e);
      this.lastProbeUrl = healthUrl;
      log(`[${this.displayName}] /api/tags failed: ${e?.message || e}, trying /v1/models`);
    }

    // Try generic OpenAI-compatible health check
    const modelsUrl = this.modelsUrl();
    try {
      log(`[${this.displayName}] Trying health check: ${this.shown(modelsUrl)}`);
      const response = await this.probe(modelsUrl, {
        method: "GET",
        headers: await this.probeHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        this.isHealthy = true;
        this.healthChecked = true;
        log(`[${this.displayName}] Health check passed (/v1/models)`);
        return true;
      }
      log(`[${this.displayName}] /v1/models returned ${response.status}`);
      // Nothing is known about a server named by its address except that it speaks
      // Chat Completions: it may list no models. It answered, so it is running, and
      // the request itself reports anything else.
      if (this.config.name === CUSTOM_URL_PROVIDER) {
        this.isHealthy = true;
        this.healthChecked = true;
        return true;
      }
    } catch (e: any) {
      // Tagged for the same reason as the /api/tags probe above.
      this.lastProbeError = markOwnTimeout(e);
      this.lastProbeUrl = modelsUrl;
      log(`[${this.displayName}] /v1/models failed: ${e?.message || e}`);
    }

    // `healthChecked` latches SUCCESS ONLY. It used to be set here too, and
    // that made a retried `refreshAuth()` a LIE: `refreshAuth` opens with
    // `if (this.healthChecked) return;`, so the second call issued no probe and
    // DID NOT THROW — it returned successfully for a server that was still
    // dead. Harmless while nothing called it twice inside a request; the moment
    // a retry ladder does, attempt 2 resolves instantly, the episode closes as
    // "recovered", and a recovery record is written for an outage that never
    // ended, while the real failure re-appears milliseconds later from the
    // fetch path as a second, unrelated-looking episode.
    //
    // Three consequences of the fix, all wanted:
    //   - a retried refreshAuth() RE-PROBES, which is the entire point;
    //   - a dead local server costs one extra probe per request instead of
    //     latching unhealthy for the process lifetime. Against a refused
    //     loopback port that probe returns in ~1 ms;
    //   - a recovered server now runs fetchContextWindow(). Today it never
    //     does: the failed probe latched the flag that guards it, so the
    //     provider served forever on a stale context window.
    this.isHealthy = false;
    log(`[${this.displayName}] Health check FAILED - provider not available`);
    return false;
  }

  // ─── Context window auto-detection ──────────────────────────────────

  private async fetchContextWindow(): Promise<void> {
    if (contextWindowLimit() !== undefined) return;

    log(`[${this.displayName}] Fetching context window...`);
    if (await this.isOllamaBackend()) {
      await this.fetchOllamaContextWindow();
    } else if (this.lmStudioDevice) {
      log(`[${this.displayName}] Context window comes from the instance on ${this.lmStudioDevice}`);
    } else if (this.config.name === "lmstudio") {
      await this.fetchLMStudioContextWindow();
    } else {
      await this.fetchListedContextWindow();
    }
  }

  /** `max_model_len` of the model's row in the OpenAI models list, which vLLM states. */
  private async fetchListedContextWindow(): Promise<void> {
    try {
      const response = await this.probe(this.modelsUrl(), {
        method: "GET",
        headers: await this.probeHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        const list = (await response.json()) as {
          data?: Array<{ id?: string; max_model_len?: number }>;
        };
        const served = list.data?.find((row) => row.id === this.modelName)?.max_model_len;
        if (typeof served === "number" && served > 0) this._contextWindow = served;
      }
    } catch {
      // The server lists no models: the default stays.
    }
    log(`[${this.displayName}] Context window: ${this._contextWindow}`);
  }

  private async fetchOllamaContextWindow(): Promise<void> {
    try {
      const response = await this.probe(`${this.config.baseUrl}/api/show`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(await this.probeHeaders()) },
        body: JSON.stringify({ name: this.modelName }),
        signal: AbortSignal.timeout(3000),
      });

      if (response.ok) {
        const data = (await response.json()) as any;
        let ctxFromInfo = data.model_info?.["general.context_length"];

        // Search for {arch}.context_length if not found at general.context_length
        if (!ctxFromInfo && data.model_info) {
          for (const key of Object.keys(data.model_info)) {
            if (key.endsWith(".context_length")) {
              ctxFromInfo = data.model_info[key];
              break;
            }
          }
        }

        const ctxFromParams = data.parameters?.match(/num_ctx\s+(\d+)/)?.[1];
        if (ctxFromInfo) {
          this._contextWindow = Number.parseInt(String(ctxFromInfo), 10);
        } else if (ctxFromParams) {
          this._contextWindow = Number.parseInt(ctxFromParams, 10);
        } else {
          log(`[${this.displayName}] No context info found, using default: ${this._contextWindow}`);
        }
        if (ctxFromInfo || ctxFromParams) {
          log(`[${this.displayName}] Context window: ${this._contextWindow}`);
        }
      }
    } catch {
      // Use default context window
    }
  }

  private async fetchLMStudioContextWindow(): Promise<void> {
    try {
      const response = await this.probe(`${this.config.baseUrl}/api/v0/models`, {
        method: "GET",
        headers: await this.probeHeaders(),
        signal: AbortSignal.timeout(3000),
      });

      if (response.ok) {
        const data = (await response.json()) as any;
        log(`[${this.displayName}] Models response: ${JSON.stringify(data).slice(0, 500)}`);

        const models = data.data || [];
        const targetModel =
          models.find((m: any) => m.id === this.modelName) ||
          models.find((m: any) => m.id?.endsWith(`/${this.modelName}`)) ||
          models.find((m: any) => this.modelName.includes(m.id));

        const ctxLength = targetModel?.loaded_context_length;
        if (typeof ctxLength === "number" && ctxLength > 0) {
          this._contextWindow = ctxLength;
          log(`[${this.displayName}] Context window from model: ${this._contextWindow}`);
          return;
        }
        const maxLength = targetModel?.max_context_length;
        if (typeof maxLength === "number" && maxLength > 0 && maxLength < this._contextWindow) {
          this._contextWindow = maxLength;
          log(`[${this.displayName}] Context window from model maximum: ${maxLength}`);
          return;
        }

        log(`[${this.displayName}] Using default context window: ${this._contextWindow}`);
      }
    } catch (e: any) {
      log(
        `[${this.displayName}] Failed to fetch model info: ${e?.message || e}. Using default: ${this._contextWindow}`
      );
    }
  }

  // ─── Error messages ─────────────────────────────────────────────────

  private getConnectionErrorMessage(): string {
    switch (this.config.name) {
      case "ollama":
        return `Cannot connect to Ollama at ${this.config.baseUrl}. Make sure Ollama is running with: ollama serve`;
      case "lmstudio":
        return `Cannot connect to LM Studio at ${this.config.baseUrl}. Make sure LM Studio server is running.`;
      case "vllm":
        return `Cannot connect to vLLM at ${this.config.baseUrl}. Make sure vLLM server is running.`;
      default:
        return `Cannot connect to ${this.displayName} at ${this.shown(this.config.baseUrl)}. Make sure the server is running.`;
    }
  }
}
