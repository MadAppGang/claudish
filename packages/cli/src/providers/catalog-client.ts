import { log } from "../logger.js";
import type { AggregatorEntry } from "../model-loader.js";
import {
  type CachedSubscriptionPlan,
  type DiskCacheV3,
  type SlimModelEntry,
  isCachedSubscriptionPlan,
  isSlimModelEntry,
  readAllModelsCache,
  readDiskCatalog,
  reconcileWires,
  writeAllModelsCache,
  writeRouteRegistry,
} from "./all-models-cache.js";
import { catalogUrl, plansUrl } from "./catalog-endpoints.js";
import {
  type Reachability,
  _resetCatalogReachabilityForTest,
  awaitCatalogVerdict,
  bundledListEnabled,
  catalogReachability,
  catalogWarmDisabledFor,
  noteCatalogContact,
  noteRefreshSettled,
} from "./catalog-reachability.js";
import { catalogRouteMatchesProvider } from "./catalog-route-bindings.js";
import { CATALOG_V3_ACCEPT, type CatalogV3Envelope, parseCatalogV3Envelope } from "./catalog-v3.js";
import {
  type CachedRouteRegistry,
  type RouteRegistry,
  isRouteRegistry,
} from "./connection-wire.js";
import { allConnections, isOptInWireId, splitOptInConnections } from "./content-use.js";
import { implicitEffortWireId, publishedEffortWireId } from "./model-id-effort.js";
import { _clearChatCapabilityIndex } from "./transport/probe-discovery.js";

const MAX_CATALOG_PAGES = 40;
const CATALOG_PAGE_LIMIT = 1000;

/** `queryModels?catalog=routes&generationId=<id>` on the same host as the model list. */
export function buildRoutesUrl(modelsUrl: string, generationId: string): string {
  const url = new URL(modelsUrl);
  url.search = "";
  url.searchParams.set("catalog", "routes");
  url.searchParams.set("generationId", generationId);
  return url.toString();
}

export type DiskCache = DiskCacheV3;

export type RefreshOutcome =
  | { kind: "refreshed"; modelCount: number; catalogGenerationId?: string; pages?: number }
  | {
      kind: "fetch_failed";
      reason:
        | "timeout"
        | "network"
        | "http_error"
        | "empty"
        | "disabled"
        | "generation_mismatch"
        | "incomplete";
    }
  | { kind: "incompatible"; serverContractVersion: number | null };

export interface ModelResolutionResult {
  resolvedId: string;
  wasResolved: boolean;
  sourceLabel: string;
}

/** The catalog routing reads right now, and where it came from. */
export interface CatalogSnapshot {
  entries: SlimModelEntry[];
  /** The subscription plans of the same generation as `entries`. */
  plans: CachedSubscriptionPlan[];
  origin: "disk" | "bundled";
  generationId: string;
}

let _memCache: Omit<CatalogSnapshot, "origin"> | null = null;
let _catalogSnapshotForTest: CatalogSnapshot | null | undefined;
let _warmPromise: Promise<void> | null = null;
/** The refresh `_warmPromise` waits on, running or finished, with its outcome. */
let _warmRefresh: Promise<RefreshOutcome> | null = null;

/**
 * The catalog of the default path, disk or bundled. Only a disk catalog is
 * memoized: a bundled snapshot must stop answering the moment a catalog exists.
 */
export function getCatalogSnapshot(): CatalogSnapshot | null {
  if (_catalogSnapshotForTest !== undefined) return _catalogSnapshotForTest;
  if (_memCache) return { ..._memCache, origin: "disk" };

  const cache = readAllModelsCache();
  if (!cache || cache.entries.length === 0) return null;
  const { entries, plans, catalogGenerationId: generationId } = cache;
  if (cache.origin === "bundled") return { entries, plans, origin: "bundled", generationId };
  _memCache = { entries, plans, generationId };
  return { ..._memCache, origin: "disk" };
}

export function getCatalogEntries(): SlimModelEntry[] | null {
  return getCatalogSnapshot()?.entries ?? null;
}

/** Where the default path's catalog comes from right now. */
export function catalogOrigin(): "disk" | "bundled" | "none" {
  return getCatalogSnapshot()?.origin ?? "none";
}

type AnthropicTier = "opus" | "sonnet" | "haiku";

