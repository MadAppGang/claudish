/**
 * One registration per endpoint name for the life of the process.
 *
 * The first registration of a name decides who receives its requests and how they
 * are signed. Handlers, routing chains, advisor panels and models lists hold what
 * they built from it, so replacing it in a running process can pair one host with
 * the key of another. It is never replaced. When a later registration finds that
 * the config says something else, the name is marked changed, and every request to
 * it is refused until the entry is put back or the process restarts.
 *
 * A registration may be handed the defaults that stand in for a file that could not
 * be read. So an entry counts as gone only when a fresh read of the file says so, and
 * a mark ends only by such a read.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isFilledFromVault } from "../auth/credentials/vault-filled-vars.js";
import { type CustomEndpoint, CustomEndpointSchema } from "../config-schema.js";
import { logStderr } from "../logger.js";
import { activeConfigFile } from "../profile-config.js";
import { recordEndpointUnavailable } from "./endpoint-diagnostics.js";
import {
  type EndpointRegistration,
  changedEndpoints,
  getEndpointRegistrations,
  setEndpointRegistration,
} from "./runtime-providers.js";

/** Per process, so a logged or leaked identity says nothing about a literal key. */
const SALT = randomBytes(16);

/**
 * Who receives the endpoint's requests and how they are signed, as a hash: the
 * API format, the base URL, the path, the auth scheme, the source of the key (the
 * literal, the variable name or the `op://` reference, never a variable's value) and
 * the headers, which may carry a credential. A display name, a models list and the
 * other fields are not part of it.
 *
 * The base URL and the path are two facts, because the LiteLLM transport uses only
 * the base URL. Header names keep their spelling, because `Authorization` and
 * `authorization` can both be sent.
 */
export function endpointIdentity(
  entry: CustomEndpoint,
  owner: EndpointRegistration["owner"]
): string {
  const simple = entry.kind === "simple";
  const transport = simple ? entry.format : entry.transport;
  const api =
    entry.wire?.api ?? (transport === "anthropic" ? "anthropic-messages" : "chat-completions");
  const defaultPath = api === "responses" ? "/responses" : "/chat/completions";
  const path = simple
    ? transport === "anthropic"
      ? "/v1/messages"
      : defaultPath
    : (entry.apiPath ?? `/v1${defaultPath}`);
  const headers = Object.entries((simple ? undefined : entry.headers) ?? {}).sort(([a], [b]) =>
    a < b ? -1 : 1
  );
  const facts = [
    owner,
    transport,
    api,
    normalizedBase(simple ? entry.url : entry.baseUrl),
    path,
    entry.authScheme ?? (!simple && transport === "anthropic" ? "x-api-key" : "bearer"),
    entry.apiKey?.trim() ?? "",
    headers,
  ];
  return createHmac("sha256", SALT).update(JSON.stringify(facts)).digest("hex");
}

/** The base URL without its spelling: host case, default port, trailing slash. */
function normalizedBase(url: string): string {
  let href = url;
  try {
    href = new URL(url).href;
  } catch {
    // Compared as the text it is.
  }
  return href.replace(/\/+$/, "");
}

/**
 * Whether `registration` may be (re-)registered under its name: true for a new
 * name and for the registration the name already has. Another registration marks
 * the name changed. A new name that reads its key from the variable of a changed
 * endpoint waits for a restart too, or it could sign with that endpoint's key.
 */
export function claimEndpointName(registration: EndpointRegistration): boolean {
  const { name, identity, keyEnvVars } = registration;
  const held = getEndpointRegistrations().get(name);
  if (held) {
    if (held.identity === identity) return true;
    markChanged(name);
    return false;
  }
  for (const changed of [...changedEndpoints()]) {
    const shared = getEndpointRegistrations()
      .get(changed)
      ?.keyEnvVars.some((envVar) => keyEnvVars.includes(envVar));
    // Asked, not only looked up: the entry may be back as it was.
    const refusal = shared ? changedEndpointRefusal(changed) : null;
    if (refusal) {
      recordEndpointUnavailable(name, `it takes the place of '${changed}'. ${refusal}`);
      return false;
    }
  }
  setEndpointRegistration(registration);
  return true;
}

