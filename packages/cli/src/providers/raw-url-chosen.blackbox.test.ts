/**
 * What a launch and its proxy do with a model named by its web address.
 *
 * Run: bun test packages/cli/src/providers/raw-url-chosen.blackbox.test.ts
 */

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { isolatedFile } from "../test-helpers/claude-behaviour.js";
import { fakeClaude, runProgram, useSandbox } from "../test-helpers/model-lineup-blind.js";

const ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

await isolatedFile(import.meta, async () => {
  const sandbox = useSandbox();

  test("a launch refuses an address inside a chain and in --advisor", async () => {
    const claude = fakeClaude(sandbox().home);
    for (const [args, says] of [
      [["--model", "http://127.0.0.1:9/a+b"], "%2B"],
      [["--model", "http://127.0.0.1:9/a+pro"], "%2B"],
      [["--model", "ollama@x+http://127.0.0.1:9/a"], "stands alone"],
      [["--advisor", "http://127.0.0.1:9/m"], "customEndpoints"],
      [["--advisor", "http://user:PASSWORD-SECRET@127.0.0.1:9/m"], "customEndpoints"],
    ] as Array<[string[], string]>) {
      const result = await runProgram(sandbox().home, [ENTRY, ...args, "-p", "hello"], claude);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain(says);
      expect(result.stderr, args.join(" ")).toContain("http://127.0.0.1:9");
      expect(result.stderr).not.toContain("SECRET");
    }
  }, 60_000);
});
