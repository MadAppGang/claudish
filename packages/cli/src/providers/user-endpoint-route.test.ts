import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { runRoutingContractChild } from "../test-helpers/routing-contract-child.js";
import { CATALOG_ROUTE_BINDINGS, LOOKUP_ONLY_ROUTE_BINDINGS } from "./catalog-route-bindings.js";
import { PREDEFINED_ENDPOINTS } from "./predefined-catalog.js";
import { reservedNamespaceOwner } from "./reserved-namespace.js";

const CHILD = fileURLToPath(
  new URL("./test-helpers/user-endpoint-route-child.ts", import.meta.url)
);
const run = (question: string, name: string) =>
  runRoutingContractChild(CHILD, `${question}:${name}`);

const free = (name: string) => reservedNamespaceOwner(name) === undefined;
/** Bound names a bundled endpoint owns: a user entry of the same name replaces it. */
const bundledNames = PREDEFINED_ENDPOINTS.map((e) => e.name).filter(
  (name) => name in CATALOG_ROUTE_BINDINGS && free(name)
);
/** Bound names no provider owns, so a user entry may take them too. */
const unownedNames = Object.keys(LOOKUP_ONLY_ROUTE_BINDINGS).filter(free);

test("the tables hold names a user endpoint can take", () => {
  expect(bundledNames.length).toBeGreaterThan(0);
  expect(unownedNames.length).toBeGreaterThan(0);
});

describe("a user endpoint has no catalog route, whatever its name", () => {
  for (const name of [...bundledNames, ...unownedNames]) {
    test(
      `${name}: a named request reaches the user's host, key and model name`,
      () => run("request", name),
      20_000
    );
    test(`${name}: defaultProvider reaches the user's host`, () => run("fallback", name), 20_000);
    test(`${name}: its models list is read from the user's host`, () => run("list", name), 20_000);
    test(`${name}: no route, wire id, candidate or ownership`, () => run("route", name), 20_000);
    test(`${name}: no hosted probe pick`, () => run("probe-pick", name), 20_000);
    test(`${name}: no catalog rows or wire ids in the picker`, () => run("picker", name), 20_000);
    test(`${name}: no catalog price`, () => run("price", name), 20_000);
    test(
      `${name}: the vendor account's key never signs for the user's host`,
      () => run("vendor-key", name),
      20_000
    );
    test(
      `${name}: a vendor key the entry names itself is used`,
      () => run("vendor-key-named", name),
      20_000
    );
  }
});

describe("a bundled endpoint keeps its catalog route", () => {
  for (const name of bundledNames) {
    test(
      `${name}: registry host, vendor key, published wire id`,
      () => run("bundled", name),
      20_000
    );
    test(
      `${name}: a user entry that replaces it never has its key sent to this host`,
      () => run("replaced", name),
      20_000
    );
  }
});