/** The newest `claude-<tier>-*` entry `accept` takes. */
function latestAnthropicTierEntry(
  tier: AnthropicTier,
  accept: (entry: SlimModelEntry) => boolean
): SlimModelEntry | null {
  // The disk catalog only: a recommended subset could name an older id as "latest".
  const snapshot = getCatalogSnapshot();
  if (snapshot?.origin !== "disk") return null;
  const { entries } = snapshot;
  const family = new RegExp(`^claude-${tier}-`, "i");
  const matches = entries.filter((entry) => family.test(entry.modelId) && accept(entry));
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const byDate = (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "");
    if (byDate !== 0) return byDate;
    const aFast = /-fast$/i.test(a.modelId) ? 1 : 0;
    const bFast = /-fast$/i.test(b.modelId) ? 1 : 0;
    if (aFast !== bFast) return aFast - bFast;
    return b.modelId.localeCompare(a.modelId);
  });
  return matches[0];
}

/** The newest `claude-<tier>-*` id `accept` takes (every id, by default). */
export function latestAnthropicTierModelId(
  tier: AnthropicTier,
  accept: (modelId: string, entry: SlimModelEntry) => boolean = () => true
): string | null {
  return latestAnthropicTierEntry(tier, (entry) => accept(entry.modelId, entry))?.modelId ?? null;
}

/**
 * The newest `claude-<tier>-*` entry to use when the user named no model: a
 * content-use opt-in id is never the answer, whatever `accept` takes.
 */
export function implicitAnthropicTierEntry(
  tier: AnthropicTier,
  accept: (entry: SlimModelEntry) => boolean = () => true
): SlimModelEntry | null {
  return latestAnthropicTierEntry(tier, (entry) => !isOptInWireId(entry.modelId) && accept(entry));
}

export function isCatalogWarm(): boolean {
  return _memCache !== null && _memCache.entries.length > 0;
}

export function _setCatalogEntriesForTest(
  entries: SlimModelEntry[] | null,
  opts: {
    origin?: CatalogSnapshot["origin"];
    generationId?: string;
    plans?: CachedSubscriptionPlan[];
  } = {}
): void {
  // The same normalisation as every other way entries reach memory, so a test
  // seeds exactly what production reads (`content-use.ts`).
  _catalogSnapshotForTest = entries
    ? {
        entries: entries.map(splitOptInConnections),
        plans: opts.plans ?? [],
        origin: opts.origin ?? "disk",
        generationId: opts.generationId ?? "test-generation",
      }
    : null;
}

export function _resetCatalogClient(): void {
  _catalogSnapshotForTest = undefined;
  _memCache = null;
  _warmPromise = null;
  _warmRefresh = null;
  _resetCatalogReachabilityForTest();
}

/** Every wire id the entry publishes, opt-in included: an exact reverse lookup. */
function allExternalIds(entry: SlimModelEntry): string[] {
  return allConnections(entry).flatMap((connection) =>
    typeof connection.externalModelId === "string" ? [connection.externalModelId] : []
  );
}

/**
 * A wire id that redirects over time, e.g. OpenRouter's `~moonshotai/kimi-latest`
 * ("always redirects to the latest model in the Kimi family"). Today it may land on
 * the same model as the exact id; the day the vendor ships a successor it lands
 * somewhere else, silently.
 */
export function isMovingPointer(wireId: string): boolean {
  const lastSegment = wireId.split("/").pop() ?? wireId;
  return wireId.startsWith("~") || /(^|-)latest$/i.test(lastSegment);
}

/**
 * The wire id to send `provider` for a catalog model.
 *
 * The catalog can publish several connections to one provider for one model: the
 * exact id and a moving pointer. A user who asked for a pinned model gets the EXACT
 * id — never a pointer claudish chose for them, because a pointer is the vendor's
 * alias, not the model they named. Taking the first matching row, as this once did,
 * sent `~moonshotai/kimi-latest` for `kimi-k3` because the catalog happened to list
 * the pointer first. With no exact id the answer is null, not the pointer.
 *
 * A model whose own canonical id is pointer-shaped (`chatgpt-4o-latest`) is the one
 * case where a pointer-shaped wire id is exactly what was asked for.
 */
export function externalIdFor(entry: SlimModelEntry, provider: string): string | null {
  const wireIds = (entry.aggregators ?? []).flatMap((candidate) =>
    candidate.routeStatus === "mapped" &&
    catalogRouteMatchesProvider(candidate.route, provider) &&
    typeof candidate.externalModelId === "string"
      ? [candidate.externalModelId]
      : []
  );
  if (wireIds.length === 0) return null;
  if (isMovingPointer(entry.modelId)) return wireIds[0] ?? null;
  return wireIds.find((wireId) => !isMovingPointer(wireId)) ?? null;
}

