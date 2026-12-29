/**
 * How every surface reads a model named by its web address: the parser, the
 * address and model split, the refusals, the credential authority, billing,
 * routing and the launch.
 *
 * Run: bun test packages/cli/src/providers/raw-url-model.test.ts
 */

import { describe, expect, test } from "bun:test";
import { CredentialAuthority } from "../auth/credentials/authority.js";
import { getModelPricing } from "../handlers/shared/remote-provider-types.js";
import { decideClaudeLaunch } from "../launcher/claude-launch.js";
import { claudeSpecRefusalResult, modelChoiceProblems } from "../mcp-server.js";
import { serveSlotUrlRefusal } from "../serve-command.js";
import type { ClaudishConfig } from "../types.js";
import { modelSpecNamesRawUrl, parseModelSpec } from "./model-parser.js";
import { hopBilling, preflightModel } from "./preflight-chain.js";
import { createUrlProvider, parseUrlModel, rawUrlSpecRefusal } from "./provider-registry.js";
import { reservedNamespaceOwner } from "./reserved-namespace.js";
import {
  describeRoutingRuleProblem,
  explainRoute,
  route,
  routingRuleProblems,
} from "./routing-rules.js";

const SECRET_URL = "http://user:PASSWORD-SECRET@host.test:8000/m?key=QUERY-SECRET";

describe("parsing", () => {
  test("both spellings name the custom-url provider and keep the address whole", () => {
    for (const spec of [
      "http://h.test:1/m:3",
      "HTTPS://h.test/m",
      "custom-url@http://h.test/m:3",
    ]) {
      const parsed = parseModelSpec(spec);
      expect(parsed.provider).toBe("custom-url");
      expect(parsed.isExplicitProvider).toBe(true);
      expect(parsed.model).toBe(spec.replace("custom-url@", ""));
      expect(parsed.concurrency).toBeUndefined();
      expect(modelSpecNamesRawUrl(spec)).toBe(true);
    }
  });

  test.each([
    ["http://h.test:8000/m", "http://h.test:8000", "/v1/chat/completions", "m"],
    ["custom-url@http://h.test:8000/m", "http://h.test:8000", "/v1/chat/completions", "m"],
    ["https://h.test/m/", "https://h.test", "/v1/chat/completions", "m"],
    ["http://h.test/v1/org/m:q4", "http://h.test", "/v1/chat/completions", "org/m:q4"],
    ["http://h.test/org/m", "http://h.test", "/v1/chat/completions", "org/m"],
    ["http://h.test/api/v3/m", "http://h.test/api", "/v3/chat/completions", "m"],
    ["http://h.test/v1/my%20model", "http://h.test", "/v1/chat/completions", "my model"],
    ["http://[::1]:8000/m", "http://[::1]:8000", "/v1/chat/completions", "m"],
  ])("%s", (spec, baseUrl, apiPath, modelName) => {
    const parsed = parseUrlModel(spec);
    expect(parsed).toEqual({ baseUrl, apiPath, modelName });
    expect(createUrlProvider(parsed!)).toMatchObject({ name: "custom-url", baseUrl, apiPath });
  });

  test.each(["http://h.test", "http://h.test/", "http://h.test/v1/", "http://", "ollama@m", "m"])(
    "%s names no model at an address",
    (spec) => {
      expect(parseUrlModel(spec)).toBeNull();
    }
  );
});

