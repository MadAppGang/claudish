/**
 * A model on a local server costs nothing: Claude Code is started with
 * `CLAUDISH_IS_LOCAL=true`, which makes the status line say LOCAL, and no surface
 * holds a price for it.
 *
 * Run: bun test packages/cli/src/local-provider-price.blackbox.test.ts
 */

import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { getModelPricing } from "./handlers/shared/remote-provider-types.js";
import { BUILTIN_PROVIDERS } from "./providers/provider-definitions.js";
import { isolatedFile } from "./test-helpers/claude-behaviour.js";
import { fakeClaude, json, runProgram, useSandbox } from "./test-helpers/model-lineup-blind.js";

const ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();

  async function isLocalOf(spec: string): Promise<string | undefined> {
    const claude = fakeClaude(sandbox().home);
    const result = await runProgram(sandbox().home, [ENTRY, "--model", spec, "-p", "hello"], {
      ...claude,
      OPENROUTER_API_KEY: "sk-or-v1-test-data-key",
    });
    expect(result.code, spec + result.stderr).toBe(0);
    const record = json<{ env: Record<string, string> }>(claude.T_CHILD_RECORD!);
    return record.env.CLAUDISH_IS_LOCAL;
  }

  test("every spelling of a local model starts Claude Code as local, no other does", async () => {
    for (const spec of [
      "ollama@m",
      "ollama@m:3",
      "lmstudio@m",
      "lms@m",
      "vllm@m",
      "mlx@m",
      "ollama/m",
      "lmstudio:m",
      "http://127.0.0.1:9/m",
      "custom-url@http://127.0.0.1:9/m",
    ]) {
      expect(await isLocalOf(spec), spec).toBe("true");
    }
    expect(await isLocalOf("or@vendor/m")).toBe("false");
  }, 110_000);

  describe("price", () => {
    const local = BUILTIN_PROVIDERS.filter((def) => def.isLocal).map((def) => def.name);

    test("no local provider has one", () => {
      expect(local.toSorted()).toEqual(["lmstudio", "mlx", "ollama", "vllm"]);
      for (const provider of [...local, "custom-url"]) {
        expect(getModelPricing(provider, "llama3.2"), provider).toEqual({
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        });
      }
    });

    test("the hosted Ollama service and an unknown provider keep the estimate", () => {
      for (const provider of ["ollamacloud", "some-endpoint"]) {
        expect(getModelPricing(provider, "llama3.2").isEstimate, provider).toBe(true);
      }
    });
  });
});