/**
 * Whether `entry` maps `wireId` exactly on a route bound to `provider`, opt-in rows
 * included: as a connection's `externalModelId`, or as an id its effort map
 * (`modelIdEffort`) lists for a level or for `off`. An effort-map id is a wire id
 * the connection publishes in its own right, so it is sent as typed and never
 * folded back into the base through an alias.
 */
function publishesWireIdFor(entry: SlimModelEntry, provider: string, wireId: string): boolean {
  return allConnections(entry).some(
    (connection) =>
      connection.routeStatus === "mapped" &&
      catalogRouteMatchesProvider(connection.route, provider) &&
      (connection.externalModelId === wireId || effortMapListsWireId(connection, wireId))
  );
}

/** Whether a connection's effort map lists `wireId` as a level's id or as `off`. */
function effortMapListsWireId(connection: AggregatorEntry, wireId: string): boolean {
  return publishedEffortWireId(connection, wireId) === wireId;
}

/**
 * {@link publishesWireIdFor} for a name routing chooses a provider for: ordinary
 * connections only (`aggregators`), and an effort-map id only when it does not
 * opt content in. A content-use opt-in id is never kept as typed here, so the
 * steps of {@link resolveExternalId} after the exact one choose the base.
 */
function publishesImplicitWireIdFor(
  entry: SlimModelEntry,
  provider: string,
  wireId: string
): boolean {
  return (entry.aggregators ?? []).some(
    (connection) =>
      connection.routeStatus === "mapped" &&
      catalogRouteMatchesProvider(connection.route, provider) &&
      (connection.externalModelId === wireId || implicitEffortWireId(connection, wireId) === wireId)
  );
}

/**
 * The wire id for a model spec typed with its provider (`meta@<id>`, a
 * `provider@model` routing entry): an id the provider publishes, opt-in rows
 * included, is sent verbatim. A content-use opt-in id (`isOptInWireId`) is
 * always sent verbatim: no later step rewrites it to another id, whichever
 * provider's connection or effort map lists it.
 */
export function resolveExternalId(
  userInput: string,
  provider: string,
  cachePath?: string
): string | null {
  return resolveWireId(userInput, provider, cachePath, "explicit");
}

/**
 * The wire id for a name whose provider routing chose (a provider-only routing
 * entry, which names no model). A content-use opt-in id is never sent: an id
 * this provider's own effort map lists resolves to that connection's base id,
 * an id two entries list that way resolves to nothing, and another provider's
 * effort map is never read.
 */
export function resolveImplicitExternalId(
  userInput: string,
  provider: string,
  cachePath?: string
): string | null {
  return resolveWireId(userInput, provider, cachePath, "implicit");
}

/**
 * `explicit`: the user typed the provider with the name. `implicit`: routing
 * chose the provider, so the answer is never a content-use opt-in id.
 */
type WireIdResolution = "explicit" | "implicit";

/** What the provider-bound effort-map step decided for an implicit name. */
type EffortMapOwner = { kind: "none" } | { kind: "ambiguous" } | { kind: "one"; wireId: string };

/**
 * The base id of the entry whose mapped connection on `provider` lists `wireId`
 * in its effort map. Only this provider's connections count; owners with two
 * different base ids are ambiguous.
 */
function effortMapOwnerFor(
  entries: SlimModelEntry[],
  provider: string,
  wireId: string
): EffortMapOwner {
  const baseIds = new Set<string>();
  for (const entry of entries) {
    const owns = allConnections(entry).some(
      (connection) =>
        connection.routeStatus === "mapped" &&
        catalogRouteMatchesProvider(connection.route, provider) &&
        effortMapListsWireId(connection, wireId)
    );
    if (!owns) continue;
    const baseId = externalIdFor(entry, provider);
    if (baseId) baseIds.add(baseId);
  }
  const [first, ...rest] = baseIds;
  if (first === undefined) return { kind: "none" };
  if (rest.length > 0) return { kind: "ambiguous" };
  return { kind: "one", wireId: first };
}

/**
 * The steps of {@link resolveWireId} that answer before any model-id, alias,
 * reverse or suffix lookup; `undefined` leaves the name to those lookups.
 *
 * 1. An id this provider publishes, typed exactly, is its own answer. On the
 *    explicit path opt-in rows count too: this is how
 *    `meta@muse-spark-1.3-contributor` is sent verbatim.
 * 2. Explicit: any other content-use opt-in id is sent as typed, so no lookup
 *    rewrites it. Implicit: an id this provider's own effort map lists names
 *    its entry, before a model id or alias of the same spelling can, and an id
 *    two entries list that way has no answer.
 */
