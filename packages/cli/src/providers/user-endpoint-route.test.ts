import { beforeAll, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { askChild } from "../test-helpers/routing-contract-child.js";
import { CATALOG_ROUTE_BINDINGS, LOOKUP_ONLY_ROUTE_BINDINGS } from "./catalog-route-bindings.js";
import { PREDEFINED_ENDPOINTS } from "./predefined-catalog.js";
import { reservedNamespaceOwner } from "./reserved-namespace.js";

const child = (file: string) =>
  fileURLToPath(new URL(`./test-helpers/${file}.ts`, import.meta.url));
const free = (name: string) => reservedNamespaceOwner(name) === undefined;
/** Bound names a bundled endpoint owns: a user entry of the same name replaces it. */
const bundledNames = PREDEFINED_ENDPOINTS.map((e) => e.name).filter(
  (name) => name in CATALOG_ROUTE_BINDINGS && free(name)
);
/** Bound names no provider owns, so a user entry may take them too. */
const unownedNames = Object.keys(LOOKUP_ONLY_ROUTE_BINDINGS).filter(free);

/** What a process that starts with the user's entry does. */
const AT_START: Record<string, string> = {
  request: "a named request reaches the user's host, key and model name",
  fallback: "defaultProvider reaches the user's host",
  list: "its models list is read from the user's host",
  route: "no route, wire id, candidate or ownership",
  "probe-pick": "no hosted probe pick",
  picker: "no catalog rows or wire ids in the picker",
  price: "no catalog price",
  "vendor-key": "the vendor account's key never signs for the user's host",
  "vendor-key-named": "a vendor key the entry names itself is used",
};
const BUNDLED_AT_START: Record<string, string> = {
  bundled: "registry host, vendor key, published wire id",
};

/** What a running process does when the entry changes in the config. */
const WHILE_RUNNING: Record<string, string> = {
  "changed-url": "another URL is refused",
  "changed-key": "another literal key is refused",
  "changed-variable": "another key variable is refused, even with the same value",
  "changed-scheme": "another auth scheme is refused",
  "changed-format": "another API format is refused",
  removed: "a removed entry is refused",
  "changed-case": "an entry renamed by case is refused",
  invalid: "an entry that no longer validates is refused",
  restored: "the entry put back is served again, with no registration",
  "unreadable-config": "a config that cannot be read does not end the refusal",
  "broken-config": "a config that cannot be read does not start a refusal, a missing one does",
  "changed-header": "another header value or spelling is refused",
  "litellm-path": "a LiteLLM base URL that takes over the path is refused",
  "same-meaning": "the same URL and key written another way are served",
  harmless: "another display name or models list is served",
  "new-value": "a new value behind the same key variable is used",
  unchanged: "registering the same entry again keeps the handler object",
  "new-name": "a name added later is served without a restart",
  "pinned-chain": "a chain stops at the changed hop, and no later hop is asked",
  advisor: "an advisor chain held from startup is refused",
  "count-tokens": "a token count is refused",
  probe: "a probe reports the change, not a quota or key fault",
  "during-key-read": "a change that lands during a key read sends nothing",
  "before-send": "a change that lands after signing or in the queue sends nothing",
  responses: "a change that lands before a Responses send or its repair sends nothing more",
  "litellm-list": "a change that lands before a LiteLLM models list request sends nothing",
  "direct-list": "a models list read without the proxy is refused, a held one too",
  "no-vault-read": "a changed op:// entry reads no vault",
  "shared-variable": "a new name cannot take the key variable of a changed one",
  "child-env": "a child gets a key from a vault only while the entry is unchanged",
  "reference-on-disk": "an op:// reference edited on disk never signs for the registered URL",
  "mcp-server": "a proxy the MCP server holds is refused once a second proxy reads the change",
};
const BUNDLED_WHILE_RUNNING: Record<string, string> = {
  added: "a user entry that replaces it is refused, and no key goes to either host",
  "added-case": "a user entry spelled in another case replaces it too",
  "reference-over-bundled": "a user entry's op:// key on disk never signs for the bundled host",
  "keyless-bundled": "one that never had a key does not stop a bare name's chain",
  "bare-chain": "one with a key stops a bare name's chain, and no later hop is asked",
  "bundled-key-kept": "registering again without a change keeps its host and key",
};

const CHILD_LIMIT_MS = 90_000;
/** One child process per table and name; every question still passes or fails on its own. */
function ask(name: string, file: string, questions: Record<string, string>) {
  let answer: (question: string) => void;
  beforeAll(async () => {
    answer = await askChild(child(file), name, Object.keys(questions), CHILD_LIMIT_MS);
  }, CHILD_LIMIT_MS + 5_000);
  for (const [question, title] of Object.entries(questions)) {
    test(`${name}: ${title}`, () => answer(question));
  }
}

test("the tables hold names a user endpoint can take", () => {
  expect(bundledNames.length).toBeGreaterThan(0);
  expect(unownedNames.length).toBeGreaterThan(0);
});

for (const name of [...bundledNames, ...unownedNames]) {
  const bundled = bundledNames.includes(name);
  describe(`${name}: a user endpoint has no catalog route`, () => {
    ask(name, "user-endpoint-route-child", { ...AT_START, ...(bundled ? BUNDLED_AT_START : {}) });
  });
  describe(`${name}: an endpoint keeps its first registration`, () => {
    ask(name, "user-endpoint-change-child", {
      ...(bundled ? BUNDLED_WHILE_RUNNING : {}),
      ...WHILE_RUNNING,
    });
  });
}
