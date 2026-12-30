/**
 * The preload's provider-credential removal.
 *
 * A key exported in the shell a `bun test` starts from makes its provider available, so a
 * routing test picks another provider and model discovery asks that provider for its
 * models. The preload deletes every such variable. It may not load production code, so it
 * deletes a literal list; the drift tests compare that list with the names derived from
 * the provider definitions.
 *
 * Each environment case spawns `bun test` on a check file, from each directory that
 * carries a bunfig.toml, with every name set, and asserts the check file sees none.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  providerBaseUrlEnvVars,
  providerCredentialEnvVars,
} from "../packages/cli/src/test-helpers/provider-credential-env.ts";
import {
  HARNESS_CREDENTIAL_VARS,
  PROVIDER_BASE_URL_VARS,
  PROVIDER_CREDENTIAL_VARS,
  isCustomEndpointKeyVar,
} from "./provider-credential-vars.ts";

const repoRoot = resolve(import.meta.dir, "..");
const ROOTS: Array<[string, string]> = [
  ["repo root", repoRoot],
  ["packages/cli", resolve(repoRoot, "packages/cli")],
  ["packages/macos-bridge", resolve(repoRoot, "packages/macos-bridge")],
];
const CUSTOM_NAMES = ["CUSTOM_MY_VLLM_KEY", "CUSTOM_A1_KEY"];
const EVERY_NAME: string[] = [
  ...HARNESS_CREDENTIAL_VARS,
  ...PROVIDER_CREDENTIAL_VARS,
  ...PROVIDER_BASE_URL_VARS,
  ...CUSTOM_NAMES,
];

/** The names of `EVERY_NAME` a `bun test` started in `cwd` sees, all being set. */
function namesSeen(cwd: string, extra: Record<string, string> = {}): string[] {
  const dir = mkdtempSync(resolve(tmpdir(), "preload-credentials-"));
  try {
    const outPath = resolve(dir, "seen.json");
    // Outside the tree and without a .test. name: only this explicit run discovers it.
    const checkPath = resolve(dir, "credential-check.ts");
    writeFileSync(
      checkPath,
      `
      import { test } from "bun:test";
      import { writeFileSync } from "node:fs";
      const seen = ${JSON.stringify(EVERY_NAME)}.filter((name) => process.env[name] !== undefined);
      test("record", () => writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(seen)));
    `
    );
    const child = Bun.spawnSync([process.execPath, "test", checkPath], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        TMPDIR: tmpdir(),
        ...Object.fromEntries(EVERY_NAME.map((name) => [name, "dummy"])),
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const output = child.stdout.toString() + child.stderr.toString();
    expect({ exitCode: child.exitCode, output }).toEqual({
      exitCode: 0,
      output: expect.stringContaining("1 pass"),
    });
    return JSON.parse(readFileSync(outPath, "utf8")) as string[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function drift(listed: readonly string[], derived: readonly string[]) {
  return {
    missing: derived.filter((name) => !listed.includes(name)),
    extra: listed.filter((name) => !derived.includes(name)),
  };
}

describe("preload provider-credential removal", () => {
  test("lists exactly the credential names the provider definitions give", () => {
    expect(drift(PROVIDER_CREDENTIAL_VARS, providerCredentialEnvVars({}))).toEqual({
      missing: [],
      extra: [],
    });
  });

  test("lists exactly the base-URL names the provider definitions give", () => {
    expect(drift(PROVIDER_BASE_URL_VARS, providerBaseUrlEnvVars())).toEqual({
      missing: [],
      extra: [],
    });
  });

  test("matches a custom endpoint's key by the shape claudish reads", () => {
    const names = [...CUSTOM_NAMES, "CUSTOM_KEY", "CUSTOM__KEY", "CUSTOM_x_KEY", "MY_CUSTOM_A_KEY"];
    const env = Object.fromEntries(names.map((name) => [name, "dummy"]));
    const derived = providerCredentialEnvVars(env).filter((name) => names.includes(name));
    expect(names.filter(isCustomEndpointKeyVar).sort()).toEqual(derived);
    expect(derived).toEqual(expect.arrayContaining(CUSTOM_NAMES));
  });

  for (const [label, cwd] of ROOTS) {
    test(`a bun test run from ${label} sees no provider credential or base URL`, () => {
      expect(namesSeen(cwd)).toEqual([]);
    }, 20_000);
  }

  test("CLAUDISH_TEST_LIVE=1 keeps them", () => {
    expect(namesSeen(repoRoot, { CLAUDISH_TEST_LIVE: "1" })).toEqual(EVERY_NAME);
  }, 20_000);

  test("CLAUDISH_SKIP_LIVE_E2E=1 wins over CLAUDISH_TEST_LIVE=1: they are removed", () => {
    const both = { CLAUDISH_TEST_LIVE: "1", CLAUDISH_SKIP_LIVE_E2E: "1" };
    expect(namesSeen(repoRoot, both)).toEqual([]);
  }, 20_000);
});