function answerBeforeLookup(
  entries: SlimModelEntry[],
  provider: string,
  userInput: string,
  resolution: WireIdResolution
): string | null | undefined {
  const publishesExactly =
    resolution === "explicit" ? publishesWireIdFor : publishesImplicitWireIdFor;
  if (entries.some((entry) => publishesExactly(entry, provider, userInput))) return userInput;

  if (resolution === "explicit") return isOptInWireId(userInput) ? userInput : undefined;
  const owner = effortMapOwnerFor(entries, provider, userInput);
  if (owner.kind === "one") return owner.wireId;
  return owner.kind === "ambiguous" ? null : undefined;
}

function resolveWireId(
  userInput: string,
  provider: string,
  cachePath: string | undefined,
  resolution: WireIdResolution
): string | null {
  const entries = cachePath ? readAllModelsCache(cachePath)?.entries : getCatalogEntries();

  if (userInput.includes("/")) {
    if (entries?.some((entry) => allExternalIds(entry).includes(userInput))) return userInput;
    return userInput;
  }
  if (!entries) return null;

  const answered = answerBeforeLookup(entries, provider, userInput, resolution);
  if (answered !== undefined) return answered;

  // Every step below CHOOSES a wire id, and a chosen one is never a content-use
  // opt-in (`content-use.ts`).
  const byModelId = entries.find((entry) => entry.modelId === userInput);
  if (byModelId) return externalIdFor(byModelId, provider);

  const byAlias = entries.find((entry) => entry.aliases.includes(userInput));
  if (byAlias) {
    const resolved = externalIdFor(byAlias, provider);
    if (resolved) return resolved;
  }

  for (const entry of entries) {
    if (allExternalIds(entry).includes(userInput)) {
      const resolved = externalIdFor(entry, provider);
      if (resolved) return resolved;
    }
  }

  const suffix = `/${userInput}`;
  for (const entry of entries) {
    const resolved = externalIdFor(entry, provider);
    if (resolved?.endsWith(suffix)) return resolved;
  }

  const lowerSuffix = suffix.toLowerCase();
  for (const entry of entries) {
    const resolved = externalIdFor(entry, provider);
    if (resolved?.toLowerCase().endsWith(lowerSuffix)) return resolved;
  }
  return null;
}

export function resolveModelNameSync(
  userInput: string,
  targetProvider: string
): ModelResolutionResult {
  if (targetProvider !== "openrouter" && userInput.includes("/")) {
    return { resolvedId: userInput, wasResolved: false, sourceLabel: "passthrough" };
  }
  const resolved = resolveExternalId(userInput, targetProvider);
  if (!resolved || resolved === userInput) {
    return { resolvedId: userInput, wasResolved: false, sourceLabel: "passthrough" };
  }
  return { resolvedId: resolved, wasResolved: true, sourceLabel: `${targetProvider} catalog` };
}

export function resolveTargetForCatalog(
  target: string,
  isExplicitProvider: boolean,
  model: string,
  provider: string,
  resolve: (model: string, provider: string) => ModelResolutionResult = resolveModelNameSync
): { target: string; resolution: ModelResolutionResult | null } {
  if (!isExplicitProvider) return { target, resolution: null };
  const resolution = resolve(model, provider);
  return {
    target: resolution.wasResolved ? `${provider}@${resolution.resolvedId}` : target,
    resolution,
  };
}

export function logResolution(
  userInput: string,
  result: ModelResolutionResult,
  quiet = false
): void {
  if (!result.wasResolved) return;
  const line = `[Model] Resolved "${userInput}" → "${result.resolvedId}" (${result.sourceLabel})`;
  log(line);
  if (!quiet) process.stderr.write(`${line}\n`);
}

export { catalogWarmDisabledFor };

function catalogWarmDisabled(): boolean {
  return catalogWarmDisabledFor(process.env.CLAUDISH_DISABLE_CATALOG_WARM);
}

export function buildCatalogPageUrl(
  baseUrl: string,
  cursor: string | undefined,
  limit: number,
  generationId?: string
): string {
  const url = new URL(baseUrl);
  url.searchParams.delete("offset");
  url.searchParams.delete("revision");
  // Plan membership points at deprecated models and at route variants, and the
  // backend returns neither unless asked. Without these two, `kimi-code`'s member
  // `kimi-k3-256k` (a context=256k route variant) had no model row at all. Set here,
  // not only in the default URL, so a CLAUDISH_CATALOG_URL override cannot drop them.
  url.searchParams.set("status", "all");
  url.searchParams.set("includeRouteVariants", "true");
  url.searchParams.set("limit", String(limit));
  if (cursor) url.searchParams.set("cursor", cursor);
  else url.searchParams.delete("cursor");
  if (generationId) url.searchParams.set("generationId", generationId);
  else url.searchParams.delete("generationId");
  return url.toString();
}

