import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { catalogOrigin } from "../providers/catalog-client.js";
import { withBundledListScope } from "../providers/catalog-reachability.js";
import { RefusingHandler } from "../providers/wire-handler.js";
import { createHandlerSet } from "./handler-set.js";

// The test preload gives this file a fresh HOME with no catalog file, and turns
// the bundled recommended list off; this file is about the bundled list, so it
// turns it back on.
const savedBundledList = process.env.CLAUDISH_DISABLE_BUNDLED_LIST;
process.env.CLAUDISH_DISABLE_BUNDLED_LIST = "0";
afterAll(() => {
  if (savedBundledList === undefined) delete process.env.CLAUDISH_DISABLE_BUNDLED_LIST;
  else process.env.CLAUDISH_DISABLE_BUNDLED_LIST = savedBundledList;
});

type BundledEntry = { modelId: string; aggregators?: { route?: { routeId?: string } }[] };
const bundled = JSON.parse(
  readFileSync(new URL("../providers/bundled-recommended-list.json", import.meta.url), "utf8")
) as { entries: BundledEntry[] };
const withoutOpenRouter = bundled.entries.find(
  (e) => !(e.aggregators ?? []).some((a) => a.route?.routeId === "openrouter")
)?.modelId;

describe("an explicit openrouter@ spec offline, with the bundled recommended list as the catalog", () => {
  test("the scope makes the bundled list the catalog", () => {
    withBundledListScope(() => expect(catalogOrigin()).toBe("bundled"));
  });

  test("a model outside the bundled list is refused", () => {
    const set = createHandlerSet({ port: 0 });
    withBundledListScope(() => {
      const handler = set.openRouter("openrouter@vendor/no-such-model-anywhere", undefined, true);
      expect(handler).toBeInstanceOf(RefusingHandler);
    });
  });

  test("a bundled model with no bundled OpenRouter connection is refused", () => {
    expect(withoutOpenRouter).toBeDefined();
    const set = createHandlerSet({ port: 0 });
    withBundledListScope(() => {
      const handler = set.openRouter(`openrouter@${withoutOpenRouter}`, undefined, true);
      expect(handler).toBeInstanceOf(RefusingHandler);
    });
  });

  test("the refusal answers 400 and names the bundled recommended list", async () => {
    const set = createHandlerSet({ port: 0 });
    const handler = withBundledListScope(() =>
      set.openRouter("openrouter@vendor/no-such-model-anywhere", undefined, true)
    );
    const response = await handler.handle({} as never, {});
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("not in the bundled recommended list");
  });

  test("a hop of a routing chain is not refused: only a named spec is", () => {
    const set = createHandlerSet({ port: 0 });
    withBundledListScope(() => {
      const handler = set.openRouter("openrouter@vendor/no-such-model-anywhere");
      expect(handler).not.toBeInstanceOf(RefusingHandler);
    });
  });
});
