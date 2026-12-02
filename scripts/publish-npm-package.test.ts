/**
 * publish-npm-package.ts passes exactly two npm outcomes: a publish that succeeded, and npm's
 * "cannot publish over the previously published versions" (a rerun of the release job). Every
 * other failure fails the release step. A provenance error such as TLOG_CREATE_ENTRY_ERROR once
 * left a platform package unpublished while the job stayed green. One of them, the transparency
 * log's 409 "an equivalent entry already exists", is published again while npm does not serve the
 * version, and still fails the step when the attempts run out.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PUBLISH_ATTEMPTS,
  type PublishAnswer,
  type PublishDeps,
  type Served,
  publishPackage,
  servedFromView,
} from "./publish-npm-package";

const SCRIPT = join(import.meta.dir, "publish-npm-package.ts");
const scratch = mkdtempSync(join(tmpdir(), "publish-npm-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Runs the script against a stand-in `npm` that prints `out` to stderr and exits `code`. */
function publishWith(out: string, code: number) {
  const bin = mkdtempSync(join(scratch, "bin-"));
  const pkg = mkdtempSync(join(scratch, "pkg-"));
  const args = join(bin, "args");
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\necho "$PWD $*" > "${args}"\nprintf '%s\\n' ${JSON.stringify(out)} >&2\nexit ${code}\n`,
    { mode: 0o755 }
  );
  mkdirSync(pkg, { recursive: true });
  const r = Bun.spawnSync([process.execPath, "--no-env-file", SCRIPT, pkg], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  return { status: r.exitCode, args: readFileSync(args, "utf8").trim(), pkg };
}

describe("publish-npm-package", () => {
  test("a successful publish passes, run in the package dir with provenance", () => {
    const r = publishWith("+ @claudish/magmux-darwin-arm64@1.2.3", 0);
    expect(r.status).toBe(0);
    // the stand-in reports $PWD, the real path (/var is a link to /private/var on macOS)
    expect(r.args).toBe(`${realpathSync(r.pkg)} publish --access public --provenance`);
  });

  test("a version already published passes (a rerun of the release job)", () => {
    const r = publishWith(
      "npm error You cannot publish over the previously published versions: 1.2.3.",
      1
    );
    expect(r.status).toBe(0);
  });

  test("a provenance error fails the step", () => {
    const r = publishWith(
      "npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (409) an equivalent entry already exists in the transparency log",
      1
    );
    expect(r.status).toBe(1);
  });

  test("a staged version fails the step", () => {
    const r = publishWith(
      'npm error 409 Conflict - Cannot publish over previously staged version "1.2.3".',
      1
    );
    expect(r.status).toBe(1);
  });
});

describe("publishPackage: the duplicate transparency-log entry (409)", () => {
  const TLOG_409 =
    "npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (409) an equivalent entry already exists in the transparency log with UUID 108e9186";

  /** Fake npm: each publish takes the next answer; each `npm view` takes the next served state. */
  function fake(publishes: PublishAnswer[], served: Served[] = []) {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const deps: PublishDeps = {
      publish: () => {
        calls.push("publish");
        return publishes.shift() ?? { exitCode: 1, stderr: "no more answers" };
      },
      served: () => {
        calls.push("view");
        return served.shift() ?? "unknown";
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
    };
    return { deps, calls, sleeps };
  }

  test("is published again after a wait when npm does not serve the version", async () => {
    const { deps, calls, sleeps } = fake(
      [
        { exitCode: 1, stderr: TLOG_409 },
        { exitCode: 0, stderr: "" },
      ],
      ["absent"]
    );
    expect(await publishPackage("pkg", deps)).toBe(0);
    expect(calls).toEqual(["publish", "view", "publish"]);
    expect(sleeps).toHaveLength(1);
  });

  test("is not published again when npm already serves the version", async () => {
    const { deps, calls } = fake([{ exitCode: 1, stderr: TLOG_409 }], ["served"]);
    expect(await publishPackage("pkg", deps)).toBe(0);
    expect(calls).toEqual(["publish", "view"]);
  });

  test("fails, and publishes no more, when npm cannot say whether it serves the version", async () => {
    const { deps, calls } = fake([{ exitCode: 1, stderr: TLOG_409 }], ["unknown"]);
    expect(await publishPackage("pkg", deps)).toBe(1);
    expect(calls).toEqual(["publish", "view"]);
  });

  test(`fails after ${PUBLISH_ATTEMPTS} attempts that all end in it`, async () => {
    const answers = Array.from({ length: PUBLISH_ATTEMPTS + 2 }, () => ({
      exitCode: 1,
      stderr: TLOG_409,
    }));
    const { deps, calls } = fake(
      answers,
      Array.from({ length: PUBLISH_ATTEMPTS + 2 }, (): Served => "absent")
    );
    expect(await publishPackage("pkg", deps)).toBe(1);
    expect(calls.filter((c) => c === "publish")).toHaveLength(PUBLISH_ATTEMPTS);
  });

  test("a transparency-log error that is not the duplicate entry is not retried", async () => {
    const { deps, calls } = fake(
      [
        {
          exitCode: 1,
          stderr:
            "npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (500) internal error",
        },
      ],
      ["absent"]
    );
    expect(await publishPackage("pkg", deps)).toBe(1);
    expect(calls).toEqual(["publish"]);
  });

  test("a staged version is not retried", async () => {
    const { deps, calls } = fake(
      [
        {
          exitCode: 1,
          stderr: 'npm error 409 Conflict - Cannot publish over previously staged version "1.2.3".',
        },
      ],
      ["absent"]
    );
    expect(await publishPackage("pkg", deps)).toBe(1);
    expect(calls).toEqual(["publish"]);
  });
});

describe("servedFromView: what `npm view <name>@<version> version` says", () => {
  // Outputs of npm 11.21.3 (the npm of Node 24, which release.yml installs), captured 2026-12-02.
  test("the version on stdout and exit 0 is served", () => {
    expect(servedFromView(0, "14.32.1\n", "", "14.32.1")).toBe("served");
  });

  test("npm's E404 for the version is absent", () => {
    const stderr = [
      "npm error code E404",
      "npm error 404 No match found for version 999.0.0",
      "npm error 404",
      "npm error 404  The requested resource 'claudish@999.0.0' could not be found or you do not have permission to access it.",
    ].join("\n");
    expect(servedFromView(1, "", stderr, "999.0.0")).toBe("absent");
  });

  test("a refused connection is unknown", () => {
    const stderr = [
      "npm error code ECONNREFUSED",
      "npm error errno ECONNREFUSED",
      "npm error FetchError: request to http://127.0.0.1:9/claudish failed, reason: connect ECONNREFUSED 127.0.0.1:9",
    ].join("\n");
    expect(servedFromView(1, "", stderr, "14.32.1")).toBe("unknown");
  });

  test("exit 0 with no version, or another version, is unknown", () => {
    expect(servedFromView(0, "", "", "14.32.1")).toBe("unknown");
    expect(servedFromView(0, "14.32.0\n", "", "14.32.1")).toBe("unknown");
  });
});

describe("release.yml", () => {
  const yml = readFileSync(join(import.meta.dir, "..", ".github/workflows/release.yml"), "utf8");

  test("no npm publish failure is turned into a pass", () => {
    expect(yml).not.toMatch(/npm publish[^\n]*\|\|/);
  });

  test("every npm publish goes through publish-npm-package.ts", () => {
    expect(yml).not.toMatch(/npm publish --/);
    expect((yml.match(/scripts\/publish-npm-package\.ts/g) ?? []).length).toBe(2);
  });
});