interface ModelsPageData {
  mode: "slim";
  models: SlimModelEntry[];
  total: number;
  nextCursor?: string;
}

interface PlansPageData {
  plans: CachedSubscriptionPlan[];
  total: number;
  nextCursor?: string;
}

export type FetchFailure =
  | { ok: false; reason: "timeout" | "network" | "http_error" }
  | { ok: false; reason: "incompatible"; serverContractVersion: number | null };

function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/** A network error's own code, else its message. Bun's codes read as `ConnectionRefused`. */
function errorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  return error instanceof Error ? error.message : String(error);
}

export async function fetchEnvelope<T>(
  url: string,
  timeoutMs: number
): Promise<{ ok: true; envelope: CatalogV3Envelope<T> } | FetchFailure> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: CATALOG_V3_ACCEPT },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = isTimeoutError(error);
    noteCatalogContact(
      "transport",
      timedOut ? `no answer within ${timeoutMs} ms` : errorText(error)
    );
    return { ok: false, reason: timedOut ? "timeout" : "network" };
  }
  noteCatalogContact(
    response.ok ? "ok" : "http-status",
    response.ok ? undefined : `HTTP ${response.status}`
  );

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (response.status === 426) {
      return { ok: false, reason: "incompatible", serverContractVersion: null };
    }
    return { ok: false, reason: response.ok ? "network" : "http_error" };
  }

  const statedVersion =
    body &&
    typeof body === "object" &&
    typeof (body as { contractVersion?: unknown }).contractVersion === "number"
      ? ((body as { contractVersion: number }).contractVersion ?? null)
      : null;
  if (response.status === 426 || (statedVersion !== null && statedVersion !== 3)) {
    return { ok: false, reason: "incompatible", serverContractVersion: statedVersion };
  }
  if (!response.ok) return { ok: false, reason: "http_error" };

  const envelope = parseCatalogV3Envelope<T>(body);
  if (!envelope) return { ok: false, reason: "network" };
  return { ok: true, envelope };
}

export type ModelPagesResult =
  | {
      ok: true;
      entries: SlimModelEntry[];
      generationId: string;
      generatedAt: string;
      pages: number;
    }
  | Extract<FetchFailure, { reason: "incompatible" }>
  | {
      ok: false;
      reason: "timeout" | "network" | "http_error" | "empty" | "generation_mismatch" | "incomplete";
    };

/**
 * Every slim model page of one generation. Pass `pinnedGenerationId` to require
 * that generation; otherwise the first page's generation pins the rest. The
 * total must hold across pages and match the row count, with no repeated model
 * id or cursor.
 */