describe("refusals", () => {
  test("a usable address, and any other spec, is not refused", () => {
    for (const spec of [
      "http://h.test/m",
      "custom-url@http://h.test/v1/o/m",
      "or@a/b",
      "m",
      "a@b+c@d",
    ]) {
      expect(rawUrlSpecRefusal([spec])).toBeNull();
    }
  });

  test.each([
    ["http://h.test/", "names no model"],
    ["custom-url@http://h.test/v1", "names no model"],
    ["custom-url@m", "names no model"],
    ["http://h.test/v1/chat/completions", "names no model"],
    ["http://h.test/org/v3", "/v1/org/v3"],
    ["or@x+http://h.test/m", "stands alone"],
    ["http://h.test/a+b", "%2B"],
    ["http://h.test/m+pro", "%2B"],
    ["http://h.test/bad%zz", "%25"],
    ["http://h.test/m@x", "an @"],
    ["http://h.test/m#FRAGMENT-SECRET", "a # part"],
    ["http://h.test/m#fast", "a # part"],
  ])("%s is refused: %s", (spec, says) => {
    const refusal = rawUrlSpecRefusal([spec]);
    expect(refusal).toContain(says);
    expect(refusal).not.toContain("SECRET");
  });

  test("a + written as %2B is part of the model", () => {
    expect(rawUrlSpecRefusal(["http://h.test/a%2Bb"])).toBeNull();
    expect(parseUrlModel("http://h.test/a%2Bb")?.modelName).toBe("a+b");
  });

  test("an MCP caller may start an address only when the user named it", () => {
    const address = "http://h.test/PATH-SECRET/v1/m";
    const pairs = [{ given: address, spec: address }];
    const facts = {
      recommended: null,
      userRule: () => false,
      inCatalog: () => false,
      accountListed: () => false,
    };
    const problems = modelChoiceProblems(pairs, new Set(), facts);
    expect(problems).toMatchObject([{ kind: "unknown_model", matching: [] }]);
    expect(problems[0]!.spec).toContain("http://h.test");
    expect(JSON.stringify(problems)).not.toContain("SECRET");
    expect(modelChoiceProblems(pairs, new Set([address]), facts)).toEqual([]);
  });

  test("a secret in the address is refused on every surface and never repeated", async () => {
    const launch = decideClaudeLaunch({ model: SECRET_URL } as ClaudishConfig, {
      paneChild: false,
      shadowedEndpointRefusal: () => null,
    });
    const tier = decideClaudeLaunch({ modelOpus: SECRET_URL } as ClaudishConfig, {
      paneChild: false,
      shadowedEndpointRefusal: () => null,
    });
    const answers = {
      launch: launch.ok ? "" : launch.message,
      tier: tier.ok ? "" : tier.message,
      mcp: claudeSpecRefusalResult([SECRET_URL])?.content[0]?.text ?? "",
      serve:
        serveSlotUrlRefusal(new Map([["slot-a", { model: SECRET_URL, provider: null }]])) ?? "",
      explain: JSON.stringify((await explainRoute(SECRET_URL)).outcome),
      route: JSON.stringify((await route(SECRET_URL)) ?? null),
    };
    const preflight = await preflightModel(SECRET_URL, { probe: null });
    for (const [surface, text] of Object.entries({
      ...answers,
      preflight: preflight.kind === "route-error" ? preflight.message : "",
    })) {
      expect(text, surface).toContain("http://host.test:8000");
      expect(text, surface).toContain("customEndpoints");
      expect(text, surface).not.toContain("SECRET");
    }
  });
});

describe("credentials", () => {
  test("the address needs no credential, and signing yields no headers", async () => {
    const authority = CredentialAuthority.buildDefault();
    expect((await authority.describeReadiness("custom-url")).readiness).toBe("present");
    expect(await authority.getRequestAuth("custom-url", { model: "m" })).toEqual({ headers: {} });
  });

  test("a custom endpoint cannot take the name and put its key on every address", () => {
    expect(reservedNamespaceOwner("custom-url")).toBe("custom-url");
  });
});

describe("routing and billing", () => {
  test.each(["http://h.test:8000/org/m", "custom-url@http://h.test:8000/org/m"])(
    "%s routes to its own address alone",
    async (spec) => {
      const plan = await route(spec);
      expect(plan.kind).toBe("ok");
      if (plan.kind !== "ok") return;
      expect(plan.fallbacks).toEqual([]);
      expect(plan.primary).toEqual({
        provider: "custom-url",
        modelSpec: "custom-url@http://h.test:8000/org/m",
        displayName: "Custom URL",
      });
    }
  );

  test("a routing rule, which a project file can set, never routes to an address", async () => {
    for (const entry of [
      "custom-url@http://user:PASSWORD-SECRET@h.test/m",
      "http://h.test/PATH-SECRET/v1/m",
    ]) {
      const rules = { "some-model": [entry] };
      const plan = await route("some-model", rules);
      expect(plan.kind).toBe("no-route");
      expect(JSON.stringify(plan)).not.toContain("SECRET");
      const [problem] = routingRuleProblems({ globalRules: {}, localRules: rules });
      const line = describeRoutingRuleProblem(problem!);
      expect(line).toContain("<a raw URL at http://h.test>");
      expect(line).toContain("never routes");
      expect(line).not.toContain("SECRET");
    }
  });

  test("a project profile or .env cannot name an address in any accepted spelling", () => {
    for (const spec of ["HTTP://h.test/m", "Custom-URL@http://h.test/m", "or@x+https://h.test/m"]) {
      expect(modelSpecNamesRawUrl(spec), spec).toBe(true);
    }
  });

  test("nothing shows a price for it", () => {
    expect(hopBilling("custom-url")).toBe("local");
    expect(getModelPricing("custom-url", "gpt-6")).toEqual({
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    });
  });
});