/**
 * Mark every registered endpoint the config no longer declares as it was registered.
 * `customEndpoints` may come from the defaults that stand in for a broken file, so
 * the file itself has to say the same.
 */
export function markChangedEndpoints(customEndpoints: unknown): void {
  const suspects = [...getEndpointRegistrations().values()].filter((registration) =>
    differs(registration, customEndpoints)
  );
  if (suspects.length === 0) return;
  const config = readConfigNow();
  if (!config) return;
  for (const registration of suspects) {
    if (differs(registration, config.customEndpoints)) markChanged(registration.name);
  }
}

/**
 * Whether `envVar` holds a key that claudish read from a vault for an endpoint the
 * config no longer declares as it was registered. A child reads the config itself and
 * puts this variable ahead of the entry's own key, so it would send the old key to the
 * new URL. Asked at the spawn, because nothing may have registered since the edit.
 */
export function isKeyOfChangedEndpoint(envVar: string): boolean {
  if (!isFilledFromVault(envVar)) return false;
  const readers = [...getEndpointRegistrations().values()].filter((registration) =>
    registration.keyEnvVars.includes(envVar)
  );
  if (readers.length === 0) return false;
  const config = readConfigNow();
  return readers.some((registration) =>
    config
      ? differs(registration, config.customEndpoints)
      : changedEndpoints().has(registration.name)
  );
}

/** A user's entry replaces the bundled endpoint of its name, whatever the case. */
function differs(registration: EndpointRegistration, customEndpoints: unknown): boolean {
  const entries = (customEndpoints ?? {}) as Record<string, unknown>;
  const { name, owner, identity } = registration;
  if (owner === "bundled") {
    return Object.keys(entries).some((key) => key.toLowerCase() === name.toLowerCase());
  }
  if (!Object.hasOwn(entries, name)) return true;
  const parsed = CustomEndpointSchema.safeParse(entries[name]);
  return !parsed.success || endpointIdentity(parsed.data, "user") !== identity;
}

function markChanged(name: string): void {
  if (changedEndpoints().has(name)) return;
  changedEndpoints().add(name);
  logStderr(changedText(name));
}

/** What the user restarts to load the config again. */
let restartProgram: "claudish" | "Claude Code" = "claudish";

/** The MCP server is a child of Claude Code: restarting claudish would not reach it. */
export function setRestartProgram(program: typeof restartProgram): void {
  restartProgram = program;
}

function changedText(name: string): string {
  return `Endpoint ${name} changed in the config. Restart ${restartProgram} to use it.`;
}

/**
 * Why a request to `provider` must not be sent, or null. Asked before a key is
 * read and again right before each send. A provider prefix is lower-cased when it
 * is parsed, so a name with no exact registration is matched ignoring case.
 */
export function changedEndpointRefusal(provider: string): string | null {
  const changed = changedEndpoints();
  if (changed.size === 0) return null;
  const registrations = getEndpointRegistrations();
  const registration =
    registrations.get(provider) ??
    [...registrations.values()].find((r) => r.name.toLowerCase() === provider.toLowerCase());
  if (!registration || !changed.has(registration.name)) return null;
  const config = readConfigNow();
  if (config && !differs(registration, config.customEndpoints)) {
    changed.delete(registration.name);
    return null;
  }
  return changedText(registration.name);
}

/**
 * The config file as it is now, or undefined when it cannot be read as one. A file
 * that does not exist declares nothing, and that is an answer.
 */
function readConfigNow(): { customEndpoints?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(activeConfigFile(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** Thrown where a request to a changed endpoint would read a key or be sent. */
export class EndpointChangedError extends Error {
  override name = "EndpointChangedError";
}

/** Throws {@link EndpointChangedError} when `provider` is a changed endpoint. */
export function assertEndpointUnchanged(provider: string): void {
  const refusal = changedEndpointRefusal(provider);
  if (refusal) throw new EndpointChangedError(refusal);
}