export async function fetchAllModelPages(
  base: string,
  pageLimit: number,
  timeoutMs: number,
  pinnedGenerationId?: string
): Promise<ModelPagesResult> {
  const entries: SlimModelEntry[] = [];
  let generationId = pinnedGenerationId;
  let generatedAt: string | undefined;
  let cursor: string | undefined;
  let pages = 0;
  const seenCursors = new Set<string>();
  let expectedTotal: number | undefined;

  for (;;) {
    const result = await fetchEnvelope<ModelsPageData>(
      buildCatalogPageUrl(base, cursor, pageLimit, generationId),
      timeoutMs
    );
    if (!result.ok) {
      if (result.reason === "incompatible") return result;
      return { ok: false, reason: pages === 0 ? result.reason : "incomplete" };
    }

    const { envelope } = result;
    if (generationId !== undefined && envelope.generationId !== generationId) {
      return { ok: false, reason: "generation_mismatch" };
    }
    generationId = envelope.generationId;
    generatedAt ??= envelope.generatedAt;
    if (
      envelope.data.mode !== "slim" ||
      !Array.isArray(envelope.data.models) ||
      !envelope.data.models.every(isSlimModelEntry)
    ) {
      return { ok: false, reason: pages === 0 ? "empty" : "incomplete" };
    }
    if (!Number.isSafeInteger(envelope.data.total) || envelope.data.total < 0) {
      return { ok: false, reason: "incomplete" };
    }
    if (expectedTotal === undefined) expectedTotal = envelope.data.total;
    else if (envelope.data.total !== expectedTotal) {
      return { ok: false, reason: "incomplete" };
    }

    entries.push(...envelope.data.models);
    pages++;
    const nextCursor = envelope.data.nextCursor;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor) || pages >= MAX_CATALOG_PAGES) {
      return { ok: false, reason: "incomplete" };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (!generationId || !generatedAt || entries.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (
    entries.length !== expectedTotal ||
    new Set(entries.map((entry) => entry.modelId)).size !== entries.length
  ) {
    return { ok: false, reason: "incomplete" };
  }
  return { ok: true, entries, generationId, generatedAt, pages };
}

export interface RefreshCatalogOptions {
  cachePath?: string;
}

export async function refreshCatalog(
  timeoutMs: number,
  options: RefreshCatalogOptions = {}
): Promise<RefreshOutcome> {
  if (catalogWarmDisabled()) return { kind: "fetch_failed", reason: "disabled" };
  let outcome: RefreshOutcome;
  try {
    // A generation can activate between the model pages and the registry read.
    // Never mix two: start over once, then report the mismatch.
    outcome = await refreshCatalogOnce(timeoutMs, options);
    if (outcome.kind === "fetch_failed" && outcome.reason === "generation_mismatch") {
      outcome = await refreshCatalogOnce(timeoutMs, options);
    }
  } catch (err) {
    noteRefreshSettled("failed", errorText(err));
    throw err;
  }
  noteRefreshSettled(
    outcome.kind === "refreshed" ? "refreshed" : "failed",
    describeRefreshOutcome(outcome)
  );
  return outcome;
}

/** Why a refresh failed, for the reachability record and the debug log. */
function describeRefreshOutcome(outcome: RefreshOutcome): string | undefined {
  if (outcome.kind === "refreshed") return undefined;
  return outcome.kind === "fetch_failed"
    ? outcome.reason
    : `incompatible contract ${outcome.serverContractVersion ?? "unknown"}`;
}

async function refreshCatalogOnce(
  timeoutMs: number,
  options: RefreshCatalogOptions
): Promise<RefreshOutcome> {
  // Resolved once for the whole refresh, for the same reason `generationId` is
  // pinned across pages: every page, and the route registry fetched after them,
  // has to describe one catalog. Reading the setting again lets a change
  // mid-refresh assemble a single cache out of two services, and the result is
  // indistinguishable from one service that served all of it.
  const base = catalogUrl();

  const modelPages = await fetchAllModelPages(base, CATALOG_PAGE_LIMIT, timeoutMs);
  if (!modelPages.ok) {
    if (modelPages.reason === "incompatible") {
      return { kind: "incompatible", serverContractVersion: modelPages.serverContractVersion };
    }
    return { kind: "fetch_failed", reason: modelPages.reason };
  }
  const { entries, generationId, generatedAt, pages } = modelPages;

  const planResult = await fetchSubscriptionPlans(timeoutMs, generationId);
  if (!planResult.ok) {
    if (planResult.reason === "incompatible") {
      return { kind: "incompatible", serverContractVersion: planResult.serverContractVersion };
    }
    return { kind: "fetch_failed", reason: planResult.reason };
  }

  const registryResult = await fetchRouteRegistry(timeoutMs, generationId, base);
  if (!registryResult.ok) {
    if (registryResult.reason === "incompatible") {
      return { kind: "incompatible", serverContractVersion: registryResult.serverContractVersion };
    }
    return { kind: "fetch_failed", reason: registryResult.reason };
  }
  const routeRegistry: CachedRouteRegistry = { generationId, registry: registryResult.registry };
  const reconciled = reconcileWires(entries, routeRegistry, generationId);
  if (!reconciled) {
    return { kind: "fetch_failed", reason: "incomplete" };
  }

  // The disk keeps the RAW rows, reconciled, so an older build that rejects a
  // cache with one unusable wire still reads it; memory gets them split,
  // exactly as `readAllModelsCache` hands them out.
  const rawEntries = reconciled.entries;
  const normalised = rawEntries.map(splitOptInConnections);
  const models = normalised.flatMap((entry) => {
    const id = externalIdFor(entry, "openrouter");
    return id ? [{ id }] : [];
  });
  const cache: DiskCacheV3 = {
    version: 3,
    lastUpdated: generatedAt,
    entries: rawEntries,
    models,
    plans: planResult.plans,
    catalogGenerationId: generationId,
    routeRegistry,
  };

  // Another process may have published a newer generation while this refresh
  // was paging through an older one. Generation ids are opaque, so publish
  // times decide: a different disk generation published later is kept, models
  // file and routes sidecar both, and becomes the in-process copy. The same id
  // is the same generation and is written as usual.
  const onDisk = readDiskCatalog(options.cachePath);
  if (
    onDisk &&
    onDisk.catalogGenerationId !== generationId &&
    isPublishedLater(onDisk.lastUpdated, generatedAt)
  ) {
    log(
      `[catalog] refresh skipped: disk holds newer generation ${onDisk.catalogGenerationId}, downloaded ${generationId}`
    );
    _clearChatCapabilityIndex();
    _memCache = {
      entries: onDisk.entries,
      plans: onDisk.plans,
      generationId: onDisk.catalogGenerationId,
    };
    _warmPromise = Promise.resolve();
    return {
      kind: "refreshed",
      modelCount: onDisk.entries.length,
      catalogGenerationId: onDisk.catalogGenerationId,
    };
  }

  writeAllModelsCache(cache, options.cachePath);
  // The chat-capability projection is memoized for 60s and keyed by cache path,
  // so without this a refresh leaves it serving the PREVIOUS generation for up
  // to a minute. That was survivable while an unrecognised model was offered
  // anyway; now that admission requires positive evidence, a stale projection
  // withholds models the refresh just described. Its doc comment already said
  // "after a catalog refresh" — nothing had ever called it.
  _clearChatCapabilityIndex();
  _memCache = { entries: normalised, plans: planResult.plans, generationId };
  _warmPromise = Promise.resolve();
  return {
    kind: "refreshed",
    modelCount: entries.length,
    catalogGenerationId: generationId,
    pages,
  };
}

/** True when `candidate` is a valid timestamp strictly later than `reference`. */
function isPublishedLater(candidate: string, reference: string): boolean {
  const candidateMs = Date.parse(candidate);
  const referenceMs = Date.parse(reference);
  return Number.isFinite(candidateMs) && Number.isFinite(referenceMs) && candidateMs > referenceMs;
}

export async function fetchSubscriptionPlans(
  timeoutMs: number,
  generationId: string,
  url: string = plansUrl()
): Promise<
  | { ok: true; plans: CachedSubscriptionPlan[] }
  | FetchFailure
  | { ok: false; reason: "empty" | "generation_mismatch" | "incomplete" }
> {
  const plans: CachedSubscriptionPlan[] = [];
  let cursor: string | undefined;
  let pages = 0;
  const seenCursors = new Set<string>();
  let expectedTotal: number | undefined;

  for (;;) {
    const result = await fetchEnvelope<PlansPageData>(
      buildCatalogPageUrl(url, cursor, 100, generationId),
      timeoutMs
    );
    if (!result.ok) return result;
    if (result.envelope.generationId !== generationId) {
      return { ok: false, reason: "generation_mismatch" };
    }
    if (
      !Array.isArray(result.envelope.data.plans) ||
      !result.envelope.data.plans.every(isCachedSubscriptionPlan)
    ) {
      return { ok: false, reason: plans.length === 0 ? "empty" : "incomplete" };
    }
    if (!Number.isSafeInteger(result.envelope.data.total) || result.envelope.data.total < 0) {
      return { ok: false, reason: "incomplete" };
    }
    if (expectedTotal === undefined) expectedTotal = result.envelope.data.total;
    else if (result.envelope.data.total !== expectedTotal) {
      return { ok: false, reason: "incomplete" };
    }
    plans.push(...result.envelope.data.plans);
    pages++;
    const nextCursor = result.envelope.data.nextCursor;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor) || pages >= MAX_CATALOG_PAGES) {
      return { ok: false, reason: "incomplete" };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (plans.length === 0) return { ok: false, reason: "empty" };
  if (
    plans.length !== expectedTotal ||
    new Set(plans.map((plan) => plan.id)).size !== plans.length
  ) {
    return { ok: false, reason: "incomplete" };
  }
  return { ok: true, plans };
}

export async function fetchRouteRegistry(
  timeoutMs: number,
  generationId: string,
  modelsUrl: string
): Promise<
  | { ok: true; registry: RouteRegistry }
  | FetchFailure
  | { ok: false; reason: "empty" | "generation_mismatch" }
> {
  const result = await fetchEnvelope<{ mode?: string; registry?: unknown }>(
    buildRoutesUrl(modelsUrl, generationId),
    timeoutMs
  );
  if (!result.ok) return result;
  if (result.envelope.generationId !== generationId) {
    return { ok: false, reason: "generation_mismatch" };
  }
  const { registry } = result.envelope.data;
  if (result.envelope.data.mode !== "routes" || !isRouteRegistry(registry)) {
    return { ok: false, reason: "empty" };
  }
  return { ok: true, registry };
}

function startCatalogWarm(): Promise<void> {
  if (_warmPromise) return _warmPromise;
  const refresh = refreshCatalog(8000);
  _warmRefresh = refresh;
  const promise = refresh.then(
    (result) => {
      if (result.kind === "refreshed") return;
      // Without this line the reason is lost: callers only see "no snapshot".
      log(`[catalog] refresh failed: ${describeRefreshOutcome(result)}`);
      if (_warmPromise === promise) _warmPromise = null;
    },
    (err: unknown) => {
      // A throw (a cache write refused, a bad CLAUDISH_CATALOG_URL) must not stay
      // the answer for the life of the process: the next caller tries again.
      log(`[catalog] refresh threw: ${err instanceof Error ? err.message : String(err)}`);
      if (_warmPromise === promise) _warmPromise = null;
    }
  );
  _warmPromise = promise;
  return promise;
}

export async function warmCatalog(): Promise<void> {
  await startCatalogWarm();
}

/**
 * Start the refresh if none is running and wait for its first answer, not for the
 * catalog. Bounded by that request's own timeout: every path of a refresh writes a
 * state, so this always resolves.
 */
export function settleCatalogVerdict(): Promise<Reachability> {
  void startCatalogWarm();
  return awaitCatalogVerdict();
}

/**
 * Wait for the running refresh to end, up to its own request timeouts, and report
 * where that left the backend. Starts nothing once a refresh has already ended.
 */
export async function settleCatalogRefresh(): Promise<Reachability> {
  if (catalogReachability().state === "contacted") await startCatalogWarm();
  return catalogReachability();
}

/**
 * A forced refresh that reuses the warm of this process when there is one, running
 * or finished, so a launch that already started it does not run a second beside it.
 */
export async function refreshCatalogJoined(timeoutMs: number): Promise<RefreshOutcome> {
  return _warmRefresh ?? refreshCatalog(timeoutMs);
}

export async function ensureCatalogReady(timeoutMs = 5000): Promise<void> {
  if (isCatalogWarm() || (readDiskCatalog()?.entries.length ?? 0) > 0) return;
  // The bundled list already answers, so nothing is gained by waiting here: the
  // refresh runs behind it and the disk catalog takes over when one lands.
  if (bundledListEnabled() && catalogReachability().state === "unreachable") {
    void startCatalogWarm();
    return;
  }
  await waitForCatalogWarm(timeoutMs);
}

/**
 * Like {@link ensureCatalogReady}, for the request path: a cache written before
 * claudish read wires has models but no route registry, and no request may be
 * built from it. Such a cache is refreshed rather than accepted.
 */
export async function ensureRouteRegistryReady(timeoutMs = 5000): Promise<void> {
  const cache = readDiskCatalog();
  if (cache?.routeRegistry) return;
  // As in ensureCatalogReady: with no catalog file and the backend settled as
  // unreachable, the bundled list answers and waiting gains nothing. Whether the
  // bundled list answers is decided by the reader, not here.
  if (!cache && bundledListEnabled() && catalogReachability().state === "unreachable") {
    void startCatalogWarm();
    return;
  }
  // Models cached, registry missing or of another generation (an older claudish
  // rewrote the models): fetch only the routes of THIS generation — one small
  // request instead of the whole refresh.
  if (cache && !catalogWarmDisabled()) {
    const result = await fetchRouteRegistry(timeoutMs, cache.catalogGenerationId, catalogUrl());
    if (result.ok) {
      const routeRegistry = { generationId: cache.catalogGenerationId, registry: result.registry };
      if (reconcileWires(cache.entries, routeRegistry, cache.catalogGenerationId)) {
        // A refresh may have written another generation while the routes were
        // fetched; its models file and routes sidecar are newer, so keep them.
        const onDisk = readDiskCatalog();
        if (onDisk && onDisk.catalogGenerationId !== cache.catalogGenerationId) return;
        writeRouteRegistry(routeRegistry);
        return;
      }
    }
  }
  await waitForCatalogWarm(timeoutMs);
}

async function waitForCatalogWarm(timeoutMs: number): Promise<void> {
  let timedOut = false;
  await Promise.race([
    startCatalogWarm(),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs)
    ),
  ]);
  if (timedOut)
    log(`[catalog] still refreshing after ${timeoutMs} ms; the caller goes on without it`);
}
