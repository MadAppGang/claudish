// REGRESSION: Vertex config TUI showed oauth but offered only "set key" and an unexplained 403 — Fixed in /dev:fix session dev-fix-20261020-235500-vtx01
import { describe, expect, test } from "bun:test";
import * as footer from "./Footer.js";

const baseCaps = {
  apiKey: true,
  oauth: false,
  endpoint: false,
  local: false,
  localEnabled: false,
};

function keyLabels(caps: Parameters<typeof footer.providerFooterKeys>[0]): string[][] {
  return footer.providerFooterKeys(caps).map(([, key, label]) => [key, label]);
}

describe("Providers-tab footer keys", () => {
  test('setLabel "project" shows s set project instead of s set key', () => {
    const keys = keyLabels({ ...baseCaps, setLabel: "project" });

    expect(keys).toContainEqual(["s", "set project"]);
    expect(keys).not.toContainEqual(["s", "set key"]);
  });

  test("an absent setLabel keeps s set key", () => {
    expect(keyLabels(baseCaps)).toContainEqual(["s", "set key"]);
  });

  test('setLabel "key" keeps s set key', () => {
    expect(keyLabels({ ...baseCaps, setLabel: "key" })).toContainEqual(["s", "set key"]);
  });

  test("OAuth login support shows l login", () => {
    expect(keyLabels({ ...baseCaps, oauth: true })).toContainEqual(["l", "login"]);
  });

  test("no OAuth login support omits the l chip", () => {
    expect(keyLabels({ ...baseCaps, oauth: false }).some(([key]) => key === "l")).toBe(false);
  });

  test("a provider with an account list shows a add account; d delete account only on an account row", () => {
    const providerRow = keyLabels({ ...baseCaps, accounts: { add: true, remove: false } });
    expect(providerRow).toContainEqual(["a", "add account"]);
    expect(providerRow.some(([key]) => key === "d")).toBe(false);

    const accountRow = keyLabels({ ...baseCaps, accounts: { add: true, remove: true } });
    expect(accountRow).toContainEqual(["a", "add account"]);
    expect(accountRow).toContainEqual(["d", "delete account"]);
  });

  test("a provider without an account list shows neither account chip", () => {
    const keys = keyLabels(baseCaps);
    expect(keys.some(([key]) => key === "a" || key === "d" || key === "p" || key === "r")).toBe(
      false
    );
  });

  test("an account list shows r refresh usage; p use first only on an account row", () => {
    const providerRow = keyLabels({
      ...baseCaps,
      accounts: { add: true, remove: false, use: false, refresh: true },
    });
    expect(providerRow).toContainEqual(["r", "refresh usage"]);
    expect(providerRow.some(([key]) => key === "p")).toBe(false);

    const accountRow = keyLabels({
      ...baseCaps,
      accounts: { add: true, remove: true, use: true, refresh: true },
    });
    expect(accountRow).toContainEqual(["p", "use first"]);
    expect(accountRow).toContainEqual(["r", "refresh usage"]);
  });

  test("undefined capabilities keep the default set-key and login chips", () => {
    const keys = keyLabels(undefined);

    expect(keys).toContainEqual(["s", "set key"]);
    expect(keys).toContainEqual(["l", "login"]);
  });
});
