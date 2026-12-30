/**
 * Runtime Provider Registry
 *
 * A small Map-backed registry for provider definitions and profiles that are
 * registered at startup (not compile time). Used by `custom-endpoints-loader.ts`
 * to make user-declared custom endpoints appear in lookups and handler creation.
 *
 * Kept separate from `provider-definitions.ts` so BUILTIN_PROVIDERS stays a true
 * const and the registry can be cleared/inspected in isolation during tests.
 *
 * Adding to this registry must NOT mutate BUILTIN_PROVIDERS — callers consult
 * both sources via `getAllProviders()` and the lookup helpers.
 *
 * An endpoint name also has ONE {@link EndpointRegistration} for the life of the
 * process: who receives its requests and how they are signed. `endpoint-change.ts`
 * decides when the config no longer says the same and refuses the name.
 */

import type { ProviderDefinition } from "./provider-definitions.js";
import type { ProviderProfile } from "./provider-profiles.js";

const _runtimeProviders = new Map<string, ProviderDefinition>();
const _runtimeProfiles = new Map<string, ProviderProfile>();
const _endpointRegistrations = new Map<string, EndpointRegistration>();
const _changedEndpoints = new Set<string>();

/** What an endpoint name was first registered with in this process. */
export interface EndpointRegistration {
  name: string;
  /** `user` for a `customEndpoints` entry, `bundled` for a row claudish ships. */
  owner: "user" | "bundled";
  /** Salted hash of the receiver and the signing (`endpointIdentity`). Holds no key. */
  identity: string;
  /** The variables its key is read from, the primary first. */
  keyEnvVars: string[];
  /** The `op://` reference it declares, when its key is one. */
  keyReference?: string;
}

export function setEndpointRegistration(registration: EndpointRegistration): void {
  _endpointRegistrations.set(registration.name, registration);
}

export function getEndpointRegistrations(): ReadonlyMap<string, EndpointRegistration> {
  return _endpointRegistrations;
}

/** Names whose config entry no longer matches their registration. */
export function changedEndpoints(): Set<string> {
  return _changedEndpoints;
}

/**
 * Register a runtime ProviderDefinition. The loader calls it again only for the
 * registration a name already has, so an overwrite never moves a name to another
 * host or key.
 */
export function registerRuntimeProvider(def: ProviderDefinition): void {
  _runtimeProviders.set(def.name, def);
}

/**
 * Register a runtime ProviderProfile, under the same rule as the definition.
 */
export function registerRuntimeProfile(name: string, profile: ProviderProfile): void {
  _runtimeProfiles.set(name, profile);
}

/**
 * Get all runtime-registered provider definitions.
 * Returns a read-only view of the internal map.
 */
export function getRuntimeProviders(): ReadonlyMap<string, ProviderDefinition> {
  return _runtimeProviders;
}

/**
 * Get all runtime-registered provider profiles.
 * Returns a read-only view of the internal map.
 */
export function getRuntimeProfiles(): ReadonlyMap<string, ProviderProfile> {
  return _runtimeProfiles;
}

/**
 * Clear the runtime registry. Intended for tests — invoke in beforeEach()
 * to ensure isolation between test cases.
 */
export function clearRuntimeRegistry(): void {
  _runtimeProviders.clear();
  _runtimeProfiles.clear();
  _endpointRegistrations.clear();
  _changedEndpoints.clear();
}
